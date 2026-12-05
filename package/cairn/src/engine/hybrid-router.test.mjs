import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  ChromeCdpEngine,
  EscalationUnavailableError,
  buildStorageInjectorScript,
  createHybridEngineRouter,
  decideEngineRoute,
  escalatePage,
  replayDomDraftScriptFn,
  sanitizeBundleForLog,
  sanitizeCookiesForCdp,
} from "../../dist/src/engine/index.js";
import { resolveEscalationTarget } from "../../dist/src/engine/router.js";

function createMockFastHttpEngine(options = {}) {
  const createdContexts = [];
  let pageCounter = 0;

  return {
    kind: "fast-http",
    displayName: "Mock FastHttp Engine",
    capabilities: {
      javascript: false,
      screenshots: false,
      webgl: false,
      authInteractive: false,
      softNavigation: true,
      cowFork: true,
      nativeTaint: true,
      zeroCopyDelta: true,
    },
    createdContexts,
    async healthCheck() {
      return { ok: true, estimatedMemoryMb: 4 };
    },
    async createContext(name, ctxOpts) {
      const pages = [];
      const ctx = {
        id: `mock-tier0-ctx-${createdContexts.length + 1}`,
        name,
        engineKind: "fast-http",
        async newPage(url) {
          pageCounter += 1;
          let currentUrl = url ?? "about:blank";
          let currentTitle = "Tier0 Page";
          let closed = false;
          let epoch = 0;
          const bundleToExport = options.bundle ?? {
            schemaVersion: "1.0",
            sourceEngine: "fast-http",
            timestampMs: Date.now(),
            currentUrl,
            proxyBindingId: ctxOpts?.proxyBindingId,
            historyStack: [{ url: currentUrl, title: currentTitle }],
            viewport: {
              width: 1280,
              height: 720,
              deviceScaleFactor: 1,
              userAgent: "CairnFastHttp/0.6",
            },
            cookies: options.cookies ?? [
              {
                name: "sid",
                value: "SUPER_SECRET_SESSION_COOKIE",
                domain: "app.example.com",
                path: "/",
                secure: true,
                httpOnly: true,
              },
            ],
            storage: options.storage ?? {
              version: 1,
              origins: [
                {
                  origin: "https://app.example.com",
                  localStorage: [{ name: "theme", value: "dark" }],
                  sessionStorage: [{ name: "draftStep", value: "2" }],
                },
                {
                  origin: "https://other-origin.example.net",
                  localStorage: [{ name: "leakCheck", value: "MUST_NOT_LEAK" }],
                },
              ],
            },
            ephemeralDomDraft: options.ephemeralDomDraft ?? {
              focusedSelector: "#email",
              scrollPosition: { x: 0, y: 240 },
              dirtyInputs: [
                {
                  stableAnchor: {
                    id: "email",
                    name: "email",
                    cssPath: "form > input#email",
                  },
                  inputType: "text",
                  value: "alice@example.com",
                },
                {
                  stableAnchor: {
                    id: "password",
                    name: "password",
                    cssPath: "form > input#password",
                  },
                  inputType: "text",
                  value: "TopSecretPass!123",
                  isSensitive: true,
                },
              ],
            },
            taintManifest: [],
          };

          const page = {
            id: `tier0-page-${pageCounter}`,
            engineKind: "fast-http",
            capabilities: this.capabilities,
            get closed() {
              return closed;
            },
            async url() {
              return currentUrl;
            },
            async title() {
              return currentTitle;
            },
            async navigate(nextUrl) {
              currentUrl = nextUrl;
              epoch += 1;
              bundleToExport.currentUrl = nextUrl;
              const escalation = options.onNavigateEscalation?.(nextUrl);
              return {
                engine: "fast-http",
                url: nextUrl,
                status: 200,
                title: currentTitle,
                epoch,
                elapsedMs: 2,
                ...(escalation ? { escalation } : {}),
              };
            },
            async snapshot() {
              return {
                engine: "fast-http",
                epoch,
                url: currentUrl,
                title: currentTitle,
                text: `root\n  heading "${currentTitle}"`,
                nodes: [],
                taintFlags: [],
                elapsedMs: 1,
                estimatedTokens: 10,
              };
            },
            async act(cmd) {
              epoch += 1;
              const requiresEscalation = options.onActEscalation?.(cmd);
              return {
                ok: !requiresEscalation?.shouldEscalate,
                engine: "fast-http",
                url: currentUrl,
                epoch,
                elapsedMs: 1,
                ...(requiresEscalation ? { requiresEscalation } : {}),
              };
            },
            async dehydrate() {
              return structuredClone(bundleToExport);
            },
            async hydrate() {},
            async close() {
              closed = true;
            },
          };
          pages.push(page);
          return page;
        },
        async listPages() {
          return pages;
        },
        async exportBundle() {
          return pages[0].dehydrate();
        },
        async importBundle(bundle) {
          const p = await this.newPage(bundle.currentUrl);
          await p.hydrate(bundle);
          return p;
        },
        async close() {
          for (const p of pages) await p.close();
        },
      };
      createdContexts.push(ctx);
      return ctx;
    },
  };
}

function createFakeChromeHarness() {
  const cdpCalls = [];
  const evalHistory = [];
  let docScriptSeq = 0;

  const cdpClient = {
    async call(method, params = {}) {
      cdpCalls.push({ method, params });
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        docScriptSeq += 1;
        return { identifier: `doc-script-${docScriptSeq}` };
      }
      if (method === "Page.removeScriptToEvaluateOnNewDocument") {
        return {};
      }
      if (method === "Network.setCookies" || method === "Storage.setCookies") {
        return {};
      }
      if (method === "Network.getAllCookies") {
        return { cookies: [] };
      }
      return {};
    },
  };

  const spaceFactory = async (name) => ({
    id: 1,
    name,
    async newPage() {
      let currentUrl = "about:blank";
      let currentTitle = "Chrome Tab";
      return {
        label: "main",
        targetId: "target-1",
        async url() {
          return currentUrl;
        },
        async title() {
          return currentTitle;
        },
        async goto(url) {
          currentUrl = url;
          currentTitle = `Loaded ${new URL(url).hostname}`;
          return { navigated: true };
        },
        async snapshot() {
          return `root\n  textbox "Email" [ref=@1]\n  button "Sign in" [ref=@2]`;
        },
        async click() {
          return { clicked: true };
        },
        async fill() {
          return { filled: true };
        },
        async selectOption() {
          return ["us"];
        },
        async press() {
          return { pressed: true };
        },
        async evaluate(fn, arg) {
          evalHistory.push({
            fn: typeof fn === "function" ? fn.name : fn,
            arg,
          });
          if (typeof fn === "function") {
            return { replayed: arg?.dirtyInputs?.length ?? 0 };
          }
          return null;
        },
        async close() {},
      };
    },
    async finish() {},
  });

  const engine = new ChromeCdpEngine({
    spaceFactory,
    cdpClient,
    egoRuntime: { listTaskSpaces: async () => [] },
  });

  return { engine, cdpCalls, evalHistory };
}

test("decideEngineRoute classifies heavy-JS/auth domains vs standard http(s) URLs", () => {
  const figma = decideEngineRoute("https://www.figma.com/file/123", "auto");
  assert.equal(figma.selected, "chrome-cdp");
  assert.equal(figma.preFlight, true);

  const googleAuth = decideEngineRoute(
    "https://accounts.google.com/o/oauth2/v2/auth",
    "auto",
  );
  assert.equal(googleAuth.selected, "chrome-cdp");

  const stripe = decideEngineRoute(
    "https://checkout.stripe.com/c/pay/cs_test_123",
    "auto",
  );
  assert.equal(stripe.selected, "chrome-cdp");

  const docs = decideEngineRoute("https://docs.example.com/api/v1", "auto");
  assert.equal(docs.selected, "fast-http");
  assert.equal(docs.preFlight, true);

  const forcedChrome = decideEngineRoute(
    "https://docs.example.com/api/v1",
    "chrome-cdp",
  );
  assert.equal(forcedChrome.selected, "chrome-cdp");

  const forcedFast = decideEngineRoute(
    "https://www.figma.com/file/123",
    "fast-http",
  );
  assert.equal(forcedFast.selected, "fast-http");

  const nonHttp = decideEngineRoute("file:///tmp/test.html", "auto");
  assert.equal(nonHttp.selected, "chrome-cdp");
});

