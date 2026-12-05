// Settle detection: network, navigation and DOM quiet, with a hard cap.

export type SettleOption = boolean | { quietMs?: number; maxMs?: number };
export type SettleSettings = { quietMs: number; maxMs: number };
export type SettleResult = {
  settled: boolean;
  reason:
    | "no-activity"
    | "quiet"
    | "navigation"
    | "dialog"
    | "timeout-network"
    | "timeout-dom";
  waitedMs: number;
  inflight: string[];
  mutations: number;
  domUnavailable?: boolean;
  domNoise?: boolean;
  networkUnavailable?: boolean;
};

const trackingHosts = new Set([
  "google-analytics.com",
  "googletagmanager.com",
  "segment.io",
  "segment.com",
  "mixpanel.com",
  "clarity.ms",
  "doubleclick.net",
  "hotjar.com",
  "sentry.io",
  "sentry-cdn.com",
  "facebook.net",
  "bat.bing.com",
]);
const ignoredTypes = new Set(["WebSocket", "EventSource", "Ping", "Media"]);
const longPollMs = 1500;
const domTimeoutMs = 300;
const networkTimeoutMs = 300;

export function resolveSettleSettings(
  option: SettleOption | undefined,
  env: NodeJS.ProcessEnv = process.env,
  budgetMs?: number,
): SettleSettings | null {
  if (env.EGO_BROWSER_SETTLE === "0") return null;
  const enabled =
    option === true ||
    (typeof option === "object" && option !== null) ||
    env.EGO_BROWSER_SETTLE === "1";
  if (!enabled) return null;
  const object = typeof option === "object" && option ? option : {};
  const quietRaw =
    object.quietMs ?? (Number(env.EGO_BROWSER_SETTLE_QUIET_MS) || 200);
  const quietMs = Number.isFinite(quietRaw) ? clamp(quietRaw, 150, 300) : 200;
  let maxRaw = object.maxMs ?? (Number(env.EGO_BROWSER_SETTLE_MAX_MS) || 5000);
  if (!Number.isFinite(maxRaw)) maxRaw = 5000;
  let maxMs = Math.max(1, maxRaw);
  if (Number.isFinite(budgetMs) && (budgetMs as number) > 0)
    maxMs = Math.min(maxMs, budgetMs as number);
  return { quietMs, maxMs };
}

function clamp(value: number, min: number, max: number) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, number));
}

