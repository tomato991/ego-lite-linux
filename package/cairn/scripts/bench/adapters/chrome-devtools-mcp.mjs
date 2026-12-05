import { readFileSync } from "node:fs";
import { round } from "../stats.mjs";
import {
  compactObservationText,
  createStdioMcpClient,
  emptyPageState,
  extractMcpText,
  extractPageStateInPage,
  findChromeExecutable,
  measureProcessTreeRssBytes,
  normalizeActionTargetRef,
  resolveCompetitorModulePath,
  summarizeLatencies,
} from "./shared.mjs";

const INTERACTIVE_OR_NAMED_LINE_RE = /^(\s*)uid=([^\s]+)\s+(.*)$/;

function readPkgVersion(pkgJsonPath) {
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
    return typeof parsed?.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function parseFirstPageId(listPagesText) {
  const m = String(listPagesText ?? "").match(/^(\d+):/m);
  return m ? Number(m[1]) : 1;
}

function parseNewPageId(newPageText) {
  const matches = [...String(newPageText ?? "").matchAll(/^(\d+):/gm)];
  if (matches.length === 0) {
    return null;
  }
  return Number(matches[matches.length - 1][1]);
}

function parseEvaluateScriptJson(rawText) {
  const text = String(rawText ?? "").trim();
  const fenced = text.match(/```json\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Transform chrome-devtools-mcp `take_snapshot` output (`uid=1_2 ...`) into
 * uniform `[e1] ...` refs while preserving tree indentation and visible text.
 */
export function normalizeChromeDevtoolsSnapshot(rawSnapshotText) {
  const refMap = {};
  let counter = 0;
  const outLines = [];
  for (const line of String(rawSnapshotText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (
      !trimmed ||
      trimmed === "## Latest page snapshot" ||
      trimmed.startsWith("```")
    ) {
      continue;
    }
    const match = line.match(INTERACTIVE_OR_NAMED_LINE_RE);
    if (match) {
      const [, indent, uid, rest] = match;
      counter += 1;
      const ref = `e${counter}`;
      refMap[ref] = uid;
      outLines.push(`${indent}[${ref}] ${rest}`);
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
 * Create a competitor adapter driving `chrome-devtools-mcp` over stdio MCP.
 */
export function createChromeDevtoolsMcpAdapter(options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 25000;
  const binPath =
    options.binPath ??
    resolveCompetitorModulePath(
      "chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js",
      env,
    );
  const pkgPath = resolveCompetitorModulePath(
    "chrome-devtools-mcp/package.json",
    env,
  );
  const chromePath = options.executablePath ?? findChromeExecutable(env);

  let client = null;
  let pageId = 1;
  let refMap = {};
  let resolvedVersion = options.version ?? readPkgVersion(pkgPath);

  const ensureOpen = () => {
    if (!client) {
      throw new Error("chrome-devtools-mcp adapter is not open");
    }
  };

  return {
    name: "chrome-devtools-mcp",
    get version() {
      return resolvedVersion;
    },

    async open() {
      if (client) return;
      const clientFactory = options.clientFactory ?? createStdioMcpClient;
      client = await clientFactory({
        command: process.execPath,
        args: [
          binPath,
          "--headless",
          "--isolated",
          "--executablePath",
          chromePath,
          "--viewport",
          "1280x720",
          "--chromeArg=--no-sandbox",
          "--chromeArg=--disable-dev-shm-usage",
        ],
        env,
        timeoutMs,
        closeToolName: null,
        clientInfo: { name: "cairn-bench-cdtmcp", version: "1.0.0" },
      });
      if (client.serverInfo?.version) {
        resolvedVersion = client.serverInfo.version;
      }
      const pagesRes = await client.callTool("list_pages", {});
      pageId = parseFirstPageId(extractMcpText(pagesRes));
    },

    async navigate(url) {
      ensureOpen();
      const t0 = performance.now();
      const navRes = await client.callTool("navigate_page", {
        pageId,
        type: "url",
        url,
        timeout: timeoutMs,
      });
      if (navRes?.isError) {
        throw new Error(extractMcpText(navRes) || "navigate_page failed");
      }
      let title = "";
      try {
        const evalRes = await client.callTool("evaluate_script", {
          pageId,
          function: "() => document.title || ''",
          waitForStableDom: false,
        });
        const parsed = parseEvaluateScriptJson(extractMcpText(evalRes));
        if (typeof parsed === "string") {
          title = parsed;
        }
      } catch {
        // Title lookup is best-effort.
      }
      if (!title) {
        const navText = extractMcpText(navRes);
        const titleMatch = navText.match(/^\d+:\s*(.+?)\s+\(/m);
        if (titleMatch) {
          title = titleMatch[1].trim();
        }
      }
      return {
        elapsedMs: round(performance.now() - t0, 3),
        title,
      };
    },

    async snapshot({ maxChars } = {}) {
      ensureOpen();
      const t0 = performance.now();
      const snapRes = await client.callTool("take_snapshot", { pageId });
      if (snapRes?.isError) {
        throw new Error(extractMcpText(snapRes) || "take_snapshot failed");
      }
      const { formatted, refMap: nextRefs } = normalizeChromeDevtoolsSnapshot(
        extractMcpText(snapRes),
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
      const uid = refMap[ref];
      if (!uid) {
        return {
          ok: false,
          error: `unknown_target:${ref || String(action.target ?? "")}`,
          elapsedMs: round(performance.now() - t0, 3),
        };
      }

      try {
        let res;
        if (kind === "click") {
          res = await client.callTool("click", { pageId, uid });
        } else if (kind === "type" || kind === "fill" || kind === "select") {
          res = await client.callTool("fill", {
            pageId,
            uid,
            value: String(action.value ?? ""),
          });
        } else {
          return {
            ok: false,
            error: `unsupported_action:${kind}`,
            elapsedMs: round(performance.now() - t0, 3),
          };
        }
        if (res?.isError) {
          return {
            ok: false,
            error: extractMcpText(res) || `${kind} failed`,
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
        const res = await client.callTool("evaluate_script", {
          pageId,
          function: extractPageStateInPage.toString(),
          waitForStableDom: false,
        });
        const parsed = parseEvaluateScriptJson(extractMcpText(res));
        if (parsed && typeof parsed === "object") {
          return { ...emptyPageState(), ...parsed };
        }
      } catch {
        // Fall through to empty state.
      }
      return emptyPageState();
    },

    async getMetrics() {
      const pid = client?.pid ?? null;
      const rssBytes = await measureProcessTreeRssBytes(pid);
      return { rssBytes, pid };
    },

    async openConcurrentTabs(n, urlBuilder) {
      ensureOpen();
      const count = Math.max(1, Math.floor(Number(n) || 1));
      const buildUrl =
        typeof urlBuilder === "function"
          ? urlBuilder
          : () => String(urlBuilder ?? "about:blank");

      const createdPageIds = [];
      const samples = [];
      let failedCount = 0;
      let failureReason = null;

      const results = await Promise.allSettled(
        Array.from({ length: count }, async (_, idx) => {
          const t0 = performance.now();
          const res = await client.callTool("new_page", {
            url: buildUrl(idx),
            isolatedContext: `cairn-conc-${Date.now()}-${idx}`,
            timeout: timeoutMs,
          });
          if (res?.isError) {
            throw new Error(extractMcpText(res) || "new_page failed");
          }
          const createdId = parseNewPageId(extractMcpText(res));
          if (createdId !== null && createdId !== pageId) {
            createdPageIds.push(createdId);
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

      const rssBytes = await measureProcessTreeRssBytes(client?.pid ?? null);
      const peakRssMb =
        rssBytes !== null ? round(rssBytes / (1024 * 1024), 2) : null;

      for (const id of createdPageIds) {
        await client.callTool("close_page", { pageId: id }).catch(() => {});
      }

      const { p50Ms, p95Ms } = summarizeLatencies(samples);
      return {
        successCount: samples.length,
        failedCount,
        p50Ms,
        p95Ms,
        peakRssMb,
        isolated: true,
        failureReason,
      };
    },

    async close() {
      if (client) {
        const toClose = client;
        client = null;
        refMap = {};
        await toClose.close();
      }
    },
  };
}