test("HybridEngineRouter escalates fast-http -> chrome-cdp preserving page.id, cookies, storage, and dirty inputs", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: (url) =>
      url.includes("/challenge")
        ? {
            shouldEscalate: true,
            reason: "waf_challenge",
            confidence: 0.96,
            detail: "Cloudflare challenge detected",
            signals: ["cf-challenge"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });
  const chrome = createFakeChromeHarness();
  const router = createHybridEngineRouter({
    fastHttp,
    chromeCdp: chrome.engine,
  });

  const ctx = await router.createContext("checkout", {
    proxyBindingId: "proxy-us-west-1",
  });

  // 1. Standard docs URL stays on Tier-0 without touching Chrome
  const docsPage = await ctx.newPage("https://docs.example.com/guide");
  assert.equal(docsPage.engineKind, "fast-http");
  assert.equal(chrome.cdpCalls.length, 0);

  // 2. Navigate same page to a challenge URL -> automatic stateful escalation
  const stableIdBefore = docsPage.id;
  const navResult = await docsPage.navigate(
    "https://app.example.com/challenge",
  );
  assert.equal(docsPage.id, stableIdBefore, "page.id must stay identical");
  assert.equal(docsPage.engineKind, "chrome-cdp");
  assert.equal(navResult.engine, "chrome-cdp");
  assert.equal(docsPage.escalationHistory.length, 1);
  assert.equal(docsPage.escalationHistory[0].reason, "waf_challenge");
  assert.equal(docsPage.escalationHistory[0].cookiesTransferred, 1);
  assert.equal(docsPage.escalationHistory[0].originsTransferred, 2);
  assert.equal(docsPage.escalationHistory[0].draftInputsTransferred, 2);

  // Verify CDP cookie injection + pre-JS storage script registration & removal
  const setCookiesCall = chrome.cdpCalls.find(
    (c) => c.method === "Network.setCookies",
  );
  assert.ok(setCookiesCall);
  assert.equal(setCookiesCall.params.cookies[0].name, "sid");
  assert.equal(setCookiesCall.params.cookies[0].domain, "app.example.com");

  const addScriptCall = chrome.cdpCalls.find(
    (c) => c.method === "Page.addScriptToEvaluateOnNewDocument",
  );
  assert.ok(addScriptCall);
  assert.ok(
    !addScriptCall.params.source.includes("MUST_NOT_LEAK"),
    "other origins must NOT be embedded in target origin injector script",
  );
  assert.ok(
    addScriptCall.params.source.includes('Symbol.for("__cairn_hydrated")'),
  );

  const removeScriptCall = chrome.cdpCalls.find(
    (c) => c.method === "Page.removeScriptToEvaluateOnNewDocument",
  );
  assert.ok(removeScriptCall);
  assert.equal(removeScriptCall.params.identifier, "doc-script-1");

  // Verify dirty input replay call ran after navigation
  const replayCall = chrome.evalHistory.find(
    (e) => e.fn === "replayDomDraftScriptFn",
  );
  assert.ok(replayCall);
  assert.equal(replayCall.arg.dirtyInputs.length, 2);

  // Verify telemetry (include a dedicated Tier-0 page so net saved memory > 0)
  const apiPage = await ctx.newPage("https://api.example.com/status");
  assert.equal(apiPage.engineKind, "fast-http");
  const telemetry = router.getTelemetry();
  assert.equal(telemetry.tier0Count, 3);
  assert.equal(telemetry.escalatedCount, 1);
  assert.ok(telemetry.savedMemoryMbEst >= 180);

  // 3. Pre-flight routing directly sends figma.com to chrome-cdp
  const figmaPage = await ctx.newPage("https://www.figma.com/file/xyz");
  assert.equal(figmaPage.engineKind, "chrome-cdp");
  assert.equal(router.getTelemetry().directChromeCount, 1);

  await ctx.close();
});

test("HybridEngineRouter escalates automatically on act() requiresEscalation", async () => {
  const fastHttp = createMockFastHttpEngine({
    onActEscalation: (cmd) =>
      cmd.kind === "click"
        ? {
            shouldEscalate: true,
            reason: "js_hydration_required",
            confidence: 0.9,
            detail: "SPA click handler requires JS",
            signals: ["onclick-react"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });
  const chrome = createFakeChromeHarness();
  const router = createHybridEngineRouter({
    fastHttp,
    chromeCdp: chrome.engine,
  });
  const ctx = await router.createContext("act-escalation");
  const page = await ctx.newPage("https://app.example.com/form");
  const originalId = page.id;

  const outcome = await page.act({ kind: "click", target: "#submit-btn" });
  assert.equal(page.id, originalId);
  assert.equal(page.engineKind, "chrome-cdp");
  assert.equal(outcome.ok, true);
  assert.equal(outcome.engine, "chrome-cdp");
  assert.equal(page.escalationHistory.length, 1);
  await ctx.close();
});

test("HybridEngineRouter throws EscalationUnavailableError when escalation target absent", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "waf_challenge",
      confidence: 0.95,
      detail: "WAF gate",
      signals: ["waf"],
      recommendedTarget: "chrome-cdp",
    }),
  });
  const router = createHybridEngineRouter({ fastHttp });
  const ctx = await router.createContext("no-chrome");
  const page = await ctx.newPage();

  await assert.rejects(
    () => page.navigate("https://protected.example.com/"),
    (err) =>
      err instanceof EscalationUnavailableError &&
      err.code === "CAIRN_ESCALATION_TARGET_UNAVAILABLE" &&
      err.targetEngine === "chrome-cdp",
  );
  await ctx.close();
});

test("buildStorageInjectorScript populates only matching origin, guards idempotency, and blocks prototype keys", () => {
  const { script, itemCount } = buildStorageInjectorScript(
    {
      version: 1,
      origins: [
        {
          origin: "https://app.example.com",
          localStorage: [
            { name: "token", value: "abc-123" },
            { name: "__proto__", value: "polluted" },
          ],
          sessionStorage: [{ name: "step", value: "checkout" }],
        },
        {
          origin: "https://evil.example.org",
          localStorage: [{ name: "secret", value: "nope" }],
        },
      ],
    },
    "https://app.example.com/cart",
  );

  assert.equal(itemCount, 2);
  assert.ok(!script.includes("evil.example.org"));
  assert.ok(!script.includes("polluted"));

  const makeStore = () => {
    const map = new Map();
    return {
      map,
      setItem(k, v) {
        map.set(String(k), String(v));
      },
    };
  };
  const StorageCtor = function () {};
  StorageCtor.prototype.setItem = function (k, v) {
    this.setItem(k, v);
  };

  const ls = makeStore();
  const ss = makeStore();
  const win = {
    location: { origin: "https://app.example.com" },
    localStorage: ls,
    sessionStorage: ss,
  };
  vm.runInNewContext(script, {
    window: win,
    Storage: StorageCtor,
  });
  assert.equal(ls.map.get("token"), "abc-123");
  assert.equal(ss.map.get("step"), "checkout");
  assert.equal(
    Object.getOwnPropertyNames(win).includes("__cairn_hydrated"),
    false,
  );

  // Re-running on same window is idempotent
  ls.map.set("token", "mutated-by-app");
  vm.runInNewContext(script, { window: win, Storage: StorageCtor });
  assert.equal(ls.map.get("token"), "mutated-by-app");

  // Wrong origin does not populate storage
  const otherLs = makeStore();
  const otherWin = {
    location: { origin: "https://other.example.com" },
    localStorage: otherLs,
    sessionStorage: makeStore(),
  };
  vm.runInNewContext(script, { window: otherWin, Storage: StorageCtor });
  assert.equal(otherLs.map.size, 0);
});

