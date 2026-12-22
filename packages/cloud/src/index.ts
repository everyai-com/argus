/**
 * Argus cloud API — Hono worker.
 *
 * Every inbound body is zod-parsed against @argus/shared before it touches
 * logic. Session commands are forwarded to the BrowserSession DO named by
 * the sessionId; the Coordinator DO tracks the fleet, enforces the per-tenant
 * cap, and owns the tenant registry.
 *
 * Auth is multi-tenant: the bearer token resolves to a tenant (the legacy
 * global ARGUS_TOKEN is the admin tenant). Tenant lookups are hashed and
 * cached in-isolate so the hot path doesn't hit the Coordinator every request.
 */
import { getPersonaRun, listPersonaRuns, savePersonaRun, summarize } from "./personas";
import { Hono } from "hono";
import { z } from "zod";
import {
  ActorSchema,
  AuditRequestSchema,
  apiError,
  CrawlRequestSchema,
  CreateTenantRequestSchema,
  FlowSchema,
  HttpUrlSchema,
  LeaseRequestSchema,
  SmokeRequestSchema,
  TriageUpdateSchema,
  UpdateTenantRequestSchema,
  type SessionInfo,
  PersonaRunUploadSchema,
} from "@argus/shared";
import type { Env } from "./env";
import { deleteAuthProfile, listAuthProfiles } from "./auth-store";
import { fleetView, listRuns, writeRunMeta } from "./runs";
import { runSmoke } from "./smoke";
import { runAudit } from "./audit";
import { runCrawl } from "./crawl";
import { replayFlow, verifyFlows } from "./flows";
import { FleetBusyError } from "./pool";
import { hostKeyOf, loadTriage, setTriage } from "./triage";
import { handleGitHubEvent, verifyGitHubWebhook } from "./github-app";
import { renderEvidencePage, serveEvidenceArtifact, verifyEvidenceSignature } from "./evidence";
import { handleMcp } from "./mcp";
import { deleteFlow, getFlow, listFlows, putFlow } from "./flows-store";
import { createAuth } from "./auth";

const ADMIN_TENANT = "_admin";

interface ResolvedTenant {
  id: string;
  name: string;
  reserved: number;
  maxBurst: number;
  admin: boolean;
}

type Vars = { tenant: ResolvedTenant };

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

// --- tenant auth ------------------------------------------------------------
// The token→tenant map is cached per-isolate so the common case is a hash + a
// Map lookup, not a Coordinator round-trip. Revoking a tenant takes effect
// within TENANT_CACHE_TTL_MS across warm isolates; the admin token is resolved
// with no DO call at all.

const TENANT_CACHE_TTL_MS = 60_000;
const tenantCache = new Map<string, { tenant: ResolvedTenant; exp: number }>();

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function coordinator(env: Env) {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName("main"));
}

async function canAccessSession(env: Env, tenant: ResolvedTenant, sessionId: string): Promise<boolean> {
  return coordinator(env)
    .fetch("https://do/owns", {
      method: "POST",
      body: JSON.stringify({ sessionId, tenantId: tenant.id, admin: tenant.admin }),
    })
    .then((r) => r.json<{ owns: boolean }>())
    .then((r) => r.owns)
    .catch(() => false);
}

function adminTenant(env: Env): ResolvedTenant {
  return {
    id: ADMIN_TENANT,
    name: "admin / default",
    reserved: 0,
    maxBurst: Number(env.ARGUS_MAX_SESSIONS ?? 8),
    admin: true,
  };
}

/** Resolve a bearer token to a tenant, or null if unknown. */
async function resolveTenant(env: Env, token: string): Promise<ResolvedTenant | null> {
  const admin = env.ARGUS_TOKEN;
  // Fail closed. Local development should set ARGUS_TOKEN in `.dev.vars` too;
  // an accidentally unconfigured production deployment must never expose
  // browser control, saved sessions, or artifacts to the public internet.
  if (!admin) return null;
  if (token && token === admin) return adminTenant(env);
  if (!token) return null;

  const hash = await sha256Hex(token);
  const cached = tenantCache.get(hash);
  if (cached && cached.exp > Date.now()) return cached.tenant;

  const res = await coordinator(env)
    .fetch("https://do/resolve-token", { method: "POST", body: JSON.stringify({ hash }) })
    .then((r) => r.json<{ tenant: { id: string; name: string; reserved: number; maxBurst: number } | null }>())
    .catch(() => ({ tenant: null }));
  if (!res.tenant) return null;
  const tenant: ResolvedTenant = { ...res.tenant, admin: false };
  tenantCache.set(hash, { tenant, exp: Date.now() + TENANT_CACHE_TTL_MS });
  return tenant;
}

