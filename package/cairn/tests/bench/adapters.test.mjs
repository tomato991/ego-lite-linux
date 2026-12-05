import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { normalizeBrowserUseSnapshot } from "../../scripts/bench/adapters/browser-use.mjs";
import { normalizeChromeDevtoolsSnapshot } from "../../scripts/bench/adapters/chrome-devtools-mcp.mjs";
import { runFirefoxBiDiBenchmark } from "../../scripts/bench/adapters/firefox-bidi.mjs";
import {
  COMPETITOR_REGISTRY,
  createCompetitorAdapter,
} from "../../scripts/bench/adapters/index.mjs";
import { formatLightpandaAxSnapshot } from "../../scripts/bench/adapters/lightpanda-cdp.mjs";
import {
  DEFAULT_OBSERVATION_MAX_CHARS,
  callLocalQwenJson,
  compactObservationText,
  createStdioMcpClient,
  estimateTokensFromChars,
  normalizeActionTargetRef,
  parseLlmJsonObject,
  resolveCompetitorPackageDir,
} from "../../scripts/bench/adapters/shared.mjs";
import { normalizeStagehandSnapshot } from "../../scripts/bench/adapters/stagehand.mjs";
import {
  collectBenchEnvironmentVersions,
  collectVersions,
  detectChromeVersion,
  probeCompetitorPackageVersion,
  probeHardwareAndSystemEnv,
} from "../../scripts/bench/versions.mjs";

test("shared helpers enforce 9000-char observation budget and token estimates", () => {
  assert.equal(DEFAULT_OBSERVATION_MAX_CHARS, 9000);
  assert.equal(estimateTokensFromChars(0), 0);
  assert.equal(estimateTokensFromChars(9000), 2250);

  const short = compactObservationText("hello world", 100);
  assert.equal(short.text, "hello world");
  assert.equal(short.rawChars, 11);
  assert.equal(short.truncated, false);

  const longLines = Array.from(
    { length: 900 },
    (_, i) => `line-${i}-item`,
  ).join("\n");
  const clipped = compactObservationText(longLines);
  assert.equal(clipped.rawChars, longLines.length);
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.text.length <= DEFAULT_OBSERVATION_MAX_CHARS);
  assert.ok(clipped.text.endsWith("...[truncated]"));

  assert.equal(normalizeActionTargetRef("[e12]"), "e12");
  assert.equal(normalizeActionTargetRef("ref=e4"), "e4");
  assert.equal(normalizeActionTargetRef("e7"), "e7");
});

test("resolveCompetitorPackageDir honors CAIRN_BENCH_COMPETITORS_DIR override", () => {
  const custom = resolveCompetitorPackageDir({
    CAIRN_BENCH_COMPETITORS_DIR: "/opt/custom-competitors",
  });
  assert.equal(custom, "/opt/custom-competitors");
});

test("parseLlmJsonObject and callLocalQwenJson serialize concurrent requests and parse JSON", async () => {
  assert.deepEqual(
    parseLlmJsonObject(
      '<think>reasoning</think>\n```json\n{"tool":"click","target":"e2"}\n```',
    ),
    { tool: "click", target: "e2" },
  );

  let inFlight = 0;
  let maxInFlight = 0;
  const mockFetch = async (_url, init) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const body = JSON.parse(init.body);
    assert.equal(body.temperature, 0);
    assert.equal(body.max_tokens, 256);
    await new Promise((r) => setTimeout(r, 15));
    inFlight -= 1;
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: '{"tool":"done","answer":"OK"}' } }],
          usage: { prompt_tokens: 120, completion_tokens: 12 },
        };
      },
    };
  };

  const [r1, r2] = await Promise.all([
    callLocalQwenJson({
      systemPrompt: "sys",
      userPrompt: "u1",
      fetchImpl: mockFetch,
    }),
    callLocalQwenJson({
      systemPrompt: "sys",
      userPrompt: "u2",
      fetchImpl: mockFetch,
    }),
  ]);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(r1.parsed, { tool: "done", answer: "OK" });
  assert.equal(r1.promptTokens, 120);
  assert.equal(r2.completionTokens, 12);
});