test("replayDomDraftScriptFn uses native value setter, resets _valueTracker, and dispatches bubbling input+change", () => {
  const nativeSetCalls = [];
  const trackerSetCalls = [];
  const eventsFired = [];
  let scrolledTo = null;
  let focusedId = null;

  function FakeHTMLInputElement() {
    this._value = "";
    this.tagName = "INPUT";
    this._valueTracker = {
      setValue(v) {
        trackerSetCalls.push(v);
      },
    };
  }
  Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
    configurable: true,
    get() {
      return this._value;
    },
    set(val) {
      nativeSetCalls.push(val);
      this._value = val;
    },
  });
  FakeHTMLInputElement.prototype.dispatchEvent = function (evt) {
    eventsFired.push({ type: evt.type, bubbles: evt.bubbles });
    return true;
  };
  FakeHTMLInputElement.prototype.focus = function () {
    focusedId = this.id;
  };

  function FakeHTMLTextAreaElement() {}
  function FakeHTMLSelectElement() {}

  const emailInput = new FakeHTMLInputElement();
  emailInput.id = "email-input";

  const nameInput = new FakeHTMLInputElement();
  nameInput.id = "name-input";

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevEvent = globalThis.Event;

  globalThis.Event = class {
    constructor(type, init) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
    }
  };
  globalThis.window = {
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeHTMLTextAreaElement,
    HTMLSelectElement: FakeHTMLSelectElement,
    scrollTo(x, y) {
      scrolledTo = { x, y };
    },
  };
  globalThis.document = {
    getElementById(id) {
      return id === "email-input" ? emailInput : null;
    },
    querySelector(sel) {
      if (sel === '[name="fullName"]') return nameInput;
      if (sel === "#email-input") return emailInput;
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  try {
    const res = replayDomDraftScriptFn({
      focusedSelector: "#email-input",
      scrollPosition: { x: 10, y: 350 },
      dirtyInputs: [
        {
          stableAnchor: { id: "email-input", cssPath: "input#email-input" },
          inputType: "text",
          value: "react@example.com",
        },
        {
          stableAnchor: { name: "fullName", cssPath: "input[name='fullName']" },
          inputType: "text",
          value: "Alice Cairn",
        },
      ],
    });

    assert.equal(res.replayed, 2);
    assert.equal(res.scrollRestored, true);
    assert.equal(res.focusRestored, true);
    assert.deepEqual(nativeSetCalls, ["react@example.com", "Alice Cairn"]);
    assert.deepEqual(trackerSetCalls, ["", ""]);
    assert.deepEqual(eventsFired, [
      { type: "input", bubbles: true },
      { type: "change", bubbles: true },
      { type: "input", bubbles: true },
      { type: "change", bubbles: true },
    ]);
    assert.deepEqual(scrolledTo, { x: 10, y: 350 });
    assert.equal(focusedId, "email-input");
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.Event = prevEvent;
  }
});

test("sanitizeCookiesForCdp omits empty domain, omits expires<=0, and drops secure cookies on http://", () => {
  const forHttp = sanitizeCookiesForCdp(
    [
      {
        name: "__Host-csrf",
        value: "tok",
        domain: "",
        path: "/",
        secure: true,
      },
      { name: "plain", value: "ok", domain: "", path: "/", expires: 0 },
    ],
    "http://localhost:3000/login",
  );
  assert.equal(forHttp.length, 1);
  assert.equal(forHttp[0].name, "plain");
  assert.equal("domain" in forHttp[0], false);
  assert.equal(forHttp[0].url, "http://localhost:3000/login");
  assert.equal("expires" in forHttp[0], false);

  const forHttps = sanitizeCookiesForCdp(
    [
      {
        name: "__Host-csrf",
        value: "tok",
        domain: "ignored.com",
        path: "/sub",
        secure: false,
        expires: 1893456000,
      },
    ],
    "https://app.example.com/login",
  );
  assert.equal(forHttps.length, 1);
  assert.equal("domain" in forHttps[0], false);
  assert.equal(forHttps[0].url, "https://app.example.com/login");
  assert.equal(forHttps[0].secure, true);
  assert.equal(forHttps[0].expires, 1893456000);
});

test("sanitizeBundleForLog redacts cookies, storage values, and isSensitive inputs without mutation", () => {
  const original = {
    schemaVersion: "1.0",
    sourceEngine: "fast-http",
    timestampMs: 1700000000000,
    currentUrl: "https://app.example.com/login",
    proxyBindingId: "proxy-1",
    historyStack: [{ url: "https://app.example.com/login", title: "Login" }],
    viewport: {
      width: 1280,
      height: 720,
      deviceScaleFactor: 1,
      userAgent: "UA",
    },
    cookies: [
      {
        name: "session",
        value: "RAW_COOKIE_SECRET",
        domain: "app.example.com",
        path: "/",
      },
    ],
    storage: {
      version: 1,
      origins: [
        {
          origin: "https://app.example.com",
          localStorage: [{ name: "jwt", value: "SECRET_JWT_VALUE" }],
          sessionStorage: [{ name: "csrf", value: "SECRET_CSRF" }],
        },
      ],
    },
    ephemeralDomDraft: {
      scrollPosition: { x: 0, y: 0 },
      dirtyInputs: [
        {
          stableAnchor: { id: "user", cssPath: "#user" },
          inputType: "text",
          value: "alice@example.com",
        },
        {
          stableAnchor: { id: "pass", cssPath: "#pass" },
          inputType: "text",
          value: "P@ssw0rd!Secret",
          isSensitive: true,
        },
      ],
    },
    taintManifest: [],
  };

  const sanitized = sanitizeBundleForLog(original);
  const serialized = JSON.stringify(sanitized);
  assert.equal(serialized.includes("RAW_COOKIE_SECRET"), false);
  assert.equal(serialized.includes("SECRET_JWT_VALUE"), false);
  assert.equal(serialized.includes("SECRET_CSRF"), false);
  assert.equal(serialized.includes("P@ssw0rd!Secret"), false);
  assert.equal(sanitized.cookies[0].value, "[REDACTED]");
  assert.equal(
    sanitized.ephemeralDomDraft.dirtyInputs[0].value,
    "alice@example.com",
  );
  assert.equal(sanitized.ephemeralDomDraft.dirtyInputs[1].value, "[REDACTED]");
  // Original bundle remains untouched
  assert.equal(original.cookies[0].value, "RAW_COOKIE_SECRET");
  assert.equal(
    original.ephemeralDomDraft.dirtyInputs[1].value,
    "P@ssw0rd!Secret",
  );
});

test("escalatePage warns on proxyBindingId mismatch and rejects unsafe URL schemes during hydration", async () => {
  const fastHttp = createMockFastHttpEngine({
    bundle: {
      schemaVersion: "1.0",
      sourceEngine: "fast-http",
      timestampMs: Date.now(),
      currentUrl: "https://app.example.com/account",
      proxyBindingId: "proxy-wrong",
      historyStack: [{ url: "https://app.example.com/account", title: "Acct" }],
      viewport: {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: "UA",
      },
      cookies: [],
      storage: { version: 1, origins: [] },
      ephemeralDomDraft: { scrollPosition: { x: 0, y: 0 }, dirtyInputs: [] },
      taintManifest: [],
    },
  });
  const fastCtx = await fastHttp.createContext("src", {
    proxyBindingId: "proxy-wrong",
  });
  const srcPage = await fastCtx.newPage("https://app.example.com/account");

  const chrome = createFakeChromeHarness();
  const chromeCtx = await chrome.engine.createContext("dst");

  const warnings = [];
  const res = await escalatePage(
    srcPage,
    chrome.engine,
    chromeCtx,
    "explicit",
    {
      expectedProxyBindingId: "proxy-expected",
      onWarning: (w) => warnings.push(w),
    },
  );
  assert.equal(res.proxyBindingContinuity.matched, false);
  assert.equal(warnings.length, 1);
  assert.match(res.event.detail, /proxyBindingId mismatch/);

  const targetPage = await chromeCtx.newPage();
  await assert.rejects(
    () =>
      targetPage.hydrate({
        schemaVersion: "1.0",
        sourceEngine: "fast-http",
        timestampMs: Date.now(),
        currentUrl: "javascript:alert(1)",
        historyStack: [],
        viewport: {
          width: 1280,
          height: 720,
          deviceScaleFactor: 1,
          userAgent: "UA",
        },
        cookies: [],
        storage: { version: 1, origins: [] },
        ephemeralDomDraft: { scrollPosition: { x: 0, y: 0 }, dirtyInputs: [] },
        taintManifest: [],
      }),
    /http: and https: URLs/,
  );

  await fastCtx.close();
  await chromeCtx.close();
});

