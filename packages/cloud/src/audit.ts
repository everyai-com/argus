/**
 * Audit engine — the full UX/visual pass. Deterministic, no model.
 *
 * Per viewport×scheme: load with perf collectors installed, run the smoke
 * checks, inject axe-core (cached in R2) for a11y, read Web-Vitals-style
 * metrics, screenshot and pixel-diff against the stored baseline. Same-origin
 * links are checked from the Worker (parallel, cheap). Everything lands as
 * findings with decision envelopes; the report persists to R2.
 */
import { contextOptionsFor } from "./flow-utils";
import { acquirePooledBrowser, releasePooledBrowser } from "./pool";
import type { Browser } from "@cloudflare/playwright";
import { detectorFindings, probeLayout } from "./detectors";
import { designFindings, judgeDesign, probeDesign } from "./design";
import {
  blockNoise,
  freezeScript,
  HOLLOW_MASK_SHARE,
  maskedShare,
  STABILITY_CSS,
  waitForStableFrame,
} from "./stability";
import { applyTriage } from "./triage";
// @ts-expect-error — upng-js ships no types; pure-JS PNG codec that runs in workerd
import UPNG from "upng-js";
import pixelmatch from "pixelmatch";
import {
  VIEWPORTS,
  type AuditReport,
  type AuditRequest,
  type Finding,
  type PerfMetrics,
  type ViewportName,
  type VisualDiff,
} from "@argus/shared";
import { hostOf, loadAuthProfile } from "./auth-store";
import { writeRunMeta } from "./runs";
import {
  adjudicateVisualDiff,
  gradeFindings,
  GRADE_APPLY_CONFIDENCE,
  NOISE_SUPPRESS_CONFIDENCE,
} from "./judge";
import { readHorizontalOverflow } from "@argus/core";
import type { Env } from "./env";

const AXE_SOURCE_URL = "https://cdn.jsdelivr.net/npm/axe-core@4.10.2/axe.min.js";
const AXE_R2_KEY = "vendor/axe-core-4.10.2.min.js";

async function getAxeSource(env: Env): Promise<string | undefined> {
  const cached = await env.ARTIFACTS.get(AXE_R2_KEY);
  if (cached) return await cached.text();
  try {
    const res = await fetch(AXE_SOURCE_URL);
    if (!res.ok) return undefined;
    const src = await res.text();
    await env.ARTIFACTS.put(AXE_R2_KEY, src, {
      httpMetadata: { contentType: "text/javascript" },
    });
    return src;
  } catch {
    return undefined;
  }
}

/** Installed at document start so LCP/CLS observers don't miss early entries. */
const PERF_INIT_SCRIPT = `
(() => {
  const perf = { lcp: 0, cls: 0 };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) perf.lcp = Math.max(perf.lcp, e.startTime);
    }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) { if (!e.hadRecentInput) perf.cls += e.value; }
    }).observe({ type: "layout-shift", buffered: true });
  } catch {}
  window.__argusPerf = perf;
})();`;

function severityForImpact(impact: string | undefined): Finding["severity"] {
  switch (impact) {
    case "critical":
      return "critical";
    case "serious":
      return "major";
    case "moderate":
      return "minor";
    default:
      return "info";
  }
}

