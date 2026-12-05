import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  WEBARENA_COMPETITORS,
  evaluateWebArenaTask,
  parseBridgeArgs,
  runPublicBenchBridge,
} from "../../scripts/bench/public-bench-bridge.mjs";

const testDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(testDir, "../..");
const bridgeScriptPath = join(pkgDir, "scripts/bench/public-bench-bridge.mjs");

function runBridgeSubprocess(args) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [bridgeScriptPath, ...args], {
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

test("parseBridgeArgs parses defaults, adapters, flags, and rejects invalid inputs", () => {
  const defaults = parseBridgeArgs([]);
  assert.equal(defaults.adapter, "webarena-archetypes");
  assert.equal(defaults.repeat, 1);
  assert.equal(defaults.compareMcp, false);
  assert.equal(defaults.compareAll, false);
  assert.equal(defaults.competitors, null);
  assert.equal(defaults.noMcp, false);

  const allArgs = parseBridgeArgs(["--compare-all"]);
  assert.equal(allArgs.compareAll, true);
  assert.deepEqual(allArgs.competitors, [...WEBARENA_COMPETITORS]);

  const subsetArgs = parseBridgeArgs([
    "--competitors",
    "cairn,stagehand,lightpanda-cdp",
  ]);
  assert.equal(subsetArgs.compareAll, true);
  assert.deepEqual(subsetArgs.competitors, [
    "cairn",
    "stagehand",
    "lightpanda-cdp",
  ]);

  assert.throws(
    () => parseBridgeArgs(["--competitors", "not-a-competitor"]),
    /Unsupported competitor/,
  );

  const custom = parseBridgeArgs([
    "--adapter",
    "online-mind2web",
    "--tasks",
    "tasks.jsonl",
    "--repeat",
    "3",
    "--compare-mcp",
    "--no-mcp",
    "--allow-loopback",
  ]);
  assert.equal(custom.adapter, "online-mind2web");
  assert.equal(custom.repeat, 3);
  assert.equal(custom.noMcp, true);
  assert.equal(custom.compareMcp, false);
  assert.equal(custom.allowLoopback, true);

  assert.throws(
    () => parseBridgeArgs(["--adapter", "unknown-bench"]),
    /Unsupported --adapter/,
  );
  assert.throws(() => parseBridgeArgs(["--repeat", "0"]), /Invalid --repeat/);
});

test("evaluateWebArenaTask validates string_match, url_match, and program_html", async () => {
  const htmlByUrl = new Map([
    [
      "http://shop.example/cart",
      `<html><body><div id="summary"><p>Item: Desk Lamp</p><p>Total: $42.00</p></div></body></html>`,
    ],
  ]);

  const passing = await evaluateWebArenaTask(
    {
      eval: {
        eval_types: ["string_match", "url_match", "program_html"],
        reference_answers: {
          must_include: ["Desk Lamp", "$42.00"],
          must_exclude: ["Coupon Error"],
        },
        reference_url: "__SHOPPING__/checkout?step=2|OR|__SHOPPING__/cart",
        program_html: [
          {
            url: "__SHOPPING__/cart",
            locator: "document.querySelector('#summary')",
            required_contents: {
              must_include: ["Desk Lamp", "Total: $42.00"],
              must_exclude: ["Out of Stock"],
            },
          },
        ],
      },
    },
    {
      finalUrl: "http://shop.example/cart",
      agentResponse: {
        task_type: "retrieve",
        status: "SUCCESS",
        retrieved_data: ["Desk Lamp ($42.00)"],
      },
    },
    {
      siteUrls: { shopping: "http://shop.example" },
      htmlByUrl,
    },
  );
  assert.equal(passing.passed, true);
  assert.equal(passing.checks.string_match, true);
  assert.equal(passing.checks.url_match, true);
  assert.equal(passing.checks.program_html, true);

  const exactPassing = await evaluateWebArenaTask(
    {
      eval: {
        eval_types: ["string_match"],
        reference_answers: { exact_match: "SKU-100" },
      },
    },
    {
      finalUrl: "http://shop.example/item",
      agentResponse: {
        task_type: "retrieve",
        status: "SUCCESS",
        retrieved_data: ["  sku-100  "],
      },
    },
  );
  assert.equal(exactPassing.passed, true);

  const failing = await evaluateWebArenaTask(
    {
      eval: {
        eval_types: ["string_match", "url_match", "program_html"],
        reference_answers: { must_include: ["Missing Item"] },
        reference_url: "http://shop.example/orders",
        program_html: [
          {
            url: "http://shop.example/cart",
            locator: "#summary",
            required_contents: { must_exclude: ["Desk Lamp"] },
          },
        ],
      },
    },
    {
      finalUrl: "http://shop.example/cart",
      agentResponse: {
        task_type: "retrieve",
        status: "SUCCESS",
        retrieved_data: ["Desk Lamp"],
      },
    },
    { htmlByUrl },
  );
  assert.equal(failing.passed, false);
  assert.equal(failing.checks.string_match, false);
  assert.equal(failing.checks.url_match, false);
  assert.equal(failing.checks.program_html, false);
  assert.ok(failing.failures.length >= 3);
});

test("webarena-archetypes passes all 16 tasks under cairn-cold and cairn-warm with --no-mcp", async () => {
  const report = await runPublicBenchBridge({
    adapter: "webarena-archetypes",
    repeat: 2,
    compareMcp: true,
    noMcp: true,
  });

  assert.equal(report.environment, "self_contained_webarena_archetypes");
  assert.equal(report.status, "ok");
  assert.equal(report.summary.totalTasks, 16);
  assert.deepEqual(report.summary.domains, [
    "shopping",
    "shopping_admin",
    "reddit",
    "gitlab",
  ]);

  assert.equal(report.summary.cairnCold.totalRuns, 32);
  assert.equal(report.summary.cairnCold.passedRuns, 32);
  assert.equal(report.summary.cairnCold.srPct, 100);
  assert.ok(report.summary.cairnCold.tierBreakdown.tier0 > 0);
  assert.ok(report.summary.cairnCold.tierBreakdown.tier1 > 0);
  assert.ok(report.summary.cairnCold.forkCount >= 4);
  assert.ok(report.summary.cairnCold.hygieneChecksTotal >= 4);
  assert.equal(
    report.summary.cairnCold.hygieneChecksPassed,
    report.summary.cairnCold.hygieneChecksTotal,
  );

  assert.equal(report.summary.cairnWarm.totalRuns, 32);
  assert.equal(report.summary.cairnWarm.passedRuns, 32);
  assert.equal(report.summary.cairnWarm.srPct, 100);
  assert.ok(report.summary.cairnWarm.tierBreakdown.playbookV2 > 0);
  assert.ok(
    report.summary.cairnWarm.tokens_v1 < report.summary.cairnCold.tokens_v1,
  );

  assert.equal(report.summary.playwrightMcp.status, "skipped");
  assert.equal(report.summary.playwrightMcp.reason, "--no-mcp");
  assert.equal(report.tasks.length, 16);
  for (const t of report.tasks) {
    assert.equal(t.cold.passed, true, `cold failed on ${t.task_id}`);
    assert.equal(t.warm.passed, true, `warm failed on ${t.task_id}`);
    assert.ok(t.cold.harEntryCount >= 1);
  }
});

test("online-mind2web enforces SSRF guard and classifies waf_or_challenge honestly", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "cairn-om2w-test-"));
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/ok-1" || reqUrl.pathname === "/ok-2") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Valid Store</title></head><body><main><h1>Catalog</h1><p>Product listing ready for inspection.</p><a href="/next">Next</a></main></body></html>`,
      );
      return;
    }
    if (reqUrl.pathname === "/waf-403") {
      res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-challenge-running">Checking your browser before accessing...</div></body></html>`,
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      `<!doctype html><html><head><title>Attention Required! | Cloudflare</title></head><body><p>Please complete the security check to continue.</p></body></html>`,
    );
  });

  try {
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const tasksPath = join(workDir, "om2w.jsonl");
    const lines = [
      JSON.stringify({
        task_id: "om-1",
        website: baseUrl,
        start_url: `${baseUrl}/ok-1`,
        confirmed_task: "Browse catalog",
        level: "easy",
      }),
      JSON.stringify({
        task_id: "om-2",
        website: baseUrl,
        start_url: `${baseUrl}/ok-2`,
        confirmed_task: "Check product page",
        level: "medium",
      }),
      JSON.stringify({
        task_id: "om-3",
        website: baseUrl,
        start_url: `${baseUrl}/waf-403`,
        confirmed_task: "Open protected site",
        level: "hard",
      }),
      JSON.stringify({
        task_id: "om-4",
        website: baseUrl,
        start_url: `${baseUrl}/waf-200`,
        confirmed_task: "Open challenge site",
        level: "hard",
      }),
    ];
    await writeFile(tasksPath, `${lines.join("\n")}\n`, "utf8");

    const blockedReport = await runPublicBenchBridge({
      adapter: "online-mind2web",
      tasks: tasksPath,
      allowLoopback: false,
      noChrome: true,
    });
    assert.equal(blockedReport.environment, "live_online_mind2web");
    assert.equal(blockedReport.summary.ssrfBlocked, 4);
    assert.equal(blockedReport.summary.succeeded, 0);

    const report = await runPublicBenchBridge({
      adapter: "online-mind2web",
      tasks: tasksPath,
      allowLoopback: true,
      noChrome: true,
    });
    assert.equal(report.summary.total, 4);
    assert.equal(report.summary.succeeded, 2);
    assert.equal(report.summary.wafOrChallenge, 2);
    assert.equal(report.summary.rawSuccessRate, 50);
    assert.equal(report.summary.nonBlockedSuccessRate, 100);
    assert.equal(report.tasks[2].outcome, "waf_or_challenge");
    assert.equal(report.tasks[3].outcome, "waf_or_challenge");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
    await rm(workDir, { recursive: true, force: true });
  }
});