function createMockPluggableEngine(kind, options = {}) {
  let pageCounter = 0;
  const createdContexts = [];
  const capabilities = options.capabilities ?? {
    javascript: true,
    screenshots: false,
    webgl: false,
    authInteractive: false,
    softNavigation: true,
    cowFork: false,
    nativeTaint: kind === "worker-spa",
    zeroCopyDelta: kind === "worker-spa",
    layout2d: kind === "worker-spa",
    quiescence: kind === "worker-spa",
    processIsolated: true,
  };

  return {
    kind,
    displayName: `Mock ${kind} Engine`,
    capabilities,
    createdContexts,
    async healthCheck() {
      return {
        ok: true,
        estimatedMemoryMb: kind === "worker-spa" ? 32 : 16,
      };
    },
    async createContext(name, ctxOpts) {
      const pages = [];
      const ctx = {
        id: `mock-${kind}-ctx-${createdContexts.length + 1}`,
        name,
        engineKind: kind,
        async newPage(url) {
          pageCounter += 1;
          let currentUrl = url ?? "about:blank";
          let currentTitle = `${kind} Page`;
          let epoch = 0;
          let closed = false;
          let storedBundle = null;

          const page = {
            id: `${kind}-page-${pageCounter}`,
            engineKind: kind,
            capabilities,
            get closed() {
              return closed;
            },
            async url() {
              return currentUrl;
            },
            async title() {
              return currentTitle;
            },
            async navigate(nextUrl) {
              currentUrl = nextUrl;
              epoch += 1;
              currentTitle = `${kind}:${new URL(nextUrl).pathname}`;
              const escalation = options.onNavigateEscalation?.(
                nextUrl,
                storedBundle,
              );
              return {
                engine: kind,
                url: currentUrl,
                status: 200,
                title: currentTitle,
                epoch,
                elapsedMs: 3,
                ...(escalation ? { escalation } : {}),
              };
            },
            async snapshot() {
              return {
                engine: kind,
                epoch,
                url: currentUrl,
                title: currentTitle,
                text: `${kind} snapshot for ${currentUrl}`,
                nodes: [],
                taintFlags: [],
                elapsedMs: 2,
                estimatedTokens: 12,
              };
            },
            async act(cmd) {
              epoch += 1;
              const custom = options.onAct?.(cmd, {
                url: currentUrl,
                bundle: storedBundle,
              });
              if (custom) {
                return {
                  engine: kind,
                  url: currentUrl,
                  epoch,
                  elapsedMs: 2,
                  ...custom,
                };
              }
              return {
                ok: true,
                engine: kind,
                url: currentUrl,
                epoch,
                elapsedMs: 2,
              };
            },
            async inspectEscalation() {
              return (
                options.onInspectEscalation?.(currentUrl, storedBundle) ?? {
                  shouldEscalate: false,
                  confidence: 1,
                  detail: `${kind} healthy`,
                  signals: [],
                  recommendedTarget: kind,
                }
              );
            },
            async dehydrate() {
              if (storedBundle) {
                return {
                  ...structuredClone(storedBundle),
                  sourceEngine: kind,
                  currentUrl,
                  timestampMs: Date.now(),
                };
              }
              return {
                schemaVersion: "1.0",
                sourceEngine: kind,
                timestampMs: Date.now(),
                currentUrl,
                proxyBindingId: ctxOpts?.proxyBindingId,
                historyStack: [{ url: currentUrl, title: currentTitle }],
                viewport: {
                  width: 1280,
                  height: 720,
                  deviceScaleFactor: 1,
                  userAgent: `Mock/${kind}`,
                },
                cookies: [],
                storage: { version: 1, origins: [] },
                ephemeralDomDraft: {
                  scrollPosition: { x: 0, y: 0 },
                  dirtyInputs: [],
                },
                taintManifest: [],
              };
            },
            async hydrate(bundle) {
              storedBundle = structuredClone(bundle);
              currentUrl = bundle.currentUrl;
              epoch += 1;
              currentTitle = `${kind}:hydrated`;
            },
            async close() {
              closed = true;
            },
          };
          pages.push(page);
          return page;
        },
        async listPages() {
          return pages;
        },
        async exportBundle() {
          return pages[0].dehydrate();
        },
        async importBundle(bundle) {
          const p = await this.newPage(bundle.currentUrl);
          await p.hydrate(bundle);
          return p;
        },
        async close() {
          for (const p of pages) await p.close();
        },
      };
      createdContexts.push(ctx);
      return ctx;
    },
  };
}

test("decideEngineRoute supports spaDomains and externalProcDomains pre-flight rules", () => {
  const spaRoute = decideEngineRoute("https://app.spa-host.test/dash", "auto", {
    spaDomains: ["spa-host.test"],
    externalProcDomains: ["ext-only.test"],
  });
  assert.equal(spaRoute.selected, "worker-spa");
  assert.equal(spaRoute.preFlight, true);

  const extRoute = decideEngineRoute(
    "https://portal.ext-only.test/v1",
    "auto",
    {
      spaDomains: ["spa-host.test"],
      externalProcDomains: [/ext-only\.test/],
    },
  );
  assert.equal(extRoute.selected, "external-proc");
  assert.equal(extRoute.preFlight, true);
});

test("resolveEscalationTarget enforces tri-tier policy and hard-boundary bypass", () => {
  const withAll = new Set([
    "fast-http",
    "worker-spa",
    "chrome-cdp",
    "external-proc",
  ]);
  const noWorker = new Set(["fast-http", "chrome-cdp"]);
  const extOnly = new Set(["fast-http", "worker-spa", "external-proc"]);

  // fast-http + JS solvable -> worker-spa when available, else chrome-cdp
  assert.equal(
    resolveEscalationTarget(
      "fast-http",
      {
        shouldEscalate: true,
        reason: "js_hydration_required",
        confidence: 0.9,
        detail: "empty #root",
        signals: [],
        recommendedTarget: "chrome-cdp",
      },
      withAll,
    ),
    "worker-spa",
  );
  assert.equal(
    resolveEscalationTarget(
      "fast-http",
      {
        shouldEscalate: true,
        reason: "empty_interactive_tree",
        confidence: 0.9,
        detail: "noscript",
        signals: [],
        recommendedTarget: "chrome-cdp",
      },
      noWorker,
    ),
    "chrome-cdp",
  );

  // Hard boundary bypasses worker-spa straight to chrome-cdp
  for (const reason of [
    "waf_challenge",
    "canvas_or_webgl",
    "rich_editor",
    "human_gate",
    "unsupported_api",
    "explicit",
  ]) {
    assert.equal(
      resolveEscalationTarget(
        "fast-http",
        {
          shouldEscalate: true,
          reason,
          confidence: 0.95,
          detail: reason,
          signals: [],
          recommendedTarget: "chrome-cdp",
        },
        withAll,
      ),
      "chrome-cdp",
    );
    // Falls back to external-proc if chrome-cdp is unavailable
    assert.equal(
      resolveEscalationTarget(
        "fast-http",
        {
          shouldEscalate: true,
          reason,
          confidence: 0.95,
          detail: reason,
          signals: [],
          recommendedTarget: "chrome-cdp",
        },
        extOnly,
      ),
      "external-proc",
    );
  }

  // From worker-spa -> always chrome-cdp (or external-proc if chrome-cdp missing)
  assert.equal(
    resolveEscalationTarget(
      "worker-spa",
      {
        shouldEscalate: true,
        reason: "canvas_or_webgl",
        confidence: 0.95,
        detail: "webgl",
        signals: [],
        recommendedTarget: "chrome-cdp",
      },
      withAll,
    ),
    "chrome-cdp",
  );
  assert.equal(
    resolveEscalationTarget(
      "worker-spa",
      {
        shouldEscalate: true,
        reason: "unsupported_api",
        confidence: 0.95,
        detail: "no chrome",
        signals: [],
        recommendedTarget: "chrome-cdp",
      },
      extOnly,
    ),
    "external-proc",
  );
});