test("versions.mjs exposes collectVersions, detectChromeVersion, and competitor probes", async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), "cairn-ver-test-"));
  try {
    for (const [pkg, ver] of [
      ["chrome-devtools-mcp", "1.15.0"],
      ["@browserbasehq/stagehand", "4.5.0"],
      ["browser-use", "0.9.0"],
    ]) {
      const dir = join(tmpDir, "node_modules", ...pkg.split("/"));
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: pkg, version: ver }),
      );
    }

    assert.equal(
      probeCompetitorPackageVersion("chrome-devtools-mcp", tmpDir),
      "1.15.0",
    );
    assert.equal(
      probeCompetitorPackageVersion("@browserbasehq/stagehand", tmpDir),
      "4.5.0",
    );
    assert.equal(probeCompetitorPackageVersion("browser-use", tmpDir), "0.9.0");

    assert.equal(typeof detectChromeVersion, "function");
    assert.equal(typeof probeHardwareAndSystemEnv, "function");
    assert.equal(collectVersions, collectBenchEnvironmentVersions);

    const summary = collectVersions({
      cairnVersion: "1.3.0",
      env: { ...process.env, CAIRN_BENCH_COMPETITORS_DIR: tmpDir },
    });
    assert.equal(summary.cairn, "1.3.0");
    assert.equal(summary.chromeDevtoolsMcp, "1.15.0");
    assert.equal(summary.stagehand, "4.5.0");
    assert.equal(summary.browserUse, "0.9.0");
    assert.ok("firefox" in summary);
    assert.ok(summary.system && typeof summary.system.osDistro === "string");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("snapshot normalizers produce uniform [eN] refs across all 4 competitors", () => {
  const cdt = normalizeChromeDevtoolsSnapshot(
    [
      "## Latest page snapshot",
      'uid=1_0 RootWebArea "Test"',
      '  uid=1_1 textbox "Query"',
      '  uid=1_2 button "ShadowBtn"',
    ].join("\n"),
  );
  assert.match(cdt.formatted, /\[e2\] textbox "Query"/);
  assert.match(cdt.formatted, /\[e3\] button "ShadowBtn"/);
  assert.equal(cdt.refMap.e2, "1_1");
  assert.equal(cdt.refMap.e3, "1_2");

  const sh = normalizeStagehandSnapshot({
    formattedTree: [
      "[0-1] RootWebArea: Test",
      "  [0-2] StaticText: Visible label",
      "  [0-3] textbox: Query",
      "  [0-4] button: ShadowBtn",
    ].join("\n"),
    xpathMap: {
      "0-1": "/",
      "0-3": "/html[1]/body[1]/input[1]",
      "0-4": "/html[1]/body[1]/div[1]//button[1]",
    },
  });
  assert.match(sh.formatted, /StaticText: Visible label/);
  assert.match(sh.formatted, /\[e1\] textbox: Query/);
  assert.match(sh.formatted, /\[e2\] button: ShadowBtn/);
  assert.equal(sh.refMap.e2, "/html[1]/body[1]/div[1]//button[1]");

  const bu = normalizeBrowserUseSnapshot(
    "Visible\n[1]<input id=q />\n[2]<button id=sb>ShadowBtn />",
    { 1: { tag_name: "input" }, 2: { tag_name: "button" } },
  );
  assert.match(bu.formatted, /\[e1\]<input id=q \/>/);
  assert.match(bu.formatted, /\[e2\]<button id=sb>ShadowBtn \/>/);
  assert.equal(bu.refMap.e1.tag_name, "input");

  const lp = formatLightpandaAxSnapshot(
    [
      { role: { value: "RootWebArea" }, name: { value: "LP" }, ignored: false },
      {
        role: { value: "StaticText" },
        name: { value: "SKU-1" },
        ignored: false,
      },
      {
        role: { value: "button" },
        name: { value: "Go" },
        backendDOMNodeId: 42,
        ignored: false,
      },
      {
        role: { value: "textbox" },
        name: { value: "Hidden" },
        backendDOMNodeId: 99,
        ignored: true,
      },
    ],
    [{ refId: "lp-shadow-1", tag: "button", label: "ShadowGo", value: "" }],
  );
  assert.match(lp.formatted, /\[e1\] button "Go"/);
  assert.match(lp.formatted, /\[e2\] button "ShadowGo" \(shadow\)/);
  assert.equal(lp.formatted.includes("Hidden"), false);
  assert.deepEqual(lp.refMap.e1.backendDOMNodeId, 42);
  assert.equal(lp.refMap.e2.kind, "shadowRef");
});