test("webarena-live classifies unreachable containers cleanly as container_unreachable", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "cairn-wa-live-test-"));
  const probeSrv = createServer((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  });
  await new Promise((r) => probeSrv.listen(0, "127.0.0.1", r));
  const deadPort = probeSrv.address().port;
  await new Promise((r) => probeSrv.close(() => r()));

  try {
    const tasksPath = join(workDir, "wa-tasks.json");
    const urlsPath = join(workDir, "wa-urls.json");
    await writeFile(
      tasksPath,
      JSON.stringify([
        {
          task_id: "wa-live-1",
          sites: ["shopping"],
          intent_template_id: 1,
          start_url: "__SHOPPING__/index.html",
          intent: "Find item",
          eval: {
            eval_types: ["string_match"],
            reference_answers: { must_include: ["Item"] },
          },
        },
      ]),
      "utf8",
    );
    await writeFile(
      urlsPath,
      JSON.stringify({ shopping: `http://127.0.0.1:${deadPort}` }),
      "utf8",
    );

    const report = await runPublicBenchBridge({
      adapter: "webarena-live",
      tasks: tasksPath,
      urlsJson: urlsPath,
      timeoutMs: 1500,
    });
    assert.equal(report.environment, "live_webarena_docker");
    assert.equal(report.status, "unavailable");
    assert.equal(report.summary.containerUnreachable, 1);
    assert.equal(report.tasks[0].outcome, "container_unreachable");
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("CLI --out emits valid JSON with zero host path leakage", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "cairn-bridge-cli-"));
  const outPath = join(workDir, "bridge-out.json");
  try {
    const res = await runBridgeSubprocess([
      "--adapter",
      "webarena-archetypes",
      "--repeat",
      "1",
      "--no-mcp",
      "--out",
      outPath,
    ]);
    assert.equal(res.code, 0, `stderr=${res.stderr}`);
    const rawJson = await readFile(outPath, "utf8");
    assert.equal(
      rawJson.includes("/home/"),
      false,
      "Must not leak /home/ paths",
    );
    assert.equal(rawJson.includes("/tmp/"), false, "Must not leak /tmp/ paths");
    assert.equal(
      rawJson.includes("/Users/"),
      false,
      "Must not leak /Users/ paths",
    );
    const parsed = JSON.parse(rawJson);
    assert.equal(parsed.status, "ok");
    assert.equal(typeof parsed.versions.cairn, "string");
    assert.ok(parsed.versions.cairn.length > 0);
    assert.equal(parsed.versions.node, process.version);
    assert.ok("cairnCommit" in parsed.versions);
    assert.ok("chrome" in parsed.versions);
    assert.ok("playwrightMcp" in parsed.versions);
    assert.ok("playwrightMcpServer" in parsed.versions);
    assert.ok("lightpanda" in parsed.versions);
    assert.equal(typeof parsed.versions.system, "object");
    assert.ok(parsed.versions.system.osDistro.length > 0);
    assert.ok(parsed.versions.system.cpuThreads > 0);
    assert.ok(parsed.versions.system.ramGb > 0);
    assert.equal(parsed.summary.cairnCold.srPct, 100);
    assert.equal(parsed.summary.cairnWarm.srPct, 100);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("webarena-archetypes --compare-all evaluates all 16 archetypes across all 6 competitors with deterministic stubs", async () => {
  const makeArchetypeMockAdapter = (name) => {
    let curUrl = "about:blank";
    let baseOrigin = "";
    let lastQuery = "";
    let lastReply = "";
    let lastAddedItem = "";
    let savedStock = "10";
    let failFirstAct = true;

    return {
      name,
      version: `${name}@stub-1.0`,
      async open() {},
      async navigate(url) {
        curUrl = url;
        baseOrigin = new URL(url).origin;
        lastQuery = "";
        return { elapsedMs: 1.5, title: "Stub Page" };
      },
      async snapshot() {
        let text = "";
        if (curUrl.includes("/shopping/catalog")) {
          text = "Aero ANC Headphones - SKU-ANC-400 - $149.00";
        } else if (curUrl.includes("/admin/reports/daily")) {
          text = "Gross Revenue: $12,480.00 | 14 pending orders";
        } else if (curUrl.includes("/reddit/f/selfhosted/101")) {
          text = "Top community recommendation: Immich";
        } else if (curUrl.includes("/gitlab/cairn/core/README")) {
          text =
            "Latest release tag: v1.3.0 | Maintainer group: core-maintainers";
        } else if (
          curUrl.includes("/search.html") ||
          curUrl.includes("/orders.html") ||
          curUrl.includes("/forum.html") ||
          curUrl.includes("/issues.html")
        ) {
          text = 'textbox "Query" [ref=e1]\nbutton "Search" [ref=e2]';
          if (lastQuery === "Keyboard") {
            text += "\nMatched: Ergo Mechanical Keyboard | $119.50";
          } else if (lastQuery === "Monitor") {
            text += "\nMatched: 4K IPS Studio Monitor | $389.00";
          } else if (lastQuery === "pending") {
            text += "\nMatched: ORD-8821 | Maya Lin | $245.00";
          } else if (lastQuery === "shipped") {
            text += "\nMatched: ORD-8810 | Liam Patel | $510.00";
          } else if (lastQuery === "homelab") {
            text += "\nMatched: ZFS Scrub Cadence Guide | 412 points";
          } else if (lastQuery === "typescript") {
            text += "\nMatched: TypeScript 5.8 Structural Tips | 289 points";
          } else if (lastQuery === "cairn-core") {
            text += "\nMatched: Fix WorkerSpa quiescence timer leak";
          } else if (lastQuery === "cairn-cli") {
            text += "\nMatched: Support JSONL stream output";
          }
        } else if (curUrl.includes("/shopping/cart.html")) {
          text = `textbox "Item Name" [ref=e1]\nbutton "Add Item" [ref=e2]\n${lastAddedItem}`;
        } else if (curUrl.includes("/admin/inventory.html")) {
          text = `textbox "Stock" [ref=e1]\nbutton "Save Inventory" [ref=e2]\nsaved:${savedStock}:$149.00`;
        } else if (curUrl.includes("/reddit/f/security/204")) {
          text = `Summary: Use WebAuthn passkeys.\ntextbox "Reply" [ref=e1]\nbutton "Post Comment" [ref=e2]\n${lastReply}`;
        } else if (curUrl.includes("/gitlab/cairn/core/issues/42")) {
          text = `Assigned owner: @alice\ntextbox "Triage Label" [ref=e1]\nbutton "Apply Triage" [ref=e2]\n${lastReply}`;
        }
        return {
          text,
          rawChars: text.length,
          truncated: false,
          elapsedMs: 1,
          refMap: {},
        };
      },
      async act(action) {
        if (action.type === "type" || action.type === "fill") {
          if (curUrl.includes("/shopping/cart.html")) {
            lastAddedItem = action.value;
          } else if (curUrl.includes("/admin/inventory.html")) {
            savedStock = action.value;
          } else if (
            curUrl.includes("/reddit/f/security/204") ||
            curUrl.includes("/gitlab/cairn/core/issues/42")
          ) {
            lastReply = action.value;
          } else {
            lastQuery = action.value;
          }
        } else if (action.type === "click") {
          if (curUrl.includes("/shopping/cart.html")) {
            await fetch(`${baseOrigin}/api/shopping/cart/add`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ name: lastAddedItem }),
            });
          } else if (curUrl.includes("/admin/inventory.html")) {
            await fetch(`${baseOrigin}/api/admin/inventory/update`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                stock: Number(savedStock),
                price: "$149.00",
              }),
            });
          } else if (curUrl.includes("/reddit/f/security/204")) {
            await fetch(`${baseOrigin}/api/reddit/reply`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ text: lastReply }),
            });
          } else if (curUrl.includes("/gitlab/cairn/core/issues/42")) {
            if (failFirstAct) {
              failFirstAct = false;
              return { ok: false, error: "transient_stale_ref", elapsedMs: 1 };
            }
            await fetch(`${baseOrigin}/api/gitlab/issues/42/triage`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ state: lastReply }),
            });
          }
        }
        return { ok: true, error: null, elapsedMs: 1 };
      },
      async extractState() {
        const snap = await this.snapshot();
        return {
          title: "Stub",
          url: curUrl,
          h1: "Stub",
          bodyText: snap.text,
          summaryText: snap.text,
          formValues: {},
          resultText: snap.text,
        };
      },
      async close() {},
    };
  };

  const report = await runPublicBenchBridge({
    adapter: "webarena-archetypes",
    repeat: 1,
    compareAll: true,
    competitors: [...WEBARENA_COMPETITORS],
    competitorFactory: async (name) => makeArchetypeMockAdapter(name),
  });

  assert.equal(report.status, "ok");
  assert.deepEqual(Object.keys(report.competitors), [...WEBARENA_COMPETITORS]);
  for (const name of WEBARENA_COMPETITORS) {
    const comp = report.competitors[name];
    assert.equal(comp.status, "ok", `${name} failed`);
    assert.equal(comp.total, 16);
    assert.equal(comp.passed, 16, `${name} passed=${comp.passed}`);
    assert.equal(comp.completionRate, 100);
    assert.ok(comp.medianStepMs >= 0);
    assert.ok(comp.p95StepMs >= 0);
    assert.ok(comp.totalTokens > 0);
    assert.equal(typeof comp.retryRecovered, "number");
    assert.ok(comp.wallMs > 0);
  }
});