test("HybridEngineRouter performs 2-hop chained escalation on navigate() and act(), keeping page.id and telemetry", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: (url) =>
      url.includes("/spa-with-webgl")
        ? {
            shouldEscalate: true,
            reason: "js_hydration_required",
            confidence: 0.94,
            detail: "Empty SPA shell",
            signals: ["spa:empty_mount"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
    onActEscalation: (cmd) =>
      cmd.target === "#open-webgl"
        ? {
            shouldEscalate: true,
            reason: "js_hydration_required",
            confidence: 0.91,
            detail: "Requires JS click handler",
            signals: ["js-handler"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });

  const workerSpa = createMockPluggableEngine("worker-spa", {
    onInspectEscalation: (url) =>
      url.includes("/spa-with-webgl")
        ? {
            shouldEscalate: true,
            reason: "canvas_or_webgl",
            confidence: 0.98,
            detail: "Runtime WebGL context requested",
            signals: ["webgl"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
    onAct: (cmd) =>
      cmd.target === "#open-webgl"
        ? {
            ok: false,
            requiresEscalation: {
              shouldEscalate: true,
              reason: "canvas_or_webgl",
              confidence: 0.98,
              detail: "Click initialized WebGL canvas",
              signals: ["webgl"],
              recommendedTarget: "chrome-cdp",
            },
          }
        : { ok: true },
  });

  const chrome = createFakeChromeHarness();
  const router = createHybridEngineRouter({
    fastHttp,
    workerSpa,
    chromeCdp: chrome.engine,
    spaDomains: ["spa-preflight.test"],
  });

  const ctx = await router.createContext("tri-tier", {
    proxyBindingId: "proxy-tri-1",
  });

  // 1. Pre-flight spaDomains -> worker-spa directly
  const spaDirect = await ctx.newPage("https://spa-preflight.test/dashboard");
  assert.equal(spaDirect.engineKind, "worker-spa");
  assert.equal(router.getTelemetry().tier1Count, 1);
  assert.equal(router.getTelemetry().savedMemoryMbEst, 135);

  // 2. navigate() 2-hop chained escalation: fast-http -> worker-spa -> chrome-cdp
  const navChainPage = await ctx.newPage("https://docs.example.com/start");
  const navChainId = navChainPage.id;
  const nav2Hop = await navChainPage.navigate(
    "https://app.example.com/spa-with-webgl",
  );
  assert.equal(navChainPage.id, navChainId);
  assert.equal(navChainPage.engineKind, "chrome-cdp");
  assert.equal(nav2Hop.engine, "chrome-cdp");
  assert.deepEqual(
    navChainPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
    [
      ["fast-http", "worker-spa"],
      ["worker-spa", "chrome-cdp"],
    ],
  );

  // 3. act() 2-hop chained escalation + non-@ref replay onto chrome-cdp
  const actChainPage = await ctx.newPage("https://app.example.com/hybrid");
  const actChainId = actChainPage.id;
  const actOutcome = await actChainPage.act({
    kind: "click",
    target: "#open-webgl",
  });
  assert.equal(actChainPage.id, actChainId);
  assert.equal(actChainPage.engineKind, "chrome-cdp");
  assert.equal(actOutcome.ok, true);
  assert.equal(actOutcome.engine, "chrome-cdp");
  assert.deepEqual(
    actChainPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
    [
      ["fast-http", "worker-spa"],
      ["worker-spa", "chrome-cdp"],
    ],
  );

  const telemetry = router.getTelemetry();
  assert.equal(telemetry.tier0ToTier1Count, 2);
  assert.equal(telemetry.tier1ToTier2Count, 2);
  assert.equal(telemetry.escalatedCount, 4);
  assert.ok(telemetry.tier1Count >= 3);

  await ctx.close();
});

test("HybridEngineRouter prevents escalation loops and tracks external-proc telemetry", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "js_hydration_required",
      confidence: 0.9,
      detail: "Needs worker-spa",
      signals: ["spa"],
      recommendedTarget: "worker-spa",
    }),
  });

  // Misbehaving worker-spa that tries to escalate back to fast-http (or self)
  const loopingWorkerSpa = createMockPluggableEngine("worker-spa", {
    onInspectEscalation: () => ({
      shouldEscalate: true,
      reason: "policy_override",
      confidence: 0.9,
      detail: "Attempted loop back to fast-http",
      signals: ["loop"],
      recommendedTarget: "fast-http",
    }),
  });

  const externalProc = createMockPluggableEngine("external-proc", {
    onInspectEscalation: (url) =>
      url.includes("/loop-back")
        ? {
            shouldEscalate: true,
            reason: "policy_override",
            confidence: 0.9,
            detail: "Attempted loop back to worker-spa",
            signals: ["loop"],
            recommendedTarget: "worker-spa",
          }
        : undefined,
  });

  const router = createHybridEngineRouter({
    fastHttp,
    workerSpa: loopingWorkerSpa,
    externalProc,
    externalProcDomains: ["ext.example.test"],
  });

  const ctx = await router.createContext("loop-and-ext");

  // Pre-flight external-proc domain
  const extPage = await ctx.newPage("https://ext.example.test/portal");
  assert.equal(extPage.engineKind, "external-proc");
  assert.equal(router.getTelemetry().externalProcCount, 1);

  // Loop test: fast-http -> worker-spa -> external-proc; external-proc requests worker-spa -> blocked by visited set!
  const loopPage = await ctx.newPage();
  const nav = await loopPage.navigate("https://spa.example.test/loop-back");
  assert.equal(loopPage.engineKind, "external-proc");
  assert.equal(nav.engine, "external-proc");
  assert.equal(loopPage.escalationHistory.length, 2);
  assert.deepEqual(
    loopPage.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
    [
      ["fast-http", "worker-spa"],
      ["worker-spa", "external-proc"],
    ],
  );

  await ctx.close();
});

test("HybridEngineRouter preserves target getLastQuiescence() metrics on fast-http -> worker-spa navigate escalation", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "js_hydration_required",
      confidence: 0.94,
      detail: "Empty SPA shell",
      signals: ["spa:empty_mount"],
      recommendedTarget: "chrome-cdp",
    }),
  });

  const expectedQuiescence = {
    waitedMs: 48,
    pendingFetchesAtSettle: 0,
    mutationsSettled: true,
    softNavigated: false,
    reason: "settled",
    quietWindowMs: 35,
  };

  const baseWorkerSpa = createMockPluggableEngine("worker-spa");
  const workerSpa = {
    ...baseWorkerSpa,
    async createContext(name, ctxOpts) {
      const ctx = await baseWorkerSpa.createContext(name, ctxOpts);
      const origNewPage = ctx.newPage.bind(ctx);
      ctx.newPage = async (url) => {
        const page = await origNewPage(url);
        page.getLastQuiescence = () => expectedQuiescence;
        return page;
      };
      return ctx;
    },
  };

  const router = createHybridEngineRouter({ fastHttp, workerSpa });
  const ctx = await router.createContext("quiescence-handoff");
  const page = await ctx.newPage();
  const nav = await page.navigate("https://spa.example.test/delayed", {
    waitUntil: "quiescent",
  });

  assert.equal(page.engineKind, "worker-spa");
  assert.equal(nav.engine, "worker-spa");
  assert.deepEqual(nav.quiescence, expectedQuiescence);

  await ctx.close();
});

test("decideEngineRoute supports remoteCdpDomains and firefoxBiDiDomains pre-flight rules", () => {
  const remoteRoute = decideEngineRoute(
    "https://vdi.remote-pool.test/session/42",
    "auto",
    {
      remoteCdpDomains: ["remote-pool.test"],
      firefoxBiDiDomains: ["bidi-only.test"],
    },
  );
  assert.equal(remoteRoute.selected, "remote-cdp");
  assert.equal(remoteRoute.preFlight, true);

  const bidiRoute = decideEngineRoute(
    "https://app.bidi-only.test/form",
    "auto",
    {
      remoteCdpDomains: ["remote-pool.test"],
      firefoxBiDiDomains: [/bidi-only\.test$/],
    },
  );
  assert.equal(bidiRoute.selected, "firefox-bidi");
  assert.equal(bidiRoute.preFlight, true);
});

