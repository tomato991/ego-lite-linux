import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { findChrome } from "../../../dist/src/linux/launcher.js";
import { percentileNearestRank, round } from "../stats.mjs";

export const DEFAULT_OBSERVATION_MAX_CHARS = 9000;
export const DEFAULT_LLM_ENDPOINT =
  "http://127.0.0.1:11435/v1/chat/completions";
export const DEFAULT_LLM_MODEL =
  "/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf";

/**
 * Resolve the local npm installation directory for benchmark competitors.
 */
export function resolveCompetitorPackageDir(env = process.env) {
  const override = env?.CAIRN_BENCH_COMPETITORS_DIR?.trim();
  if (override) {
    return override;
  }
  return join(homedir(), ".local", "share", "cairn-bench-competitors");
}

/**
 * Resolve a module path inside the local competitor `node_modules` directory.
 */
export function resolveCompetitorModulePath(relPath, env = process.env) {
  return join(resolveCompetitorPackageDir(env), "node_modules", relPath);
}

/**
 * Estimate token count conservatively from a character count (~4 chars/token).
 */
export function estimateTokensFromChars(chars) {
  const value = Number(chars);
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.ceil(value / 4);
}

/**
 * Compact an observation string so it fits safely within local LLM context limits.
 */
export function compactObservationText(
  text,
  maxChars = DEFAULT_OBSERVATION_MAX_CHARS,
) {
  const source = String(text ?? "");
  const rawChars = source.length;
  const limit = Math.max(
    64,
    Math.floor(Number(maxChars) || DEFAULT_OBSERVATION_MAX_CHARS),
  );
  if (rawChars <= limit) {
    return {
      text: source,
      rawChars,
      truncated: false,
    };
  }
  const suffix = "\n...[truncated]";
  const budget = Math.max(0, limit - suffix.length);
  let clipped = source.slice(0, budget);
  const lastNewline = clipped.lastIndexOf("\n");
  if (lastNewline > Math.floor(budget * 0.6)) {
    clipped = clipped.slice(0, lastNewline);
  }
  return {
    text: `${clipped}${suffix}`,
    rawChars,
    truncated: true,
  };
}

/**
 * Normalize an action target ref such as `[e1]`, `ref=e1`, or `e1` -> `e1`.
 */
export function normalizeActionTargetRef(target) {
  const raw = String(target ?? "").trim();
  if (!raw) {
    return "";
  }
  const bracketed = raw.match(/^\[([^\]]+)\]$/);
  const inner = bracketed ? bracketed[1].trim() : raw;
  return inner.replace(/^ref=/, "").trim();
}

/**
 * Extract concatenated text blocks from an MCP `tools/call` response.
 */
