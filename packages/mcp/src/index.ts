/**
 * argus-mcp — MCP server exposing the Argus cloud browser to coding agents.
 *
 * The agent (Claude Code, Codex, Cursor, VS Code, or any MCP client, running on
 * the user's own subscription) is the brain; these tools are its hands and eyes
 * on cloud Chromium. Parallelism falls out naturally: N subagents each lease
 * their own isolated session.
 *
 * Config: env ARGUS_API / ARGUS_TOKEN, else .argus/config.json walking up
 * from cwd.
 */
import { readFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import process from "node:process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  ActionSchema,
  LeaseNetworkSchema,
  AnchorSchema,
  ARGUS_CLOUD_API,
  AuditCheckSchema,
  FlowSchema,
  PredicateSchema,
  ViewportNameSchema,
  type Flow,
} from "@argus/shared";
import { localApi } from "./local";

// --- config -----------------------------------------------------------------

function loadConfig(): { api: string; token?: string } {
  let api = process.env.ARGUS_API;
  let token = process.env.ARGUS_TOKEN;
  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, ".argus", "config.json");
    if (existsSync(candidate)) {
      try {
        const file = JSON.parse(readFileSync(candidate, "utf8"));
        api = api ?? file.api;
        token = token ?? file.token;
      } catch {
        /* ignore unreadable config */
      }
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { api: (api ?? ARGUS_CLOUD_API).replace(/\/$/, ""), token };
}

const cfg = loadConfig();

async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  // Electron (local-*) sessions never leave this machine.
  const local = await localApi(method, path, body);
  if (local !== undefined) return local;
  const res = await fetch(cfg.api + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`argus API returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const err = data as { error?: string; detail?: string; retryable?: boolean; remediation?: string };
    const retry = err.retryable ? " · retryable" : "";
    const fix = err.remediation ? ` · fix: ${err.remediation}` : "";
    throw new Error(`${err.error ?? res.status}${err.detail ? ` — ${err.detail}` : ""}${retry}${fix}`);
  }
  return data;
}

/** Run attribution — override with ARGUS_ACTOR (e.g. `agent:explorer-3`). */
const actor = (): string => process.env.ARGUS_ACTOR ?? "mcp";

const jsonResult = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data) }],
});

// --- server -----------------------------------------------------------------

/**
 * Returned to every MCP client on initialize. Kept harness-neutral: any client
 * that surfaces `instructions` gains the lifecycle and rules without needing a
 * CLAUDE.md / AGENTS.md / rules file wired up.
 */
const ARGUS_INSTRUCTIONS = `Argus runs a real cloud Chromium and reports evidence-graded verdicts.

Typical loop: argus_lease a URL (each parallel agent or flow holds its OWN session)
→ argus_query to find elements by semantic anchor → argus_act / argus_act_batch to
drive the app → argus_observe and argus_assert for network/console/route truth →
argus_screenshot to see the page → argus_release when done.

Every argus_act / argus_act_batch result carries the saved-flow step that repeats the
action (step: the action plus the anchor Argus resolved — never a ref) and a screen diff
(diff: elements added / removed / changed, URL and title changes since the previous
observation), so you rarely need to re-query to see what an action did.

Save discovered journeys as deterministic flows: argus_flow_draft returns the session's
accumulated steps as argus_flow_save arguments (or bracket a journey with argus_record);
add network/route success predicates, then argus_flow_save. After any change, argus_flow_verify replays
the suite; argus_flow_heal rebinds drifted anchors.

Rules: verdicts report the WEAKEST evidence tier they rest on
(signal > consequence > dom > visual) — never upgrade a tier. Unresolvable or
ambiguous anchors are errors, not guesses. A flow may contain \${VAR} placeholders
resolved from the environment at call time; if a value is missing, ask the user
rather than inventing or hard-coding a secret. The value of a password field is never
returned: a fill into one comes back as a \${VAR} placeholder step. Release every session
when done.`;

const server = new McpServer(
  { name: "argus", version: "0.1.0" },
  { instructions: ARGUS_INSTRUCTIONS }
);

/**
 * The SDK keeps its registered tool list private, so we record a catalog as we
 * register. `argus_tools` exposes it, letting a client discover the full
 * surface (and, crucially, which tools actually return a verdict) in one cheap
 * call instead of inferring it from every tool description up front.
 */
interface ToolCatalogEntry {
  name: string;
  description: string;
  yieldsVerdict: boolean;
}

const VERDICT_TOOLS = new Set(["argus_assert", "argus_flow_replay", "argus_flow_verify"]);
const TOOL_CATALOG: ToolCatalogEntry[] = [];

function registerTool<Shape extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: Shape,
  handler: (args: z.infer<z.ZodObject<Shape>>) => Promise<unknown> | unknown
) {
  TOOL_CATALOG.push({ name, description, yieldsVerdict: VERDICT_TOOLS.has(name) });
  return (server.tool as (...args: unknown[]) => unknown)(name, description, schema, handler);
}

registerTool(
  "argus_lease",
  "Lease an isolated cloud browser session pointed at a URL. Returns a sessionId used by every other argus tool. Each parallel agent/flow should hold its own lease; release it when done.",
  {
    url: z.string().url(),
    viewport: ViewportNameSchema.optional(),
    colorScheme: z.enum(["light", "dark"]).optional(),
    label: z.string().max(80).optional().describe("what this session is for, e.g. the flow name"),
    authProfile: z
      .string()
      .optional()
      .describe("start already signed in using a saved auth profile (see argus_auth_list)"),
    electron: z
      .object({
        app: z.string().describe("path to the Electron app (main script or folder)"),
        executablePath: z.string().optional().describe("Electron binary; default: the electron package"),
        args: z.array(z.string()).optional(),
        cwd: z.string().optional(),
      })
      .optional()
      .describe(
        "test a DESKTOP app: launch this Electron app on this machine instead of leasing a cloud browser. Every session tool (query/act/act_batch/observe/assert/screenshot/release) works the same on it."
      ),
    network: LeaseNetworkSchema.optional().describe(
      "throttle the whole session like a real phone connection: 4g, fast3g or slow3g (Chrome DevTools presets). Change it mid-session with the `network` action, including `offline`."
    ),
  },
  async (args) => jsonResult(await api("POST", "/v1/lease", args))
);

registerTool(
  "argus_auth_save",
  "Save this session's cookies/localStorage as a reusable auth profile — call it AFTER driving a real login. Every later flow/lease can then start signed in via authProfile, instead of re-driving the login form. Profiles are stored server-side, never in the repo.",
  { sessionId: z.string(), profile: z.string().describe("profile name, e.g. \"default\"") },
  async ({ sessionId, profile }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/auth-save`, { profile }))
);

