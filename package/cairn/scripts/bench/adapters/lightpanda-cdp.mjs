import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { WsLiteClient } from "../../../dist/src/engine/ws-lite.js";
import { round } from "../stats.mjs";
import {
  compactObservationText,
  emptyPageState,
  extractPageStateInPage,
  getFreeTcpPort,
  measureProcessTreeRssBytes,
  normalizeActionTargetRef,
  summarizeLatencies,
} from "./shared.mjs";

const execFileAsync = promisify(execFile);

const SHADOW_INTERACTIVE_DISCOVERY_FN = `(() => {
  const out = [];
  let idx = 0;
  const walk = (root, inShadow) => {
    const children = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of children) {
      if (inShadow) {
        const tag = (el.tagName || "").toLowerCase();
        const role = el.getAttribute && el.getAttribute("role");
        const isInteractive =
          tag === "button" ||
          tag === "input" ||
          tag === "select" ||
          tag === "textarea" ||
          (tag === "a" && el.hasAttribute("href")) ||
          role === "button" ||
          role === "textbox" ||
          role === "combobox";
        if (isInteractive) {
          const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
          const hidden =
            el.hasAttribute("hidden") ||
            el.getAttribute("aria-hidden") === "true" ||
            (style && (style.display === "none" || style.visibility === "hidden" || style.opacity === "0"));
          if (!hidden) {
            idx += 1;
            const refId = "lp-shadow-" + idx;
            el.setAttribute("data-cairn-lp-ref", refId);
            const label =
              (el.getAttribute("aria-label") ||
                el.getAttribute("placeholder") ||
                el.textContent ||
                el.getAttribute("name") ||
                el.id ||
                "").trim().slice(0, 80);
            out.push({ refId, tag, label, value: el.value !== undefined ? String(el.value) : "" });
          }
        }
      }
      if (el.shadowRoot) {
        walk(el.shadowRoot, true);
      }
    }
  };
  walk(document, false);
  return JSON.stringify(out);
})()`;

function parseLightpandaVersionOutput(raw) {
  const line = String(raw ?? "")
    .split(/\r?\n/, 1)[0]
    ?.trim();
  if (!line) return null;
  const m = line.match(/([0-9]+\.[0-9]+\.[0-9]+(?:-[^\s]+)?|[a-f0-9]{7,})/i);
  return m ? m[1] : line;
}

/**
 * Locate the Lightpanda binary and determine native vs Docker glibc-compat mode.
 */
export async function detectLightpandaBinary(env = process.env) {
  const candidates = [];
  const envBin = env?.CAIRN_LIGHTPANDA_BIN?.trim();
  if (envBin && existsSync(envBin)) {
    candidates.push({ binPath: envBin, binSource: "CAIRN_LIGHTPANDA_BIN" });
  }
  const userNpmBin = join(
    homedir(),
    ".local",
    "share",
    "lightpanda",
    "node_modules",
    "@lightpanda",
    "browser-linux-x64",
    "lightpanda",
  );
  if (existsSync(userNpmBin)) {
    candidates.push({
      binPath: userNpmBin,
      binSource: "npm:@lightpanda/browser-linux-x64",
    });
  }
  const cacheBin = join(homedir(), ".cache", "lightpanda-node", "lightpanda");
  if (existsSync(cacheBin)) {
    candidates.push({ binPath: cacheBin, binSource: "lightpanda-cache" });
  }
  try {
    const { stdout } = await execFileAsync("which", ["lightpanda"], {
      timeout: 3000,
    });
    const found = stdout.trim();
    if (found && existsSync(found)) {
      candidates.push({ binPath: found, binSource: "PATH" });
    }
  } catch {
    // Absent from PATH.
  }

  for (const cand of candidates) {
    try {
      const { stdout } = await execFileAsync(cand.binPath, ["version"], {
        timeout: 4000,
      });
      return {
        installed: true,
        mode: "native",
        binPath: cand.binPath,
        binSource: cand.binSource,
        version: parseLightpandaVersionOutput(stdout),
      };
    } catch (err) {
      const msg = `${err?.stderr ?? ""}\n${err?.message ?? ""}`;
      if (process.platform === "linux" && /GLIBC_2\./i.test(msg)) {
        try {
          await execFileAsync("docker", ["image", "inspect", "ubuntu:22.04"], {
            timeout: 4000,
          });
          const binDir = dirname(cand.binPath);
          const binName = basename(cand.binPath);
          const { stdout } = await execFileAsync(
            "docker",
            [
              "run",
              "--rm",
              "-v",
              `${binDir}:/lp:ro`,
              "ubuntu:22.04",
              `/lp/${binName}`,
              "version",
            ],
            { timeout: 10000 },
          );
          return {
            installed: true,
            mode: "docker-glibc-compat",
            binPath: cand.binPath,
            binSource: `${cand.binSource} (ubuntu:22.04)`,
            version: parseLightpandaVersionOutput(stdout),
          };
        } catch {
          // Try next candidate.
        }
      }
    }
  }

  return {
    installed: false,
    mode: null,
    binPath: null,
    binSource: null,
    version: null,
  };
}