test("resolveEscalationTarget follows preferredTarget and Tier-2 fallback chain chrome-cdp -> remote-cdp -> firefox-bidi -> external-proc", () => {
  const allTier2 = new Set([
    "fast-http",
    "worker-spa",
    "chrome-cdp",
    "remote-cdp",
    "firefox-bidi",
    "external-proc",
  ]);
  const noLocalChrome = new Set([
    "fast-http",
    "worker-spa",
    "remote-cdp",
    "firefox-bidi",
    "external-proc",
  ]);
  const onlyBidiAndExt = new Set([
    "fast-http",
    "worker-spa",
    "firefox-bidi",
    "external-proc",
  ]);

  // preferredTarget available -> takes precedence
  assert.equal(
    resolveEscalationTarget(
      "fast-http",
      {
        shouldEscalate: true,
        reason: "waf_challenge",
        confidence: 0.95,
        detail: "Prefer BiDi",
        signals: ["waf"],
        recommendedTarget: "firefox-bidi",
      },
      allTier2,
    ),
    "firefox-bidi",
  );

  // chrome-cdp absent -> falls back to remote-cdp
  assert.equal(
    resolveEscalationTarget(
      "worker-spa",
      {
        shouldEscalate: true,
        reason: "canvas_or_webgl",
        confidence: 0.95,
        detail: "WebGL requested",
        signals: ["webgl"],
        recommendedTarget: "chrome-cdp",
      },
      noLocalChrome,
    ),
    "remote-cdp",
  );

  // chrome-cdp and remote-cdp absent -> falls back to firefox-bidi
  assert.equal(
    resolveEscalationTarget(
      "worker-spa",
      {
        shouldEscalate: true,
        reason: "rich_editor",
        confidence: 0.92,
        detail: "Monaco editor",
        signals: ["editor:monaco"],
        recommendedTarget: "chrome-cdp",
      },
      onlyBidiAndExt,
    ),
    "firefox-bidi",
  );

  // Escalating out of remote-cdp skips remote-cdp and chooses firefox-bidi
  assert.equal(
    resolveEscalationTarget(
      "remote-cdp",
      {
        shouldEscalate: true,
        reason: "unsupported_api",
        confidence: 0.9,
        detail: "Fallback from remote-cdp",
        signals: ["unsupported"],
        recommendedTarget: "chrome-cdp",
      },
      noLocalChrome,
    ),
    "firefox-bidi",
  );
});

test("HybridEngineRouter routes remote-cdp/firefox-bidi and forwards fork() + write-barrier telemetry", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: (url) =>
      url.includes("/needs-tier2")
        ? {
            shouldEscalate: true,
            reason: "waf_challenge",
            confidence: 0.96,
            detail: "WAF gate",
            signals: ["waf"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });

  const remoteCdp = createMockPluggableEngine("remote-cdp");
  const firefoxBiDi = createMockPluggableEngine("firefox-bidi");

  const forkCalls = [];
  const barrierReports = new Map();
  const baseWorkerSpa = createMockPluggableEngine("worker-spa");
  const workerSpa = {
    ...baseWorkerSpa,
    async createContext(name, ctxOpts) {
      const ctx = await baseWorkerSpa.createContext(name, ctxOpts);
      const origNewPage = ctx.newPage.bind(ctx);
      ctx.newPage = async (url) => {
        const page = await origNewPage(url);
        const attachForkSupport = (targetPage) => {
          targetPage.fork = async (opts = {}) => {
            forkCalls.push(opts);
            const branchId =
              opts.speculativeBranchId ?? `branch-${forkCalls.length}`;
            const child = await origNewPage(await targetPage.url());
            const report = {
              branchId,
              parentPageId: targetPage.id,
              policy: opts.writeBarrier ?? "block",
              active: true,
              discarded: false,
              blockedCount: 1,
              recordedCount: 0,
              committedCount: 0,
              mutations: [
                {
                  id: "mut-1",
                  method: "POST",
                  url: "https://spa.example.test/api/order",
                  timestampMs: Date.now(),
                  reason: "write-barrier:block",
                  bodyBytes: 32,
                  status: "blocked",
                  syntheticStatus: 202,
                  branchId,
                },
              ],
            };
            barrierReports.set(child.id, report);
            child.inspectWriteBarrier = async () => structuredClone(report);
            child.commitWriteBarrierMutations = async (commitOpts = {}) => {
              report.committedCount = 1;
              report.mutations[0].status = "committed";
              if (commitOpts.discardAfterCommit) {
                report.active = false;
                report.discarded = true;
              }
              return {
                branchId,
                committed: 1,
                failed: 0,
                outcomes: [
                  {
                    id: "mut-1",
                    method: "POST",
                    url: "https://spa.example.test/api/order",
                    ok: true,
                    status: 200,
                  },
                ],
              };
            };
            child.discardFork = async () => {
              report.active = false;
              report.discarded = true;
              report.mutations[0].status = "discarded";
              return structuredClone(report);
            };
            attachForkSupport(child);
            return child;
          };
        };
        attachForkSupport(page);
        return page;
      };
      return ctx;
    },
  };

  const router = createHybridEngineRouter({
    fastHttp,
    workerSpa,
    remoteCdp,
    firefoxBiDi,
    spaDomains: ["spa.example.test"],
    remoteCdpDomains: ["remote.example.test"],
    firefoxBiDiDomains: ["bidi.example.test"],
  });

  const ctx = await router.createContext("quad-routing");

  // 1. Pre-flight remote-cdp and firefox-bidi
  const remotePage = await ctx.newPage("https://remote.example.test/home");
  assert.equal(remotePage.engineKind, "remote-cdp");

  const bidiPage = await ctx.newPage("https://bidi.example.test/home");
  assert.equal(bidiPage.engineKind, "firefox-bidi");

  // 2. Hard-boundary escalation from fast-http when chrome-cdp is absent -> falls back to remote-cdp
  const escPage = await ctx.newPage("https://plain.example.test/start");
  assert.equal(escPage.engineKind, "fast-http");
  await escPage.navigate("https://plain.example.test/needs-tier2");
  assert.equal(escPage.engineKind, "remote-cdp");

  // 3. fork(opts) + inspectWriteBarrier() + commitWriteBarrierMutations() + discardFork()
  const spaPage = await ctx.newPage("https://spa.example.test/checkout");
  assert.equal(spaPage.engineKind, "worker-spa");

  const forkA = await spaPage.fork({
    writeBarrier: "block",
    speculativeBranchId: "tot-a",
  });
  assert.equal(forkA.engineKind, "worker-spa");
  assert.notEqual(forkA.id, spaPage.id);
  const reportA = await forkA.inspectWriteBarrier();
  assert.equal(reportA.branchId, "tot-a");
  assert.equal(reportA.blockedCount, 1);
  const discardedA = await forkA.discardFork();
  assert.equal(discardedA.discarded, true);
  assert.equal(discardedA.mutations[0].status, "discarded");

  const forkB = await spaPage.fork({
    writeBarrier: "block",
    speculativeBranchId: "tot-b",
  });
  const commitRes = await forkB.commitWriteBarrierMutations({
    ids: ["mut-1"],
    discardAfterCommit: true,
  });
  assert.equal(commitRes.committed, 1);
  assert.equal(commitRes.failed, 0);
  const reportB = await forkB.inspectWriteBarrier();
  assert.equal(reportB.committedCount, 1);
  assert.equal(reportB.discarded, true);

  // Unsupported page throws clear error on inspectWriteBarrier
  await assert.rejects(
    () => remotePage.inspectWriteBarrier(),
    /does not support inspectWriteBarrier/,
  );

  const telemetry = router.getTelemetry();
  assert.equal(telemetry.remoteCdpCount, 2);
  assert.equal(telemetry.firefoxBiDiCount, 1);
  assert.equal(telemetry.forkCount, 2);
  assert.ok(telemetry.avgForkMs >= 0);

  await ctx.close();
});