export type SettleRequest = {
  requestId: string;
  url?: string;
  type?: string;
  startedAt: number;
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** A request that does not keep the page busy for settle purposes. */
export function settleRelevantRequest(
  request: SettleRequest,
  now: number,
  settleStartedAt = 0,
): boolean {
  if (request.type && ignoredTypes.has(request.type)) return false;
  const url = request.url ?? "";
  if (/^(?:data|blob):/i.test(url)) return false;
  const host = hostOf(url);
  for (const denied of trackingHosts)
    if (host === denied || host.endsWith(`.${denied}`)) return false;
  // Only requests that predate this settle call become background long polls;
  // a slow request started by the action itself still counts.
  if (
    request.startedAt &&
    request.startedAt < settleStartedAt &&
    now - request.startedAt > longPollMs
  )
    return false;
  return true;
}

export type SettleObservation = {
  now: number;
  startedAt: number;
  inflight: number;
  networkActiveSinceStart: boolean;
  navigationChanged: boolean;
  domMutations: number;
  domQuietMs: number;
  domNoise: boolean;
  domUnavailable: boolean;
  domTimedOut?: boolean;
  hydrating?: boolean;
  dialog: boolean;
};

/** Pure decision: null keeps waiting. */
export function decideSettle(
  observation: SettleObservation,
  settings: SettleSettings,
): { settled: boolean; reason: SettleResult["reason"] } | null {
  if (observation.dialog) return { settled: true, reason: "dialog" };
  const elapsed = observation.now - observation.startedAt;
  const awaitingHydration =
    observation.hydrating === true && elapsed < Math.min(450, settings.maxMs);
  if (
    elapsed >= 100 &&
    !awaitingHydration &&
    !observation.networkActiveSinceStart &&
    !observation.domUnavailable &&
    observation.inflight === 0 &&
    observation.domMutations === 0 &&
    !observation.navigationChanged
  )
    return { settled: true, reason: "no-activity" };
  const domQuiet = observation.domTimedOut
    ? false
    : observation.domUnavailable ||
      observation.domNoise ||
      observation.domQuietMs >= settings.quietMs;
  if (
    elapsed >= 100 &&
    !awaitingHydration &&
    observation.inflight === 0 &&
    domQuiet
  ) {
    if (observation.navigationChanged)
      return { settled: true, reason: "navigation" };
    return { settled: true, reason: "quiet" };
  }
  if (elapsed >= settings.maxMs)
    return {
      settled: false,
      reason:
        observation.inflight > 0 || observation.networkActiveSinceStart
          ? "timeout-network"
          : "timeout-dom",
    };
  return null;
}

const armScript = `(() => {
  const key = "__egoSettleState";
  let state = window[key];
  if (!state) {
    state = { mutations: 0, batches: 0, last: performance.now(), unavailable: false };
    try {
      const observer = new MutationObserver((records) => {
        state.mutations += records.length;
        state.batches += 1;
        state.last = performance.now();
      });
      observer.observe(document, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "aria-hidden", "aria-expanded", "aria-selected", "aria-checked",
          "aria-disabled", "hidden", "disabled", "value", "checked",
          "class", "style"
        ]
      });
      state.observer = observer;
      window[key] = state;
    } catch (error) {
      state.unavailable = true;
      window[key] = state;
    }
  }
  const selector = "a,button,input,select,textarea,[role='button'],[role='textbox'],[role='combobox']";
  const hasInteractiveIn = (node) => {
    if (!node || typeof node.querySelector !== "function") return false;
    if (node.querySelector(selector)) return true;
    const stack = [node];
    while (stack.length > 0) {
      const cur = stack.pop();
      const all = typeof cur.querySelectorAll === "function" ? cur.querySelectorAll("*") : [];
      for (let i = 0; i < all.length; i += 1) {
        const sr = all[i].shadowRoot;
        if (sr) {
          if (sr.querySelector(selector)) return true;
          stack.push(sr);
        }
      }
    }
    return false;
  };
  const root = document.documentElement || document.body;
  const interactive = hasInteractiveIn(root);
  const textLen =
    document.body && document.body.innerText
      ? document.body.innerText.trim().length
      : 0;
  const busy = !!document.querySelector('[aria-busy="true"],[data-loading="true"]');
  const hasScripts = !!(document.scripts && document.scripts.length > 0);
  const hydrating = busy || (!interactive && textLen < 160 && hasScripts);
  return {
    mutations: state.mutations,
    batches: state.batches,
    last: state.last,
    now: performance.now(),
    unavailable: !!state.unavailable,
    hydrating,
  };
})()`;

export type DomSample = {
  mutations: number;
  batches: number;
  last: number;
  now: number;
  unavailable: boolean;
  timedOut?: boolean;
  hydrating?: boolean;
};
export type SettleServices = {
  cdp(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<any>;
  pageNetworkSessions(sessionId: string): Promise<string[]>;
  pendingDialog(sessionId: string): unknown;
};

const preArmed = new Map<string, DomSample>();

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T) {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

async function readDom(
  services: SettleServices,
  sessionId: string,
): Promise<DomSample> {
  const fallback: DomSample = {
    mutations: 0,
    batches: 0,
    last: 0,
    now: 0,
    unavailable: true,
    timedOut: true,
  };
  try {
    const timedOut = Symbol("dom-timeout");
    const result = await withTimeout(
      services.cdp(
        "Runtime.evaluate",
        { expression: armScript, returnByValue: true, awaitPromise: false },
        sessionId,
      ),
      domTimeoutMs,
      timedOut,
    );
    if (result === timedOut) return fallback;
    const value = (result as any)?.result?.value;
    if (!value || typeof value !== "object")
      return { ...fallback, timedOut: false };
    return {
      mutations: Number(value.mutations) || 0,
      batches: Number(value.batches) || 0,
      last: Number(value.last) || 0,
      now: Number(value.now) || 0,
      unavailable: value.unavailable === true,
      hydrating: value.hydrating === true,
    };
  } catch {
    return { ...fallback, timedOut: false };
  }
}

/** Install/reset the page observer before the action runs. */
export async function armSettle(
  services: SettleServices,
  sessionId: string,
): Promise<DomSample> {
  const sample = await readDom(services, sessionId);
  preArmed.set(sessionId, sample);
  return sample;
}

export function takeArmedSettle(sessionId: string): DomSample | undefined {
  const sample = preArmed.get(sessionId);
  preArmed.delete(sessionId);
  return sample;
}

function sanitizeInflightUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

/**
 * Wait for the page to settle. Dialog checks run before any CDP call, and DOM
 * and network reads are raced with a short timeout so a modal cannot stall the
 * loop. Polls every 50 ms; the caller owns the Page gate.
 */
export async function settlePage(
  services: SettleServices,
  sessionId: string,
  settings: SettleSettings,
  activity: (sessionIds: string[]) => {
    tracking: boolean;
    inflight: SettleRequest[];
    lastActivityAt: number;
    navigationEpoch: number;
    pendingDialog: boolean;
  },
  options: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<SettleResult> {
  // Must share the runtime clock: activity timestamps are stamped via
  // state.now(), and comparing them against a different epoch never matches.
  const now = options.now ?? (() => Date.now());
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let networkUnavailable = false;
  const dialogResult = (waitedMs: number): SettleResult => ({
    settled: true,
    reason: "dialog",
    waitedMs,
    inflight: [],
    mutations: 0,
    ...(networkUnavailable ? { networkUnavailable: true } : {}),
  });
  if (services.pendingDialog(sessionId)) return dialogResult(0);
  const startedAt = now();
  let armed =
    takeArmedSettle(sessionId) ?? (await armSettle(services, sessionId));
  let armedEpoch = 0;
  let startEpoch: number | undefined;
  let domFailures = 0;
  let domNoise = false;
  let noiseWindows = 0;
  let lastNoiseSampleAt = startedAt;
  let lastNoiseBatches = armed.batches;
  const mutationHistory: Array<{ at: number; batches: number }> = [];
  let lastInflight: string[] = [];
  let mutations = 0;

  for (;;) {
    // Pending dialogs block Runtime.evaluate; decide before any CDP call.
    if (services.pendingDialog(sessionId)) {
      return {
        settled: true,
        reason: "dialog",
        waitedMs: now() - startedAt,
        inflight: lastInflight,
        mutations,
        ...(domFailures >= 2 ? { domUnavailable: true } : {}),
        ...(domNoise ? { domNoise: true } : {}),
        ...(networkUnavailable ? { networkUnavailable: true } : {}),
      };
    }
    await sleep(50);
    if (services.pendingDialog(sessionId))
      return dialogResult(now() - startedAt);
    const current = now();
    const sessions = await withTimeout(
      services.pageNetworkSessions(sessionId),
      networkTimeoutMs,
      [] as string[],
    );
    const snapshot = activity(sessions);
    if (!snapshot.tracking) networkUnavailable = true;
    if (startEpoch === undefined) {
      startEpoch = snapshot.navigationEpoch;
      armedEpoch = snapshot.navigationEpoch;
    }
    const relevant = snapshot.inflight.filter((request) =>
      settleRelevantRequest(request, current, startedAt),
    );
    lastInflight = relevant.map((request) =>
      sanitizeInflightUrl(request.url ?? request.requestId),
    );

    if (snapshot.navigationEpoch !== armedEpoch) {
      // A new document has its own observer and counters.
      armedEpoch = snapshot.navigationEpoch;
      armed = await armSettle(services, sessionId);
      mutationHistory.length = 0;
      noiseWindows = 0;
      domNoise = false;
      domFailures = 0;
      lastNoiseSampleAt = current;
      lastNoiseBatches = armed.batches;
    }

    const dom = await readDom(services, sessionId);
    if (dom.timedOut) domFailures = 2;
    else if (dom.unavailable) domFailures += 1;
    else domFailures = 0;
    mutations = Math.max(0, dom.mutations - armed.mutations);
    mutationHistory.push({ at: current, batches: dom.batches });
    while (mutationHistory.length > 1 && current - mutationHistory[0].at > 1000)
      mutationHistory.shift();
    // Noise is judged on event batches, only after a full second, and must
    // repeat in two consecutive windows before it is trusted.
    if (current - startedAt >= 1000) {
      if (current - lastNoiseSampleAt >= 1000) {
        const batchDelta = Math.max(0, dom.batches - lastNoiseBatches);
        noiseWindows = batchDelta >= 5 ? noiseWindows + 1 : 0;
        domNoise = noiseWindows >= 2;
        lastNoiseBatches = dom.batches;
        lastNoiseSampleAt = current;
      }
    }
    const decision = decideSettle(
      {
        now: current,
        startedAt,
        inflight: relevant.length,
        networkActiveSinceStart:
          snapshot.lastActivityAt > startedAt && relevant.length > 0,
        navigationChanged: snapshot.navigationEpoch !== startEpoch,
        domMutations: mutations,
        domQuietMs: dom.unavailable ? 0 : Math.max(0, dom.now - dom.last),
        domNoise,
        domUnavailable: domFailures >= 2,
        domTimedOut: dom.timedOut === true,
        hydrating: dom.hydrating === true,
        dialog: snapshot.pendingDialog,
      },
      settings,
    );
    if (decision)
      return {
        ...decision,
        waitedMs: current - startedAt,
        inflight: lastInflight,
        mutations,
        ...(domFailures >= 2 ? { domUnavailable: true } : {}),
        ...(domNoise ? { domNoise: true } : {}),
        ...(networkUnavailable ? { networkUnavailable: true } : {}),
      };
  }
}
