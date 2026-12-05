import { escalatePage, type EscalatePageResult } from "./escalation.js";
import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  CreateContextOptions,
  EscalationEvent,
} from "./spi.js";
import type { EngineNavigateOpts } from "./spi-helpers.js";
import type {
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EnginePreference,
  EngineRouteDecision,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EscalationReason,
  EscalationSentinelResult,
  ForkOptions,
  ForkWriteBarrierReport,
  PortableSessionBundle,
  QuiescenceMetrics,
  SemanticActionCommand,
  WriteBarrierCommitResult,
} from "./types.js";

export const DEFAULT_HEAVY_JS_DOMAINS: readonly string[] = [
  "figma.com",
  "accounts.google.com",
  "checkout.stripe.com",
  "docs.google.com",
  "miro.com",
  "canva.com",
  "notion.so",
  "linear.app",
  "web.whatsapp.com",
  "discord.com",
];

const DEFAULT_SAVED_MEMORY_PER_TIER0_PAGE_MB = 180;
const DEFAULT_SAVED_MEMORY_PER_TIER1_PAGE_MB = 135;
const MAX_ESCALATION_HOPS = 2;

export const HARD_BOUNDARY_ESCALATION_REASONS: ReadonlySet<EscalationReason> =
  new Set<EscalationReason>([
    "waf_challenge",
    "canvas_or_webgl",
    "rich_editor",
    "human_gate",
    "unsupported_api",
    "explicit",
  ]);

export const JS_SOLVABLE_ESCALATION_REASONS: ReadonlySet<EscalationReason> =
  new Set<EscalationReason>([
    "js_hydration_required",
    "empty_interactive_tree",
  ]);

export class EscalationUnavailableError extends Error {
  readonly code = "CAIRN_ESCALATION_TARGET_UNAVAILABLE";
  readonly targetEngine: EngineKind;
  readonly reason: EscalationReason;

  constructor(
    targetEngine: EngineKind,
    reason: EscalationReason,
    detail: string,
  ) {
    super(
      `Escalation required (${reason}: ${detail}), but target engine "${targetEngine}" is not registered`,
    );
    this.name = "EscalationUnavailableError";
    this.targetEngine = targetEngine;
    this.reason = reason;
  }
}

export interface EngineRouteOptions {
  heavyJsDomains?: readonly (string | RegExp)[];
  fastHttpDomains?: readonly (string | RegExp)[];
  spaDomains?: readonly (string | RegExp)[];
  remoteCdpDomains?: readonly (string | RegExp)[];
  firefoxBiDiDomains?: readonly (string | RegExp)[];
  externalProcDomains?: readonly (string | RegExp)[];
}

export interface HybridEngineRouterOptions {
  engines?: Partial<Record<EngineKind, CairnEngine>>;
  fastHttp?: CairnEngine;
  workerSpa?: CairnEngine;
  chromeCdp?: CairnEngine;
  remoteCdp?: CairnEngine;
  firefoxBiDi?: CairnEngine;
  externalProc?: CairnEngine;
  defaultPreference?: EnginePreference;
  predictiveRouting?: boolean;
  predictiveCacheMaxEntries?: number;
  heavyJsDomains?: readonly (string | RegExp)[];
  fastHttpDomains?: readonly (string | RegExp)[];
  spaDomains?: readonly (string | RegExp)[];
  remoteCdpDomains?: readonly (string | RegExp)[];
  firefoxBiDiDomains?: readonly (string | RegExp)[];
  externalProcDomains?: readonly (string | RegExp)[];
  savedMemoryPerTier0Mb?: number;
  savedMemoryPerTier1Mb?: number;
}

export interface PredictiveRouteEntry {
  engine: EngineKind;
  reason: string;
  hits: number;
  updatedAt: number;
}