/**
 * Format Lightpanda's `Accessibility.getFullAXTree` nodes (plus optional open
 * Shadow DOM interactive controls) into `[e1]`, `[e2]`, ... snapshot text.
 */
export function formatLightpandaAxSnapshot(axNodes = [], shadowControls = []) {
  const refMap = {};
  let counter = 0;
  const lines = [];

  for (const node of axNodes) {
    if (!node || node.ignored) continue;
    const role = String(node.role?.value ?? "").trim();
    const name = String(node.name?.value ?? "").trim();
    const valueProp = node.properties?.find((p) => p?.name === "value")?.value
      ?.value;
    const valStr =
      valueProp !== undefined && valueProp !== null && String(valueProp) !== ""
        ? ` value=${JSON.stringify(String(valueProp))}`
        : "";

    if (role === "StaticText" || role === "InlineTextBox") {
      if (name) {
        lines.push(`  ${name}`);
      }
      continue;
    }

    if (role === "RootWebArea") {
      lines.push(`RootWebArea ${name ? JSON.stringify(name) : ""}`.trim());
      continue;
    }

    if (role === "none" || role === "generic") {
      if (name) lines.push(`  ${name}`);
      continue;
    }

    if (node.backendDOMNodeId) {
      counter += 1;
      const ref = `e${counter}`;
      refMap[ref] = {
        kind: "backendNode",
        backendDOMNodeId: node.backendDOMNodeId,
        role,
        name,
      };
      const namePart = name ? ` ${JSON.stringify(name)}` : "";
      lines.push(`  [${ref}] ${role}${namePart}${valStr}`);
    } else if (name) {
      lines.push(`  ${role} ${JSON.stringify(name)}`);
    }
  }

  for (const sc of shadowControls) {
    counter += 1;
    const ref = `e${counter}`;
    refMap[ref] = {
      kind: "shadowRef",
      refId: sc.refId,
      tag: sc.tag,
    };
    const labelPart = sc.label ? ` ${JSON.stringify(sc.label)}` : "";
    const valPart = sc.value ? ` value=${JSON.stringify(sc.value)}` : "";
    lines.push(`  [${ref}] ${sc.tag}${labelPart}${valPart} (shadow)`);
  }

  return {
    formatted: lines.join("\n"),
    refMap,
  };
}

/**
 * Create a competitor adapter driving Lightpanda over raw CDP WebSocket.
 */