registerTool(
  "argus_auth_list",
  "List saved auth profiles with their age. A stale profile (expired session cookies) is the usual cause of an authenticated flow suddenly failing — re-run the login flow to refresh it.",
  {},
  async () => jsonResult(await api("GET", "/v1/auth/profiles"))
);

registerTool(
  "argus_auth_delete",
  "Delete a saved auth profile. Profiles are host-scoped, so pass the host it belongs to (see argus_auth_list).",
  { profile: z.string(), host: z.string() },
  async ({ profile, host }) =>
    jsonResult(await api("DELETE", `/v1/auth/profile/${profile}?host=${encodeURIComponent(host)}`))
);

registerTool(
  "argus_release",
  "Release a leased browser session, freeing its slot for other agents.",
  { sessionId: z.string() },
  async ({ sessionId }) => jsonResult(await api("DELETE", `/v1/session/${sessionId}`))
);

registerTool(
  "argus_sessions",
  "List active cloud browser sessions (the fleet view).",
  {},
  async () => jsonResult(await api("GET", "/v1/sessions"))
);

registerTool(
  "argus_query",
  "Find elements on the page. Pass an anchor (testid / role+name / text / css — resolved in that ladder order) to locate a specific target, or interactive:true to list the interactive surface. Returns stable refs usable in argus_act.",
  {
    sessionId: z.string(),
    anchor: AnchorSchema.optional(),
    interactive: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  },
  async ({ sessionId, ...rest }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/query`, rest))
);

registerTool(
  "argus_act",
  "Perform one action (goto/click/fill/select/press/hover/scroll/back/reload/wait/viewport/network) and get its OBSERVED effects: navigation, DOM delta, new console errors, new network failures. Target elements by ref (from argus_query) or semantic anchor. click takes clickCount:2 for a double-click; network switches throttling mid-session (slow3g, offline, none). The result also carries `step` — the saved-flow step that repeats this action, with the semantic anchor Argus resolved (see `stepNote` when it cannot replay as it stands) — and `diff` — what changed on screen since the previous observation (added / removed / changed elements, URL and title; at most 12 lines per list, the rest counted in `omitted`). Password-field values are never returned.",
  { sessionId: z.string(), step: ActionSchema },
  async ({ sessionId, step }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/act`, step))
);