test("HybridEngineRouter healthCheck() aggregates status across all 6 mounted engine kinds", async () => {
  const fastHttp = createMockFastHttpEngine();
  const workerSpa = createMockPluggableEngine("worker-spa");
  const chrome = createFakeChromeHarness();
  const remoteCdp = createMockPluggableEngine("remote-cdp");
  const firefoxBiDi = createMockPluggableEngine("firefox-bidi");
  const baseExt = createMockPluggableEngine("external-proc");
  const externalProc = {
    ...baseExt,
    async healthCheck() {
      return { ok: false, detail: "pool saturated", estimatedMemoryMb: 48 };
    },
  };

  const router = createHybridEngineRouter({
    fastHttp,
    workerSpa,
    chromeCdp: chrome.engine,
    remoteCdp,
    firefoxBiDi,
    externalProc,
  });

  const health = await router.healthCheck();
  assert.deepEqual(Object.keys(health).sort(), [
    "chrome-cdp",
    "external-proc",
    "fast-http",
    "firefox-bidi",
    "remote-cdp",
    "worker-spa",
  ]);
  assert.equal(health["fast-http"].ok, true);
  assert.equal(health["worker-spa"].ok, true);
  assert.equal(health["chrome-cdp"].ok, true);
  assert.equal(health["remote-cdp"].ok, true);
  assert.equal(health["firefox-bidi"].ok, true);
  assert.equal(health["external-proc"].ok, false);
  assert.equal(health["external-proc"].detail, "pool saturated");
});

test("HybridEngineRouter dispose() cleans up all mounted engines with dispose() idempotently", async () => {
  const fastHttp = createMockFastHttpEngine();
  let remoteDisposeCount = 0;
  let bidiDisposeCount = 0;

  const remoteCdp = {
    ...createMockPluggableEngine("remote-cdp"),
    async dispose() {
      remoteDisposeCount += 1;
    },
  };
  const firefoxBiDi = {
    ...createMockPluggableEngine("firefox-bidi"),
    async dispose() {
      bidiDisposeCount += 1;
    },
  };

  const router = createHybridEngineRouter({
    fastHttp,
    remoteCdp,
    firefoxBiDi,
  });

  await router.dispose();
  await router.dispose();
  assert.equal(remoteDisposeCount, 2);
  assert.equal(bidiDisposeCount, 2);
});

test("HybridEngineRouter falls back sequentially to firefox-bidi -> external-proc when chrome-cdp and remote-cdp are absent", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: (url) =>
      url.includes("/waf")
        ? {
            shouldEscalate: true,
            reason: "waf_challenge",
            confidence: 0.96,
            detail: "WAF gate",
            signals: ["waf"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });
  const firefoxBiDi = createMockPluggableEngine("firefox-bidi", {
    onInspectEscalation: (url) =>
      url.includes("/needs-ext")
        ? {
            shouldEscalate: true,
            reason: "unsupported_api",
            confidence: 0.91,
            detail: "Requires external engine",
            signals: ["unsupported"],
            recommendedTarget: "chrome-cdp",
          }
        : undefined,
  });
  const externalProc = createMockPluggableEngine("external-proc");

  // 1. With firefoxBiDi + externalProc (no chrome-cdp, no remote-cdp):
  //    fast-http -> firefox-bidi -> external-proc
  const router1 = createHybridEngineRouter({
    fastHttp,
    firefoxBiDi,
    externalProc,
  });
  const ctx1 = await router1.createContext("fallback-bidi-ext");
  const p1 = await ctx1.newPage();
  const nav1 = await p1.navigate("https://app.example.test/waf-only");
  assert.equal(p1.engineKind, "firefox-bidi");
  assert.equal(nav1.engine, "firefox-bidi");

  const p2 = await ctx1.newPage();
  const nav2 = await p2.navigate("https://app.example.test/waf/needs-ext");
  assert.equal(p2.engineKind, "external-proc");
  assert.equal(nav2.engine, "external-proc");
  assert.deepEqual(
    p2.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
    [
      ["fast-http", "firefox-bidi"],
      ["firefox-bidi", "external-proc"],
    ],
  );
  await ctx1.close();

  // 2. With only externalProc as Tier-2: fast-http -> external-proc directly
  const router2 = createHybridEngineRouter({
    fastHttp,
    externalProc,
  });
  const ctx2 = await router2.createContext("fallback-ext-only");
  const p3 = await ctx2.newPage();
  await p3.navigate("https://app.example.test/waf");
  assert.equal(p3.engineKind, "external-proc");
  await ctx2.close();
});

test("HybridEngineRouter accumulates telemetry.forkCount and avgForkMs across multiple fork() calls", async () => {
  const baseWorkerSpa = createMockPluggableEngine("worker-spa");
  const workerSpa = {
    ...baseWorkerSpa,
    async createContext(name, ctxOpts) {
      const ctx = await baseWorkerSpa.createContext(name, ctxOpts);
      const origNewPage = ctx.newPage.bind(ctx);
      ctx.newPage = async (url) => {
        const page = await origNewPage(url);
        page.fork = async () => {
          await new Promise((r) => setTimeout(r, 8));
          return origNewPage(await page.url());
        };
        return page;
      };
      return ctx;
    },
  };

  const router = createHybridEngineRouter({
    workerSpa,
    spaDomains: ["spa-fork.test"],
  });
  const ctx = await router.createContext("fork-telemetry");
  const parent = await ctx.newPage("https://spa-fork.test/app");

  const children = [];
  for (let i = 0; i < 4; i += 1) {
    const child = await parent.fork({ speculativeBranchId: `b-${i}` });
    assert.notEqual(child.id, parent.id);
    children.push(child);
  }

  const telemetry = router.getTelemetry();
  assert.equal(telemetry.forkCount, 4);
  assert.ok(
    telemetry.avgForkMs >= 4,
    `Expected avgForkMs >= 4ms for 8ms simulated forks, got ${telemetry.avgForkMs}`,
  );
  assert.equal((await ctx.listPages()).length, 5);

  for (const child of children) {
    await child.close();
  }
  assert.equal((await ctx.listPages()).length, 1);
  await ctx.close();
});

test("RoutedEnginePage.fork() falls back to dehydrate()+importBundle() and rejects unsupported write-barrier calls", async () => {
  const fastHttp = createMockFastHttpEngine({
    cookies: [
      {
        name: "sid",
        value: "fallback_fork_cookie",
        domain: "app.example.com",
        path: "/",
        httpOnly: true,
      },
    ],
  });
  const remoteCdp = createMockPluggableEngine("remote-cdp");

  const router = createHybridEngineRouter({
    fastHttp,
    remoteCdp,
  });
  const ctx = await router.createContext("fork-fallback");
  const page = await ctx.newPage("https://app.example.com/profile");
  assert.equal(page.engineKind, "fast-http");

  const forked = await page.fork();
  assert.notEqual(forked.id, page.id);
  assert.equal(forked.engineKind, "remote-cdp");
  const dehydrated = await forked.dehydrate();
  assert.equal(dehydrated.cookies[0].value, "fallback_fork_cookie");
  assert.equal(router.getTelemetry().forkCount, 1);

  await assert.rejects(
    () => page.commitWriteBarrierMutations(),
    /does not support commitWriteBarrierMutations/,
  );
  await assert.rejects(
    () => page.discardFork(),
    /does not support discardFork/,
  );

  await ctx.close();
});

