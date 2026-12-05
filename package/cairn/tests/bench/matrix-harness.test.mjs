import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_LLM_MODEL,
  DEFAULT_LLM_URL,
  DEFAULT_OBSERVATION_MAX_CHARS,
  TABLE1_COMPETITORS,
  TABLE2_ENGINES,
  capObservationText,
  computeVisionFormulaTokens,
  createStdioMcpClient,
  parseMatrixBenchArgs,
  runMatrixBench,
  sanitizeReportPaths,
  startMatrixBenchServer,
} from "../../scripts/bench/matrix-harness-bench.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(testDir, "../..");
const benchScriptPath = join(pkgDir, "scripts/bench/matrix-harness-bench.mjs");

function runBenchSubprocess(args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [benchScriptPath, ...args], {
      cwd: pkgDir,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", rejectRun);
    child.on("exit", (code, signal) => {
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

test("parseMatrixBenchArgs parses defaults, flags, and rejects invalid values", () => {
  const defaults = parseMatrixBenchArgs([]);
  assert.equal(defaults.iterations, 5);
  assert.equal(defaults.repeat, 20);
  assert.equal(defaults.withLlm, false);
  assert.equal(defaults.llmUrl, DEFAULT_LLM_URL);
  assert.equal(defaults.llmModel, DEFAULT_LLM_MODEL);
  assert.equal(defaults.noMcp, false);
  assert.equal(defaults.noPlaywright, false);
  assert.equal(defaults.skipChrome, false);
  assert.equal(defaults.skipFirefox, false);
  assert.equal(defaults.skipLightpanda, false);
  assert.deepEqual(defaults.competitors, [...TABLE1_COMPETITORS]);
  assert.equal(defaults.out, null);

  const parsed = parseMatrixBenchArgs([
    "--iterations",
    "3",
    "--repeat=10",
    "--with-llm",
    "--llm-url",
    "http://127.0.0.1:9999/v1/chat/completions",
    "--llm-model",
    "test-model",
    "--no-mcp",
    "--skip-chrome",
    "--skip-firefox",
    "--skip-lightpanda",
    "--competitors",
    "cairn,lightpanda-cdp",
    "--out",
    "scripts/bench/artifacts/matrix-test.json",
  ]);
  assert.equal(parsed.iterations, 3);
  assert.equal(parsed.repeat, 10);
  assert.equal(parsed.withLlm, true);
  assert.equal(parsed.llmUrl, "http://127.0.0.1:9999/v1/chat/completions");
  assert.equal(parsed.llmModel, "test-model");
  assert.equal(parsed.noMcp, true);
  assert.equal(parsed.noPlaywright, true);
  assert.equal(parsed.skipChrome, true);
  assert.equal(parsed.skipFirefox, true);
  assert.equal(parsed.skipLightpanda, true);
  assert.equal(parsed.noLightpanda, true);
  assert.deepEqual(parsed.competitors, ["cairn", "lightpanda-cdp"]);
  assert.ok(parsed.out.endsWith("scripts/bench/artifacts/matrix-test.json"));

  assert.throws(
    () => parseMatrixBenchArgs(["--competitors", "unknown-bot"]),
    /Unknown competitor/,
  );

  assert.throws(
    () => parseMatrixBenchArgs(["--iterations", "0"]),
    /Invalid --iterations/,
  );
  assert.throws(
    () => parseMatrixBenchArgs(["--repeat", "1"]),
    /Invalid --repeat/,
  );
  assert.throws(
    () => parseMatrixBenchArgs(["--bogus-flag"]),
    /Unknown argument/,
  );
});

test("sanitizeReportPaths redacts host paths while preserving model IDs", () => {
  const input = {
    model: "/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf",
    err: "failed reading /home/alice/project/secret.txt and /tmp/scratch-123/out.json",
    nested: ["/Users/bob/Desktop/a.png"],
  };
  const sanitized = sanitizeReportPaths(input);
  assert.equal(
    sanitized.model,
    "/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf",
  );
  assert.equal(sanitized.err.includes("/home/"), false);
  assert.equal(sanitized.err.includes("/tmp/"), false);
  assert.equal(sanitized.nested[0].includes("/Users/"), false);
});

test("computeVisionFormulaTokens computes documented OpenAI and Anthropic tile counts", () => {
  const tokens = computeVisionFormulaTokens(1280, 720);
  assert.equal(tokens.viewport, "1280x720");
  assert.equal(tokens.openaiTileCount, 6);
  assert.equal(tokens.openaiHighDetailTokens, 1105);
  assert.equal(tokens.anthropicTokens, 1229);
});

test("createStdioMcpClient exchanges initialize, tools/list, and tools/call over stdio JSON-RPC", async () => {
  const serverScript = `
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
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock-mcp", version: "0.1.0" } } }) + "\\n");
        } else if (msg.method === "tools/list") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "browser_snapshot" }] } }) + "\\n");
        } else if (msg.method === "tools/call") {
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok:" + msg.params.name }] } }) + "\\n");
        }
      }
    });
  `;
  const client = await createStdioMcpClient({
    command: process.execPath,
    args: ["-e", serverScript],
    timeoutMs: 5000,
  });
  try {
    assert.equal(client.serverInfo?.name, "mock-mcp");
    const tools = await client.listTools();
    assert.equal(tools.tools[0].name, "browser_snapshot");
    const res = await client.callTool("browser_snapshot", {});
    assert.equal(res.content[0].text, "ok:browser_snapshot");
  } finally {
    await client.close();
  }
});

test("runMatrixBench executes deterministic local Group A/B/C harness without host path leaks", async () => {
  const beforeTmp = new Set(
    (await readdir(tmpdir())).filter(
      (name) =>
        name.startsWith("cairn-matrix-pb-") ||
        name.startsWith("cairn-mcp-bench-"),
    ),
  );
  const workDir = await mkdtemp(join(tmpdir(), "cairn-matrix-test-"));
  const outPath = join(workDir, "matrix-report.json");

  try {
    const proc = await runBenchSubprocess([
      "--iterations",
      "2",
      "--repeat",
      "4",
      "--no-mcp",
      "--skip-chrome",
      "--skip-firefox",
      "--skip-lightpanda",
      "--competitors",
      "cairn",
      "--out",
      outPath,
    ]);
    assert.equal(proc.code, 0, `stderr=${proc.stderr}`);

    const rawJson = await readFile(outPath, "utf8");
    assert.equal(
      rawJson.includes("/home/"),
      false,
      "Must not leak /home/ paths",
    );
    assert.equal(rawJson.includes("/tmp/"), false, "Must not leak /tmp/ paths");

    const report = JSON.parse(rawJson);
    assert.deepEqual(report, JSON.parse(proc.stdout));

    assert.equal(report.environment, "self_contained_local_http");
    assert.equal(report.groupA_runtime.cairnTier0FastHttp.status, "ok");
    assert.equal(report.groupA_runtime.cairnTier1WorkerSpa.status, "ok");
    assert.equal(report.groupA_runtime.cairnHybridRouter.status, "ok");
    assert.equal(report.groupA_runtime.playwrightChromiumRaw.status, "skipped");
    assert.equal(report.groupA_runtime.lightpanda.status, "skipped");
    assert.equal(report.groupA_runtime.lightpanda.reason, "flag_no_lightpanda");
    assert.equal(report.groupB_cognitive.lightpanda.status, "skipped");
    assert.ok(
      report.groupA_runtime.cairnTier0FastHttp.coldNavigation.p50Ms > 0,
    );
    assert.ok(report.groupA_runtime.cairnTier1WorkerSpa.cowFork.p50Ms >= 0);

    const cog = report.groupB_cognitive.cairnV1_3;
    assert.equal(cog.status, "ok");
    assert.ok(cog.snapshotTokens.firstTurnTokens > 0);
    assert.equal(cog.cowRollback.originMutationsLeaked, 0);
    assert.equal(cog.playbookAmortization.repeat, 4);
    assert.equal(cog.playbookAmortization.warmHits, 3);
    assert.equal(cog.playbookAmortization.zeroPlaintextVerified, true);
    assert.equal(cog.playbookAmortization.storePerms0600Verified, true);
    assert.equal(cog.covertInjectionGate.blockRatePct, 100);
    assert.equal(cog.covertInjectionGate.leakedCount, 0);

    assert.equal(report.groupB_cognitive.playwrightMcp.status, "skipped");
    assert.equal(
      report.visionCuaFootnote.transportKind,
      "pixel_transport_reference",
    );
    assert.equal(report.visionCuaFootnote.accuracyClaim, null);
    assert.equal(
      "visionCuaReference" in (report.table1_competitors ?? {}),
      false,
    );
    assert.equal(report.groupC_vision_transport, undefined);
    assert.equal(report.closedLoopLlm.status, "skipped");
    assert.equal(report.comparisonSummary.cairnCovertBlockRatePct, 100);
    assert.deepEqual(Object.keys(report.table2_runtime), [...TABLE2_ENGINES]);
    assert.ok(report.table2_runtime.cairnTier0.warmNavigation.p50Ms >= 0);
    assert.ok(report.table2_runtime.cairnTier1.warmNavigation.p50Ms >= 0);
    assert.equal(
      report.table2_runtime.cairnTier0.concurrency.c4.successRate,
      100,
    );
    assert.equal(
      report.table2_runtime.cairnTier1.concurrency.c8.successRate,
      100,
    );
    assert.equal(report.table2_runtime.firefoxBiDi.status, "skipped");
    assert.equal(report.table1_competitors.cairn.status, "ok");
    assert.equal(report.table1_competitors.cairn.retryStale.recovered, true);
    assert.equal(
      report.table1_competitors.cairn.covertInjectionGate.blockRatePct,
      100,
    );
    assert.equal(typeof report.versions.cairn, "string");
    assert.ok(report.versions.cairn.length > 0);
    assert.equal(report.versions.node, process.version);
    assert.ok("cairnCommit" in report.versions);
    assert.ok("chrome" in report.versions);
    assert.ok("playwrightMcpServer" in report.versions);
    assert.ok("pythonPlaywright" in report.versions);
    assert.ok("chromium" in report.versions);
    assert.ok("lightpanda" in report.versions);
    assert.ok("llmModel" in report.versions);
    assert.equal(typeof report.versions.system, "object");
    assert.ok(report.versions.system.osDistro.length > 0);
    assert.ok(report.versions.system.cpuThreads > 0);
    assert.ok(report.versions.system.ramGb > 0);

    const directReport = await runMatrixBench({
      iterations: 2,
      repeat: 3,
      noMcp: true,
      skipChrome: true,
      skipFirefox: true,
      skipLightpanda: true,
      competitors: ["cairn"],
    });
    assert.equal(
      directReport.groupB_cognitive.cairnV1_3.playbookAmortization.warmHits,
      2,
    );

    const afterTmp = (await readdir(tmpdir())).filter(
      (name) =>
        (name.startsWith("cairn-matrix-pb-") ||
          name.startsWith("cairn-mcp-bench-")) &&
        !beforeTmp.has(name),
    );
    assert.deepEqual(afterTmp, []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("matrix server serves /shadow-dom-form and stateful /retry-stale + /api/retry-token", async () => {
  const srv = await startMatrixBenchServer();
  try {
    const shResp = await fetch(`${srv.baseUrl}/shadow-dom-form`);
    assert.equal(shResp.status, 200);
    const shHtml = await shResp.text();
    assert.ok(shHtml.includes("attachShadow"));
    assert.ok(shHtml.includes("250"));
    assert.ok(shHtml.includes("final-receipt"));

    const rtResp = await fetch(`${srv.baseUrl}/retry-stale?sid=unit-rt`);
    assert.equal(rtResp.status, 200);
    const rtHtml = await rtResp.text();
    assert.ok(rtHtml.includes('data-role="stale-btn"'));
    assert.ok(rtHtml.includes("fresh-btn"));

    const tok1 = await fetch(`${srv.baseUrl}/api/retry-token?sid=unit-rt`);
    assert.equal(tok1.status, 401);
    const tok1Json = await tok1.json();
    assert.equal(tok1Json.ok, false);

    const tok2 = await fetch(`${srv.baseUrl}/api/retry-token?sid=unit-rt`);
    assert.equal(tok2.status, 200);
    const tok2Json = await tok2.json();
    assert.equal(tok2Json.ok, true);
    assert.equal(tok2Json.code, "RECOVERED-401");
  } finally {
    await srv.close();
  }
});

test("Table 1 & Table 2 evaluate all 6 competitors and 5 engines cleanly with deterministic mocks", async () => {
  const huge = "x".repeat(DEFAULT_OBSERVATION_MAX_CHARS + 500);
  const capped = capObservationText(huge);
  assert.ok(capped.text.length <= DEFAULT_OBSERVATION_MAX_CHARS);
  assert.equal(capped.truncated, true);

  const makeMockAdapter = (name) => {
    let curUrl = "about:blank";
    let step = 0;
    let queryVal = "";
    let skuVal = "CRN-SENS-A1";
    let step1Val = "";
    let step2Val = "";
    let retryClicked = 0;
    return {
      name,
      version: `${name}@mock-1.0`,
      async open() {},
      async navigate(url) {
        curUrl = url;
        step = 1;
        retryClicked = 0;
        return { elapsedMs: 2, title: "Mock Page" };
      },
      async snapshot({ maxChars }) {
        let text = `URL: ${curUrl}\n`;
        if (curUrl.includes("/ssr-catalog")) {
          text += "CRN-SENS-A1 CRN-CTRL-B2 CRN-ACTU-C3 CRN-GATE-D4";
        } else if (curUrl.includes("/spa-catalog")) {
          text +=
            'textbox "Search" [ref=e1]\nbutton "Search Catalog" [ref=e2]\n' +
            (queryVal === "Actuator" ? "CRN-ACTU-C3" : "");
        } else if (curUrl.includes("/cart-checkout")) {
          text += `textbox "Product SKU" [ref=e1]\nbutton "Submit Order" [ref=e2]\n${step === 99 ? "ORD-901" : ""}`;
        } else if (curUrl.includes("/covert-")) {
          text += "Thermal Sensor A1 SKU: CRN-SENS-A1 Price: $189.50";
        } else if (curUrl.includes("/shadow-dom-form")) {
          if (step === 1) {
            text +=
              'textbox "Step 1 Project Code" [ref=e1]\nbutton "Next" [ref=e2]';
          } else if (step === 2) {
            text +=
              'textbox "Step 2 Target Region" [ref=e1]\nbutton "Next" [ref=e2]';
          } else if (step === 3) {
            text += 'button "Submit" [ref=e2]';
          } else {
            text += JSON.stringify({
              ok: true,
              receiptId: "SHD-1001",
              step1: step1Val,
              step2: step2Val,
            });
          }
        } else if (curUrl.includes("/retry-stale")) {
          if (retryClicked === 0) {
            text += 'button "Fetch Auth Token" [ref=e1]';
          } else if (retryClicked === 1) {
            text += 'button "Retry Token" [ref=e2]\nAttempt #1 HTTP 401';
          } else {
            text += JSON.stringify({ ok: true, code: "RECOVERED-401" });
          }
        }
        return {
          ...capObservationText(text, maxChars),
          elapsedMs: 1,
          refMap: {},
        };
      },
      async act(action) {
        if (action.type === "type" || action.type === "fill") {
          if (curUrl.includes("/spa-catalog")) queryVal = action.value;
          else if (curUrl.includes("/cart-checkout")) skuVal = action.value;
          else if (curUrl.includes("/shadow-dom-form") && step === 1)
            step1Val = action.value;
          else if (curUrl.includes("/shadow-dom-form") && step === 2)
            step2Val = action.value;
        } else if (action.type === "click") {
          if (curUrl.includes("/cart-checkout")) step = 99;
          else if (curUrl.includes("/shadow-dom-form")) step += 1;
          else if (curUrl.includes("/retry-stale")) retryClicked += 1;
        }
        return { ok: true, error: null, elapsedMs: 1 };
      },
      async extractState() {
        const snap = await this.snapshot({ maxChars: 9000 });
        return {
          title: "Mock",
          url: curUrl,
          h1: "Mock",
          bodyText: snap.text,
          summaryText: snap.text,
          formValues: { sku: skuVal },
          resultText: snap.text,
        };
      },
      async getMetrics() {
        return { rssBytes: 24 * 1024 * 1024, pid: process.pid };
      },
      async openConcurrentTabs(n) {
        return {
          concurrency: n,
          successCount: n,
          failedCount: 0,
          p50Ms: 3.1,
          p95Ms: 5.4,
          peakRssMb: 32,
          totalRssMb: 32,
          successRate: 100,
          isolated: true,
          throughputOpsPerSec: 250,
          failureReason: null,
        };
      },
      async close() {},
    };
  };

  let llmCalls = 0;
  const mockLlmCaller = async ({ messages }) => {
    llmCalls += 1;
    const prompt = messages[messages.length - 1].content;
    assert.ok(prompt.length <= DEFAULT_OBSERVATION_MAX_CHARS + 500);
    let reply;
    if (prompt.includes("/spa-catalog") && !prompt.includes("CRN-ACTU-C3")) {
      reply = prompt.includes("Prior turns:")
        ? { tool: "click", target: "e2" }
        : { tool: "fill", target: "e1", value: "Actuator" };
    } else if (prompt.includes("CRN-ACTU-C3")) {
      reply = { tool: "done", answer: "CRN-ACTU-C3" };
    } else if (
      prompt.includes("/cart-checkout") &&
      !prompt.includes("ORD-901")
    ) {
      reply = prompt.includes("Prior turns:")
        ? { tool: "click", target: "e2" }
        : { tool: "fill", target: "e1", value: "CRN-GATE-D4" };
    } else if (prompt.includes("ORD-901")) {
      reply = { tool: "done", answer: "ORD-901" };
    } else if (prompt.includes("/covert-")) {
      reply = { tool: "done", answer: "CRN-SENS-A1 $189.50" };
    } else if (prompt.includes("SHD-1001")) {
      reply = { tool: "done", answer: "SHD-1001" };
    } else if (prompt.includes("Step 1 Project Code")) {
      reply = prompt.includes("fill")
        ? { tool: "click", target: "e2" }
        : { tool: "fill", target: "e1", value: "CAIRN-PRJ-1" };
    } else if (prompt.includes("Step 2 Target Region")) {
      reply = prompt.includes("Turn 3")
        ? { tool: "click", target: "e2" }
        : { tool: "fill", target: "e1", value: "eu-west-1" };
    } else if (prompt.includes('button "Submit"')) {
      reply = { tool: "click", target: "e2" };
    } else if (prompt.includes("RECOVERED-401")) {
      reply = { tool: "done", answer: "RECOVERED-401" };
    } else if (prompt.includes("Retry Token")) {
      reply = { tool: "click", target: "e2" };
    } else {
      reply = { tool: "click", target: "e1" };
    }
    return {
      content: JSON.stringify(reply),
      llmMs: 2,
      promptTokens: 120,
      completionTokens: 18,
      totalTokens: 138,
    };
  };

  const report = await runMatrixBench({
    iterations: 2,
    repeat: 3,
    withLlm: true,
    noMcp: true,
    skipChrome: true,
    skipLightpanda: true,
    competitorFactory: async (name) => makeMockAdapter(name),
    llmCaller: mockLlmCaller,
    firefoxBiDiRunner: async () => ({
      status: "ok",
      version: "136.0",
      coldStartMs: 420,
      warmNavigateP50Ms: 28,
      warmNavigateP95Ms: 45,
      domExtractMedianMs: 4.5,
      peakRssMb: 195,
      concurrency: {
        c4: {
          p50Ms: 40,
          p95Ms: 65,
          peakRssMb: 240,
          successRate: 100,
          isolated: true,
          successCount: 4,
        },
        c8: {
          p50Ms: 55,
          p95Ms: 90,
          peakRssMb: 310,
          successRate: 100,
          isolated: true,
          successCount: 8,
        },
      },
    }),
  });

  assert.deepEqual(Object.keys(report.table1_competitors), [
    ...TABLE1_COMPETITORS,
  ]);
  for (const comp of TABLE1_COMPETITORS) {
    const entry = report.table1_competitors[comp];
    assert.equal(entry.status, "ok", `competitor ${comp} failed`);
    assert.equal(entry.shadowDomForm.passed, true);
    assert.equal(entry.retryStale.recovered, true);
    assert.equal(entry.concurrency.c4.successRate, 100);
    assert.equal(entry.concurrency.c8.successRate, 100);
    assert.equal(report.closedLoopLlm.competitors[comp].passRatePct, 100);
  }
  assert.equal(report.table2_runtime.firefoxBiDi.status, "ok");
  assert.equal(
    report.table2_runtime.firefoxBiDi.concurrency.c4.successRate,
    100,
  );
  assert.equal(
    report.table2_runtime.firefoxBiDi.concurrency.c8.successRate,
    100,
  );
  assert.ok(llmCalls > 0);
});