registerTool(
  "argus_act_batch",
  "Perform up to 50 actions in one call (much faster than one-by-one). Executes in order; stops at the first failure unless stopOnError:false. Returns per-step effects, each with its saved-flow `step` and a screen `diff` against the step before it (at most 6 lines per list in a batch).",
  {
    sessionId: z.string(),
    steps: z.array(ActionSchema).min(1).max(50),
    stopOnError: z.boolean().optional(),
  },
  async ({ sessionId, ...rest }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/act-batch`, rest))
);

registerTool(
  "argus_observe",
  "Read what happened: network requests, console messages, stream events (WebSocket frames / SSE connections) and the current route — from the session's ring buffers. Pass the previous cursor to get only new events.",
  {
    sessionId: z.string(),
    since: z.number().int().optional(),
    what: z.array(z.enum(["network", "console", "route", "stream"])).optional(),
  },
  async ({ sessionId, ...rest }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/observe`, rest))
);

registerTool(
  "argus_assert",
  "Assert evidence-tiered predicates over program truth: network (url/status/cardinality), console-clean, route, browser storage, visible/hidden/text, rows (a claim over every matching element: every/none/some/someNot, min/maxCount — zero rows never passes unless maxCount:0), plus app signal/state (with the SDK). Compose them with allOf/anyOf. The verdict reports the WEAKEST evidence tier it rests on — prefer network/route/signal (consequence) over DOM presence.",
  { sessionId: z.string(), predicates: z.array(PredicateSchema).min(1).max(20) },
  async ({ sessionId, predicates }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/assert`, { predicates }))
);

registerTool(
  "argus_screenshot",
  "Screenshot the session's page. Returns the image itself so you can SEE the current state, plus its artifact URL.",
  {
    sessionId: z.string(),
    fullPage: z.boolean().optional(),
    label: z.string().max(80).optional(),
  },
  async ({ sessionId, ...rest }) => {
    const shot = (await api("POST", `/v1/session/${sessionId}/screenshot`, rest)) as {
      key: string;
      url: string;
      width: number;
      height: number;
    };
    // Fetch the PNG and hand it back as image content — visual feedback in-loop.
    // A local (Electron) session returns the PNG inline instead of an artifact URL.
    const inline = (shot as { png?: string }).png;
    delete (shot as { png?: string }).png;
    const buf = inline
      ? Buffer.from(inline, "base64")
      : Buffer.from(
          await (await fetch(cfg.api + shot.url, { headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {} })).arrayBuffer()
        );
    return {
      content: [
        { type: "image" as const, data: buf.toString("base64"), mimeType: "image/png" },
        { type: "text" as const, text: JSON.stringify(shot) },
      ],
    };
  }
);

registerTool(
  "argus_smoke",
  "Run the zero-config smoke suite against a URL: load check, console/network cleanliness, responsive overflow, screenshots at mobile/tablet/desktop. Returns the full report with findings and decision envelopes.",
  {
    url: z.string().url(),
    viewports: z.array(ViewportNameSchema).optional(),
    colorSchemes: z.array(z.enum(["light", "dark"])).optional(),
    project: z.string().max(60).optional(),
  },
  async (args) => jsonResult(await api("POST", "/v1/smoke", args))
);

registerTool(
  "argus_runs",
  "List recent verification runs (smoke/audit/flow-verify) with their run ids — the run history the dashboard shows.",
  {},
  async () => jsonResult(await api("GET", "/v1/runs"))
);

registerTool(
  "argus_findings",
  "Fetch a run's full report(s) — findings with severities, decision envelopes (whatChanged/nextAction), perf metrics, visual diffs, flow verdicts. This is the feedback loop: read the findings, fix the code, re-verify.",
  { runId: z.string() },
  async ({ runId }) => jsonResult(await api("GET", `/v1/run/${runId}`))
);

registerTool(
  "argus_audit",
  "Run the full UX/visual audit against a URL: axe-core accessibility (WCAG 2.1 A/AA), performance metrics (FCP/LCP/CLS), broken-link check, responsive overflow, layout/content detectors, impossible UI states (state/*: loading+error, success+error, empty beside rows — treat as bugs), design-craft feedback (design/*: accent/radius/font sprawl, emoji chrome, AI-default gradient, duplicate labels, reduced motion — advisory, never blocking), and visual regression against stored baselines (pixel diff). Returns findings with decision envelopes. Set updateBaseline:true to approve the current look.",
  {
    url: z.string().url(),
    viewports: z.array(ViewportNameSchema).optional(),
    colorSchemes: z.array(z.enum(["light", "dark"])).optional(),
    checks: z.array(AuditCheckSchema).optional(),
    updateBaseline: z.boolean().optional(),
    masks: z
      .array(z.string())
      .max(20)
      .optional()
      .describe("CSS selectors painted over before the visual compare (avatars, timestamps); the masked share is reported"),
    freezeClock: z.string().optional().describe("ISO instant to pin the page clock to during the visual capture"),
    authProfile: z
      .string()
      .optional()
      .describe("audit behind the login wall using a saved auth profile"),
    project: z.string().max(60).optional(),
  },
  async (args) => jsonResult(await api("POST", "/v1/audit", args))
);

registerTool(
  "argus_crawl",
  "Sweep a whole site in parallel cloud browsers: breadth-first over same-origin links (read-only — never clicks or submits, skips sign-out links), every page rendered and checked for console errors, failed requests, sideways overflow, covered/zero-size controls, broken images, raw undefined/NaN text, and internal links that lead to a not-found page. Returns the page map plus findings with fingerprints and triage state. Use it to find what to test before writing flows.",
  {
    url: z.string().url(),
    maxPages: z.number().int().min(1).max(60).optional().describe("pages to visit at most (default 20)"),
    concurrency: z.number().int().min(1).max(6).optional().describe("parallel browsers (default 3)"),
    viewport: ViewportNameSchema.optional(),
    include: z.string().optional().describe("only follow links under this path prefix, e.g. /app"),
    authProfile: z.string().optional().describe("crawl behind the login wall with a saved auth profile"),
    project: z.string().max(60).optional(),
  },
  async (args) => jsonResult(await api("POST", "/v1/crawl", args))
);

// --- email / magic links ----------------------------------------------------
// Signup verification, password reset and magic-link sign-in are untestable
// without reading the mail the app sent. Most apps on this stack queue
// outgoing mail into their own D1 table before delivery, which makes that
// table the honest source of truth — no inbox, no DNS, no third-party service.
// Configure in .argus/config.json:
//   "email": { "source": "d1", "database": "grandstage", "table": "delivery" }

interface EmailConfig {
  source: "d1";
  database: string;
  table?: string;
  toColumn?: string;
  bodyColumn?: string;
  createdColumn?: string;
  remote?: boolean;
}

function loadEmailConfig(): EmailConfig | undefined {
  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, ".argus", "config.json");
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, "utf8")).email as EmailConfig | undefined;
      } catch {
        return undefined;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

registerTool(
  "argus_email_link",
  "Read the newest link the app emailed to an address — the missing piece for signup-verification, password-reset and magic-link flows. Reads the app's own outbox table (configure .argus/config.json → email), so no real inbox is involved. Returns the link to drive with argus_act goto.",
  {
    address: z.string().email(),
    contains: z
      .string()
      .optional()
      .describe('only links containing this, e.g. "verify-email" or "reset-password"'),
  },
  async ({ address, contains }) => {
    const cfg = loadEmailConfig();
    if (!cfg)
      throw new Error(
        'no email source configured — add to .argus/config.json: {"email":{"source":"d1","database":"<d1-name>","table":"delivery"}}'
      );
    // The address reaches a shell + SQL, so accept only real address characters.
    if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(address)) {
      throw new Error("address contains characters that aren't valid in an email address");
    }
    const table = cfg.table ?? "delivery";
    const toCol = cfg.toColumn ?? "to_email";
    const bodyCol = cfg.bodyColumn ?? "body";
    const createdCol = cfg.createdColumn ?? "created_at";
    const sql = `SELECT ${bodyCol}, subject, ${createdCol} FROM ${table} WHERE ${toCol} = '${address}' ORDER BY ${createdCol} DESC LIMIT 5;`;

    const { execFileSync } = await import("node:child_process");
    const out = execFileSync(
      "npx",
      [
        "wrangler",
        "d1",
        "execute",
        cfg.database,
        cfg.remote === false ? "--local" : "--remote",
        "--command",
        sql,
        "--json",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const start = out.indexOf("[");
    const rows = start === -1 ? [] : (JSON.parse(out.slice(start))[0]?.results ?? []);
    if (rows.length === 0) throw new Error(`no mail found for ${address} in ${table}`);

    for (const row of rows as Array<Record<string, string>>) {
      const links = String(row[bodyCol] ?? "").match(/https?:\/\/[^\s<>"')]+/g) ?? [];
      const match = contains ? links.find((l) => l.includes(contains)) : links[0];
      if (match) {
        return jsonResult({
          link: match,
          subject: row.subject,
          sentAt: row[createdCol],
          allLinks: links.slice(0, 5),
        });
      }
    }
    throw new Error(
      `mail found for ${address} but no link${contains ? ` containing "${contains}"` : ""} in the ${rows.length} most recent message(s)`
    );
  }
);

// --- flows ------------------------------------------------------------------
// Flow files live in the repo at .argus/flows/<name>.json — git-reviewed,
// human-readable, the project's living test suite. The cloud replays them
// deterministically; this process reads/writes the files.

function flowsDir(): string {
  // Walk up from cwd to the directory holding .argus (or create one at cwd).
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, ".argus"))) return join(dir, ".argus", "flows");
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(process.cwd(), ".argus", "flows");
}

/**
 * Secrets/inputs: any string in a flow file may contain `${VAR}` placeholders
 * (login emails, passwords, app URLs). They resolve from the environment at
 * replay time — on this machine, before anything is sent to the cloud — so
 * secrets never live in the committed flow file. A missing variable is a
 * loud error naming what to provide, so the agent can ask the user for it.
 */
function resolveEnv(value: unknown, missing: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
      const v = process.env[name];
      if (v === undefined) {
        missing.add(name);
        return "";
      }
      return v;
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveEnv(v, missing));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, resolveEnv(v, missing)])
    );
  }
  return value;
}

/** Raw flow JSON from disk — placeholders intact (for listing and heal-rewrite). */
function loadFlowsRaw(names?: string[]): Array<Record<string, unknown>> {
  const dir = flowsDir();
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const flows: Array<Record<string, unknown>> = [];
  for (const f of files) {
    const name = basename(f, ".json");
    if (names && !names.includes(name)) continue;
    flows.push(JSON.parse(readFileSync(join(dir, f), "utf8")));
  }
  return flows;
}

/** Env-resolved, schema-validated flows — what actually gets replayed. */
function loadFlows(names?: string[]): Flow[] {
  return loadFlowsRaw(names).map((raw) => {
    const missing = new Set<string>();
    const resolved = resolveEnv(raw, missing);
    if (missing.size > 0) {
      throw new Error(
        `flow "${String(raw.name)}" needs values for: ${[...missing].join(", ")} — ask the user to provide them ` +
          `(export ${[...missing][0]}=... in the environment running argus, or set them in .mcp.json env), then retry`
      );
    }
    return FlowSchema.parse(resolved);
  });
}

function saveFlow(flow: Flow): string {
  const dir = flowsDir();
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${flow.name}.json`);
  writeFileSync(file, JSON.stringify(flow, null, 2) + "\n");
  return file;
}

