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
  measureProcessTreeRssBytes,
  normalizeActionTargetRef,
  resolveCompetitorModulePath,
  summarizeLatencies,
} from "./shared.mjs";

function readPkgVersion(pkgJsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

/**
 * Rewrite `browser-use` `DOMState.llm_representation()` numeric indices
 * (`[1]<button...>`) into uniform `[e1]<button...>` tokens and build `refMap`.
 */
export function normalizeBrowserUseSnapshot(llmReprText, selectorMap = {}) {
  const refMap = {};
  const lines = String(llmReprText ?? "").split(/\r?\n/);
  const outLines = [];
  for (const line of lines) {
    const match = line.match(/^(\s*)\[(\d+)\](.*)$/);
    if (match) {
      const [, indent, rawIdx, rest] = match;
      const ref = `e${rawIdx}`;
      if (selectorMap[rawIdx] !== undefined) {
        refMap[ref] = selectorMap[rawIdx];
      }
      outLines.push(`${indent}[${ref}]${rest}`);
    } else {
      outLines.push(line);
    }
  }
  return {
    formatted: outLines.join("\n"),
    refMap,
  };
}

/**
 * Create a competitor adapter driving `browser-use` (`BrowserSession` +
 * `BrowserProfile` + `DOMState`) directly without calling any internal LLM.
 */
export function createBrowserUseAdapter(options = {}) {
  const env = options.env ?? process.env;
  const browserModPath =
    options.browserModulePath ??
    resolveCompetitorModulePath("browser-use/dist/browser/index.js", env);
  const domViewsPath =
    options.domViewsPath ??
    resolveCompetitorModulePath("browser-use/dist/dom/views.js", env);
  const pkgPath = resolveCompetitorModulePath("browser-use/package.json", env);
  const chromePath = options.executablePath ?? findChromeExecutable(env);
  const resolvedVersion = options.version ?? readPkgVersion(pkgPath);

  let session = null;
  let DOMStateCtor = null;
  let refMap = {};
  let cacheDir = null;

  const ensureOpen = () => {
    if (!session || !DOMStateCtor) {
      throw new Error("browser-use adapter is not open");
    }
  };

  return {
    name: "browser-use",
    version: resolvedVersion,

    async open() {
      if (session) return;
      cacheDir = await mkdtemp(join(tmpdir(), "cairn-bu-cache-"));
      const browserMod = await import(pathToFileURL(browserModPath).href);
      const domViewsMod = await import(pathToFileURL(domViewsPath).href);
      DOMStateCtor = domViewsMod.DOMState;
      const profile = new browserMod.BrowserProfile({
        executable_path: chromePath,
        headless: true,
        chromium_sandbox: false,
        args: [
          "--no-sandbox",
          "--disable-dev-shm-usage",
          `--disk-cache-dir=${cacheDir}`,
        ],
        keep_alive: false,
        enable_default_extensions: false,
        window_size: { width: 1280, height: 720 },
      });
      session = new browserMod.BrowserSession({ browser_profile: profile });
      await session.start();
    },

    async navigate(url) {
      ensureOpen();
      const t0 = performance.now();
      await session.navigate_to(url);
      const page = await session.get_current_page();
      const title = page ? await page.title().catch(() => "") : "";
      return {
        elapsedMs: round(performance.now() - t0, 3),
        title: String(title ?? ""),
      };
    },

    async snapshot({ maxChars } = {}) {
      ensureOpen();
      const t0 = performance.now();
      const state = await session.get_browser_state_with_recovery({
        include_screenshot: false,
      });
      const domState = new DOMStateCtor(state.element_tree, state.selector_map);
      const rawRepr = domState.llm_representation();
      const { formatted, refMap: nextRefs } = normalizeBrowserUseSnapshot(
        rawRepr,
        state.selector_map ?? {},
      );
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
      const node = refMap[ref];
      if (!node) {
        return {
          ok: false,
          error: `unknown_target:${ref || String(action.target ?? "")}`,
          elapsedMs: round(performance.now() - t0, 3),
        };
      }

      try {
        if (kind === "click") {
          await session._click_element_node(node);
        } else if (kind === "type" || kind === "fill") {
          await session._input_text_element_node(
            node,
            String(action.value ?? ""),
          );
        } else if (kind === "select") {
          await session.select_dropdown_option(
            node,
            String(action.value ?? ""),
          );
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
        const page = await session.get_current_page();
        if (page) {
          const state = await page.evaluate(extractPageStateInPage);
          if (state && typeof state === "object") {
            return { ...emptyPageState(), ...state };
          }
        }
      } catch {
        // Fall through to empty state.
      }
      return emptyPageState();
    },

    async getMetrics() {
      const directPid = session?.browser_pid ?? null;
      if (directPid) {
        const rssBytes = await measureProcessTreeRssBytes(directPid);
        return { rssBytes, pid: directPid };
      }
      return findProcessByCmdlineToken(cacheDir);
    },

    async openConcurrentTabs(n, urlBuilder) {
      ensureOpen();
      const count = Math.max(1, Math.floor(Number(n) || 1));
      const buildUrl =
        typeof urlBuilder === "function"
          ? urlBuilder
          : () => String(urlBuilder ?? "about:blank");

      const canIsolate = typeof session.browser?.newContext === "function";
      const toCleanup = [];
      const samples = [];
      let failedCount = 0;
      let failureReason = null;

      const results = await Promise.allSettled(
        Array.from({ length: count }, async (_, idx) => {
          const t0 = performance.now();
          if (canIsolate) {
            const ctx = await session.browser.newContext({
              viewport: { width: 1280, height: 720 },
            });
            toCleanup.push(ctx);
            const pg = await ctx.newPage();
            await pg.goto(buildUrl(idx), { waitUntil: "load", timeout: 15000 });
          } else {
            const pg = await session.browser_context.newPage();
            toCleanup.push(pg);
            await pg.goto(buildUrl(idx), { waitUntil: "load", timeout: 15000 });
          }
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
      const rssBytes = metrics.rssBytes;
      const peakRssMb =
        rssBytes !== null ? round(rssBytes / (1024 * 1024), 2) : null;

      for (const handle of toCleanup) {
        await handle.close().catch(() => {});
      }

      const { p50Ms, p95Ms } = summarizeLatencies(samples);
      return {
        successCount: samples.length,
        failedCount,
        p50Ms,
        p95Ms,
        peakRssMb,
        isolated: canIsolate,
        failureReason: canIsolate
          ? failureReason
          : (failureReason ?? "persistent_context_shared_tabs"),
      };
    },

    async close() {
      refMap = {};
      if (session) {
        const s = session;
        session = null;
        await s.close().catch(() => {});
      }
      if (cacheDir) {
        const dir = cacheDir;
        cacheDir = null;
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