export function normalizePredictiveRouteKey(rawUrl: string): string | null {
  if (!rawUrl || rawUrl === "about:blank") return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export interface RouterTelemetrySnapshot {
  tier0Count: number;
  tier1Count: number;
  tier0ToTier1Count: number;
  tier1ToTier2Count: number;
  remoteCdpCount: number;
  firefoxBiDiCount: number;
  externalProcCount: number;
  escalatedCount: number;
  directChromeCount: number;
  predictiveHitCount: number;
  forkCount: number;
  avgForkMs: number;
  totalEscalationMs: number;
  avgEscalationMs: number;
  savedMemoryMbEst: number;
  escalationHistory: EscalationEvent[];
}

function matchesDomainPattern(urlObj: URL, pattern: string | RegExp): boolean {
  if (pattern instanceof RegExp) {
    return pattern.test(urlObj.href) || pattern.test(urlObj.hostname);
  }
  const normalized = String(pattern).trim().toLowerCase();
  if (!normalized) return false;
  const host = urlObj.hostname.toLowerCase();
  return host === normalized || host.endsWith(`.${normalized}`);
}

/**
 * Pre-flight engine classifier.
 * - Respects explicit `EnginePreference` overrides (`"fast-http"`, `"chrome-cdp"`, etc.).
 * - Routes known heavy-JS / WebGL / interactive auth domains straight to `"chrome-cdp"`.
 * - Routes standard `http:` / `https:` URLs under `"auto"` to `"fast-http"`.
 */
export function decideEngineRoute(
  url: string,
  preference: EnginePreference = "auto",
  options: EngineRouteOptions = {},
): EngineRouteDecision {
  if (preference !== "auto") {
    return {
      selected: preference,
      reason: `explicit preference: ${preference}`,
      preFlight: true,
    };
  }

  if (!url || url === "about:blank") {
    return {
      selected: "fast-http",
      reason: "blank initial URL defaults to fast-http",
      preFlight: true,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {
      selected: "chrome-cdp",
      reason: "unparseable URL routed to chrome-cdp",
      preFlight: true,
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      selected: "chrome-cdp",
      reason: `non-http(s) scheme (${parsed.protocol}) routed to chrome-cdp`,
      preFlight: true,
    };
  }

  const fastPatterns = options.fastHttpDomains ?? [];
  if (fastPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "fast-http",
      reason: `pre-flight fast-http domain allowlist match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  const externalProcPatterns = options.externalProcDomains ?? [];
  if (externalProcPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "external-proc",
      reason: `pre-flight external-proc domain match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  const remoteCdpPatterns = options.remoteCdpDomains ?? [];
  if (remoteCdpPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "remote-cdp",
      reason: `pre-flight remote-cdp domain match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  const firefoxBiDiPatterns = options.firefoxBiDiDomains ?? [];
  if (firefoxBiDiPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "firefox-bidi",
      reason: `pre-flight firefox-bidi domain match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  const spaPatterns = options.spaDomains ?? [];
  if (spaPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "worker-spa",
      reason: `pre-flight worker-spa domain match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  const heavyPatterns = options.heavyJsDomains ?? DEFAULT_HEAVY_JS_DOMAINS;
  if (heavyPatterns.some((p) => matchesDomainPattern(parsed, p))) {
    return {
      selected: "chrome-cdp",
      reason: `pre-flight heavy-JS/WebGL/auth domain match (${parsed.hostname})`,
      preFlight: true,
    };
  }

  return {
    selected: "fast-http",
    reason: "pre-flight auto default for standard http(s) URL",
    preFlight: true,
  };
}

export type EngineAvailability =
  | { hasEngine(kind: EngineKind): boolean }
  | ReadonlySet<EngineKind>
  | ((kind: EngineKind) => boolean);

function checkEngineAvailable(
  availability: EngineAvailability | undefined,
  kind: EngineKind,
): boolean {
  if (!availability) {
    return kind === "chrome-cdp";
  }
  if (typeof availability === "function") {
    return availability(kind);
  }
  if (availability instanceof Set) {
    return availability.has(kind);
  }
  return (availability as { hasEngine(k: EngineKind): boolean }).hasEngine(
    kind,
  );
}

const TIER2_FALLBACK_ORDER: readonly EngineKind[] = [
  "chrome-cdp",
  "remote-cdp",
  "firefox-bidi",
  "external-proc",
];

function pickTier2Target(
  has: (kind: EngineKind) => boolean,
  fromKind: EngineKind,
  preferredTarget?: EngineKind,
): EngineKind {
  if (
    preferredTarget &&
    preferredTarget !== fromKind &&
    preferredTarget !== "worker-spa" &&
    preferredTarget !== "fast-http" &&
    has(preferredTarget)
  ) {
    return preferredTarget;
  }
  for (const candidate of TIER2_FALLBACK_ORDER) {
    if (candidate !== fromKind && has(candidate)) {
      return candidate;
    }
  }
  if (
    preferredTarget &&
    preferredTarget !== fromKind &&
    preferredTarget !== "worker-spa" &&
    preferredTarget !== "fast-http"
  ) {
    return preferredTarget;
  }
  return "chrome-cdp";
}

/**
 * Resolve the next escalation target engine for quad-tier progressive routing:
 * - `fast-http` + JS-solvable signals (`js_hydration_required` / `empty_interactive_tree`)
 *   escalate to `worker-spa` when mounted (falling back through Tier-2:
 *   `chrome-cdp -> remote-cdp -> firefox-bidi -> external-proc`), unless a specific
 *   remote/BiDi/external preferredTarget is explicitly requested and available.
 * - Hard boundaries (`waf_challenge`, `canvas_or_webgl`, `rich_editor`, `human_gate`,
 *   `unsupported_api`, `explicit`) or escalations originating from `worker-spa` route
 *   to `preferredTarget` if available, else fall back in order:
 *   `chrome-cdp -> remote-cdp -> firefox-bidi -> external-proc`.
 */
export function resolveEscalationTarget(
  fromKind: EngineKind,
  hint: EscalationSentinelResult,
  availability?: EngineAvailability,
): EngineKind {
  const has = (kind: EngineKind) => checkEngineAvailable(availability, kind);
  const reason = hint.reason;
  const preferredTarget = hint.recommendedTarget;

  if (preferredTarget === fromKind) {
    return fromKind;
  }

  if (
    preferredTarget === "external-proc" &&
    fromKind !== "external-proc" &&
    has("external-proc")
  ) {
    return "external-proc";
  }

  if (
    fromKind === "fast-http" &&
    reason !== undefined &&
    JS_SOLVABLE_ESCALATION_REASONS.has(reason)
  ) {
    if (
      (preferredTarget === "remote-cdp" ||
        preferredTarget === "firefox-bidi") &&
      has(preferredTarget)
    ) {
      return preferredTarget;
    }
    if (has("worker-spa")) {
      return "worker-spa";
    }
    return pickTier2Target(has, fromKind, preferredTarget);
  }

  if (
    (reason !== undefined && HARD_BOUNDARY_ESCALATION_REASONS.has(reason)) ||
    fromKind === "worker-spa"
  ) {
    return pickTier2Target(has, fromKind, preferredTarget);
  }

  if (preferredTarget && preferredTarget !== fromKind) {
    if (preferredTarget === "worker-spa") {
      if (has("worker-spa")) return "worker-spa";
      return pickTier2Target(has, fromKind);
    }
    return pickTier2Target(has, fromKind, preferredTarget);
  }

  return pickTier2Target(has, fromKind);
}

class RouterTelemetryRecorder {
  tier0Count = 0;
  tier1Count = 0;
  tier0ToTier1Count = 0;
  tier1ToTier2Count = 0;
  remoteCdpCount = 0;
  firefoxBiDiCount = 0;
  externalProcCount = 0;
  tier0PageCount = 0;
  tier1PageCount = 0;
  tier0EscalatedOutCount = 0;
  tier1EscalatedOutCount = 0;
  escalatedCount = 0;
  directChromeCount = 0;
  predictiveHitCount = 0;
  forkCount = 0;
  totalForkMs = 0;
  totalEscalationMs = 0;
  readonly savedMemoryPerTier0Mb: number;
  readonly savedMemoryPerTier1Mb: number;
  readonly escalationHistory: EscalationEvent[] = [];

  constructor(
    savedMemoryPerTier0Mb = DEFAULT_SAVED_MEMORY_PER_TIER0_PAGE_MB,
    savedMemoryPerTier1Mb = DEFAULT_SAVED_MEMORY_PER_TIER1_PAGE_MB,
  ) {
    this.savedMemoryPerTier0Mb = savedMemoryPerTier0Mb;
    this.savedMemoryPerTier1Mb = savedMemoryPerTier1Mb;
  }

  recordTier0Page(): void {
    this.tier0PageCount += 1;
  }

  recordTier1Page(): void {
    this.tier1PageCount += 1;
  }

  recordTier0(): void {
    this.tier0Count += 1;
  }

  recordTier1(): void {
    this.tier1Count += 1;
  }

  recordRemoteCdp(): void {
    this.remoteCdpCount += 1;
  }

  recordFirefoxBiDi(): void {
    this.firefoxBiDiCount += 1;
  }

  recordExternalProc(): void {
    this.externalProcCount += 1;
  }

  recordDirectChrome(): void {
    this.directChromeCount += 1;
  }

  recordPredictiveHit(): void {
    this.predictiveHitCount += 1;
  }

  recordFork(elapsedMs: number): void {
    this.forkCount += 1;
    this.totalForkMs += elapsedMs;
  }

  recordEscalation(event: EscalationEvent): void {
    this.escalatedCount += 1;
    this.totalEscalationMs += event.elapsedMs;
    this.escalationHistory.push(event);

    if (event.fromEngine === "fast-http") {
      this.tier0EscalatedOutCount += 1;
      if (event.toEngine === "worker-spa") {
        this.tier0ToTier1Count += 1;
        this.tier1PageCount += 1;
        this.tier1Count += 1;
      } else if (event.toEngine === "remote-cdp") {
        this.remoteCdpCount += 1;
      } else if (event.toEngine === "firefox-bidi") {
        this.firefoxBiDiCount += 1;
      } else if (event.toEngine === "external-proc") {
        this.externalProcCount += 1;
      }
    } else if (event.fromEngine === "worker-spa") {
      this.tier1EscalatedOutCount += 1;
      this.tier1ToTier2Count += 1;
      if (event.toEngine === "remote-cdp") {
        this.remoteCdpCount += 1;
      } else if (event.toEngine === "firefox-bidi") {
        this.firefoxBiDiCount += 1;
      } else if (event.toEngine === "external-proc") {
        this.externalProcCount += 1;
      }
    } else if (event.toEngine === "remote-cdp") {
      this.remoteCdpCount += 1;
    } else if (event.toEngine === "firefox-bidi") {
      this.firefoxBiDiCount += 1;
    } else if (event.toEngine === "external-proc") {
      this.externalProcCount += 1;
    }
  }

  snapshot(): RouterTelemetrySnapshot {
    const avgEscalationMs =
      this.escalatedCount > 0
        ? Math.round((this.totalEscalationMs / this.escalatedCount) * 100) / 100
        : 0;
    const avgForkMs =
      this.forkCount > 0
        ? Math.round((this.totalForkMs / this.forkCount) * 100) / 100
        : 0;
    const netTier0Saved = Math.max(
      0,
      this.tier0PageCount - this.tier0EscalatedOutCount,
    );
    const netTier1Saved = Math.max(
      0,
      this.tier1PageCount - this.tier1EscalatedOutCount,
    );
    return {
      tier0Count: this.tier0Count,
      tier1Count: this.tier1Count,
      tier0ToTier1Count: this.tier0ToTier1Count,
      tier1ToTier2Count: this.tier1ToTier2Count,
      remoteCdpCount: this.remoteCdpCount,
      firefoxBiDiCount: this.firefoxBiDiCount,
      externalProcCount: this.externalProcCount,
      escalatedCount: this.escalatedCount,
      directChromeCount: this.directChromeCount,
      predictiveHitCount: this.predictiveHitCount,
      forkCount: this.forkCount,
      avgForkMs,
      totalEscalationMs: this.totalEscalationMs,
      avgEscalationMs,
      savedMemoryMbEst:
        netTier0Saved * this.savedMemoryPerTier0Mb +
        netTier1Saved * this.savedMemoryPerTier1Mb,
      escalationHistory: [...this.escalationHistory],
    };
  }
}

export class RoutedEnginePage implements CairnEnginePage {
  readonly id: string;
  readonly #router: HybridEngineRouter;
  readonly #context: RoutedEngineContext;
  readonly #telemetry: RouterTelemetryRecorder;
  readonly #preference: EnginePreference;
  readonly #proxyBindingId?: string;
  readonly #escalationHistory: EscalationEvent[] = [];
  #delegate: CairnEnginePage;
  #closed = false;

  constructor(
    id: string,
    initialDelegate: CairnEnginePage,
    router: HybridEngineRouter,
    context: RoutedEngineContext,
    telemetry: RouterTelemetryRecorder,
    opts: { preference?: EnginePreference; proxyBindingId?: string } = {},
  ) {
    this.id = id;
    this.#delegate = initialDelegate;
    this.#router = router;
    this.#context = context;
    this.#telemetry = telemetry;
    this.#preference = opts.preference ?? "auto";
    this.#proxyBindingId = opts.proxyBindingId;
  }

  get engineKind(): EngineKind {
    return this.#delegate.engineKind;
  }

  get capabilities(): EngineCapabilities {
    return this.#delegate.capabilities;
  }

  get escalationHistory(): readonly EscalationEvent[] {
    return [...this.#escalationHistory];
  }

  async url(): Promise<string> {
    return this.#delegate.url();
  }

  async title(): Promise<string> {
    return this.#delegate.title();
  }

  async #escalateToTarget(
    targetKind: EngineKind,
    reason: EscalationReason,
    detail: string,
  ): Promise<EscalatePageResult> {
    const targetEngine = this.#router.getEngine(targetKind);
    if (!targetEngine) {
      throw new EscalationUnavailableError(targetKind, reason, detail);
    }
    const targetContext =
      await this.#context._getOrCreateEngineContext(targetKind);
    const oldDelegate = this.#delegate;
    const result = await escalatePage(
      oldDelegate,
      targetEngine,
      targetContext,
      reason,
      {
        detail,
        expectedProxyBindingId: this.#proxyBindingId,
      },
    );
    // Atomic handle swap keeping immutable this.id
    this.#delegate = result.page;
    this.#escalationHistory.push(result.event);
    this.#telemetry.recordEscalation(result.event);
    await oldDelegate.close().catch(() => {});
    return result;
  }

  async #switchBlankDelegate(
    targetKind: EngineKind,
    reason: EscalationReason,
    detail: string,
  ): Promise<void> {
    const targetEngine = this.#router.getEngine(targetKind);
    if (!targetEngine) {
      throw new EscalationUnavailableError(targetKind, reason, detail);
    }
    const targetContext =
      await this.#context._getOrCreateEngineContext(targetKind);
    const oldDelegate = this.#delegate;
    const newDelegate = await targetContext.newPage();
    this.#delegate = newDelegate;
    await oldDelegate.close().catch(() => {});
  }

  async navigate(
    url: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    const preFlight = this.#router.decideRoute(url, this.#preference);
    const predictedEngine = preFlight.reason.startsWith(
      "predictive route cache:",
    )
      ? preFlight.selected
      : undefined;
    let cachedCurrentUrl: string | undefined;
    const readCurrentUrl = async (): Promise<string> => {
      if (cachedCurrentUrl === undefined) {
        cachedCurrentUrl = await this.#delegate
          .url()
          .catch(() => "about:blank");
      }
      return cachedCurrentUrl;
    };
    let allowWorkerSpaCrossRouteFastHttp = false;
    if (
      this.#preference === "auto" &&
      predictedEngine === undefined &&
      this.#delegate.engineKind === "worker-spa" &&
      preFlight.selected === "fast-http" &&
      this.#router.hasEngine("fast-http")
    ) {
      const currentUrl = await readCurrentUrl();
      if (!currentUrl || currentUrl === "about:blank") {
        allowWorkerSpaCrossRouteFastHttp = true;
      } else {
        try {
          const curParsed = new URL(currentUrl);
          const nextParsed = new URL(url, curParsed);
          allowWorkerSpaCrossRouteFastHttp =
            curParsed.origin !== nextParsed.origin ||
            curParsed.pathname !== nextParsed.pathname;
        } catch {
          allowWorkerSpaCrossRouteFastHttp = currentUrl !== url;
        }
      }
    }
    const shouldPreFlightSwitch =
      preFlight.selected !== this.#delegate.engineKind &&
      this.#router.hasEngine(preFlight.selected) &&
      (this.#preference !== "auto" ||
        predictedEngine !== undefined ||
        this.#delegate.engineKind === "fast-http" ||
        allowWorkerSpaCrossRouteFastHttp ||
        (this.#delegate.engineKind === "worker-spa" &&
          (preFlight.selected === "chrome-cdp" ||
            preFlight.selected === "remote-cdp" ||
            preFlight.selected === "firefox-bidi" ||
            preFlight.selected === "external-proc")));

    if (shouldPreFlightSwitch) {
      const currentUrl = await readCurrentUrl();
      if (!currentUrl || currentUrl === "about:blank") {
        await this.#switchBlankDelegate(
          preFlight.selected,
          "policy_override",
          preFlight.reason,
        );
      } else {
        await this.#escalateToTarget(
          preFlight.selected,
          "policy_override",
          preFlight.reason,
        );
      }
    }

    let navResult = await this.#delegate.navigate(url, opts);
    if (this.#delegate.engineKind === "fast-http") {
      this.#telemetry.recordTier0();
    } else if (this.#delegate.engineKind === "worker-spa") {
      this.#telemetry.recordTier1();
    } else if (this.#delegate.engineKind === "remote-cdp") {
      this.#telemetry.recordRemoteCdp();
    } else if (this.#delegate.engineKind === "firefox-bidi") {
      this.#telemetry.recordFirefoxBiDi();
    } else if (this.#delegate.engineKind === "external-proc") {
      this.#telemetry.recordExternalProc();
    } else if (preFlight.selected === this.#delegate.engineKind) {
      this.#telemetry.recordDirectChrome();
    }

    const visited = new Set<EngineKind>([this.#delegate.engineKind]);
    let hops = 0;
    let lastUnresolvedHint: EscalationSentinelResult | undefined;
    let lastResolvedHint: EscalationSentinelResult | undefined;
    let accumulatedElapsedMs = navResult.elapsedMs ?? 0;

    while (hops < MAX_ESCALATION_HOPS) {
      let hint = navResult.escalation;
      if (!hint && typeof this.#delegate.inspectEscalation === "function") {
        hint = await this.#delegate.inspectEscalation();
      }
      if (!hint?.shouldEscalate) {
        break;
      }

      const targetKind = this.#router.resolveEscalationTarget(
        this.#delegate.engineKind,
        hint,
      );
      if (targetKind === this.#delegate.engineKind || visited.has(targetKind)) {
        lastUnresolvedHint = hint;
        break;
      }

      const escRes = await this.#escalateToTarget(
        targetKind,
        hint.reason ?? "js_hydration_required",
        hint.detail,
      );
      visited.add(targetKind);
      hops += 1;
      lastUnresolvedHint = undefined;
      lastResolvedHint = {
        ...hint,
        shouldEscalate: false,
      };
      accumulatedElapsedMs += escRes.event.elapsedMs;

      const landedUrl = await this.#delegate.url().catch(() => navResult.url);
      const landedTitle = await this.#delegate
        .title()
        .catch(() => navResult.title);
      const delegateWithQuiescence = this.#delegate as CairnEnginePage & {
        getLastQuiescence?: () => QuiescenceMetrics | undefined;
      };
      const escalatedQuiescence =
        typeof delegateWithQuiescence.getLastQuiescence === "function"
          ? delegateWithQuiescence.getLastQuiescence()
          : undefined;
      navResult = {
        ...navResult,
        engine: this.#delegate.engineKind,
        url: landedUrl,
        title: landedTitle,
        elapsedMs: accumulatedElapsedMs,
        ...(escalatedQuiescence ? { quiescence: escalatedQuiescence } : {}),
        escalation: undefined,
      };
    }

    if (hops > 0 && !lastUnresolvedHint && this.#preference === "auto") {
      this.#router.recordPredictiveRoute(
        navResult.url || url,
        this.#delegate.engineKind,
        "resolved_escalation",
      );
    }

    const finalEscalation = lastUnresolvedHint ?? lastResolvedHint;
    if (finalEscalation) {
      return {
        ...navResult,
        escalation: finalEscalation,
      };
    }

    return navResult;
  }

  async snapshot(opts?: EngineSnapshotOptions): Promise<EngineSnapshotResult> {
    return this.#delegate.snapshot(opts);
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    let outcome = await this.#delegate.act(cmd);
    const visited = new Set<EngineKind>([this.#delegate.engineKind]);
    let hops = 0;
    let lastUnresolvedHint: EscalationSentinelResult | undefined;
    let accumulatedElapsedMs = outcome.elapsedMs ?? 0;

    while (hops < MAX_ESCALATION_HOPS) {
      let hint = outcome.requiresEscalation;
      if (
        !hint &&
        typeof this.#delegate.inspectEscalation === "function" &&
        (!outcome.ok || this.#delegate.engineKind === "worker-spa")
      ) {
        hint = await this.#delegate.inspectEscalation();
      }
      if (!hint?.shouldEscalate) {
        break;
      }

      const targetKind = this.#router.resolveEscalationTarget(
        this.#delegate.engineKind,
        hint,
      );
      if (targetKind === this.#delegate.engineKind || visited.has(targetKind)) {
        lastUnresolvedHint = hint;
        break;
      }

      const escRes = await this.#escalateToTarget(
        targetKind,
        hint.reason ?? "unsupported_api",
        hint.detail,
      );
      visited.add(targetKind);
      hops += 1;
      lastUnresolvedHint = undefined;
      accumulatedElapsedMs += escRes.event.elapsedMs;

      if (this.#preference === "auto") {
        const activeUrl = await this.#delegate.url().catch(() => outcome.url);
        if (activeUrl) {
          this.#router.recordPredictiveRoute(
            activeUrl,
            this.#delegate.engineKind,
            hint.reason ?? "action_escalation",
          );
        }
      }

      if (!outcome.ok && !cmd.target.startsWith("@")) {
        const replayed = await this.#delegate.act(cmd);
        accumulatedElapsedMs += replayed.elapsedMs ?? 0;
        outcome = {
          ...replayed,
          engine: this.#delegate.engineKind,
          elapsedMs: accumulatedElapsedMs,
        };
        continue;
      }

      const currentUrl = await this.#delegate.url().catch(() => outcome.url);
      return {
        ...outcome,
        engine: this.#delegate.engineKind,
        url: currentUrl,
        elapsedMs: accumulatedElapsedMs,
        requiresEscalation: {
          ...hint,
          shouldEscalate: false,
        },
        ...(outcome.ok
          ? {}
          : {
              detail: `Escalated to ${this.#delegate.engineKind}; re-snapshot before reusing @ref targets`,
            }),
      };
    }

    if (lastUnresolvedHint) {
      return {
        ...outcome,
        requiresEscalation: lastUnresolvedHint,
      };
    }

    return outcome;
  }

  async evaluate<T = unknown>(expression: string, arg?: unknown): Promise<T> {
    if (typeof this.#delegate.evaluate !== "function") {
      throw new Error(
        `Engine ${this.#delegate.engineKind} does not support evaluate()`,
      );
    }
    return this.#delegate.evaluate<T>(expression, arg);
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    if (typeof this.#delegate.network !== "function") {
      return { entries: [] };
    }
    return this.#delegate.network(opts);
  }

  async responseBody(id: string, opts?: { maxBytes?: number }) {
    if (typeof this.#delegate.responseBody !== "function") {
      return { id };
    }
    return this.#delegate.responseBody(id, opts);
  }

  async inspectEscalation(): Promise<EscalationSentinelResult> {
    if (typeof this.#delegate.inspectEscalation === "function") {
      return this.#delegate.inspectEscalation();
    }
    return {
      shouldEscalate: false,
      confidence: 1,
      detail: `Active engine ${this.#delegate.engineKind} does not require escalation`,
      signals: [],
      recommendedTarget: this.#delegate.engineKind,
    };
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    return this.#delegate.dehydrate();
  }

  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    return this.#delegate.hydrate(bundle);
  }

  async fork(opts?: ForkOptions): Promise<RoutedEnginePage> {
    const startedAt = performance.now();
    let forked: RoutedEnginePage;
    if (typeof this.#delegate.fork === "function") {
      const forkedDelegate = await this.#delegate.fork(opts);
      forked = this.#context._wrapExistingPage(
        forkedDelegate,
        this.#preference,
      );
    } else {
      const bundle = await this.#delegate.dehydrate();
      forked = await this.#context.importBundle(bundle);
    }
    this.#telemetry.recordFork(Math.max(0, performance.now() - startedAt));
    return forked;
  }

  async inspectWriteBarrier(): Promise<ForkWriteBarrierReport> {
    if (typeof this.#delegate.inspectWriteBarrier !== "function") {
      throw new Error(
        `Engine ${this.#delegate.engineKind} does not support inspectWriteBarrier()`,
      );
    }
    return this.#delegate.inspectWriteBarrier();
  }

  async commitWriteBarrierMutations(opts?: {
    ids?: string[];
    discardAfterCommit?: boolean;
  }): Promise<WriteBarrierCommitResult> {
    if (typeof this.#delegate.commitWriteBarrierMutations !== "function") {
      throw new Error(
        `Engine ${this.#delegate.engineKind} does not support commitWriteBarrierMutations()`,
      );
    }
    return this.#delegate.commitWriteBarrierMutations(opts);
  }

  async discardFork(): Promise<ForkWriteBarrierReport> {
    if (typeof this.#delegate.discardFork !== "function") {
      throw new Error(
        `Engine ${this.#delegate.engineKind} does not support discardFork()`,
      );
    }
    return this.#delegate.discardFork();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context._removePage(this.id);
    await this.#delegate.close();
  }
}