export async function runAudit(env: Env, req: AuditRequest, tenantId?: string): Promise<AuditReport> {
  const owner = tenantId ?? "_admin";
  const runId = crypto.randomUUID().slice(0, 8);
  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  const findings: Finding[] = [];
  const screenshots: AuditReport["screenshots"] = [];
  const perf: PerfMetrics[] = [];
  const visual: VisualDiff[] = [];
  const overflowViewports: ViewportName[] = [];
  let loaded = false;
  let consoleErrors = 0;
  let failedRequests = 0;
  let a11yViolations = 0;
  let findingSeq = 0;
  const fid = () => `f-${runId}-${++findingSeq}`;
  // Vision-judge work collected during the loop, executed after the browser
  // is released so judging never holds a browser lease.
  const pendingVisual: Array<{
    entry: VisualDiff;
    finding: Finding;
    currentPng: ArrayBufferLike;
    baselinePng: ArrayBufferLike;
    diffRatio: number;
  }> = [];
  const gradable: Finding[] = [];

  const baseKey =
    req.baselineKey ??
    (await (async () => {
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(req.url));
      return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
    })());

  const axeSource = req.checks.includes("a11y") ? await getAxeSource(env) : undefined;
  const seenA11yIds = new Set<string>();
  const layoutDone = new Set<ViewportName>();
  const designDone = new Set<ViewportName>();
  // One instant for every capture in this run, so all viewports agree.
  const clockAt = req.freezeClock ? Date.parse(req.freezeClock) : Date.now();
  let pageLinks: string[] = [];
  let linkResults: Array<{ link: string; status: number }> | undefined;

  // Behind-the-login-wall auditing: same host-scoped profile the flows use.
  let storageState: unknown;
  if (req.authProfile) {
    const profile = await loadAuthProfile(env, owner, req.authProfile, hostOf(req.url));
    if (!profile) {
      throw new Error(
        `auth profile "${req.authProfile}" not found for ${hostOf(req.url)} — run the login flow first`
      );
    }
    storageState = profile.state;
  }

  const pooled = await acquirePooledBrowser(env, owner, "audit");
  const browser = pooled.browser;
  try {
    for (const viewport of req.viewports) {
      for (const colorScheme of req.colorSchemes) {
        const context = await browser.newContext({
          ...contextOptionsFor(viewport, browser.version()),
          colorScheme,
          ...(storageState ? { storageState: storageState as never } : {}),
        });
        await context.addInitScript(PERF_INIT_SCRIPT);
        const page = await context.newPage();

        const pageErrors: string[] = [];
        const pageFails: string[] = [];
        let requests = 0;
        page.on("request", () => requests++);
        page.on("console", (m) => {
          if (m.type() === "error") pageErrors.push(m.text().slice(0, 300));
        });
        page.on("pageerror", (e) => pageErrors.push(`Uncaught: ${String(e).slice(0, 300)}`));
        page.on("response", (r) => {
          if (r.status() >= 400)
            pageFails.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 200)}`);
        });
        page.on("requestfailed", (r) => pageFails.push(`FAILED ${r.method()} ${r.url().slice(0, 200)}`));

        const navStart = Date.now();
        try {
          await page.goto(req.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
          loaded = true;
        } catch (err) {
          findings.push({
            id: fid(),
            severity: "critical",
            category: "load",
            summary: `Page failed to load at ${viewport}/${colorScheme}`,
            detail: String(err).slice(0, 300),
            evidence: { viewport },
            decision: {
              whatChanged: "the app did not reach domcontentloaded within 30s",
              nextAction: "check that the URL is reachable — this blocks all other checks",
            },
          });
          await context.close();
          continue;
        }
        const loadMs = Date.now() - navStart;

        // ---- perf ---------------------------------------------------------
        if (req.checks.includes("perf")) {
          const metrics = await page
            .evaluate(() => {
              const paint = (performance as any).getEntriesByType("paint") as any[];
              const fcp = paint.find((p) => p.name === "first-contentful-paint")?.startTime;
              const p = (window as any).__argusPerf ?? {};
              return { fcp, lcp: p.lcp, cls: p.cls };
            })
            .catch(() => ({ fcp: undefined, lcp: undefined, cls: undefined }));
          const m: PerfMetrics = {
            viewport,
            fcpMs: metrics.fcp ? Math.round(metrics.fcp) : undefined,
            lcpMs: metrics.lcp ? Math.round(metrics.lcp) : undefined,
            cls: metrics.cls !== undefined ? Math.round(metrics.cls * 1000) / 1000 : undefined,
            loadMs,
            requests,
          };
          perf.push(m);
          if (m.lcpMs !== undefined && m.lcpMs > 2500) {
            findings.push({
              id: fid(),
              severity: m.lcpMs > 4000 ? "major" : "minor",
              category: "perf",
              summary: `Slow LCP at ${viewport}: ${(m.lcpMs / 1000).toFixed(1)}s (target ≤2.5s)`,
              evidence: { viewport },
              decision: {
                whatChanged: "largest contentful paint exceeds the good threshold",
                nextAction: "check the largest above-the-fold element: defer non-critical JS, preload the hero image/font",
              },
            });
          }
          if (m.cls !== undefined && m.cls > 0.1) {
            findings.push({
              id: fid(),
              severity: m.cls > 0.25 ? "major" : "minor",
              category: "perf",
              summary: `Layout shift at ${viewport}: CLS ${m.cls} (target ≤0.1)`,
              evidence: { viewport },
              decision: {
                whatChanged: "content moves after first paint",
                nextAction: "reserve space for images/ads/dynamic content with explicit dimensions",
              },
            });
          }
        }

        // ---- a11y (once per viewport, light scheme) -----------------------
        if (axeSource && colorScheme === "light") {
          try {
            await page.addScriptTag({ content: axeSource });
            const violations = (await page.evaluate(async () => {
              const axe = (window as any).axe;
              const res = await axe.run(document, {
                resultTypes: ["violations"],
                runOnly: { type: "tag", values: ["wcag2a", "wcag2aa"] },
              });
              return res.violations.map((v: any) => ({
                id: v.id,
                impact: v.impact,
                help: v.help,
                nodes: v.nodes.length,
                sample: v.nodes[0]?.target?.join(" ") ?? "",
              }));
            })) as Array<{ id: string; impact?: string; help: string; nodes: number; sample: string }>;
            for (const v of violations) {
              a11yViolations += v.nodes;
              const dedupeKey = `${v.id}`;
              if (seenA11yIds.has(dedupeKey)) continue;
              seenA11yIds.add(dedupeKey);
              findings.push({
                id: fid(),
                severity: severityForImpact(v.impact),
                category: "a11y",
                summary: `a11y: ${v.help} (${v.nodes} element(s))`,
                detail: `rule ${v.id} · first: ${v.sample}`,
                evidence: { viewport },
                decision: {
                  whatChanged: `axe-core rule "${v.id}" fails on ${v.nodes} element(s)`,
                  nextAction: `fix per https://dequeuniversity.com/rules/axe/4.10/${v.id}`,
                },
              });
            }
          } catch {
            /* CSP may block injection — a11y is best-effort */
          }
        }

        // ---- responsive overflow -----------------------------------------
        const overflow = await readHorizontalOverflow(page)
          .then((r) => r.overflow)
          .catch(() => false);
        if (overflow && !overflowViewports.includes(viewport)) {
          overflowViewports.push(viewport);
          findings.push({
            id: fid(),
            severity: "major",
            category: "responsive",
            summary: `Horizontal overflow at ${viewport} (${VIEWPORTS[viewport].width}px)`,
            evidence: { viewport },
            decision: {
              whatChanged: "page content is wider than the viewport",
              nextAction: `find the element exceeding ${VIEWPORTS[viewport].width}px (fixed-width container, unwrapped table, or long unbroken string)`,
            },
          });
        }

        // ---- layout & content detectors (once per viewport) ---------------
        if (req.checks.includes("layout") && !layoutDone.has(viewport)) {
          layoutDone.add(viewport);
          const hits = await probeLayout(page, { tapTargets: viewport === "mobile" });
          findings.push(...detectorFindings(hits, viewport, fid));
        }

        // ---- design craft (advisory: minor/info only, once per viewport) ---
        if (req.checks.includes("design") && !designDone.has(viewport)) {
          designDone.add(viewport);
          const sample = await probeDesign(page);
          if (sample) findings.push(...designFindings(judgeDesign(sample), viewport, fid));
          // "Couldn't look" must never read as "looked and found nothing".
          else
            findings.push({
              id: fid(),
              severity: "info",
              category: "design",
              rule: "design/unmeasured",
              summary: `Design checks could not read the page at ${viewport}`,
              evidence: { viewport },
              decision: {
                whatChanged: "the in-page design read failed (navigation mid-read, or a CSP/sandbox blocked it)",
                nextAction: "re-run the audit; if it repeats, the design rules were not checked on this screen",
              },
            });
        }

        // ---- screenshot (evidence) + visual diff (stable capture) ---------
        const png = await page.screenshot({ fullPage: false, type: "png" });
        const currentKey = `tenants/${owner}/runs/${runId}/audit-${viewport}-${colorScheme}.png`;
        await env.ARTIFACTS.put(currentKey, png, { httpMetadata: { contentType: "image/png" } });
        screenshots.push({ viewport, colorScheme, key: currentKey, url: `/v1/artifact/${currentKey}` });

        if (req.checks.includes("visual")) {
          // Compared frames come from a pinned capture, never the live load:
          // frozen clock, seeded randomness, no motion, no third-party noise,
          // two identical frames. v2 baselines are stable-capture baselines.
          const stable = await captureStable(browser, req, viewport, colorScheme, storageState, clockAt);
          const blKey = `tenants/${owner}/baselines/v2/${baseKey}/${viewport}-${colorScheme}.png`;
          const capture = {
            maskedPct: stable.maskedPct || undefined,
            blockedRequests: stable.blocked || undefined,
            stableAfterFrames: stable.frames || undefined,
          };
          if (stable.maskedPct > HOLLOW_MASK_SHARE) {
            findings.push({
              id: fid(),
              severity: "minor",
              category: "visual",
              rule: "visual/hollow",
              summary: `Hollow visual test at ${viewport}/${colorScheme}: ${(stable.maskedPct * 100).toFixed(0)}% of the screen is masked`,
              evidence: { viewport },
              decision: {
                whatChanged: "most of the screen is excluded from the visual compare, so a pass here proves little",
                nextAction: "narrow the masks to the genuinely volatile elements (avatars, timestamps, counters)",
              },
            });
          }
          const stablePng = stable.png;
          const baseline = stablePng ? await env.ARTIFACTS.get(blKey) : null;
          if (!stablePng) {
            visual.push({ viewport, colorScheme, status: "unstable", currentKey, baselineKey: blKey, ...capture });
            findings.push({
              id: fid(),
              severity: "info",
              category: "visual",
              rule: "visual/unstable",
              summary: `Visual compare skipped at ${viewport}/${colorScheme}: the screen never settled`,
              detail: stable.error,
              evidence: { viewport },
              decision: {
                whatChanged: "no two consecutive frames were identical within 8s (an animation, video or live data keeps repainting) — not compared, not a regression",
                nextAction: "mask the element that keeps changing (audit masks), or stop it under prefers-reduced-motion",
              },
            });
          } else if (!baseline) {
            await env.ARTIFACTS.put(blKey, stablePng, { httpMetadata: { contentType: "image/png" } });
            visual.push({ viewport, colorScheme, status: "baseline-created", currentKey, baselineKey: blKey, ...capture });
          } else {
            const currentBuf = stablePng.buffer.slice(stablePng.byteOffset, stablePng.byteOffset + stablePng.byteLength);
            const curImg = UPNG.decode(currentBuf);
            const baseBuf = await baseline.arrayBuffer();
            const baseImg = UPNG.decode(baseBuf);
            if (curImg.width !== baseImg.width || curImg.height !== baseImg.height) {
              visual.push({ viewport, colorScheme, status: "size-mismatch", currentKey, baselineKey: blKey });
            } else {
              const curData = new Uint8Array(UPNG.toRGBA8(curImg)[0] as ArrayBuffer);
              const baseData = new Uint8Array(UPNG.toRGBA8(baseImg)[0] as ArrayBuffer);
              const diffData = new Uint8Array(curImg.width * curImg.height * 4);
              const changed = pixelmatch(baseData, curData, diffData, curImg.width, curImg.height, {
                threshold: 0.12,
              });
              const ratio = changed / (curImg.width * curImg.height);
              if (ratio > 0.001) {
                const diffKey = `tenants/${owner}/runs/${runId}/diff-${viewport}-${colorScheme}.png`;
                const diffPng = UPNG.encode([diffData.buffer as ArrayBuffer], curImg.width, curImg.height, 0);
                await env.ARTIFACTS.put(diffKey, diffPng, {
                  httpMetadata: { contentType: "image/png" },
                });
                const entry: VisualDiff = {
                  viewport,
                  colorScheme,
                  status: "diff",
                  diffRatio: Math.round(ratio * 10000) / 10000,
                  currentKey,
                  baselineKey: blKey,
                  diffKey,
                  ...capture,
                };
                visual.push(entry);
                const finding: Finding = {
                  id: fid(),
                  severity: ratio > 0.05 ? "major" : "minor",
                  category: "visual",
                  rule: "visual/diff",
                  summary: `Visual change at ${viewport}/${colorScheme}: ${(ratio * 100).toFixed(1)}% of pixels differ from baseline${
                    stable.maskedPct ? ` (${(stable.maskedPct * 100).toFixed(0)}% masked)` : ""
                  }`,
                  evidence: { screenshotKey: currentKey, viewport },
                  decision: {
                    whatChanged: "the rendered page no longer matches the approved baseline",
                    nextAction: "inspect the diff image — approve with updateBaseline:true if intended, otherwise fix the regression",
                  },
                };
                findings.push(finding);
                if (req.judge !== false) {
                  pendingVisual.push({
                    entry,
                    finding,
                    currentPng: currentBuf,
                    baselinePng: baseBuf,
                    diffRatio: ratio,
                  });
                }
              } else {
                visual.push({ viewport, colorScheme, status: "match", diffRatio: 0, currentKey, baselineKey: blKey, ...capture });
              }
            }
            if (req.updateBaseline) {
              await env.ARTIFACTS.put(blKey, stablePng, { httpMetadata: { contentType: "image/png" } });
            }
          }
        }

        // ---- console / network findings ----------------------------------
        consoleErrors += pageErrors.length;
        failedRequests += pageFails.length;
        for (const text of pageErrors.slice(0, 5)) {
          const finding: Finding = {
            id: fid(),
            severity: "major",
            category: "console-error",
            summary: `Console error at ${viewport}: ${text.slice(0, 120)}`,
            detail: text,
            evidence: { viewport },
            decision: {
              whatChanged: "the page logged an error during load",
              nextAction: "reproduce and fix — silent errors mask real breakage",
            },
          };
          findings.push(finding);
          if (req.judge !== false) gradable.push(finding);
        }
        for (const text of pageFails.slice(0, 5)) {
          const finding: Finding = {
            id: fid(),
            severity: "major",
            category: "network-failure",
            summary: `Failed request at ${viewport}: ${text.slice(0, 140)}`,
            detail: text,
            evidence: { viewport },
            decision: {
              whatChanged: "a request returned ≥400 or failed during load",
              nextAction: "check the endpoint — usually a broken API route or missing asset",
            },
          };
          findings.push(finding);
          if (req.judge !== false) gradable.push(finding);
        }

        // ---- links (collect + check once, FROM THE PAGE) -----------------
        // Runs AFTER console/network findings are finalized so Argus's own
        // probe traffic never pollutes them. Checked in-page rather than from
        // the Worker: same-origin fetches reflect what a real user reaches,
        // and Worker→Worker fetches to same-account workers.dev are blocked
        // by Cloudflare (false 404s).
        if (req.checks.includes("links") && linkResults === undefined) {
          pageLinks = await page
            .evaluate(() =>
              (Array.from(document.querySelectorAll("a[href]")) as any[])
                .map((a) => String(a.href))
                .filter((h) => h.startsWith("http"))
            )
            .catch(() => []);
          const origin = new URL(req.url).origin;
          const targets = [...new Set(pageLinks)]
            .map((l) => l.split("#")[0]!) // #fragments resolve to the same document
            .filter((l) => l.startsWith(origin))
            .slice(0, 25);
          if (targets.length > 0) {
            linkResults = await page
              .evaluate(async (urls: string[]) => {
                return await Promise.all(
                  urls.map(async (link: string) => {
                    try {
                      let res = await fetch(link, { method: "HEAD" });
                      if (res.status === 405 || res.status === 501) res = await fetch(link);
                      return { link, status: res.status };
                    } catch {
                      return { link, status: 0 };
                    }
                  })
                );
              }, targets)
              .catch(() => []);
          } else {
            linkResults = [];
          }
        }

        // The audit is already measured; a context the browser lost on teardown
        // must not throw it away (nightly live E2E, 2026-10-13: "audit_failed:
        // browserContext.close: Target page, context or browser has been closed").
        await context.close().catch(() => {});
      }
    }
  } finally {
    await releasePooledBrowser(env, pooled);
  }

  // ---- vision judge (browser already released; every call in parallel) ---
  // Adjudication refines heuristic severities only — pixel diffs, console
  // errors and failed requests are all still recorded above. When the judge
  // abstains (no AI binding, timeout, low confidence) the deterministic
  // result stands untouched.
  if (req.judge !== false && (pendingVisual.length > 0 || gradable.length > 0)) {
    await Promise.all([
      ...pendingVisual.map((p) => adjudicateOne(env, req.url, p)),
      gradeBatch(env, gradable),
    ]);
  }

  // ---- broken-link findings ----------------------------------------------
  let linksChecked = 0;
  let brokenLinks = 0;
  if (linkResults && linkResults.length > 0) {
    linksChecked = linkResults.length;
    for (const r of linkResults) {
      if (r.status >= 400 || r.status === 0) {
        brokenLinks++;
        findings.push({
          id: fid(),
          severity: "major",
          category: "link",
          summary: `Broken link: ${r.link.slice(0, 120)} → ${r.status || "unreachable"}`,
          decision: {
            whatChanged: `an in-page link returns ${r.status || "no response"}`,
            nextAction: "fix the href or the route it points to",
          },
        });
      }
    }
  }

  // ---- triage memory: identity, dismissals, regressions ------------------
  const ran = new Set(["console", "network", "load", "responsive"]);
  if (axeSource) ran.add("a11y");
  for (const c of ["perf", "visual", "layout", "design"] as const) if (req.checks.includes(c)) ran.add(c);
  if (req.checks.includes("layout")) {
    ran.add("content");
    ran.add("state");
  }
  if (req.checks.includes("links")) ran.add("link");
  const triaged = loaded
    ? await applyTriage(env, owner, findings, { pageUrl: req.url, ranFamilies: ran, viewports: req.viewports })
    : { findings, suppressed: [], newFindings: 0, regressions: 0 };

  const hasBlockers = triaged.findings.some((f) => f.severity === "critical" || f.severity === "major");
  const report: AuditReport = {
    runId,
    url: req.url,
    status: !loaded ? "error" : hasBlockers ? "fail" : "pass",
    startedAt,
    durationMs: Date.now() - t0,
    smoke: {
      loaded,
      consoleErrors,
      failedRequests,
      responsiveOverflow: overflowViewports,
    },
    perf,
    visual,
    a11yViolations,
    linksChecked,
    brokenLinks,
    screenshots,
    findings: triaged.findings,
    newFindings: triaged.newFindings,
    regressions: triaged.regressions,
    suppressed: triaged.suppressed,
  };

  await env.ARTIFACTS.put(`tenants/${owner}/runs/${runId}/audit-report.json`, JSON.stringify(report, null, 2), {
    httpMetadata: { contentType: "application/json" },
  });
  await writeRunMeta(env, {
    runId,
    kind: "audit",
    project: req.project,
    tenantId,
    url: req.url,
    status: report.status,
    at: startedAt,
    durationMs: report.durationMs,
    findings: triaged.findings.length,
  });

  return report;
}