export function extractMcpText(toolResult) {
  const parts = Array.isArray(toolResult?.content) ? toolResult.content : [];
  return parts
    .filter((p) => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

/**
 * Spawn and drive a stdio JSON-RPC MCP server cleanly.
 */
export async function createStdioMcpClient({
  command,
  args = [],
  cwd,
  env = process.env,
  timeoutMs = 25000,
  closeToolName = "browser_close",
  clientInfo = { name: "cairn-bench-adapter", version: "1.0.0" },
} = {}) {
  if (!command) {
    throw new Error("createStdioMcpClient requires command");
  }
  const child = spawn(command, args, {
    cwd,
    env: { ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  let stdoutBuf = "";
  let stderrBuf = "";
  let closed = false;
  const pending = new Map();

  const failAllPending = (err) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let nlIdx;
    while ((nlIdx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        clearTimeout(entry.timer);
        pending.delete(msg.id);
        if (msg.error) {
          entry.reject(
            new Error(
              `MCP error ${msg.error.code}: ${msg.error.message ?? "unknown"}`,
            ),
          );
        } else {
          entry.resolve(msg.result);
        }
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    if (stderrBuf.length > 4096) {
      stderrBuf = stderrBuf.slice(-4096);
    }
  });

  child.on("error", (err) => {
    closed = true;
    failAllPending(err);
  });

  child.on("exit", (code, signal) => {
    closed = true;
    failAllPending(
      new Error(
        `MCP process exited (code=${code}, signal=${signal}): ${stderrBuf.slice(0, 300)}`,
      ),
    );
  });

  const request = (method, params) => {
    if (closed) {
      return Promise.reject(new Error("MCP client already closed"));
    }
    const id = nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectReq(
          new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`),
        );
      }, timeoutMs);
      pending.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  };

  const notify = (method, params) => {
    if (!closed) {
      child.stdin.write(
        `${JSON.stringify(
          params !== undefined
            ? { jsonrpc: "2.0", method, params }
            : { jsonrpc: "2.0", method },
        )}\n`,
      );
    }
  };

  let initResult;
  try {
    initResult = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo,
    });
    notify("notifications/initialized");
  } catch (err) {
    closed = true;
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
    throw err;
  }

  return {
    pid: child.pid ?? null,
    serverInfo: initResult?.serverInfo ?? null,
    async listTools() {
      return request("tools/list", {});
    },
    async callTool(name, toolArgs = {}) {
      return request("tools/call", { name, arguments: toolArgs });
    },
    async close() {
      if (!closed && closeToolName) {
        try {
          await Promise.race([
            request("tools/call", { name: closeToolName, arguments: {} }),
            new Promise((r) => setTimeout(r, 1500)),
          ]);
        } catch {
          // Best-effort graceful close tool call before process termination.
        }
      }
      closed = true;
      failAllPending(new Error("MCP client closed"));
      try {
        child.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 200));
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
      }
    },
  };
}

/**
 * Parse the first JSON object from an LLM response string, stripping optional
 * `<think>` tags or markdown code fences.
 */
export function parseLlmJsonObject(rawText) {
  const raw = String(rawText ?? "").trim();
  if (!raw) {
    return null;
  }
  const stripped = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/```(?:json)?\s*([\s\S]*?)```/gi, "$1")
    .trim();

  for (const candidate of [stripped, raw]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Fall through to balanced-brace extraction.
    }
    const start = candidate.indexOf("{");
    if (start !== -1) {
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = start; i < candidate.length; i += 1) {
        const ch = candidate[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            const slice = candidate.slice(start, i + 1);
            try {
              const parsed = JSON.parse(slice);
              if (
                parsed &&
                typeof parsed === "object" &&
                !Array.isArray(parsed)
              ) {
                return parsed;
              }
            } catch {
              break;
            }
          }
        }
      }
    }
  }
  return null;
}

let qwenSerialQueue = Promise.resolve();

/**
 * Invoke the local OpenAI-compatible Qwen endpoint strictly sequentially
 * (single-concurrency) with `temperature: 0` and `max_tokens: 256`.
 */
export async function callLocalQwenJson({
  endpoint = DEFAULT_LLM_ENDPOINT,
  model = DEFAULT_LLM_MODEL,
  systemPrompt = "",
  userPrompt = "",
  timeoutMs = 30000,
  fetchImpl = fetch,
} = {}) {
  const runOnce = async () => {
    const t0 = performance.now();
    const messages = [];
    if (systemPrompt) {
      messages.push({ role: "system", content: String(systemPrompt) });
    }
    messages.push({ role: "user", content: String(userPrompt) });

    const resp = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: 256,
        messages,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const elapsedMs = round(performance.now() - t0, 3);
    if (!resp.ok) {
      throw new Error(`Qwen HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const raw = String(data?.choices?.[0]?.message?.content ?? "");
    const usage = data?.usage ?? {};
    const promptTokens = Number(usage.prompt_tokens ?? 0);
    const completionTokens = Number(usage.completion_tokens ?? 0);
    return {
      parsed: parseLlmJsonObject(raw),
      raw,
      promptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
      completionTokens: Number.isFinite(completionTokens)
        ? completionTokens
        : 0,
      elapsedMs,
    };
  };

  const task = qwenSerialQueue.then(runOnce, runOnce);
  qwenSerialQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/**
 * Sum resident memory (`VmRSS`) in bytes across a root PID and all descendant
 * processes via `/proc` on Linux. Returns `null` if unavailable.
 */
export async function measureProcessTreeRssBytes(rootPid) {
  if (
    process.platform !== "linux" ||
    !Number.isInteger(rootPid) ||
    rootPid <= 0
  ) {
    return null;
  }
  try {
    const entries = await readdir("/proc");
    const children = new Map();
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const statText = await readFile(`/proc/${entry}/stat`, "utf8");
        const rparen = statText.lastIndexOf(")");
        if (rparen === -1) continue;
        const fields = statText.slice(rparen + 2).split(/\s+/);
        const ppid = Number(fields[1]);
        if (Number.isInteger(ppid)) {
          let list = children.get(ppid);
          if (!list) {
            list = [];
            children.set(ppid, list);
          }
          list.push(Number(entry));
        }
      } catch {
        // Process may exit mid-scan.
      }
    }

    let totalKb = 0;
    let foundAny = false;
    const seen = new Set();
    const stack = [rootPid];
    while (stack.length > 0) {
      const pid = stack.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      try {
        const statusText = await readFile(`/proc/${pid}/status`, "utf8");
        const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(statusText);
        if (match) {
          totalKb += Number(match[1]);
          foundAny = true;
        }
      } catch {
        // Process may exit mid-scan.
      }
      const kids = children.get(pid);
      if (kids) {
        for (const kid of kids) {
          stack.push(kid);
        }
      }
    }
    return foundAny ? totalKb * 1024 : null;
  } catch {
    return null;
  }
}

/**
 * Find the Chrome process matching a unique cmdline token (such as `--user-data-dir`
 * or `--disk-cache-dir`) in `/proc` and return `{ pid, rssBytes }` summed across
 * its full process tree.
 */
export async function findProcessByCmdlineToken(token) {
  if (process.platform !== "linux" || !token) {
    return { pid: null, rssBytes: null };
  }
  try {
    const entries = await readdir("/proc");
    let matchedPid = null;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const content = await readFile(`/proc/${entry}/cmdline`, "utf8");
        if (!content.includes(token)) continue;
        const pid = Number(entry);
        if (matchedPid === null || !content.includes("--type=")) {
          matchedPid = pid;
        }
      } catch {
        // Ignore exiting processes.
      }
    }
    if (matchedPid === null) {
      return { pid: null, rssBytes: null };
    }
    const rssBytes = await measureProcessTreeRssBytes(matchedPid);
    return { pid: matchedPid, rssBytes };
  } catch {
    return { pid: null, rssBytes: null };
  }
}

/**
 * Allocate an available ephemeral TCP port on `127.0.0.1`.
 */
export async function getFreeTcpPort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) {
          rejectPort(closeErr);
        } else {
          resolvePort(port);
        }
      });
    });
  });
}