registerTool(
  "argus_record",
  "Start or stop recording on a session. While recording, every successful argus_act is captured as a semantic-anchored flow step (testid → role+name → text — never volatile refs). stop returns the recorded steps; then call argus_flow_save with success predicates to persist the flow.",
  {
    sessionId: z.string(),
    action: z.enum(["start", "stop"]),
    name: z.string().optional(),
  },
  async ({ sessionId, action, name }) =>
    jsonResult(
      await api(
        "POST",
        `/v1/session/${sessionId}/record-${action}`,
        action === "start" ? { name } : {}
      )
    )
);

registerTool(
  "argus_flow_draft",
  "Return every successful action this session has performed since the lease (or the last reset) as a ready-to-save flow: `flow` holds argus_flow_save's arguments (name, startUrl, viewport, steps with semantic anchors, success). No argus_record needed. `success` only states what the final page vouches for (route, clean console); `suggested` lists the first-party writes the session observed — promote them into success or a step's expect. `ready:false` and `notes` say what to fix first (a step without a unique anchor). Password fills are `${VAR}` placeholders, listed in `placeholders`. reset:true answers the draft, then starts over from the current page.",
  {
    sessionId: z.string(),
    name: z
      .string()
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/)
      .optional()
      .describe("name for the flow (default: the session label)"),
    reset: z.boolean().optional(),
  },
  async ({ sessionId, ...rest }) =>
    jsonResult(await api("POST", `/v1/session/${sessionId}/flow-draft`, rest))
);

