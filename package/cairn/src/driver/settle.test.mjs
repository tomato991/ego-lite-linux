import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import {
  armSettle,
  decideSettle,
  resolveSettleSettings,
  settlePage,
  settleRelevantRequest,
} from "../../dist/src/driver/settle.js";

const settings = { quietMs: 200, maxMs: 5000 };
const base = {
  now: 0,
  startedAt: 0,
  inflight: 0,
  networkActiveSinceStart: false,
  navigationChanged: false,
  domMutations: 0,
  domQuietMs: 1000,
  domNoise: false,
  domUnavailable: false,
  dialog: false,
};

test("settle settings are off by default and clamp the quiet window", () => {
  assert.equal(resolveSettleSettings(undefined, {}), null);
  assert.deepEqual(resolveSettleSettings(true, {}), {
    quietMs: 200,
    maxMs: 5000,
  });
  assert.deepEqual(resolveSettleSettings({ quietMs: 10, maxMs: 100 }, {}), {
    quietMs: 150,
    maxMs: 100,
  });
  assert.equal(
    resolveSettleSettings(undefined, { EGO_BROWSER_SETTLE: "0" }),
    null,
  );
  assert.deepEqual(
    resolveSettleSettings(undefined, { EGO_BROWSER_SETTLE: "1" }),
    { quietMs: 200, maxMs: 5000 },
  );
});

test("network filtering uses host denylists and only backgrounds pre-settle long polls", () => {
  const now = 10_000;
  const started = 9_000;
  const relevant = (request) => settleRelevantRequest(request, now, started);
  assert.equal(
    relevant({
      requestId: "1",
      url: "https://a/x",
      type: "XHR",
      startedAt: now - 100,
    }),
    true,
  );
  assert.equal(
    relevant({
      requestId: "2",
      url: "https://www.google-analytics.com/collect",
      startedAt: now,
    }),
    false,
  );
  assert.equal(
    relevant({
      requestId: "3",
      url: "https://a/x",
      type: "WebSocket",
      startedAt: now,
    }),
    false,
  );
  assert.equal(
    relevant({ requestId: "4", url: "data:text/plain,x", startedAt: now }),
    false,
  );
  assert.equal(
    relevant({ requestId: "5", url: "https://a/x", startedAt: started - 2000 }),
    false,
  );
  assert.equal(
    relevant({
      requestId: "6",
      url: "https://api.example.com/track/123",
      startedAt: now,
    }),
    true,
  );
  assert.equal(
    relevant({
      requestId: "7",
      url: "https://cdn.segment.io/v1/p",
      startedAt: now,
    }),
    false,
  );
  assert.equal(
    relevant({
      requestId: "8",
      url: "https://a/slow",
      startedAt: started + 10,
    }),
    true,
  );
});

test("the settle state machine reaches each documented reason", () => {
  assert.deepEqual(decideSettle({ ...base, now: 50 }, settings), null);
  assert.deepEqual(decideSettle({ ...base, now: 120 }, settings), {
    settled: true,
    reason: "no-activity",
  });
  assert.deepEqual(
    decideSettle(
      { ...base, now: 400, domMutations: 1, domQuietMs: 250 },
      settings,
    ),
    { settled: true, reason: "quiet" },
  );
  assert.deepEqual(
    decideSettle(
      { ...base, now: 400, domQuietMs: 250, navigationChanged: true },
      settings,
    ),
    { settled: true, reason: "navigation" },
  );
  assert.deepEqual(
    decideSettle({ ...base, now: 400, dialog: true }, settings),
    { settled: true, reason: "dialog" },
  );
  assert.deepEqual(
    decideSettle({ ...base, now: 5000, inflight: 2 }, settings),
    { settled: false, reason: "timeout-network" },
  );
  assert.deepEqual(
    decideSettle(
      { ...base, now: 5000, inflight: 0, domMutations: 2, domQuietMs: 0 },
      settings,
    ),
    { settled: false, reason: "timeout-dom" },
  );
});