test("resolveEscalationTarget respects preferredTarget and RoutedEnginePage blocks cyclic escalation via visited set", async () => {
  const all = new Set([
    "fast-http",
    "worker-spa",
    "remote-cdp",
    "firefox-bidi",
    "external-proc",
  ]);

  // preferredTarget === fromKind returns self (no-op)
  assert.equal(
    resolveEscalationTarget(
      "remote-cdp",
      {
        shouldEscalate: true,
        reason: "explicit",
        confidence: 1,
        detail: "already on remote-cdp",
        signals: [],
        recommendedTarget: "remote-cdp",
      },
      all,
    ),
    "remote-cdp",
  );

  // preferredTarget remote-cdp wins over worker-spa on fast-http JS signal when available
  assert.equal(
    resolveEscalationTarget(
      "fast-http",
      {
        shouldEscalate: true,
        reason: "js_hydration_required",
        confidence: 0.9,
        detail: "Prefer remote-cdp",
        signals: [],
        recommendedTarget: "remote-cdp",
      },
      all,
    ),
    "remote-cdp",
  );

  // Cyclic escalation: fast-http -> remote-cdp -> firefox-bidi -> remote-cdp (blocked by visited set)
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "waf_challenge",
      confidence: 0.95,
      detail: "Prefer remote-cdp",
      signals: ["waf"],
      recommendedTarget: "remote-cdp",
    }),
  });
  const remoteCdp = createMockPluggableEngine("remote-cdp", {
    onInspectEscalation: () => ({
      shouldEscalate: true,
      reason: "unsupported_api",
      confidence: 0.92,
      detail: "Escalate to firefox-bidi",
      signals: ["api"],
      recommendedTarget: "firefox-bidi",
    }),
  });
  const firefoxBiDi = createMockPluggableEngine("firefox-bidi", {
    onInspectEscalation: () => ({
      shouldEscalate: true,
      reason: "policy_override",
      confidence: 0.9,
      detail: "Cycle back to remote-cdp",
      signals: ["cycle"],
      recommendedTarget: "remote-cdp",
    }),
  });

  const router = createHybridEngineRouter({
    fastHttp,
    remoteCdp,
    firefoxBiDi,
  });
  const ctx = await router.createContext("cycle-guard");
  const page = await ctx.newPage();
  const nav = await page.navigate("https://cycle.example.test/start");
  assert.equal(page.engineKind, "firefox-bidi");
  assert.equal(nav.engine, "firefox-bidi");
  assert.deepEqual(
    page.escalationHistory.map((e) => [e.fromEngine, e.toEngine]),
    [
      ["fast-http", "remote-cdp"],
      ["remote-cdp", "firefox-bidi"],
    ],
  );

  await ctx.close();
});

test("HybridEngineRouter clears resolved escalation hints and uses predictive cache for repeat visits", async () => {
  const fastHttp = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "js_hydration_required",
      confidence: 0.92,
      detail: "Empty SPA shell",
      signals: ["spa:empty_mount"],
      recommendedTarget: "worker-spa",
    }),
  });
  const workerSpa = createMockPluggableEngine("worker-spa");
  const chrome = createMockPluggableEngine("chrome-cdp");

  const router = createHybridEngineRouter({
    fastHttp,
    workerSpa,
    chromeCdp: chrome,
  });

  // 1. First visit escalates fast-http -> worker-spa cleanly without leaking stale shouldEscalate: true
  const ctx1 = await router.createContext("pred-1");
  const page1 = await ctx1.newPage();
  const nav1 = await page1.navigate("https://app.example.test/catalog?run=1");
  assert.equal(page1.engineKind, "worker-spa");
  assert.equal(nav1.engine, "worker-spa");
  assert.equal(nav1.escalation?.shouldEscalate, false);
  assert.equal(nav1.escalation?.reason, "js_hydration_required");
  assert.equal(
    router.getPredictiveRoute("https://app.example.test/catalog")?.engine,
    "worker-spa",
  );

  // 2. Second visit with different query skips Tier-0 via predictive cache directly to worker-spa
  const page2 = await ctx1.newPage("https://app.example.test/catalog?run=2");
  assert.equal(page2.engineKind, "worker-spa");
  assert.equal(page2.escalationHistory.length, 0);
  const telemetry = router.getTelemetry();
  assert.equal(telemetry.escalatedCount, 1);
  assert.ok(telemetry.predictiveHitCount >= 1);

  // 3. Explicit preference overrides predictive cache cleanly in pre-flight decideRoute
  assert.equal(
    router.decideRoute("https://app.example.test/catalog?run=3", "fast-http")
      .selected,
    "fast-http",
  );

  // 4. Cyclic escalation stops cleanly within MAX_ESCALATION_HOPS and preserves unresolved shouldEscalate: true
  const fastToChrome = createMockFastHttpEngine({
    onNavigateEscalation: () => ({
      shouldEscalate: true,
      reason: "bot_interstitial",
      confidence: 0.9,
      detail: "Needs chrome-cdp",
      signals: ["turnstile"],
      recommendedTarget: "chrome-cdp",
    }),
  });
  const chromeCyclic = createMockPluggableEngine("chrome-cdp", {
    onInspectEscalation: () => ({
      shouldEscalate: true,
      reason: "policy_override",
      confidence: 0.9,
      detail: "Cycle back to fast-http",
      signals: ["cycle"],
      recommendedTarget: "fast-http",
    }),
  });
  const unresolvedRouter = createHybridEngineRouter({
    fastHttp: fastToChrome,
    chromeCdp: chromeCyclic,
  });
  const uCtx = await unresolvedRouter.createContext("pred-unresolved");
  const uPage = await uCtx.newPage();
  const uNav = await uPage.navigate("https://app.example.test/needs-tier2");
  assert.equal(uNav.engine, "chrome-cdp");
  assert.equal(uNav.escalation?.shouldEscalate, true);
  assert.equal(uNav.escalation?.reason, "policy_override");

  await uCtx.close();
  await ctx1.close();
});

test("HybridEngineRouter demotes worker-spa to fast-http across routes while preserving cookies and storage", async () => {
  const importedBundles = [];
  const baseFastHttp = createMockFastHttpEngine({
    cookies: [
      {
        name: "sid",
        value: "s-42",
        domain: "shop.example.test",
        path: "/",
      },
    ],
    storage: {
      version: 1,
      origins: [
        {
          origin: "https://shop.example.test",
          localStorage: [{ name: "cart", value: "item-9" }],
          sessionStorage: [{ name: "step", value: "2" }],
        },
      ],
    },
    onNavigateEscalation: (nextUrl) =>
      nextUrl.includes("/spa-app")
        ? {
            shouldEscalate: true,
            reason: "csr_shell",
            confidence: 0.9,
            detail: "SPA route needs worker-spa",
            signals: ["csr"],
            recommendedTarget: "worker-spa",
          }
        : undefined,
  });
  const fastHttp = {
    ...baseFastHttp,
    async createContext(name, ctxOpts) {
      const c = await baseFastHttp.createContext(name, ctxOpts);
      const origImport = c.importBundle.bind(c);
      return {
        ...c,
        async importBundle(bundle) {
          importedBundles.push(structuredClone(bundle));
          return origImport(bundle);
        },
      };
    },
  };
  const workerSpa = createMockPluggableEngine("worker-spa");
  const router = createHybridEngineRouter({ fastHttp, workerSpa });
  const ctx = await router.createContext("cross-route-demote");
  const page = await ctx.newPage();

  // First navigation escalates fast-http -> worker-spa on /spa-app
  const spaNav = await page.navigate("https://shop.example.test/spa-app");
  assert.equal(spaNav.engine, "worker-spa");
  assert.equal(page.engineKind, "worker-spa");

  // Same-route query navigation keeps existing worker-spa page
  const sameRouteNav = await page.navigate(
    "https://shop.example.test/spa-app?tab=2",
  );
  assert.equal(sameRouteNav.engine, "worker-spa");
  assert.equal(page.engineKind, "worker-spa");

  // Cross-route navigation to a static path demotes back to fast-http with state intact
  const crossRouteNav = await page.navigate(
    "https://shop.example.test/static-faq",
  );
  assert.equal(crossRouteNav.engine, "fast-http");
  assert.equal(page.engineKind, "fast-http");
  assert.equal(importedBundles.length, 1);
  assert.equal(importedBundles[0].cookies?.[0]?.name, "sid");
  assert.equal(importedBundles[0].cookies?.[0]?.value, "s-42");
  assert.equal(
    importedBundles[0].storage?.origins?.[0]?.localStorage?.[0]?.value,
    "item-9",
  );
  assert.ok(
    page.escalationHistory.some(
      (entry) =>
        entry.fromEngine === "worker-spa" &&
        entry.toEngine === "fast-http" &&
        entry.reason === "policy_override",
    ),
  );

  await ctx.close();
});