registerTool(
  "argus_flow_save",
  "Persist a flow to .argus/flows/<name>.json (git-reviewed, replayable forever). Provide the steps (usually from argus_record stop, optionally with per-step expect predicates added) and the success predicates — the golden end condition, ideally network/route consequences rather than DOM presence. Event-window predicates (network/console-clean/stream/signal) in a step's expect observe only events AFTER that step started (replay sets since automatically — never hand-set it); add cumulative:true to observe the whole run so far. Success predicates always observe the whole run. For a search/filter/list journey, make it DISCRIMINATE: a step `snapshot {name,item}` before the filter, a `precondition` rows{some,someNot} proving the value splits the rows, and success rows{every, fewerThan: <snapshot>} — never bake row data into the file.",
  {
    name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    startUrl: z.string().url(),
    viewport: ViewportNameSchema.optional(),
    steps: z
      .array(
        z.object({
          action: ActionSchema,
          anchor: AnchorSchema.optional(),
          expect: z
            .array(PredicateSchema)
            .optional()
            .describe("per-step expectations — event-window predicates are step-relative unless cumulative:true"),
          label: z.string().optional(),
        })
      )
      .min(1),
    success: z.array(PredicateSchema).min(1),
    dynamic: z.array(AnchorSchema).optional(),
    auth: z
      .string()
      .optional()
      .describe("run this flow signed in, using a saved auth profile"),
    saveAuthAs: z
      .string()
      .optional()
      .describe("this is a login flow: on success, save the session as this profile"),
    persists: z
      .union([z.literal("success"), z.array(PredicateSchema).min(1).max(20)])
      .optional()
      .describe(
        'what must still hold after one reload once success passed — "success" re-checks the success predicates that describe state (text/visible/state/storage/route). Catches a save the page only pretended to make.'
      ),
  },
  async (args) => {
    const flow = FlowSchema.parse({
      version: 1,
      name: args.name,
      startUrl: args.startUrl,
      viewport: args.viewport ?? "desktop",
      steps: args.steps.map((s) => ({ ...s, expect: s.expect ?? [] })),
      success: args.success,
      dynamic: args.dynamic ?? [],
      ...(args.auth ? { auth: args.auth } : {}),
      ...(args.saveAuthAs ? { saveAuthAs: args.saveAuthAs } : {}),
      ...(args.persists ? { persists: args.persists } : {}),
    });
    const file = saveFlow(flow);
    return jsonResult({ saved: file, steps: flow.steps.length });
  }
);