/**
 * The frame a visual diff compares: its own context with the clock frozen,
 * randomness seeded, motion off, third-party noise blocked and masks painted,
 * captured only once two consecutive frames are byte-identical.
 */
async function captureStable(
  browser: Browser,
  req: AuditRequest,
  viewport: ViewportName,
  colorScheme: "light" | "dark",
  storageState: unknown,
  clockAt: number
): Promise<{ png?: Uint8Array; frames: number; blocked: number; maskedPct: number; error?: string }> {
  const context = await browser.newContext({
    ...contextOptionsFor(viewport, browser.version()),
    colorScheme,
    reducedMotion: "reduce",
    ...(storageState ? { storageState: storageState as never } : {}),
  });
  try {
    await context.addInitScript(freezeScript(clockAt));
    const noise = await blockNoise(context);
    const page = await context.newPage();
    await page.goto(req.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    await page.addStyleTag({ content: STABILITY_CSS }).catch(() => {});
    const masks = req.masks ?? [];
    const maskedPct = await maskedShare(page, masks);
    const frame = await waitForStableFrame(page, { mask: masks });
    return {
      png: frame?.png,
      frames: frame?.frames ?? 0,
      blocked: noise.count(),
      maskedPct: Math.round(maskedPct * 1000) / 1000,
    };
  } catch (err) {
    return { frames: 0, blocked: 0, maskedPct: 0, error: String(err).slice(0, 300) };
  } finally {
    await context.close().catch(() => {});
  }
}

interface PendingAdjudication {
  entry: VisualDiff;
  finding: Finding;
  currentPng: ArrayBufferLike;
  baselinePng: ArrayBufferLike;
  diffRatio: number;
}

async function adjudicateOne(env: Env, url: string, p: PendingAdjudication): Promise<void> {
  let judgment;
  try {
    judgment = await adjudicateVisualDiff(env, {
      baselinePng: p.baselinePng,
      currentPng: p.currentPng,
      diffRatio: p.diffRatio,
      viewport: p.entry.viewport,
      url,
    });
  } catch {
    return;
  }
  if (!judgment) return;
  p.entry.judgment = judgment;
  const pct = Math.round(judgment.confidence * 100);
  const orig = p.finding.severity;

  if (judgment.verdict === "rendering_noise" && judgment.confidence >= NOISE_SUPPRESS_CONFIDENCE) {
    p.finding.severity = "info";
    p.finding.judged = {
      severity: "info",
      confidence: judgment.confidence,
      model: judgment.model,
      note: `was ${orig} — vision judge calls this rendering noise (${pct}%)`,
    };
    p.finding.decision = {
      whatChanged: "pixels differ from baseline, but only rendering noise a user would not notice",
      nextAction: "no action needed — approve the baseline at will, or leave it",
    };
  } else if (
    judgment.verdict === "content_change" &&
    judgment.confidence >= GRADE_APPLY_CONFIDENCE &&
    (orig === "critical" || orig === "major")
  ) {
    p.finding.severity = "minor";
    p.finding.judged = {
      severity: "minor",
      confidence: judgment.confidence,
      model: judgment.model,
      note: `was ${orig} — same layout, legitimately different content (${pct}%)`,
    };
  } else if (
    judgment.verdict === "real_regression" &&
    judgment.confidence >= GRADE_APPLY_CONFIDENCE &&
    judgment.severity !== "none" &&
    judgment.severity !== orig
  ) {
    p.finding.severity = judgment.severity;
    p.finding.judged = {
      severity: judgment.severity,
      confidence: judgment.confidence,
      model: judgment.model,
      note: `was ${orig} — vision-judged ${judgment.severity} (${pct}%)`,
    };
  }
  // Inconclusive or under-confident: deterministic severity stands, and the
  // judgment stays on the visual entry for transparency.
}

async function gradeBatch(env: Env, findings: Finding[]): Promise<void> {
  if (findings.length === 0) return;
  let out;
  try {
    out = await gradeFindings(
      env,
      findings.map((f) => ({ id: f.id, category: f.category, summary: f.summary, detail: f.detail }))
    );
  } catch {
    return;
  }
  if (!out) return;
  for (const f of findings) {
    const g = out.grades[f.id];
    if (!g || g.confidence < GRADE_APPLY_CONFIDENCE || g.severity === f.severity) continue;
    const orig = f.severity;
    f.severity = g.severity;
    f.judged = {
      severity: g.severity,
      confidence: g.confidence,
      model: out.model,
      note: `was ${orig}`,
    };
  }
}