export function createLightpandaCdpAdapter(options = {}) {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 15000;

  let probe = null;
  let containerId = null;
  let nativeChild = null;
  let processPid = null;
  let ws = null;
  let browserContextId = null;
  let sessionId = null;
  let cmdId = 1;
  let pending = new Map();
  let refMap = {};
  let resolvedVersion = options.version ?? null;
  const loadWaiters = new Map();

  const ensureOpen = () => {
    if (!ws || !sessionId) {
      throw new Error("lightpanda-cdp adapter is not open");
    }
  };

  const cdp = (method, params = {}, sid = undefined) => {
    if (!ws || !ws.isOpen) {
      return Promise.reject(new Error("Lightpanda CDP WebSocket is closed"));
    }
    const id = cmdId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Lightpanda CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const payload = sid
        ? { id, method, params, sessionId: sid }
        : { id, method, params };
      ws.sendText(JSON.stringify(payload));
    });
  };

  const waitForLoadEvent = (sid, maxWaitMs = 4000) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        loadWaiters.delete(sid);
        resolve();
      }, maxWaitMs);
      loadWaiters.set(sid, () => {
        clearTimeout(timer);
        loadWaiters.delete(sid);
        resolve();
      });
    });

  return {
    name: "lightpanda-cdp",
    get version() {
      return resolvedVersion ?? probe?.version ?? null;
    },

    async open() {
      if (ws && sessionId) return;
      probe = await detectLightpandaBinary(env);
      if (!probe.installed) {
        throw new Error("Lightpanda binary is not installed on host");
      }
      resolvedVersion = resolvedVersion ?? probe.version;
      const port = await getFreeTcpPort();

      if (probe.mode === "docker-glibc-compat") {
        const binDir = dirname(probe.binPath);
        const binName = basename(probe.binPath);
        const { stdout } = await execFileAsync(
          "docker",
          [
            "run",
            "-d",
            "--rm",
            "--network=host",
            "-v",
            `${binDir}:/lp:ro`,
            "ubuntu:22.04",
            `/lp/${binName}`,
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
          ],
          { timeout: 15000 },
        );
        containerId = stdout.trim();
        try {
          const { stdout: pidOut } = await execFileAsync(
            "docker",
            ["inspect", "--format", "{{.State.Pid}}", containerId],
            { timeout: 4000 },
          );
          const parsedPid = Number(pidOut.trim());
          processPid =
            Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
        } catch {
          processPid = null;
        }
      } else {
        nativeChild = spawn(
          probe.binPath,
          ["serve", "--host", "127.0.0.1", "--port", String(port)],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        processPid = nativeChild.pid ?? null;
      }

      let versionJson = null;
      const deadline = performance.now() + 10000;
      while (performance.now() < deadline) {
        try {
          const resp = await fetch(`http://127.0.0.1:${port}/json/version`, {
            signal: AbortSignal.timeout(1000),
          });
          if (resp.ok) {
            versionJson = await resp.json();
            break;
          }
        } catch {
          // Wait for Lightpanda CDP HTTP server to finish binding.
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!versionJson) {
        await this.close();
        throw new Error("Lightpanda CDP server failed to start");
      }
      if (versionJson["Lightpanda-Version"]) {
        resolvedVersion = versionJson["Lightpanda-Version"];
      }

      const wsUrl =
        versionJson.webSocketDebuggerUrl || `ws://127.0.0.1:${port}/`;
      ws = new WsLiteClient(wsUrl);
      ws.on("message", (raw) => {
        let msg;
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (msg.id !== undefined && pending.has(msg.id)) {
          const entry = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(
              new Error(
                `CDP error ${msg.error.code ?? ""}: ${msg.error.message ?? JSON.stringify(msg.error)}`,
              ),
            );
          } else {
            entry.resolve(msg.result);
          }
        } else if (
          msg.method === "Page.loadEventFired" &&
          msg.sessionId &&
          loadWaiters.has(msg.sessionId)
        ) {
          loadWaiters.get(msg.sessionId)();
        }
      });
      await ws.connect();

      const ctx = await cdp("Target.createBrowserContext", {});
      browserContextId = ctx.browserContextId;
      const tgt = await cdp("Target.createTarget", {
        url: "about:blank",
        browserContextId,
      });
      const att = await cdp("Target.attachToTarget", {
        targetId: tgt.targetId,
        flatten: true,
      });
      sessionId = att.sessionId;
      await cdp("Page.enable", {}, sessionId);
    },

    async navigate(url) {
      ensureOpen();
      const t0 = performance.now();
      const loaded = waitForLoadEvent(sessionId, Math.min(timeoutMs, 5000));
      await cdp("Page.navigate", { url }, sessionId);
      await loaded;
      await new Promise((r) => setTimeout(r, 80));
      let title = "";
      try {
        const res = await cdp(
          "Runtime.evaluate",
          { expression: "document.title || ''", returnByValue: true },
          sessionId,
        );
        title = String(res?.result?.value ?? "");
      } catch {
        // Ignore title read failures.
      }
      return {
        elapsedMs: round(performance.now() - t0, 3),
        title,
      };
    },

    async snapshot({ maxChars } = {}) {
      ensureOpen();
      const t0 = performance.now();
      const axRes = await cdp("Accessibility.getFullAXTree", {}, sessionId);
      let shadowControls = [];
      try {
        const shadowRes = await cdp(
          "Runtime.evaluate",
          {
            expression: SHADOW_INTERACTIVE_DISCOVERY_FN,
            returnByValue: true,
          },
          sessionId,
        );
        if (typeof shadowRes?.result?.value === "string") {
          shadowControls = JSON.parse(shadowRes.result.value);
        }
      } catch {
        shadowControls = [];
      }

      const { formatted, refMap: nextRefs } = formatLightpandaAxSnapshot(
        axRes?.nodes ?? [],
        shadowControls,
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
      const entry = refMap[ref];
      if (!entry) {
        return {
          ok: false,
          error: `unknown_target:${ref || String(action.target ?? "")}`,
          elapsedMs: round(performance.now() - t0, 3),
        };
      }

      try {
        if (entry.kind === "shadowRef") {
          const actFn = `((refId, kind, val) => {
            const findInShadows = (root) => {
              const direct = root.querySelector('[data-cairn-lp-ref="' + refId + '"]');
              if (direct) return direct;
              for (const el of root.querySelectorAll("*")) {
                if (el.shadowRoot) {
                  const hit = findInShadows(el.shadowRoot);
                  if (hit) return hit;
                }
              }
              return null;
            };
            const el = findInShadows(document);
            if (!el) return "element_not_found";
            if (kind === "click") {
              el.focus && el.focus();
              el.click();
              return "ok";
            }
            if (kind === "type" || kind === "fill") {
              el.focus && el.focus();
              el.value = val;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return "ok";
            }
            if (kind === "select") {
              el.focus && el.focus();
              const opts = Array.from(el.options || []);
              const m = opts.find(o => o.value === val || (o.textContent || "").trim() === val);
              el.value = m ? m.value : val;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              return "ok";
            }
            return "unsupported_action:" + kind;
          })(${JSON.stringify(entry.refId)}, ${JSON.stringify(kind)}, ${JSON.stringify(String(action.value ?? ""))})`;
          const res = await cdp(
            "Runtime.evaluate",
            { expression: actFn, returnByValue: true },
            sessionId,
          );
          const status = res?.result?.value;
          if (status !== "ok") {
            return {
              ok: false,
              error: String(status ?? "shadow_action_failed"),
              elapsedMs: round(performance.now() - t0, 3),
            };
          }
          return {
            ok: true,
            error: null,
            elapsedMs: round(performance.now() - t0, 3),
          };
        }

        const resolved = await cdp(
          "DOM.resolveNode",
          { backendNodeId: entry.backendDOMNodeId },
          sessionId,
        );
        const objectId = resolved?.object?.objectId;
        if (!objectId) {
          return {
            ok: false,
            error: "resolve_node_failed",
            elapsedMs: round(performance.now() - t0, 3),
          };
        }

        if (kind === "click") {
          await cdp(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration:
                "function() { this.focus && this.focus(); this.click(); }",
            },
            sessionId,
          );
        } else if (kind === "type" || kind === "fill") {
          await cdp(
            "Runtime.callFunctionOn",
            {
              objectId,
              arguments: [{ value: String(action.value ?? "") }],
              functionDeclaration:
                "function(val) { this.focus && this.focus(); this.value = val; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }",
            },
            sessionId,
          );
        } else if (kind === "select") {
          await cdp(
            "Runtime.callFunctionOn",
            {
              objectId,
              arguments: [{ value: String(action.value ?? "") }],
              functionDeclaration:
                "function(val) { this.focus && this.focus(); const opts = Array.from(this.options || []); const m = opts.find(o => o.value === val || (o.textContent || '').trim() === val); this.value = m ? m.value : val; this.dispatchEvent(new Event('input', { bubbles: true })); this.dispatchEvent(new Event('change', { bubbles: true })); }",
            },
            sessionId,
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
        const res = await cdp(
          "Runtime.evaluate",
          {
            expression: `JSON.stringify((${extractPageStateInPage.toString()})())`,
            returnByValue: true,
          },
          sessionId,
        );
        if (typeof res?.result?.value === "string") {
          const parsed = JSON.parse(res.result.value);
          return { ...emptyPageState(), ...parsed };
        }
      } catch {
        // Fall through to empty state.
      }
      return emptyPageState();
    },

    async getMetrics() {
      const rssBytes = await measureProcessTreeRssBytes(processPid);
      return { rssBytes, pid: processPid };
    },

    async openConcurrentTabs(n, urlBuilder) {
      ensureOpen();
      const count = Math.max(1, Math.floor(Number(n) || 1));
      const buildUrl =
        typeof urlBuilder === "function"
          ? urlBuilder
          : () => String(urlBuilder ?? "about:blank");

      let isolated = true;
      let failureReason = null;
      const createdTargets = [];
      const samples = [];
      let failedCount = 0;

      try {
        const probeCtx = await cdp("Target.createBrowserContext", {});
        if (probeCtx?.browserContextId) {
          await cdp("Target.disposeBrowserContext", {
            browserContextId: probeCtx.browserContextId,
          }).catch(() => {});
        }
      } catch (err) {
        isolated = false;
        failureReason = `single_browser_context_limit: ${String(err?.message ?? err).slice(0, 120)}`;
      }

      const results = await Promise.allSettled(
        Array.from({ length: count }, async (_, idx) => {
          const t0 = performance.now();
          let tabCtxId = browserContextId;
          if (isolated) {
            const ctx = await cdp("Target.createBrowserContext", {});
            tabCtxId = ctx.browserContextId;
          }
          const tgt = await cdp("Target.createTarget", {
            url: "about:blank",
            browserContextId: tabCtxId,
          });
          createdTargets.push(tgt.targetId);
          const att = await cdp("Target.attachToTarget", {
            targetId: tgt.targetId,
            flatten: true,
          });
          const sid = att.sessionId;
          await cdp("Page.enable", {}, sid);
          const loaded = waitForLoadEvent(sid, 4000);
          await cdp("Page.navigate", { url: buildUrl(idx) }, sid);
          await loaded;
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

      const rssBytes = await measureProcessTreeRssBytes(processPid);
      const peakRssMb =
        rssBytes !== null ? round(rssBytes / (1024 * 1024), 2) : null;

      for (const tid of createdTargets) {
        await cdp("Target.closeTarget", { targetId: tid }).catch(() => {});
      }

      const { p50Ms, p95Ms } = summarizeLatencies(samples);
      return {
        successCount: samples.length,
        failedCount,
        p50Ms,
        p95Ms,
        peakRssMb,
        isolated,
        failureReason,
      };
    },

    async close() {
      refMap = {};
      for (const [id, entry] of pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("Lightpanda adapter closed"));
        pending.delete(id);
      }
      loadWaiters.clear();
      if (ws) {
        const oldWs = ws;
        ws = null;
        await oldWs.close().catch(() => {});
      }
      sessionId = null;
      browserContextId = null;
      processPid = null;
      if (containerId) {
        const cid = containerId;
        containerId = null;
        await execFileAsync("docker", ["kill", cid], { timeout: 5000 }).catch(
          () => {},
        );
      }
      if (nativeChild) {
        const child = nativeChild;
        nativeChild = null;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      }
    },
  };
}