registerTool(
  "argus_flow_list",
  "List the flows saved in .argus/flows/.",
  {},
  async () =>
    jsonResult(
      loadFlowsRaw().map((f) => ({
        name: f.name,
        startUrl: f.startUrl,
        steps: Array.isArray(f.steps) ? f.steps.length : 0,
      }))
    )
);

registerTool(
  "argus_flow_replay",
  "Deterministically replay one saved flow in the cloud (no model). Returns ok / drift / error with a decision envelope: what changed, the nearest surviving anchor, and the next action.",
  { name: z.string() },
  async ({ name }) => {
    const flows = loadFlows([name]);
    if (flows.length === 0) throw new Error(`flow "${name}" not found in ${flowsDir()}`);
    return jsonResult(await api("POST", "/v1/flow/replay", { flow: flows[0] }));
  }
);

registerTool(
  "argus_flow_verify",
  "Replay EVERY saved flow (or a named subset) in parallel in the cloud — the regression check to run after any change. Returns one consolidated verdict; only failures carry detail. Pass baseUrl to run the same suite against another environment (a version-preview or staging URL) without editing any flow file. Login flows run first so authenticated flows never race a missing profile.",
  {
    names: z.array(z.string()).optional(),
    concurrency: z.number().int().min(1).max(8).optional(),
    baseUrl: z
      .string()
      .url()
      .optional()
      .describe("re-home the suite onto this origin (deploy gating)"),
    project: z.string().max(60).optional().describe("tag the run so the dashboard groups it per app"),
    confirmFailures: z
      .boolean()
      .optional()
      .describe("re-run each failure once; only repeated failures count (default true), disagreements report as flaky"),
  },
  async ({ names, concurrency, baseUrl, project, confirmFailures }) => {
    const flows = loadFlows(names);
    if (flows.length === 0) throw new Error(`no flows found in ${flowsDir()}`);
    return jsonResult(
      await api("POST", "/v1/flows/verify", { flows, concurrency, baseUrl, project, confirmFailures, actor: actor() })
    );
  }
);