test("settled results always have no relevant inflight requests and terminate", () => {
  for (let seed = 1; seed < 200; seed++) {
    const inflight = seed % 7 === 0 ? 0 : seed % 3;
    const observation = {
      ...base,
      now: seed * 37,
      inflight,
      networkActiveSinceStart: inflight > 0,
      domQuietMs: (seed * 53) % 500,
      navigationChanged: seed % 11 === 0,
    };
    const decision = decideSettle(observation, settings);
    if (decision?.settled) assert.equal(inflight, 0);
    const timeout = decideSettle(
      { ...observation, now: settings.maxMs, domQuietMs: 0 },
      settings,
    );
    assert.ok(timeout);
    if (inflight > 0) assert.equal(timeout.settled, false);
  }
});

function fakeSettleServices(options = {}) {
  const calls = [];
  return {
    calls,
    pendingDialog: () => options.pending === true,
    pageNetworkSessions: async () => (options.tracking === false ? [] : ["s"]),
    cdp: async (method, params) => {
      calls.push({ method, params });
      if (options.hanging) return new Promise(() => {});
      return options.evaluate ? options.evaluate(params) : {};
    },
  };
}

test("a pending dialog returns before any CDP call", async () => {
  const services = fakeSettleServices({ pending: true, hanging: true });
  const started = Date.now();
  const result = await settlePage(
    services,
    "s",
    { quietMs: 200, maxMs: 5000 },
    () => ({
      tracking: true,
      inflight: [],
      lastActivityAt: 0,
      navigationEpoch: 0,
      pendingDialog: true,
    }),
  );
  assert.equal(result.reason, "dialog");
  assert.equal(result.settled, true);
  assert.equal(services.calls.length, 0);
  assert.ok(Date.now() - started < 300);
});

test("a hanging evaluate cannot stall settle past the cap", async () => {
  const services = fakeSettleServices({ hanging: true });
  const started = Date.now();
  const result = await settlePage(
    services,
    "s",
    { quietMs: 200, maxMs: 450 },
    () => ({
      tracking: true,
      inflight: [],
      lastActivityAt: 0,
      navigationEpoch: 0,
      pendingDialog: false,
    }),
  );
  assert.equal(result.settled, false);
  assert.ok(Date.now() - started < 2000);
});

test("untracked network is reported as unavailable", async () => {
  const services = fakeSettleServices({
    tracking: false,
    evaluate: () => ({
      result: {
        value: {
          mutations: 0,
          batches: 0,
          last: 0,
          now: 0,
          unavailable: false,
        },
      },
    }),
  });
  const result = await settlePage(
    services,
    "s",
    { quietMs: 150, maxMs: 300 },
    () => ({
      tracking: false,
      inflight: [],
      lastActivityAt: 0,
      navigationEpoch: 0,
      pendingDialog: false,
    }),
  );
  assert.equal(result.networkUnavailable, true);
});

test("maxMs rejects NaN and clamps to the action budget", () => {
  assert.deepEqual(resolveSettleSettings({ maxMs: Number.NaN }, {}), {
    quietMs: 200,
    maxMs: 5000,
  });
  assert.deepEqual(resolveSettleSettings({ quietMs: Number.NaN }, {}), {
    quietMs: 200,
    maxMs: 5000,
  });
  assert.equal(resolveSettleSettings(true, {}, 1200).maxMs, 1200);
});

test("a pre-armed observer keeps action mutations in the sample", async () => {
  let pageMutations = 10;
  const services = fakeSettleServices({
    evaluate: () => ({
      result: {
        value: {
          mutations: pageMutations,
          batches: 1,
          last: 0,
          now: 0,
          unavailable: false,
        },
      },
    }),
  });
  await armSettle(services, "s");
  pageMutations = 15;
  const result = await settlePage(
    services,
    "s",
    { quietMs: 150, maxMs: 400 },
    () => ({
      tracking: true,
      inflight: [],
      lastActivityAt: 0,
      navigationEpoch: 0,
      pendingDialog: false,
    }),
  );
  assert.equal(result.mutations, 5);
});

