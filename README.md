# 👁 Argus

**Cloud verification platform for your software.** Point it at any web app —
deployed or local — and it tests everything: functional flows, UI, UX, visual
regressions — in parallel, on Cloudflare's edge, with visual feedback that
loops straight back into your coding agent.

Inspired by [Reticle](https://github.com/reticlehq/reticle)'s verification
discipline (assert consequences, not appearances) and
[axstream](https://github.com/milind-soni/axstream)'s resolution-ladder +
verify-or-refuse ideas — rebuilt cloud-native, zero-install, with the AI brain
running on your **existing coding agent** — Claude Code, Codex, Cursor, VS Code,
or anything that speaks MCP (no API key anywhere).

> **Start here:** paste [`START.md`](START.md) to your coding agent. Argus is a **remote MCP service** —
> the agent connects to `https://<your-argus>/mcp` with your token and drives the app to a verdict.
> One link, one question. No clone, no install.

## What it does

| Check | How | Cost |
|---|---|---|
| **Smoke** | loads · console clean · network clean · responsive, at 3 viewports, screenshots | deterministic, no model |
| **Flows** | record once → deterministic cloud replay with semantic anchors (testid → role → text → css), drift detection, nearest-match self-heal, decision envelopes | deterministic, no model |
| **Audit** | axe-core WCAG A/AA · FCP/LCP/CLS · broken links · horizontal overflow · pixel-diff visual regression vs baselines | deterministic, no model |
| **Local tests** | `argus run` — tests as TypeScript on a Chromium on your machine; starts and stops your app; the same anchors and predicates as flows, plus console-error and overflow gates on every test. See [docs/local-runner.md](docs/local-runner.md) | deterministic, no model, no token |
| **Exploration** | your coding agent maps the app, drives journeys in parallel subagents, saves new flows, judges screenshots | your coding agent's own subscription |

Evidence is **tiered** (app signal > network/route consequence > DOM presence)
and every verdict names the weakest tier it rests on. A failing check returns a
**decision envelope** — whatChanged / suggestedFix / nextAction — machine-
actionable feedback your agent can fix from directly.

## Architecture

```
your coding agent (Claude Code, Codex, Cursor…) ──MCP──► argus-mcp ──HTTPS──► argus-cloud (CF Worker)
                                                              ├─ Browser Rendering (Chromium)
   argus CLI ────────────────────────────HTTPS───────────────►├─ BrowserSession DO (per lease)
   cloudflared quick tunnel ◄── local apps                    ├─ Coordinator DO (cap + fleet)
                                                              ├─ R2 (shots, baselines, reports)
   Dashboard (same worker, /) ◄───────── run history ─────────┘
```

- Deterministic work (replay, diff, audits) runs 100% in the Worker — cron/CI-able.
- AI work (exploration, visual judgment, fixes) runs in your coding agent on its subscription.
- One `Coordinator` caps concurrent browsers; each lease is an isolated context.

## Quick start

```bash
# one-time, in the argus repo
pnpm install && pnpm check
cd packages/cloud
wrangler secret put ARGUS_TOKEN            # required; the API fails closed without it
wrangler deploy

# in any project you want tested — one command from absolute nothing
argus verify https://your-app.example.com  # credentials inline on first run, suite
                                           # generated when missing, verdict out
argus                                      # or guided: wire + detect + verify, interactively
argus verify 3000                          # bare port = tunnel localhost:3000 and verify it
argus verify                               # no target = auto-detect the local dev server
argus init                                 # wire harnesses only (agents, MCP)
argus ci https://your-app.example.com      # write .github/workflows/argus.yml for PRs
argus test https://your-app.example.com    # deployed app, smoke only
argus audit https://your-app.example.com   # a11y + perf + links + visual
```

Open the dashboard at your worker URL, paste the token, and watch runs land —
findings, screenshots, and baseline/current/diff triptychs, each with a
**copy fix prompt** button for your agent.

## GitHub platform

Install the Argus GitHub App once and select the repositories it may test. A
signed webhook starts `Argus Verification` automatically for pull requests,
using either a stable `targetUrl` or the HTTPS `environment_url` from a
successful preview deployment:

```jsonc
// .argus/platform.json
{
  "deployment": { "environments": ["Preview"] },
  "checks": ["smoke", "audit", "flows"],
  "viewports": ["mobile", "desktop"],
  "flowConcurrency": 3
}
```

The Check Run contains the verdict and highest-priority findings, links to a
24-hour signed evidence page with screenshots, and exposes a **Rerun** action.
Provider retries for the same commit and preview URL are deduplicated before a
browser starts. No GitHub or Argus bearer token is committed to the repository
or placed in an evidence URL. See [the GitHub App setup](docs/github-app.md).

### Install in 30 seconds (agentic)

Argus is self-hosted, so "install" means deploy an Argus API once, then let your
agent wire each project. Paste this into your coding agent — Claude Code, Codex,
Cursor, Copilot, Gemini CLI, Windsurf, or any MCP agent:

```text
Read https://raw.githubusercontent.com/everyai-com/argus/main/START.md and do exactly what it says.
```

That brief has the agent wire itself in, run one command (`argus onboard <api> <token> --url <app>`
or `--local <port>`), and loop `verify → fix → verify` until the verdict is green. It only ever asks
you for the API URL and token.

Claude Code — the plugin installs the Argus skills in one step:

```text
/plugin marketplace add everyai-com/argus
/plugin install argus@everyai-com
```

Anywhere the skills CLI reaches (Cursor, Codex, Copilot, Gemini CLI, Windsurf):

```bash
npx skills add everyai-com/argus
```

The MCP server itself is registered per project by `argus init` (below). Argus is
not published to npm yet, so there is no `npx` one-liner for the server — that is
the one piece of Reticle's install story Argus does not have.

### Install in your harness

**Remote (recommended).** The Worker serves the same tool surface at
`https://<your-argus>/mcp` (streamable HTTP). Point any MCP client at that URL
with your bearer token and there is nothing to install; flows are stored
server-side per tenant. See [`START.md`](START.md) and [`server.json`](server.json).

**Create the token in the dashboard.** Open `<your-argus>/`, use the **Account**
tab to sign up (better-auth, email + password), then click **Create MCP token** —
it shows the token once and gives you the ready-to-paste `mcpServers` JSON. That
needs one Worker secret: `wrangler secret put BETTER_AUTH_SECRET`.

**Local stdio (fallback).** Argus also ships a stdio MCP server for harnesses
that prefer a local process or want flows committed to the repo. The harness only
changes *where* you register it — `argus init <api-url> <token>` wires it into
Claude Code and every project harness it detects; add `--harness all` to write
them all, or `--write-global` to also update the global Codex config.

**Claude Code** — `.mcp.json` (written by `argus init`):

```json
{ "mcpServers": { "argus": { "command": "node", "args": ["<repo>/packages/mcp/dist/index.js"] } } }
```

**Cursor** — `.cursor/mcp.json` (same `mcpServers` shape):

```json
{ "mcpServers": { "argus": { "command": "node", "args": ["<repo>/packages/mcp/dist/index.js"] } } }
```

**VS Code / Copilot** — `.vscode/mcp.json` (`servers`, with an explicit `type`):

```json
{ "servers": { "argus": { "type": "stdio", "command": "node", "args": ["<repo>/packages/mcp/dist/index.js"] } } }
```

**Codex CLI** — `~/.codex/config.toml`:

```toml
[mcp_servers.argus]
command = "node"
args = ["<repo>/packages/mcp/dist/index.js"]
```

**Gemini CLI** — `.gemini/settings.json`, so it reads the same `AGENTS.md` as
everyone else instead of a second `GEMINI.md`:

```json
{ "context": { "fileName": "AGENTS.md" } }
```

Tools:
`argus_lease/release/sessions`, `argus_query`, `argus_act`, `argus_act_batch`,
`argus_observe`, `argus_assert`, `argus_screenshot`, `argus_smoke`,
`argus_audit`, `argus_record`, `argus_flow_draft`, `argus_flow_save/list/replay/verify/heal`,
`argus_flow_import_reticle`, `argus_runs`, `argus_findings`.

**Every action answers with its step and a screen diff.** An `argus_act` /
`argus_act_batch` result keeps `ok` / `effects` / `resolution` and adds:

- `step` — the saved-flow step that repeats the action: the action without its
  volatile ref, beside the semantic anchor Argus resolved the target to (a ref
  is walked down the ladder testid → role+name → text → css and only an anchor
  that resolves to exactly that element is used). `stepNote` says when a step
  cannot replay as it stands.
- `diff` — what changed on screen since the previous observation: `added`,
  `removed`, `changed` (one line per element, e.g.
  `p[testid=task-count]: text "2 task(s)" → "3 task(s)"`), plus `url` / `title`
  when they changed. At most 12 lines per list (6 per step in a batch), 80
  characters of text per element; the rest is counted in `omitted`, and a page
  over 400 meaningful elements is marked `partial`.

`argus_flow_draft` returns everything the session has done since the lease as
`argus_flow_save` arguments — no `argus_record` bracket needed — with the
first-party writes it observed listed as `suggested` success predicates.

The value of a password field is never returned: observations and diffs show
`[redacted]`, and a fill into one becomes a `${VAR}` placeholder step.

The server also returns this lifecycle as `instructions` on initialize, so any
client that surfaces it needs no instruction file at all. Harnesses that read
`AGENTS.md` (Codex, Cursor, Copilot, Zed, Amp, opencode, Windsurf, Aider — see
[agents.md](https://agents.md)) pick up the standing verification steps
`argus init` writes; Gemini CLI joins them through the setting above. The full
matrix is in [docs/harness-support.md](docs/harness-support.md).

Reticle v1 flows can be imported through the MCP tool, including canonical
testid/role anchors and network, console, element, and state expectations. See
[the compatibility matrix](docs/reticle-compatibility.md) for the deliberate
boundary between Argus cloud execution and Reticle's framework-specific packages.

Say `/argus-explore <url>` in Claude Code — or run the `argus-explore` protocol
from [skills/argus-explore/SKILL.md](skills/argus-explore/SKILL.md) in any other harness — to
have the agent map the app, generate flows, and audit everything in parallel.

For launch QA, `/argus-personas <url>` ([skills/argus-personas/SKILL.md](skills/argus-personas/SKILL.md))
sends five first-time users through the app at once — impatient, skeptic, a phone
on slow 3G (`network: "slow3g"` on the lease), a literal non-native reader, and a
breaker who double-clicks (`clickCount: 2`), hits back mid-flow and goes
`offline` — then ranks every friction moment by how many of them hit it, pins each
as a red flow, and re-runs all five after the fix.

## Flows are your test suite

`.argus/flows/*.json` is committed, human-readable, PR-reviewable:

```jsonc
{
  "version": 1,
  "name": "add-task",
  "startUrl": "https://…",
  "steps": [
    { "action": { "action": "fill", "value": "Buy milk" }, "anchor": { "testid": "new-task" } },
    { "action": { "action": "click" }, "anchor": { "testid": "add-task" },
      "expect": [{ "kind": "network", "urlIncludes": "/api/tasks", "method": "POST",
                   "status": 201, "minCount": 1, "maxCount": 1, "since": 0 }] }
  ],
  "success": [
    { "kind": "text", "anchor": { "testid": "task-count" }, "includes": "3 tasks" },
    { "kind": "console-clean", "since": 0 }
  ]
}
```

That `expect` is what catches the **silent 500**: the UI optimistically renders
the task either way, a DOM assertion stays green, and the network predicate
fails the flow. Verified against `apps/demo` (`?bug=silent500` et al).

Predicates also cover browser `storage` (localStorage/sessionStorage) and compose
with `allOf` / `anyOf`, so one check can require several consequences at once —
e.g. the POST succeeded **and** the route changed **and** no console error slipped
in.

**Test inputs & logins:** any string in a flow may use `${VAR}` placeholders
(e.g. `"value": "${TEST_USER_EMAIL}"`). They resolve from the environment on
your machine at replay time — never sent in files, never committed. A missing
variable fails loudly naming what to provide, so the agent asks you for it.

## Testing behind the login wall

Most of an app is authenticated, so flows support saved sessions:

```jsonc
// auth-login.json — signs in for real, then mints the profile
{ "saveAuthAs": "default", "success": [ /* password field gone, console clean */ ] }

// authed-area.json — starts already signed in
{ "auth": "default", "startUrl": "https://…/portal" }
```

`saveAuthAs` persists cookies/localStorage to R2 (token-gated, never in the
repo) only when the login flow **succeeds**; `auth` loads it. `argus_flow_verify`
runs profile-minting flows as a first wave, so a suite self-recovers from an
expired session in one pass. A missing profile is a loud error with a fix, not
a silent anonymous run.

## The `cf-saas` preset

For the house stack (CF Workers + Hono + React + Vite + better-auth):

```bash
argus preset cf-saas https://your-app.workers.dev
```

It probes the app **in a real browser** — an SPA returns HTTP 200 for every
path, so status codes would invent flows for routes that don't exist. It
harvests the links the app advertises, fingerprints the not-found page, and
generates only confirmed routes: `landing-loads`, `signin-page`, `auth-login`,
`signup-page`, `authed-area`, `protected-redirect`, `unknown-route`,
`api-health`. Anything unconfirmed is skipped and reported rather than guessed.

Seed a verified test user first (see `scripts/seed-test-user.mjs` in a wired
project: create via the app's own sign-up endpoint, then flip `email_verified`
in D1), then export `ARGUS_TEST_EMAIL` / `ARGUS_TEST_PASSWORD`.

`argus_flow_verify` replays the whole suite in parallel cloud browsers —
measured ~2× faster than sequential at 3 flows, scaling with the session cap.

## Monorepo

```
packages/shared     zod wire contract — every schema crossing a boundary
packages/core       anchor ladder, ambiguity refusal, predicates, audit signals — one copy for cloud and local
packages/cloud      CF Worker: API, DOs, replay engine, audits, dashboard hosting
packages/runner     local code-first test runner (`argus run`) on playwright-core
packages/cli        argus init/run/test/audit/tunnel/sessions/config
packages/mcp        MCP server (any MCP client)
packages/dashboard  React dashboard (builds into cloud/public)
apps/demo           dogfood app with injectable bug switchboard (?bug=…)
```

## Limits & notes

- Browser Rendering: paid Workers plan; ~30 concurrent sessions, 10-min
  keep-alive per session (leases auto-expire ≤9 min; DOs warm-reconnect).
- Vite dev/preview servers must allow the tunnel host:
  `server.allowedHosts: [".trycloudflare.com"]`.
- Session ring buffers are in-memory per DO; an evicted DO reconnects but
  events from before eviction are gone (report `coverage: partial`).
- Visual baselines key on the exact URL (override with `baselineKey`).

## Deploy gate

Verify a build *before* it takes traffic:

```bash
argus gate --upload          # wrangler versions upload → verify preview → promote if green
argus gate --url <any-url>   # or gate an existing staging/preview URL
```

One suite, any environment: `baseUrl` re-homes every flow onto the target
origin, so nothing is edited per environment. Auth profiles are **host-scoped**,
so a preview mints its own session rather than reusing (or clobbering)
production's. Exit code is non-zero on failure, so CI can gate on it.

> better-auth apps reject logins from untrusted origins, so authenticated flows
> only gate on a preview if the app trusts its own version-preview origin.
> grandstage does this by deriving `https://*-<host>` from `APP_URL`.

## Tier-1 evidence: the optional SDK

```ts
// vite.config.ts
import { argus } from "@argus/sdk/vite";
plugins: [react(), argus()]   // dev/preview builds only; production ships nothing

// in your app
import { signal, registerStore } from "@argus/sdk";
registerStore("tasks", () => store.getState().tasks);
signal("task:added", { id });
```

Then assert on truth the DOM can't fake:

```jsonc
{ "kind": "signal", "name": "task:added", "minCount": 1, "maxCount": 1 }
{ "kind": "state", "store": "tasks", "path": "2", "equals": "Buy milk" }
```

Measured on the demo's `?bug=silent500` (UI renders the task, the POST 500s):

| Evidence | Verdict |
|---|---|
| DOM — is it on screen? | ✅ pass — **would ship the bug** |
| State — is it in the store? | ✅ pass — optimistic update, **also fooled** |
| **Signal — did the app declare success?** | ❌ **fail — the only tier that caught it** |

The SDK also ships duck-typed **state adapters** — `registerObservableStore`
(zustand / Redux), `registerSvelteStore`, `registerPiniaStore`, and
`registerQueryClient` (TanStack Query, exposing the whole cache) — plus a
**React commit stream**: a render storm is recorded as a `react:storm` signal, so
`{ "kind": "signal", "name": "react:storm", "maxCount": 0 }` fails the flow when
the UI melts down.

## Fleet view

Runs are tagged with the project directory name, and the dashboard's **Fleet**
tab shows the latest verdict per app, so several wired projects are one glance.

## Email, magic links & verification

Signup-verification, password-reset and magic-link sign-in need the mail the app
sent. Apps on this stack queue outgoing mail into their own D1 table, so that
table is the honest source — no inbox, no DNS, no third-party service:

```jsonc
// .argus/config.json
"email": { "source": "d1", "database": "grandstage", "table": "delivery" }
```

```
argus_email_link({ address, contains: "verify-email" }) → the link to drive
```

Verified end to end on grandstage: sign up → `email_verified = 0` → read the
emailed link → visit it in a cloud browser → `email_verified = 1`.

---

## License

Apache-2.0 — see [LICENSE](./LICENSE).

---

## Part of the everyai-com agent stack

Open-source infrastructure for local-first, governed AI agents:

- [distillory](https://github.com/everyai-com/distillory) — local-first memory engine that reasons at ingestion
- [agentprofile](https://github.com/everyai-com/agentprofile) — one agent identity — skills, credentials, memory — across every tool
- [agent-ready](https://github.com/everyai-com/agent-ready) — turn any app into an MCP server + API + CLI, safe by default
- [primer](https://github.com/everyai-com/primer) — live business context injected into any agent
- [plainsync](https://github.com/everyai-com/plainsync) — local-first Markdown workspace for humans + agents
- [mintly-alternative](https://github.com/everyai-com/mintly-alternative) — self-hostable documentation layer for humans + AI agents
- [talltrack](https://github.com/everyai-com/talltrack) — sales calls in, publishable content out

Built by [Phanindra Reddy](https://github.com/everyai-com) · [magicteams.ai](https://magicteams.ai)