registerTool(
  "argus_triage",
  "Triage memory for a host: list every finding Argus remembers (new/known/regression/fixed/dismissed), or record a human decision. Dismiss a finding that is not a bug (fingerprint + status:\"dismissed\" + reason) — it stops failing runs and is listed under `suppressed`; reopen with status:\"open\".",
  {
    host: z.string().describe("the app's host, or any URL on it"),
    fingerprint: z.string().optional().describe("a finding's fingerprint (from a smoke/audit report) — with status, records a decision"),
    status: z.enum(["open", "dismissed"]).optional(),
    reason: z.string().max(300).optional().describe("why it is dismissed — shown on every later run"),
  },
  async ({ host, fingerprint, status, reason }) =>
    jsonResult(
      fingerprint && status
        ? await api("POST", "/v1/findings/triage", { host, fingerprint, status, reason })
        : await api("GET", `/v1/findings/triage?host=${encodeURIComponent(host)}${status ? `&status=${status}` : ""}`)
    )
);

registerTool(
  "argus_flow_heal",
  "Propose (apply:false, default) or apply (apply:true) nearest-match anchor rebinds for a drifted flow. Proposals come from replaying against the live page; apply rewrites .argus/flows/<name>.json.",
  { name: z.string(), apply: z.boolean().optional() },
  async ({ name, apply }) => {
    const flows = loadFlows([name]);
    if (flows.length === 0) throw new Error(`flow "${name}" not found`);
    const result = (await api("POST", "/v1/flow/replay", { flow: flows[0], heal: true })) as {
      status: string;
      proposals?: Array<{ step: number; from: string; to: string; confidence: number }>;
    };
    if (apply && result.proposals?.length) {
      // Rewrite the RAW file (placeholders intact) — never persist resolved secrets.
      const raw = loadFlowsRaw([name])[0] as unknown as Flow;
      for (const p of result.proposals) {
        const step = raw.steps[p.step];
        if (step?.anchor?.testid === p.from) step.anchor.testid = p.to;
      }
      const file = saveFlow(raw);
      return jsonResult({ ...result, applied: true, file });
    }
    return jsonResult({ ...result, applied: false });
  }
);