/**
 * Resolve host Chrome executable path.
 */
export function findChromeExecutable(env = process.env) {
  const override = env?.CAIRN_CHROME_PATH?.trim();
  if (override) {
    return override;
  }
  return findChrome(env) || "/opt/google/chrome/chrome";
}

/**
 * Summarize numeric latency samples with p50/p95 in milliseconds.
 */
export function summarizeLatencies(samples) {
  const valid = samples.map(Number).filter((v) => Number.isFinite(v) && v >= 0);
  if (valid.length === 0) {
    return { p50Ms: 0, p95Ms: 0 };
  }
  return {
    p50Ms: round(percentileNearestRank(valid, 50) ?? 0, 3),
    p95Ms: round(percentileNearestRank(valid, 95) ?? 0, 3),
  };
}

/**
 * Shared browser-page state extractor function body for `extractState()`.
 * Walks document and open shadow roots to read title, URL, h1, bodyText,
 * formValues, and result/receipt text uniformly across all adapters.
 */
export function extractPageStateInPage() {
  const roots = [document];
  const queue = [document.documentElement].filter(Boolean);
  const visited = new Set();
  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || visited.has(cur)) continue;
    visited.add(cur);
    if (cur.shadowRoot) {
      roots.push(cur.shadowRoot);
      for (const child of cur.shadowRoot.children || []) {
        queue.push(child);
      }
    }
    for (const child of cur.children || []) {
      queue.push(child);
    }
  }

  const queryAll = (selector) => {
    const out = [];
    for (const root of roots) {
      if (typeof root.querySelectorAll === "function") {
        out.push(...root.querySelectorAll(selector));
      }
    }
    return out;
  };
  const queryFirst = (selector) => {
    for (const root of roots) {
      if (typeof root.querySelector === "function") {
        const hit = root.querySelector(selector);
        if (hit) return hit;
      }
    }
    return null;
  };

  const title = document.title || "";
  const url = window.location.href || "";
  const h1 = (queryFirst("h1")?.textContent || "").trim();
  const bodyText = (
    document.body?.innerText ??
    document.body?.textContent ??
    ""
  ).trim();
  const formValues = {};
  for (const el of queryAll("input, select, textarea")) {
    const key =
      el.id ||
      el.name ||
      el.getAttribute("aria-label") ||
      el.getAttribute("placeholder");
    if (!key) continue;
    formValues[key] =
      el.type === "checkbox" || el.type === "radio"
        ? Boolean(el.checked)
        : String(el.value ?? "");
  }

  const resultSelectors = [
    "#final-receipt",
    "#order-confirmation",
    "#result",
    "#results",
    "#status-line",
    "[data-result]",
  ];
  let resultText = "";
  for (const sel of resultSelectors) {
    const el = queryFirst(sel);
    const txt = (el?.textContent || "").trim();
    if (txt) {
      resultText = txt;
      break;
    }
  }
  const summaryText = [title, h1, resultText].filter(Boolean).join(" | ");
  return {
    title,
    url,
    h1,
    bodyText,
    summaryText,
    formValues,
    resultText,
  };
}

/**
 * Empty fallback state returned when `extractState()` cannot read a page.
 */
export function emptyPageState() {
  return {
    title: "",
    url: "",
    h1: "",
    bodyText: "",
    summaryText: "",
    formValues: {},
    resultText: "",
  };
}