app.use("/v1/*", async (c, next) => {
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const tenant = await resolveTenant(c.env, token);
  if (!tenant) return c.json(apiError("unauthorized"), 401);
  c.set("tenant", tenant);
  await next();
});

function requireAdmin(c: { get: (k: "tenant") => ResolvedTenant; json: (b: unknown, s?: number) => Response }) {
  const t = c.get("tenant");
  return t.admin ? null : c.json(apiError("forbidden", "admin token required"), 403);
}

app.get("/health", (c) => c.json({ ok: true, service: "argus-cloud" }));

// --- remote MCP -------------------------------------------------------------
// The service half of the product: an agent adds this URL to its MCP config and
// gets the whole tool surface with no checkout. Auth is the same bearer token as
// /v1; tools dispatch to the app in-process, so there is one implementation.
app.all("/mcp", async (c) => {
  const header = c.req.header("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const tenant = await resolveTenant(c.env, token);
  if (!tenant) return c.json(apiError("unauthorized"), 401);
  return handleMcp(c.req.raw, {
    env: c.env,
    tenantId: tenant.id,
    origin: new URL(c.req.url).origin,
    token,
    dispatch: async (request) => app.fetch(request, c.env),
  });
});

// --- accounts (self-serve signup) -------------------------------------------
// /api/auth/* is better-auth; /api/mcp-token turns a signed-in account into a
// tenant token the user pastes into their agent. Both are outside /v1 on
// purpose: they authenticate with a session cookie, not a bearer token.

app.on(["POST", "GET"], "/api/auth/*", async (c) => {
  if (!c.env.BETTER_AUTH_SECRET) {
    return c.json(apiError("auth_not_configured", "set BETTER_AUTH_SECRET on the Worker"), 503);
  }
  const origin = new URL(c.req.url).origin;
  try {
    return await createAuth(c.env, origin).handler(c.req.raw);
  } catch (err) {
    // Never 500 the dashboard: a broken auth layer degrades to "accounts off".
    return c.json(apiError("auth_unavailable", String(err).slice(0, 200)), 503);
  }
});

app.post("/api/mcp-token", async (c) => {
  if (!c.env.BETTER_AUTH_SECRET) {
    return c.json(apiError("auth_not_configured", "set BETTER_AUTH_SECRET on the Worker"), 503);
  }
  const origin = new URL(c.req.url).origin;
  let auth: ReturnType<typeof createAuth>;
  try {
    auth = createAuth(c.env, origin);
  } catch (err) {
    return c.json(apiError("auth_unavailable", String(err).slice(0, 200)), 503);
  }
  const session = await auth.api
    .getSession({ headers: c.req.raw.headers })
    .catch(() => null);
  if (!session) return c.json(apiError("unauthorized"), 401);

  const tenantId = `u_${session.user.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 16) || "user"}`;
  const token = `argus_${crypto.randomUUID().replace(/-/g, "")}${crypto
    .randomUUID()
    .replace(/-/g, "")
    .slice(0, 8)}`;
  const tokenHash = await sha256Hex(token);
  const coord = coordinator(c.env);

  const created = await coord.fetch("https://do/tenant-create", {
    method: "POST",
    body: JSON.stringify({
      id: tenantId,
      name: session.user.email,
      reserved: 0,
      maxBurst: 10,
      tokenHash,
      ownerUserId: session.user.id,
    }),
  });
  if (!created.ok) {
    // The account already has a tenant — rotate its token rather than fail.
    const rotated = await coord.fetch("https://do/tenant-set-token", {
      method: "POST",
      body: JSON.stringify({
        id: tenantId,
        tokenHash,
        ownerUserId: session.user.id,
        ownerName: session.user.email,
      }),
    });
    if (rotated.status === 409 && (await rotated.clone().text()).includes("tenant_owner_mismatch")) {
      // Prefix collision with another account — never rotate their token.
      return c.json(
        apiError("tenant_id_collision", "this account's tenant id collides with another account's — contact support", { retryable: false }),
        409
      );
    }
    if (!rotated.ok) return c.json(apiError("mint_failed", await rotated.text()), 500);
  }

  const mcpUrl = `${origin}/mcp`;
  return c.json({
    tenantId,
    token,
    tokenShownOnce: true,
    mcpUrl,
    config: {
      json: {
        mcpServers: {
          argus: { type: "http", url: mcpUrl, headers: { Authorization: `Bearer ${token}` } },
        },
      },
      codex: `export ARGUS_TOKEN="${token}"\ncodex mcp add argus --url ${mcpUrl} --bearer-token-env-var ARGUS_TOKEN`,
    },
  });
});

// --- GitHub platform -------------------------------------------------------
// This surface is intentionally outside /v1: it authenticates with GitHub's
// webhook HMAC rather than an Argus bearer token. The handler acknowledges
// quickly and performs the browser run in waitUntil.

app.get("/platform/github/status", (c) => {
  const configured = Boolean(
    c.env.ARGUS_GITHUB_APP_ID &&
      c.env.ARGUS_GITHUB_PRIVATE_KEY &&
      c.env.ARGUS_GITHUB_WEBHOOK_SECRET
  );
  return c.json({
    configured,
    installUrl: c.env.ARGUS_GITHUB_APP_SLUG
      ? `https://github.com/apps/${c.env.ARGUS_GITHUB_APP_SLUG}/installations/new`
      : undefined,
    checkName: "Argus Verification",
  });
});

app.get("/platform/evidence/:tenant/:run", async (c) => {
  const secret = c.env.ARGUS_GITHUB_WEBHOOK_SECRET;
  const tenantId = c.req.param("tenant");
  const runId = c.req.param("run");
  if (!secret || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(tenantId) || !/^[a-zA-Z0-9-]{1,80}$/.test(runId)) {
    return c.text("Not found", 404);
  }
  const expires = c.req.query("expires");
  const allowed = await verifyEvidenceSignature(
    secret,
    `run:${tenantId}:${runId}`,
    expires,
    c.req.query("sig")
  );
  if (!allowed) return c.text("This evidence link is invalid or expired", 403);
  return renderEvidencePage(
    c.env,
    secret,
    new URL(c.req.url).origin,
    tenantId,
    runId,
    Number(expires)
  );
});

app.get("/platform/evidence-artifact/*", async (c) => {
  const secret = c.env.ARGUS_GITHUB_WEBHOOK_SECRET;
  const key = c.req.path.replace("/platform/evidence-artifact/", "");
  if (!secret || !key.startsWith("tenants/") || key.includes("..")) return c.text("Not found", 404);
  const allowed = await verifyEvidenceSignature(
    secret,
    `artifact:${key}`,
    c.req.query("expires"),
    c.req.query("sig")
  );
  if (!allowed) return c.text("This evidence link is invalid or expired", 403);
  return serveEvidenceArtifact(c.env, key);
});

app.post("/platform/github/webhook", async (c) => {
  const secret = c.env.ARGUS_GITHUB_WEBHOOK_SECRET;
  if (!secret || !c.env.ARGUS_GITHUB_APP_ID || !c.env.ARGUS_GITHUB_PRIVATE_KEY) {
    return c.json(apiError("github_app_not_configured"), 503);
  }
  const rawBody = await c.req.text();
  const signature = c.req.header("x-hub-signature-256") ?? "";
  if (!(await verifyGitHubWebhook(rawBody, secret, signature))) {
    return c.json(apiError("invalid_signature"), 401);
  }
  const event = c.req.header("x-github-event") ?? "";
  const delivery = c.req.header("x-github-delivery") ?? "";
  if (!/^[a-zA-Z0-9-]{8,80}$/.test(delivery)) {
    return c.json(apiError("invalid_delivery"), 400);
  }
  const deliveryKey = `platform/github/deliveries/${delivery}.json`;
  if (await c.env.ARTIFACTS.get(deliveryKey)) {
    return c.json({ accepted: true, duplicate: true });
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return c.json(apiError("invalid_json"), 400);
  }
  await c.env.ARTIFACTS.put(
    deliveryKey,
    JSON.stringify({ event, receivedAt: new Date().toISOString() }),
    { httpMetadata: { contentType: "application/json" } }
  );
  const publicUrl = (c.env.ARGUS_PUBLIC_URL ?? new URL(c.req.url).origin).replace(/\/$/, "");
  c.executionCtx.waitUntil(
    handleGitHubEvent(c.env, event, payload, publicUrl).catch(async (error) => {
      await c.env.ARTIFACTS.put(
        `platform/github/errors/${delivery}.json`,
        JSON.stringify({ event, at: new Date().toISOString(), error: String(error).slice(0, 1_000) }),
        { httpMetadata: { contentType: "application/json" } }
      );
    })
  );
  return c.json({ accepted: true }, 202);
});

// --- sessions ---------------------------------------------------------------

app.post("/v1/lease", async (c) => {
  const parsed = LeaseRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  const req = parsed.data;
  const tenant = c.get("tenant");

  const sessionId = `s-${crypto.randomUUID().slice(0, 12)}`;
  const now = Date.now();
  const info: SessionInfo = {
    sessionId,
    url: req.url,
    label: req.label,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + req.ttlSeconds * 1000).toISOString(),
    released: false,
    tenantId: tenant.id,
  };

  // Coordinator gates the slot (per-tenant fair admission) before we touch a
  // browser, and hands back a warm browser to reconnect to (if one is parked).
  const coord = coordinator(c.env);
  const gate = await coord.fetch("https://do/acquire", {
    method: "POST",
    body: JSON.stringify(info),
  });
  if (!gate.ok) return new Response(gate.body, { status: gate.status, headers: { "content-type": "application/json" } });
  const { warmSessionId } = (await gate.json()) as { warmSessionId?: string };

  // The hint only matters here, where the session's DO is first created.
  const hint = c.env.ARGUS_SESSION_LOCATION as DurableObjectLocationHint | undefined;
  const stub = c.env.BROWSER_SESSION.get(
    c.env.BROWSER_SESSION.idFromName(sessionId),
    hint ? { locationHint: hint } : undefined
  );
  const res = await stub.fetch("https://do/init", {
    method: "POST",
    body: JSON.stringify({ sessionId, tenantId: tenant.id, ...req, warmSessionId }),
  });
  if (!res.ok) {
    // Failed launch — free the slot immediately.
    await coord.fetch("https://do/release", {
      method: "POST",
      body: JSON.stringify({ sessionId }),
    }).catch(() => {});
  }
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

app.get("/v1/sessions", async (c) => {
  const tenant = c.get("tenant");
  const query = tenant.admin ? "" : `?tenantId=${encodeURIComponent(tenant.id)}`;
  const res = await coordinator(c.env).fetch(`https://do/list${query}`);
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

const SESSION_COMMANDS = new Set([
  "query",
  "act",
  "act-batch",
  "observe",
  "assert",
  "screenshot",
  "auth-save",
  "record-start",
  "record-stop",
  "flow-draft",
  "info",
]);

app.post("/v1/session/:id/:command", async (c) => {
  const command = c.req.param("command");
  if (!SESSION_COMMANDS.has(command)) return c.json(apiError("unknown_command", command), 404);
  if (!(await canAccessSession(c.env, c.get("tenant"), c.req.param("id")))) {
    return c.json(apiError("not_found"), 404);
  }
  const stub = c.env.BROWSER_SESSION.get(
    c.env.BROWSER_SESSION.idFromName(c.req.param("id"))
  );
  const res = await stub.fetch(`https://do/${command}`, {
    method: "POST",
    body: await c.req.raw.text(),
  });
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

app.delete("/v1/session/:id", async (c) => {
  if (!(await canAccessSession(c.env, c.get("tenant"), c.req.param("id")))) {
    return c.json(apiError("not_found"), 404);
  }
  const stub = c.env.BROWSER_SESSION.get(
    c.env.BROWSER_SESSION.idFromName(c.req.param("id"))
  );
  const res = await stub.fetch("https://do/release", { method: "POST" });
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

// --- smoke ------------------------------------------------------------------

app.post("/v1/smoke", async (c) => {
  const parsed = SmokeRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  try {
    const report = await runSmoke(c.env, parsed.data, c.get("tenant").id);
    return c.json(report);
  } catch (err) {
    if (err instanceof FleetBusyError) return c.json(apiError(err.reason, err.message), 429);
    return c.json(apiError("smoke_failed", String(err).slice(0, 500)), 500);
  }
});

// --- auth profiles (saved sessions for behind-the-login-wall flows) ---------

app.get("/v1/auth/profiles", async (c) =>
  c.json({ profiles: await listAuthProfiles(c.env, c.get("tenant").id) })
);

app.delete("/v1/auth/profile/:name", async (c) => {
  const host = c.req.query("host");
  if (!host) return c.json(apiError("bad_request", "host query param required (profiles are host-scoped)"), 400);
  await deleteAuthProfile(c.env, c.get("tenant").id, c.req.param("name"), host);
  return c.json({ ok: true });
});

// --- audit: a11y + perf + links + visual regression -------------------------

app.post("/v1/audit", async (c) => {
  const parsed = AuditRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  try {
    const report = await runAudit(c.env, parsed.data, c.get("tenant").id);
    return c.json(report);
  } catch (err) {
    if (err instanceof FleetBusyError) return c.json(apiError(err.reason, err.message), 429);
    return c.json(apiError("audit_failed", String(err).slice(0, 500)), 500);
  }
});

// --- crawl: every reachable page, in parallel, detectors on each -------------

app.post("/v1/crawl", async (c) => {
  const parsed = CrawlRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  try {
    return c.json(await runCrawl(c.env, parsed.data, c.get("tenant").id));
  } catch (err) {
    if (err instanceof FleetBusyError) return c.json(apiError(err.reason, err.message), 429);
    return c.json(apiError("crawl_failed", String(err).slice(0, 500)), 500);
  }
});

// --- flows: deterministic replay, suite verify, heal preview ----------------

const ReplayRequestSchema = z.object({
  flow: FlowSchema,
  heal: z.boolean().default(false),
  /** Attach vision-judge triage to failures. Default true; false = pure deterministic. */
  judge: z.boolean().default(true),
});

app.post("/v1/flow/replay", async (c) => {
  const parsed = ReplayRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  try {
    const result = await replayFlow(c.env, parsed.data.flow, {
      heal: parsed.data.heal,
      tenantId: c.get("tenant").id,
      judge: parsed.data.judge,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof FleetBusyError) return c.json(apiError(err.reason, err.message), 429);
    return c.json(apiError("replay_failed", String(err).slice(0, 500)), 500);
  }
});

const VerifyRequestSchema = z.object({
  flows: z.array(FlowSchema).min(1).max(50),
  concurrency: z.number().int().min(1).max(8).default(4),
  /** Re-home the whole suite onto another environment (deploy gating). */
  baseUrl: HttpUrlSchema.optional(),
  /** Tag the run so the dashboard can group verdicts per app. */
  project: z.string().max(60).optional(),
  /** Who/what triggered the run (`cli`, `mcp`, `ci:…`, `agent:…`) — run attribution. */
  actor: ActorSchema.optional(),
  /** Attach vision-judge triage to failures. Default true; false = pure deterministic. */
  judge: z.boolean().default(true),
  /**
   * Re-run each failed flow once; only failures that repeat count (default
   * true). Disagreeing re-runs are reported as `flaky` and never fail the suite.
   */
  confirmFailures: z.boolean().default(true),
});

app.post("/v1/flows/verify", async (c) => {
  const parsed = VerifyRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  try {
    const tenantId = c.get("tenant").id;
    const actor = parsed.data.actor ?? "api";
    const verdict = await verifyFlows(
      c.env,
      parsed.data.flows,
      parsed.data.concurrency,
      parsed.data.baseUrl,
      tenantId,
      parsed.data.judge,
      { confirm: parsed.data.confirmFailures }
    );
    // Persist the consolidated verdict for the dashboard's run history.
    const runId = crypto.randomUUID().slice(0, 8);
    await c.env.ARTIFACTS.put(
      `tenants/${tenantId}/runs/${runId}/flows-verdict.json`,
      JSON.stringify({
        runId,
        at: new Date().toISOString(),
        project: parsed.data.project,
        tenantId,
        actor,
        baseUrl: parsed.data.baseUrl,
        ...verdict,
      }),
      { httpMetadata: { contentType: "application/json" } }
    );
    await writeRunMeta(c.env, {
      runId,
      kind: "flows",
      project: parsed.data.project,
      tenantId,
      actor,
      url: parsed.data.baseUrl ?? parsed.data.flows[0]?.startUrl ?? "",
      status: verdict.status,
      at: new Date().toISOString(),
      passed: verdict.passed,
      failed: verdict.failed,
    });
    return c.json({ runId, actor, ...verdict });
  } catch (err) {
    return c.json(apiError("verify_failed", String(err).slice(0, 500)), 500);
  }
});

// --- triage memory: what the team decided about each finding ----------------

/** Every finding Argus remembers for a host, with its status and history. */
app.get("/v1/findings/triage", async (c) => {
  const host = c.req.query("host");
  if (!host) return c.json(apiError("bad_request", "host query param required (a host or a URL on it)"), 400);
  const records = await loadTriage(c.env, c.get("tenant").id, hostKeyOf(host));
  const status = c.req.query("status");
  const list = Object.entries(records)
    .filter(([, r]) => !status || r.status === status)
    .map(([fingerprint, r]) => ({ fingerprint, ...r }))
    .sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  return c.json({ host: hostKeyOf(host), findings: list });
});

/** A human decision: dismiss a finding (it stops failing runs) or reopen it. */
app.post("/v1/findings/triage", async (c) => {
  const parsed = TriageUpdateSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  const { host, fingerprint, status, reason } = parsed.data;
  const rec = await setTriage(c.env, c.get("tenant").id, hostKeyOf(host), fingerprint, status, reason);
  if (!rec) return c.json(apiError("not_found", `no finding ${fingerprint} on ${hostKeyOf(host)}`), 404);
  return c.json({ fingerprint, ...rec });
});

// --- persona launch QA (argus personas uploads, dashboard reads) ------------

app.post("/v1/personas", async (c) => {
  const parsed = PersonaRunUploadSchema.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.issues[0]?.message ?? "invalid persona run"), 400);
  const run = await savePersonaRun(c.env, c.get("tenant").id, parsed.data);
  return c.json(summarize(run), 201);
});

app.get("/v1/personas", async (c) => c.json({ runs: await listPersonaRuns(c.env, c.get("tenant").id) }));

app.get("/v1/personas/:id", async (c) => {
  const run = await getPersonaRun(c.env, c.get("tenant").id, c.req.param("id"));
  return run ? c.json(run) : c.json(apiError("not_found"), 404);
});

// --- run history (powers the dashboard, tenant-scoped) ----------------------

app.get("/v1/runs", async (c) => {
  const t = c.get("tenant");
  return c.json({ runs: await listRuns(c.env, 60, t.admin ? undefined : t.id) });
});

/** Latest verdict per project — the fleet board across every wired app. */
app.get("/v1/fleet", async (c) => {
  const t = c.get("tenant");
  return c.json({ projects: await fleetView(c.env, t.admin ? undefined : t.id) });
});

app.get("/v1/run/:id", async (c) => {
  const runId = c.req.param("id");
  const metaObj = await c.env.ARTIFACTS.get(`runs/${runId}/meta.json`);
  if (!metaObj) return c.json(apiError("not_found"), 404);
  const meta = (await metaObj.json()) as { tenantId?: string };
  const owner = meta.tenantId ?? "_admin";
  const tenant = c.get("tenant");
  if (!tenant.admin && owner !== tenant.id) return c.json(apiError("not_found"), 404);
  const prefix = `tenants/${owner}/runs/${runId}/`;
  const objects = await c.env.ARTIFACTS.list({ prefix });
  const result: Record<string, unknown> = { runId, files: objects.objects.map((o) => o.key) };
  for (const name of ["report.json", "audit-report.json", "flows-verdict.json", "crawl-report.json"]) {
    const obj = await c.env.ARTIFACTS.get(`${prefix}${name}`);
    if (obj) result[name.replace(".json", "").replace("-", "_")] = await obj.json();
  }
  return c.json(result);
});

// --- capacity: live fleet telemetry (any authenticated tenant) --------------

app.get("/v1/capacity", async (c) => {
  const t = c.get("tenant");
  const stats = await coordinator(c.env)
    .fetch("https://do/stats")
    .then((r) => r.json<import("@argus/shared").CapacityStats>());
  // A tenant sees the shared fleet totals but only its own per-tenant row;
  // the admin sees every tenant.
  if (!t.admin) {
    stats.tenants = stats.tenants.filter((row) => row.id === t.id);
  }
  return c.json(stats);
});

// --- admin: tenant registry -------------------------------------------------

app.get("/v1/admin/tenants", async (c) => {
  const forbidden = requireAdmin(c);
  if (forbidden) return forbidden;
  const res = await coordinator(c.env).fetch("https://do/tenant-list");
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

app.post("/v1/admin/tenants", async (c) => {
  const forbidden = requireAdmin(c);
  if (forbidden) return forbidden;
  const parsed = CreateTenantRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  if (parsed.data.id === ADMIN_TENANT) return c.json(apiError("reserved_id", `${ADMIN_TENANT} is reserved`), 400);

  // Mint the token here; only its hash leaves the Worker. Shown to the admin once.
  const token = `argus_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const tokenHash = await sha256Hex(token);
  const res = await coordinator(c.env).fetch("https://do/tenant-create", {
    method: "POST",
    body: JSON.stringify({ ...parsed.data, tokenHash }),
  });
  if (!res.ok) return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
  const { tenant } = (await res.json()) as { tenant: unknown };
  return c.json({ tenant, token });
});

app.patch("/v1/admin/tenant/:id", async (c) => {
  const forbidden = requireAdmin(c);
  if (forbidden) return forbidden;
  const parsed = UpdateTenantRequestSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  const res = await coordinator(c.env).fetch("https://do/tenant-update", {
    method: "POST",
    body: JSON.stringify({ id: c.req.param("id"), patch: parsed.data }),
  });
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

app.delete("/v1/admin/tenant/:id", async (c) => {
  const forbidden = requireAdmin(c);
  if (forbidden) return forbidden;
  const res = await coordinator(c.env).fetch("https://do/tenant-delete", {
    method: "POST",
    body: JSON.stringify({ id: c.req.param("id") }),
  });
  return new Response(res.body, { status: res.status, headers: { "content-type": "application/json" } });
});

// --- flows stored server-side (per tenant) ----------------------------------
// The remote MCP surface keeps flows here instead of on a laptop. The repo copy
// stays for review; the GitHub App reads the committed files at the head SHA.

app.get("/v1/flows", async (c) =>
  c.json({ flows: await listFlows(c.env, c.get("tenant").id) })
);

app.get("/v1/flows/:name", async (c) => {
  const flow = await getFlow(c.env, c.get("tenant").id, c.req.param("name"));
  return flow ? c.json(flow) : c.json(apiError("not_found"), 404);
});

app.put("/v1/flows/:name", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = FlowSchema.safeParse({ version: 1, ...body, name: c.req.param("name") });
  if (!parsed.success) return c.json(apiError("bad_request", parsed.error.message), 400);
  await putFlow(c.env, c.get("tenant").id, parsed.data);
  return c.json({ saved: parsed.data.name, steps: parsed.data.steps.length });
});

app.delete("/v1/flows/:name", async (c) => {
  const removed = await deleteFlow(c.env, c.get("tenant").id, c.req.param("name"));
  return removed ? c.json({ ok: true }) : c.json(apiError("not_found"), 404);
});

// --- artifacts (screenshots, reports) ---------------------------------------

app.get("/v1/artifact/*", async (c) => {
  const key = c.req.path.replace("/v1/artifact/", "");
  const tenant = c.get("tenant");
  if (!tenant.admin && !key.startsWith(`tenants/${tenant.id}/`)) {
    return c.json(apiError("not_found"), 404);
  }
  const obj = await c.env.ARTIFACTS.get(key);
  if (!obj) return c.json(apiError("not_found"), 404);
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? "application/octet-stream",
      "cache-control": "private, max-age=3600",
    },
  });
});

export default app;