registerTool(
  "argus_flow_import_reticle",
  "Import flows from a Reticle workspace (.reticle/flows/*.json) into .argus/flows/. Maps testid/role anchors and success conditions; signal-based predicates (which need Reticle's in-app SDK) are converted to console-clean guards with a warning.",
  { startUrl: z.string().url().describe("the app URL these flows run against") },
  async ({ startUrl }) => {
    let dir = process.cwd();
    let reticleDir: string | undefined;
    for (;;) {
      if (existsSync(join(dir, ".reticle", "flows"))) {
        reticleDir = join(dir, ".reticle", "flows");
        break;
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (!reticleDir) throw new Error("no .reticle/flows directory found walking up from cwd");

    const imported: string[] = [];
    const warnings: string[] = [];
    for (const f of readdirSync(reticleDir).filter((x) => x.endsWith(".json"))) {
      const raw = JSON.parse(readFileSync(join(reticleDir, f), "utf8"));
      const source = raw.flow ?? raw;
      const name = String(source.name ?? raw.name ?? basename(f, ".json")).replace(
        /[^a-zA-Z0-9_-]/g,
        "-"
      );
      const toAnchor = (anchor: Record<string, unknown> | undefined) => {
        if (!anchor) return undefined;
        if (typeof anchor.testid === "string") return { testid: anchor.testid };
        if (anchor.kind === "testid" && typeof anchor.value === "string") return { testid: anchor.value };
        if (typeof anchor.role === "string") {
          return { role: anchor.role, ...(typeof anchor.name === "string" ? { name: anchor.name } : {}) };
        }
        return undefined;
      };
      const toPredicates = (expect: Record<string, any> | undefined) => {
        const predicates: Array<Record<string, unknown>> = [];
        if (!expect) return predicates;
        if (expect.net) {
          predicates.push({
            kind: "network",
            urlIncludes: expect.net.urlContains ?? "",
            ...(expect.net.method ? { method: expect.net.method } : {}),
            ...(expect.net.status !== undefined ? { status: expect.net.status } : {}),
            minCount: expect.net.count ?? 1,
            ...(expect.net.count !== undefined ? { maxCount: expect.net.count } : {}),
            since: 0,
          });
        }
        if (expect.console?.absent !== false && expect.console) {
          predicates.push({ kind: "console-clean", since: 0 });
        } else if (expect.console) {
          warnings.push(`${name}: positive console expectation is not portable and was skipped`);
        }
        if (expect.element) {
          const anchor = toAnchor(expect.element);
          if (anchor) predicates.push({ kind: "visible", anchor });
        }
        if (expect.state?.path) {
          predicates.push({
            kind: "state",
            store: expect.state.store ?? "default",
            path: expect.state.path,
            ...(expect.state.equals !== undefined ? { equals: expect.state.equals } : { exists: true }),
          });
        }
        if (expect.signal) {
          warnings.push(
            `${name}: signal expect "${expect.signal}" → console-clean guard (Reticle and Argus SDK signals are not interchangeable)`
          );
          predicates.push({ kind: "console-clean", since: 0 });
        }
        return predicates;
      };
      const steps = (source.steps ?? []).flatMap((s: Record<string, any>) => {
        const anchor = toAnchor(s.anchor);
        if (!anchor) {
          warnings.push(`${name}: skipped a step with an unsupported ${String(s.anchor?.kind ?? "missing")} anchor`);
          return [];
        }
        const actionName = s.action ?? "click";
        const args = s.args ?? {};
        let action: Record<string, unknown> | undefined;
        if (actionName === "click" || actionName === "hover") action = { action: actionName };
        else if (actionName === "fill" || actionName === "type") {
          action = { action: "fill", value: String(args.value ?? args.text ?? "") };
        } else if (actionName === "select") action = { action: "select", value: String(args.value ?? "") };
        else if (actionName === "press") action = { action: "press", key: String(args.key ?? "Enter") };
        if (!action) {
          warnings.push(`${name}: skipped unsupported action "${String(actionName)}"`);
          return [];
        }
        return [{ action, anchor, expect: toPredicates(s.expect) }];
      });
      if (steps.length === 0) {
        warnings.push(`${name}: skipped — no anchored steps`);
        continue;
      }
      const success = toPredicates(source.success);
      if (success.length === 0) {
        warnings.push(`${name}: no portable success condition; added console-clean (add a network/route assertion)`);
        success.push({ kind: "console-clean", since: 0 });
      }
      const importedUrl = source.startPath
        ? new URL(String(source.startPath), startUrl).toString()
        : startUrl;
      const flow = FlowSchema.parse({
        version: 1,
        name,
        startUrl: importedUrl,
        viewport: "desktop",
        steps,
        success,
        dynamic: [],
      });
      imported.push(saveFlow(flow));
    }
    return jsonResult({ imported, warnings });
  }
);

registerTool(
  "argus_tools",
  "List every argus tool with its purpose and whether it actually returns a verdict (only argus_assert and the flow runners do — argus_act only moves the app). Call this once to see the whole surface cheaply instead of reading every tool description.",
  {},
  async () =>
    jsonResult({
      tools: TOOL_CATALOG,
      note: "Only tools with yieldsVerdict: true produce pass/fail evidence.",
    })
);

const transport = new StdioServerTransport();
await server.connect(transport);