test("navigation re-arms and reports navigation instead of stale mutations", async () => {
  let clock = 0;
  const services = fakeSettleServices({
    evaluate: () => ({
      result: {
        value: {
          mutations: clock >= 100 ? 0 : 5,
          batches: clock >= 100 ? 0 : 1,
          last: clock >= 100 ? 100 : 0,
          now: clock,
          unavailable: false,
        },
      },
    }),
  });
  const result = await settlePage(
    services,
    "s",
    { quietMs: 150, maxMs: 1000 },
    () => ({
      tracking: true,
      inflight: [],
      lastActivityAt: 0,
      navigationEpoch: clock >= 100 ? 1 : 0,
      pendingDialog: false,
    }),
    {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.equal(result.reason, "navigation");
  assert.equal(result.mutations, 0);
});

test("activity timestamps use the runtime clock, not performance.now()", async () => {
  const services = fakeSettleServices({
    evaluate: () => ({
      result: {
        value: {
          mutations: 0,
          batches: 0,
          last: 0,
          now: 1_000_000,
          unavailable: false,
        },
      },
    }),
  });
  const result = await settlePage(
    services,
    "s",
    { quietMs: 150, maxMs: 800 },
    () => ({
      tracking: true,
      inflight: [
        {
          requestId: "poll",
          url: "http://127.0.0.1/api/short-poll",
          type: "Fetch",
          startedAt: Date.now() - 5000,
        },
      ],
      lastActivityAt: Date.now(),
      navigationEpoch: 0,
      pendingDialog: false,
    }),
  );
  assert.equal(result.settled, true);
  assert.notEqual(result.reason, "timeout-network");
  assert.deepEqual(result.inflight, []);
});

test("one React-style batch burst is not treated as DOM noise", async () => {
  let clock = 0;
  const services = fakeSettleServices({
    evaluate: () => ({
      result: {
        value: {
          mutations: clock >= 1100 ? 10 : 0,
          batches: clock >= 1100 ? 10 : 0,
          last: clock >= 1100 ? 1100 : 0,
          now: clock,
          unavailable: false,
        },
      },
    }),
  });
  const result = await settlePage(
    services,
    "s",
    { quietMs: 200, maxMs: 3000 },
    () => ({
      tracking: true,
      inflight: [],
      lastActivityAt: 0,
      navigationEpoch: 0,
      pendingDialog: false,
    }),
    {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.notEqual(result.domNoise, true);
  assert.ok(clock < 3000);
});

test("hydrating shells wait past 100ms no-activity until delayed mount mutates DOM or grace expires", () => {
  const hydratingObs = { ...base, hydrating: true };
  assert.equal(decideSettle({ ...hydratingObs, now: 120 }, settings), null);
  assert.equal(decideSettle({ ...hydratingObs, now: 300 }, settings), null);
  assert.deepEqual(decideSettle({ ...hydratingObs, now: 450 }, settings), {
    settled: true,
    reason: "no-activity",
  });
  assert.deepEqual(
    decideSettle(
      { ...hydratingObs, now: 500, domMutations: 2, domQuietMs: 220 },
      settings,
    ),
    { settled: true, reason: "quiet" },
  );
});

test("armSettle recognizes interactive controls inside open shadow roots", async () => {
  const shadowHost = {
    shadowRoot: {
      querySelector: (sel) => (sel.includes("button") ? {} : null),
      querySelectorAll: () => [],
    },
  };
  const fakeDoc = {
    documentElement: {
      querySelector: () => null,
      querySelectorAll: () => [shadowHost],
    },
    body: { innerText: "Shadow shell" },
    scripts: [{}],
    querySelector: () => null,
  };
  let capturedExpr = "";
  const services = {
    cdp: async (_method, params) => {
      capturedExpr = params.expression;
      const sandbox = {
        window: {},
        document: fakeDoc,
        performance: { now: () => 123 },
        MutationObserver: class {
          observe() {}
        },
      };
      return { result: { value: vm.runInNewContext(capturedExpr, sandbox) } };
    },
    pageNetworkSessions: async () => [],
    pendingDialog: () => false,
  };
  const hydrated = await armSettle(services, "sess-shadow");
  assert.equal(hydrated.hydrating, false);
  shadowHost.shadowRoot.querySelector = () => null;
  const emptyShell = await armSettle(services, "sess-empty");
  assert.equal(emptyShell.hydrating, true);
});