export class RoutedEngineContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;

  readonly #router: HybridEngineRouter;
  readonly #telemetry: RouterTelemetryRecorder;
  readonly #contextOpts: CreateContextOptions;
  readonly #preference: EnginePreference;
  readonly #engineContexts = new Map<EngineKind, CairnEngineContext>();
  readonly #pages = new Map<string, RoutedEnginePage>();
  #pageSeq = 0;

  constructor(
    id: string,
    name: string,
    router: HybridEngineRouter,
    telemetry: RouterTelemetryRecorder,
    opts: CreateContextOptions & { preference?: EnginePreference } = {},
  ) {
    this.id = id;
    this.name = name;
    this.#router = router;
    this.#telemetry = telemetry;
    const { preference, ...ctxOpts } = opts;
    this.#preference = preference ?? router.defaultPreference;
    this.#contextOpts = ctxOpts;
  }

  get engineKind(): EngineKind {
    if (
      this.#preference !== "auto" &&
      this.#router.hasEngine(this.#preference)
    ) {
      return this.#preference;
    }
    if (this.#router.hasEngine("fast-http")) return "fast-http";
    if (this.#router.hasEngine("worker-spa")) return "worker-spa";
    if (this.#router.hasEngine("chrome-cdp")) return "chrome-cdp";
    if (this.#router.hasEngine("remote-cdp")) return "remote-cdp";
    if (this.#router.hasEngine("firefox-bidi")) return "firefox-bidi";
    return this.#router.registeredKinds()[0] ?? "fast-http";
  }

  async _getOrCreateEngineContext(
    kind: EngineKind,
  ): Promise<CairnEngineContext> {
    const existing = this.#engineContexts.get(kind);
    if (existing) return existing;
    const engine = this.#router.getEngine(kind);
    if (!engine) {
      throw new Error(
        `Engine "${kind}" is not registered in HybridEngineRouter`,
      );
    }
    const ctx = await engine.createContext(this.name, this.#contextOpts);
    this.#engineContexts.set(kind, ctx);
    return ctx;
  }

  _wrapExistingPage(
    delegate: CairnEnginePage,
    preference: EnginePreference = this.#preference,
  ): RoutedEnginePage {
    this.#pageSeq += 1;
    const pageId = `${this.id}:page-${this.#pageSeq}`;
    const routed = new RoutedEnginePage(
      pageId,
      delegate,
      this.#router,
      this,
      this.#telemetry,
      {
        preference,
        proxyBindingId: this.#contextOpts.proxyBindingId,
      },
    );
    this.#pages.set(pageId, routed);
    return routed;
  }

  _removePage(pageId: string): void {
    this.#pages.delete(pageId);
  }

  async newPage(
    url?: string,
    opts?: { preference?: EnginePreference },
  ): Promise<RoutedEnginePage> {
    const preference = opts?.preference ?? this.#preference;
    const decision = this.#router.decideRoute(url ?? "", preference);
    let selectedKind = decision.selected;
    if (!this.#router.hasEngine(selectedKind)) {
      const fallbackOrder: readonly EngineKind[] =
        selectedKind === "worker-spa"
          ? [
              "chrome-cdp",
              "remote-cdp",
              "firefox-bidi",
              "external-proc",
              "fast-http",
            ]
          : ["chrome-cdp", "remote-cdp", "firefox-bidi", "external-proc"];
      const matched = fallbackOrder.find((k) => this.#router.hasEngine(k));
      if (matched) {
        selectedKind = matched;
      } else {
        const available = this.#router.registeredKinds();
        if (available.length === 0) {
          throw new Error("HybridEngineRouter has no registered engines");
        }
        selectedKind = available[0];
      }
    }

    const engineCtx = await this._getOrCreateEngineContext(selectedKind);
    const delegate = await engineCtx.newPage();
    if (delegate.engineKind === "fast-http") {
      this.#telemetry.recordTier0Page();
    } else if (delegate.engineKind === "worker-spa") {
      this.#telemetry.recordTier1Page();
    }
    const routed = this._wrapExistingPage(delegate, preference);

    if (url) {
      await routed.navigate(url);
    }
    return routed;
  }

  async listPages(): Promise<CairnEnginePage[]> {
    return Array.from(this.#pages.values());
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const page = pageId
      ? this.#pages.get(pageId)
      : this.#pages.values().next().value;
    if (!page) {
      throw new Error(
        `RoutedEngineContext.exportBundle: page not found (${pageId ?? "default"})`,
      );
    }
    return page.dehydrate();
  }

  async importBundle(bundle: PortableSessionBundle): Promise<RoutedEnginePage> {
    const targetKind: EngineKind = this.#router.hasEngine("chrome-cdp")
      ? "chrome-cdp"
      : this.#router.hasEngine("remote-cdp")
        ? "remote-cdp"
        : this.#router.hasEngine("firefox-bidi")
          ? "firefox-bidi"
          : this.#router.hasEngine("worker-spa")
            ? "worker-spa"
            : this.engineKind;
    const engineCtx = await this._getOrCreateEngineContext(targetKind);
    const delegate = await engineCtx.importBundle(bundle);
    return this._wrapExistingPage(delegate, this.#preference);
  }

  async close(): Promise<void> {
    const pages = Array.from(this.#pages.values());
    for (const page of pages) {
      await page.close().catch(() => {});
    }
    this.#pages.clear();
    for (const ctx of this.#engineContexts.values()) {
      await ctx.close().catch(() => {});
    }
    this.#engineContexts.clear();
  }
}

export class HybridEngineRouter {
  readonly defaultPreference: EnginePreference;
  readonly #engines = new Map<EngineKind, CairnEngine>();
  readonly #routeOptions: EngineRouteOptions;
  readonly #telemetry: RouterTelemetryRecorder;
  readonly #predictiveRouting: boolean;
  readonly #predictiveCacheMaxEntries: number;
  readonly #predictiveCache = new Map<string, PredictiveRouteEntry>();
  #ctxSeq = 0;

  constructor(options: HybridEngineRouterOptions = {}) {
    this.defaultPreference = options.defaultPreference ?? "auto";
    this.#predictiveRouting = options.predictiveRouting ?? true;
    this.#predictiveCacheMaxEntries = Math.max(
      1,
      Math.trunc(options.predictiveCacheMaxEntries ?? 256),
    );
    this.#routeOptions = {
      ...(options.heavyJsDomains
        ? { heavyJsDomains: options.heavyJsDomains }
        : {}),
      ...(options.fastHttpDomains
        ? { fastHttpDomains: options.fastHttpDomains }
        : {}),
      ...(options.spaDomains ? { spaDomains: options.spaDomains } : {}),
      ...(options.remoteCdpDomains
        ? { remoteCdpDomains: options.remoteCdpDomains }
        : {}),
      ...(options.firefoxBiDiDomains
        ? { firefoxBiDiDomains: options.firefoxBiDiDomains }
        : {}),
      ...(options.externalProcDomains
        ? { externalProcDomains: options.externalProcDomains }
        : {}),
    };
    this.#telemetry = new RouterTelemetryRecorder(
      options.savedMemoryPerTier0Mb,
      options.savedMemoryPerTier1Mb,
    );

    if (options.engines) {
      for (const engine of Object.values(options.engines)) {
        if (engine) this.registerEngine(engine);
      }
    }
    if (options.fastHttp) this.registerEngine(options.fastHttp);
    if (options.workerSpa) this.registerEngine(options.workerSpa);
    if (options.chromeCdp) this.registerEngine(options.chromeCdp);
    if (options.remoteCdp) this.registerEngine(options.remoteCdp);
    if (options.firefoxBiDi) this.registerEngine(options.firefoxBiDi);
    if (options.externalProc) this.registerEngine(options.externalProc);
  }

  registerEngine(engine: CairnEngine): void {
    this.#engines.set(engine.kind, engine);
  }

  getEngine(kind: EngineKind): CairnEngine | undefined {
    return this.#engines.get(kind);
  }

  hasEngine(kind: EngineKind): boolean {
    return this.#engines.has(kind);
  }

  registeredKinds(): EngineKind[] {
    return Array.from(this.#engines.keys());
  }

  decideRoute(
    url: string,
    preference: EnginePreference = this.defaultPreference,
  ): EngineRouteDecision {
    const decision = decideEngineRoute(url, preference, this.#routeOptions);
    if (
      preference === "auto" &&
      this.#predictiveRouting &&
      decision.reason === "pre-flight auto default for standard http(s) URL"
    ) {
      const key = normalizePredictiveRouteKey(url);
      const cached = key ? this.#predictiveCache.get(key) : undefined;
      if (cached && this.hasEngine(cached.engine)) {
        cached.hits += 1;
        cached.updatedAt = Date.now();
        this.#telemetry.recordPredictiveHit();
        return {
          selected: cached.engine,
          reason: `predictive route cache: ${cached.engine} (${cached.reason})`,
          preFlight: true,
        };
      }
    }
    return decision;
  }

  recordPredictiveRoute(
    url: string,
    engine: EngineKind,
    reason = "escalated",
  ): void {
    if (!this.#predictiveRouting) return;
    const key = normalizePredictiveRouteKey(url);
    if (!key) return;
    const prevHits = this.#predictiveCache.get(key)?.hits ?? 0;
    if (this.#predictiveCache.has(key)) {
      this.#predictiveCache.delete(key);
    } else if (this.#predictiveCache.size >= this.#predictiveCacheMaxEntries) {
      const oldestKey = this.#predictiveCache.keys().next().value;
      if (oldestKey !== undefined) this.#predictiveCache.delete(oldestKey);
    }
    this.#predictiveCache.set(key, {
      engine,
      reason,
      hits: prevHits,
      updatedAt: Date.now(),
    });
  }

  getPredictiveRoute(url: string): PredictiveRouteEntry | undefined {
    const key = normalizePredictiveRouteKey(url);
    return key ? this.#predictiveCache.get(key) : undefined;
  }

  clearPredictiveCache(): void {
    this.#predictiveCache.clear();
  }

  resolveEscalationTarget(
    fromKind: EngineKind,
    hint: EscalationSentinelResult,
  ): EngineKind {
    return resolveEscalationTarget(fromKind, hint, this);
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions & { preference?: EnginePreference },
  ): Promise<RoutedEngineContext> {
    this.#ctxSeq += 1;
    return new RoutedEngineContext(
      `routed-ctx-${this.#ctxSeq}`,
      name,
      this,
      this.#telemetry,
      opts,
    );
  }

  getTelemetry(): RouterTelemetrySnapshot {
    return this.#telemetry.snapshot();
  }

  async healthCheck(): Promise<
    Record<string, { ok: boolean; detail?: string; estimatedMemoryMb?: number }>
  > {
    const out: Record<
      string,
      { ok: boolean; detail?: string; estimatedMemoryMb?: number }
    > = {};
    for (const [kind, engine] of this.#engines) {
      out[kind] = await engine.healthCheck();
    }
    return out;
  }

  async dispose(): Promise<void> {
    for (const engine of this.#engines.values()) {
      await engine.dispose?.();
    }
  }
}

export function createHybridEngineRouter(
  options: HybridEngineRouterOptions = {},
): HybridEngineRouter {
  return new HybridEngineRouter(options);
}
