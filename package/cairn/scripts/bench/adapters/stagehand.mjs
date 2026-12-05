import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { round } from "../stats.mjs";
import {
  compactObservationText,
  emptyPageState,
  extractPageStateInPage,
  findChromeExecutable,
  findProcessByCmdlineToken,
  normalizeActionTargetRef,
  resolveCompetitorModulePath,
  summarizeLatencies,
} from "./shared.mjs";

const STAGEHAND_LINE_RE = /^(\s*)\[([^\]]+)\]\s*(.*)$/;

function readPkgVersion(pkgJsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/**
 * Normalize Stagehand's `page.snapshot()` `{ formattedTree, xpathMap }` into
 * uniform `[e1]`, `[e2]`, ... interactive targets without calling any LLM.
 */
export function normalizeStagehandSnapshot(snapshotResult) {
  const formattedTree = String(snapshotResult?.formattedTree ?? "");
  const xpathMap = snapshotResult?.xpathMap ?? {};
  const refMap = {};
  let counter = 0;
  const outLines = [];

  for (const line of formattedTree.split(/\r?\n/)) {
    const match = line.match(STAGEHAND_LINE_RE);
    if (!match) {
      if (line.trim()) outLines.push(line);
      continue;
    }
    const [, indent, rawId, rest] = match;
    const xpath = xpathMap[rawId];
    const isPlainText =
      /^StaticText\s*:/i.test(rest) ||
      /^RootWebArea\b/i.test(rest) ||
      /^scrollable,\s*html\b/i.test(rest);
    if (xpath && !isPlainText) {
      counter += 1;
      const ref = `e${counter}`;
      refMap[ref] = xpath;
      outLines.push(`${indent}[${ref}] ${rest}`);
    } else {
      outLines.push(`${indent}${rest}`);
    }
  }

  return {
    formatted: outLines.join("\n"),
    refMap,
  };
}

/**
 * Create a competitor adapter driving `@browserbasehq/stagehand` directly
 * against local Chrome via CDP (`localBrowser` + `Stagehand.create`), with
 * Stagehand's internal cloud LLM planner disabled.
 */
export function createStagehandAdapter(options = {}) {
  const env = options.env ?? process.env;
  const modulePath =
    options.modulePath ??
    resolveCompetitorModulePath("@browserbasehq/stagehand/dist/index.mjs", env);
  const pkgPath = resolveCompetitorModulePath(
    "@browserbasehq/stagehand/package.json",
    env,
  );
  const chromePath = options.executablePath ?? findChromeExecutable(env);
  const resolvedVersion = options.version ?? readPkgVersion(pkgPath);

  let browser = null;
  let stagehand = null;
  let page = null;
  let userDataDir = null;
  let refMap = {};

  const ensureOpen = () => {
    if (!stagehand || !page) {
      throw new Error("stagehand adapter is not open");
    }
  };

  return {
    name: "stagehand",
    version: resolvedVersion,

    async open() {
      if (stagehand && page) return;
      userDataDir = await mkdtemp(join(tmpdir(), "cairn-stagehand-"));
      const mod = await import(pathToFileURL(modulePath).href);
      browser = await mod.localBrowser.launch({
        executablePath: chromePath,
        headless: true,
        chromiumSandbox: false,
        userDataDir,
        viewport: { width: 1280, height: 720 },
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      stagehand = await mod.Stagehand.create({
        browser,
        logging: { level: "error" },
      });
      page =
        (await stagehand.browser.context.activePage()) ||
        (await stagehand.browser.context.newPage());
    },

    async navigate(url) {
      ensureOpen();
      const t0 = performance.now();
      await page.goto(url);
      const title = await page.title().catch(() => "");
      return {
        elapsedMs: round(performance.now() - t0, 3),
        title: String(title ?? ""),
      };
    },

    async snapshot({ maxChars } = {}) {
      ensureOpen();
      const t0 = performance.now();
      const rawSnap = await page.snapshot();
      const { formatted, refMap: nextRefs } =
        normalizeStagehandSnapshot(rawSnap);
      refMap = nextRefs;
      const compacted = compactObservationText(formatted, maxChars);
      return {
        ...compacted,
        elapsedMs: round(performance.now() - t0, 3),
        refMap: { ...refMap },
      };
    },

    async act(action = {}) {
      ensureOpen();
      const t0 = performance.now();
      const kind = String(action.type ?? "").toLowerCase();
      if (kind === "done") {
        return { ok: true, error: null, elapsedMs: 0 };
      }
      if (kind === "navigate") {
        try {
          await this.navigate(action.url);
          return {
            ok: true,
            error: null,
            elapsedMs: round(performance.now() - t0, 3),
          };
        } catch (err) {
          return {
            ok: false,
            error: String(err?.message ?? err),
            elapsedMs: round(performance.now() - t0, 3),
          };
        }
      }

      const ref = normalizeActionTargetRef(action.target);
      const xpath = refMap[ref];
      if (!xpath) {
        return {
          ok: false,
          error: `unknown_target:${ref || String(action.target ?? "")}`,
          elapsedMs: round(performance.now() - t0, 3),
        };
      }

      try {
        const locator = page.locator(xpath);
        if (kind === "click") {
          await locator.click();
        } else if (kind === "type" || kind === "fill") {
          await locator.fill(String(action.value ?? ""));
        } else if (kind === "select") {
          const val = String(action.value ?? "");
          try {
            await locator.selectOption(val);
          } catch {
            // Fall back to label-matching inside the <select> if value differs from text.
            const matchedValue = await page.evaluate(
              ({ xp, wanted }) => {
                const res = document.evaluate(
                  xp,
                  document,
                  null,
                  XPathResult.FIRST_ORDERED_NODE_TYPE,
                  null,
                );
                const sel = res.singleNodeValue;
                if (!sel || !sel.options) return null;
                for (const opt of sel.options) {
                  if (
                    opt.value === wanted ||
                    opt.textContent?.trim() === wanted
                  ) {
                    return opt.value;
                  }
                }
                return null;
              },
              { xp: xpath, wanted: val },
            );
            if (matchedValue === null) {
              throw new Error(`select option not found: ${val}`);
            }
            await locator.selectOption(matchedValue);
          }
        } else {
          return {
            ok: false,
            error: `unsupported_action:${kind}`,
            elapsedMs: round(performance.now() - t0, 3),
          };
        }
        return {
          ok: true,
          error: null,
          elapsedMs: round(performance.now() - t0, 3),
        };
      } catch (err) {
        return {
          ok: false,
          error: String(err?.message ?? err),
          elapsedMs: round(performance.now() - t0, 3),
        };
      }
    },

    async extractState() {
      ensureOpen();
      try {
        const state = await page.evaluate(extractPageStateInPage);
        if (state && typeof state === "object") {
          return { ...emptyPageState(), ...state };
        }
      } catch {
        // Fall through to empty state.
      }
      return emptyPageState();
    },

    async getMetrics() {
      return findProcessByCmdlineToken(userDataDir);
    },

    async openConcurrentTabs(n, urlBuilder) {
      ensureOpen();
      const count = Math.max(1, Math.floor(Number(n) || 1));
      const buildUrl =
        typeof urlBuilder === "function"
          ? urlBuilder
          : () => String(urlBuilder ?? "about:blank");

      const createdPages = [];
      const samples = [];
      let failedCount = 0;
      let failureReason = null;

      const results = await Promise.allSettled(
        Array.from({ length: count }, async (_, idx) => {
          const t0 = performance.now();
          const tab = await stagehand.browser.context.newPage(buildUrl(idx));
          createdPages.push(tab);
          await tab.waitForLoadState("load", 10000).catch(() => {});
          return performance.now() - t0;
        }),
      );

      for (const r of results) {
        if (r.status === "fulfilled") {
          samples.push(r.value);
        } else {
          failedCount += 1;
          failureReason =
            failureReason ?? String(r.reason?.message ?? r.reason);
        }
      }

      const metrics = await this.getMetrics();
      const peakRssMb =
        metrics.rssBytes !== null
          ? round(metrics.rssBytes / (1024 * 1024), 2)
          : null;

      for (const tab of createdPages) {
        await tab.close().catch(() => {});
      }

      const { p50Ms, p95Ms } = summarizeLatencies(samples);
      return {
        successCount: samples.length,
        failedCount,
        p50Ms,
        p95Ms,
        peakRssMb,
        isolated: false,
        failureReason:
          failureReason ?? "single_context_stagehand_browser_context",
      };
    },

    async close() {
      refMap = {};
      if (stagehand) {
        const s = stagehand;
        stagehand = null;
        await s.close().catch(() => {});
      }
      if (browser) {
        const b = browser;
        browser = null;
        page = null;
        await b.close().catch(() => {});
      }
      if (userDataDir) {
        const dir = userDataDir;
        userDataDir = null;
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
