import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { FlowReplayResultSchema, FlowVerdictSchema, JUDGE_UNAVAILABLE } from "@argus/shared";
import type { Flow } from "@argus/shared";
import { ambiguityDecision, withTriage } from "./flows";
import { rehomeFlow } from "./flow-utils";

const flow: Flow = {
  version: 1,
  name: "checkout",
  startUrl: "https://production.example.com/cart?coupon=save#total",
  viewport: "desktop",
  steps: [{ action: { action: "wait", ms: 50 }, expect: [] }],
  success: [{ kind: "console-clean", since: 0, cumulative: false, includeThirdParty: false }],
  dynamic: [],
};

describe("flow environment overrides", () => {
  it("changes only the origin", () => {
    const moved = rehomeFlow(flow, "https://preview.example.workers.dev/base");
    expect(moved.startUrl).toBe("https://preview.example.workers.dev/cart?coupon=save#total");
    expect(moved.name).toBe(flow.name);
  });

  it("does not mutate the original flow", () => {
    rehomeFlow(flow, "https://preview.example.com");
    expect(flow.startUrl).toBe("https://production.example.com/cart?coupon=save#total");
  });

  it("drops the flow's port when the base has none (localhost → tunnel)", () => {
    const local: Flow = {
      ...flow,
      name: "add-task",
      startUrl: "http://localhost:5199/?bug=none",
    };
    const moved = rehomeFlow(local, "https://abc-def.trycloudflare.com");
    expect(moved.startUrl).toBe("https://abc-def.trycloudflare.com/?bug=none");
  });

  it("takes the base port when the base has one", () => {
    const moved = rehomeFlow(flow, "http://staging.example.com:8080/base");
    expect(moved.startUrl).toBe("http://staging.example.com:8080/cart?coupon=save#total");
  });

  it("leaves the flow untouched when the base is not a URL", () => {
    expect(rehomeFlow(flow, "not a url").startUrl).toBe(flow.startUrl);
  });
});

describe("ambiguous anchors", () => {
  it("names the candidates instead of guessing", () => {
    const d = ambiguityDecision(2, "Add", "text", 3, ['button "Add"', 'a "Add"']);
    expect(d.verdict).toBe("ambiguous_anchor");
    expect(FlowVerdictSchema.safeParse(d.verdict).success).toBe(true);
    expect(d.whatChanged).toContain('step 2: anchor "Add" (via text) matched 3 elements');
    expect(d.whatChanged).toContain('button "Add"');
    expect(d.suggestedFix).toContain("data-testid");
    expect(d.nextAction).toContain("re-run");
  });

  it("stays legible when candidates cannot be described", () => {
    const d = ambiguityDecision(0, ".btn", "css", 12, []);
    expect(d.whatChanged).toBe('step 0: anchor ".btn" (via css) matched 12 elements');
  });
});

describe("vision judge removed (no Workers AI)", () => {
  const failed = () => ({
    flow: "checkout",
    status: "error" as const,
    stepsRun: 1,
    durationMs: 10,
    screenshotKey: "tenants/t/runs/r/final.png",
    decision: {
      verdict: "success_condition_failed" as const,
      whatChanged: "success predicate failed",
      nextAction: "fix it",
    },
  });

  it("marks a failure that would have been triaged as judge-unavailable, verdict untouched", () => {
    const out = withTriage(failed(), {});
    expect(out.triage).toBeUndefined();
    expect(out.judge).toEqual(JUDGE_UNAVAILABLE);
    expect(out.status).toBe("error");
    expect(FlowReplayResultSchema.parse(out).judge?.status).toBe("unavailable");
  });

  it("stays silent when the caller opted out or nothing failed", () => {
    expect(withTriage(failed(), { judge: false }).judge).toBeUndefined();
    expect(withTriage({ flow: "checkout", status: "ok", stepsRun: 1, durationMs: 10 }, {}).judge).toBeUndefined();
  });

  it("still parses a stored result that carries old triage", () => {
    const old = {
      ...failed(),
      triage: { bugClass: "dead_button", severity: "major", needsHuman: false, confidence: 0.7, model: "clef-flash" },
    };
    expect(FlowReplayResultSchema.parse(old).triage?.bugClass).toBe("dead_button");
  });

  it("keeps the ai binding out of every wrangler config", () => {
    for (const rel of ["../wrangler.jsonc", "../../../apps/demo/wrangler.jsonc"]) {
      const text = readFileSync(new URL(rel, import.meta.url).pathname, "utf8");
      expect(text).not.toMatch(/"ai"\s*:/);
    }
  });
});