test("COMPETITOR_REGISTRY and createCompetitorAdapter validate names and drive mock MCP lifecycle", async () => {
  assert.deepEqual(Object.keys(COMPETITOR_REGISTRY).sort(), [
    "browser-use",
    "chrome-devtools-mcp",
    "lightpanda-cdp",
    "stagehand",
  ]);
  assert.throws(
    () => createCompetitorAdapter("unknown-driver"),
    /Unsupported competitor adapter/,
  );

  const mockServer = `
    let buf = "";
    process.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "cdt-mock", version: "1.15.0" } } }) + "\\n");
        } else if (msg.method === "tools/call") {
          const { name, arguments: args } = msg.params;
          if (name === "list_pages") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "1: about:blank [selected]" }] } }) + "\\n");
          } else if (name === "navigate_page") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "1: MockTitle (" + args.url + ")" }] } }) + "\\n");
          } else if (name === "take_snapshot") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "uid=1_0 RootWebArea \\"MockTitle\\"\\n  uid=1_1 button \\"Next\\"" }] } }) + "\\n");
          } else if (name === "click" || name === "fill") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } }) + "\\n");
          } else if (name === "evaluate_script") {
            const payload = args.function.startsWith("() => document.title")
              ? JSON.stringify("MockTitle")
              : JSON.stringify({ title: "MockTitle", url: "http://127.0.0.1/", h1: "Hi", bodyText: "Body", summaryText: "MockTitle | Hi", formValues: {}, resultText: "OK" });
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "\`\`\`json\\n" + payload + "\\n\`\`\`" }] } }) + "\\n");
          } else if (name === "new_page") {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "2: tab" }] } }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "closed" }] } }) + "\\n");
          }
        }
      }
    });
  `;

  const adapter = createCompetitorAdapter("chrome-devtools-mcp", {
    clientFactory: () =>
      createStdioMcpClient({
        command: process.execPath,
        args: ["-e", mockServer],
        closeToolName: null,
        timeoutMs: 5000,
      }),
  });
  await adapter.open();
  try {
    assert.equal(adapter.version, "1.15.0");
    const nav = await adapter.navigate("http://127.0.0.1/test");
    assert.equal(nav.title, "MockTitle");
    const snap = await adapter.snapshot();
    assert.match(snap.text, /\[e2\] button "Next"/);
    const clk = await adapter.act({ type: "click", target: "[e2]" });
    assert.equal(clk.ok, true);
    const bad = await adapter.act({ type: "click", target: "e999" });
    assert.equal(bad.ok, false);
    const state = await adapter.extractState();
    assert.equal(state.title, "MockTitle");
    assert.equal(state.resultText, "OK");
    const conc = await adapter.openConcurrentTabs(
      2,
      (i) => `http://127.0.0.1/${i}`,
    );
    assert.equal(conc.successCount, 2);
    assert.equal(conc.isolated, true);
  } finally {
    await adapter.close();
  }
});

test("runFirefoxBiDiBenchmark aggregates cold, warm, extract, RSS, and concurrent metrics via mock engine", async () => {
  let ctxCounter = 0;
  const mockFactory = () => ({
    spawnedPid: 12345,
    async createContext() {
      ctxCounter += 1;
      return {
        async newPage(url) {
          return {
            url,
            async navigate() {},
            async snapshot() {
              return { title: "FFMock", nodes: [] };
            },
            async evaluate() {
              return { title: "FFMock", h1: "Hi", bodyLen: 10 };
            },
          };
        },
        async close() {},
      };
    },
    async dispose() {},
  });
  mockFactory.version = "Mozilla Firefox 136.0";

  const res = await runFirefoxBiDiBenchmark({
    urlBuilder: (i) => `http://127.0.0.1:8080/p/${i}`,
    iterations: 3,
    concurrentLevels: [4, 8],
    engineFactory: mockFactory,
    rssReader: async () => 128 * 1024 * 1024,
  });

  assert.equal(res.engine, "firefoxBiDi");
  assert.equal(res.status, "ok");
  assert.equal(res.version, "Mozilla Firefox 136.0");
  assert.equal(res.coldSamplesMs.length, 3);
  assert.equal(res.warmSamplesMs.length, 3);
  assert.equal(res.domExtractSamplesMs.length, 3);
  assert.equal(res.peakRssMb, 128);
  assert.equal(res.concurrent["C=4"].successCount, 4);
  assert.equal(res.concurrent["C=8"].successCount, 8);
  assert.equal(res.concurrent["C=4"].isolated, true);
  assert.equal(ctxCounter, 3 + 1 + 4 + 8);
});
