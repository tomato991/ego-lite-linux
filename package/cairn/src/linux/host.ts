// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { createServer, type Socket } from "node:net";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import {
  isAbsolute,
  join as joinPath,
  relative,
  resolve,
  sep,
} from "node:path";
import { pathToFileURL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  decideAction,
  parsePolicyFile,
  type PolicyRule,
} from "../security/action-policy.js";
import { join } from "node:path";
import { homeUrl } from "./assets.js";
import {
  environmentTheme,
  isThemeMode,
  preferredThemeMode,
  resolveTheme,
  type ResolvedTheme,
  themeModeFromUrl,
  themeRestartNeeded,
  themeSwitchEnabled,
  themeUrlWithResolved,
  writeThemePreference,
  type ThemeApplyResult,
  type ThemeMode,
} from "./theme.js";
import {
  classifyChromeBinary,
  clearStaleSingleton,
  launchChrome,
  type ChromeInstance,
} from "./launcher.js";
import { BrowserWatchdog, RestartPolicy, SupervisorLog } from "./supervisor.js";
import {
  AccountLocks,
  Semaphore,
  accountKey,
  type AcquireOptions,
  type QueuePriority,
  type SemaphoreStats,
} from "./locks.js";
import { WorkspaceLocks } from "./workspace-lock.js";
import { InstanceSupervisor } from "./instance-supervisor.js";
import {
  DEFAULT_PROFILE,
  createProfile,
  listProfileDirs,
  markProfileDeleting,
  profileDir,
  profileExists,
  removeProfileDir,
  sweepDeletingProfiles,
} from "./profiles.js";
import {
  CookieBundleStore,
  StorageStateBundleStore,
  normalizeCookieBundle,
} from "./cookies.js";
import {
  SpaceStore,
  type PersistedSpace,
  type PersistedState,
  type PersistedTab,
} from "./space-store.js";
import {
  LinuxTaskSpaces,
  egoError,
  invalid,
  readProcessPssBytes,
  selectReclaimableBackgroundTabs,
  type ProcFileReader,
} from "./task-spaces.js";
import {
  filterStorageState,
  originKey,
  redactStorageStateForAudit,
  validateStorageState,
  type StorageItem,
  type StorageOrigin,
} from "../security/storage-state.js";
import { LinuxSnapshot, type SnapshotFrame } from "./snapshot-ax.js";
import { planChildFrames } from "./frame-plan.js";
import { describeChromeSupport, parseChromeVersion } from "./chrome-version.js";
import { HOST_VERSION } from "./host-version.js";
import {
  DEFAULT_DIFF_BASELINE_TTL_MS,
  DiffBaselineStore,
  MAX_DIFF_BASELINE_ENTRIES,
  pruneAndEvictDiffBaselines,
  type PersistedDiffBaselineEntry,
} from "./diff-baseline-store.js";
import { captureBaseline, type DiffBaseline } from "./snapshot-diff.js";
import {
  PolicyError,
  assertUploadAllowed,
  cdpBlocked,
  createUploadContext,
  dialogDecision,
  dialogKind,
  downloadDecision,
  evalDenied,
  resolveSecurityPolicy,
  sanitizeDownloadName,
  type SecurityPolicy,
  type UploadContext,
} from "../security/policy.js";
import { AuditLog, redactPath } from "../security/audit.js";
import { runtimeStateDir } from "../env.js";

export type SpaceRequestKind = "read" | "write";
export type SpacePriority = "interactive" | "normal" | "bulk";

const PRIORITY_RANK: Record<SpacePriority, number> = {
  bulk: 0,
  normal: 1,
  interactive: 2,
};

const READ_HOST_METHODS = new Set([
  "snapshot",
  "listTabs",
  "listTaskSpaces",
  "getTaskSpace",
  "listProfiles",
  "getPolicy",
  "listCredentialNames",
  "quotaStatus",
  "quota",
  "dialogs",
  "downloadStats",
  "downloadInfo",
  "workspaceLockList",
  "checkTaskSpaceCompletion",
  "queueStats",
]);

const READ_CDP_METHODS = new Set([
  "DOM.getDocument",
  "DOM.getBoxModel",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Network.getResponseBody",
  "Target.getTargets",
]);

export function classifySpaceRequest(request: any): SpaceRequestKind {
  const method = String(request?.method ?? "");
  if (READ_HOST_METHODS.has(method)) return "read";
  if (method === "cdp") {
    const cdpArg = request?.args?.[0];
    const cdpMethod = String(cdpArg?.method ?? "");
    if (
      READ_CDP_METHODS.has(cdpMethod) ||
      cdpMethod.startsWith("Accessibility.")
    ) {
      return "read";
    }
    if (
      cdpMethod === "Runtime.evaluate" &&
      (cdpArg?.readOnly === true || cdpArg?.params?.readOnly === true)
    ) {
      return "read";
    }
  }
  return "write";
}

export function normalizeSpacePriority(value: unknown): SpacePriority {
  if (value === "interactive" || value === "bulk" || value === "normal") {
    return value;
  }
  return "normal";
}

export function resolveRequestPriority(
  request: any,
  payload: any = request?.args?.[0],
): QueuePriority {
  const explicit =
    request?.priority ?? payload?.priority ?? payload?.params?.priority;
  if (
    explicit === "interactive" ||
    explicit === "normal" ||
    explicit === "bulk"
  ) {
    return explicit;
  }
  const kind =
    typeof request?.kind === "string"
      ? request.kind
      : typeof payload?.kind === "string"
        ? payload.kind
        : "";
  if (kind === "interactive" || kind === "foreground") return "interactive";
  if (
    kind === "bulk" ||
    kind === "batch" ||
    kind === "crawl" ||
    kind === "background"
  ) {
    return "bulk";
  }
  if (
    request?.interactive === true ||
    payload?.interactive === true ||
    request?.foreground === true ||
    payload?.foreground === true
  ) {
    return "interactive";
  }
  if (
    request?.bulk === true ||
    payload?.bulk === true ||
    request?.batch === true ||
    payload?.batch === true ||
    request?.background === true ||
    payload?.background === true ||
    request?.crawl === true ||
    payload?.crawl === true
  ) {
    return "bulk";
  }
  return "normal";
}

export function resolveSpaceReadConcurrency(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number(env.EGO_SPACE_READ_CONCURRENCY);
  if (Number.isInteger(raw) && raw >= 1) return raw;
  return 6;
}

type SpaceWaiter = {
  kind: SpaceRequestKind;
  basePriority: number;
  enqueuedAt: number;
  seq: number;
  cancelled: boolean;
  grant: () => void;
  reject: (error: Error) => void;
};

type SpaceLaneState = {
  activeReaders: number;
  activeWriter: boolean;
  queue: SpaceWaiter[];
};

export interface SpaceSchedulerOptions {
  readConcurrency?: number;
  agingIntervalMs?: number;
  now?: () => number;
}

export interface SpaceScheduleOptions {
  kind: SpaceRequestKind;
  priority?: SpacePriority;
  onStart?: () => void;
  onCancelHook?: (cancelFn: (error?: Error) => void) => void;
}

/**
 * Per-space read-write priority scheduler.
 *
 * Multiple read requests execute concurrently up to `readConcurrency` (default
 * 6 via `EGO_SPACE_READ_CONCURRENCY`). Writes wait for active readers to drain,
 * execute exclusively, and block newer lower-or-equal priority readers to prevent
 * writer starvation. Queued items age by +1 priority tier every `agingIntervalMs`
 * (default 10_000ms) so bulk tasks never starve.
 */
export class SpaceScheduler {
  private lanes = new Map<string, SpaceLaneState>();
  private seq = 0;
  private readonly fixedReadConcurrency?: number;
  private readonly agingIntervalMs: number;
  private readonly now: () => number;

  constructor(options: SpaceSchedulerOptions = {}) {
    this.fixedReadConcurrency =
      typeof options.readConcurrency === "number" &&
      Number.isInteger(options.readConcurrency) &&
      options.readConcurrency >= 1
        ? options.readConcurrency
        : undefined;
    this.agingIntervalMs =
      typeof options.agingIntervalMs === "number" && options.agingIntervalMs > 0
        ? options.agingIntervalMs
        : 10_000;
    this.now = options.now ?? Date.now;
  }

  stats(laneKey: string) {
    const lane = this.lanes.get(laneKey);
    return {
      activeReaders: lane?.activeReaders ?? 0,
      activeWriter: lane?.activeWriter ?? false,
      queued: lane?.queue.length ?? 0,
    };
  }

  async schedule<T>(
    laneKey: string,
    options: SpaceScheduleOptions,
    task: () => Promise<T>,
  ): Promise<T> {
    let lane = this.lanes.get(laneKey);
    if (!lane) {
      lane = { activeReaders: 0, activeWriter: false, queue: [] };
      this.lanes.set(laneKey, lane);
    }
    const waiter: SpaceWaiter = {
      kind: options.kind,
      basePriority: PRIORITY_RANK[normalizeSpacePriority(options.priority)],
      enqueuedAt: this.now(),
      seq: ++this.seq,
      cancelled: false,
      grant: () => {},
      reject: () => {},
    };
    const acquired = new Promise<void>((resolve, reject) => {
      waiter.grant = resolve;
      waiter.reject = reject;
    });
    options.onCancelHook?.((error?: Error) => {
      if (waiter.cancelled) return;
      waiter.cancelled = true;
      const currentLane = this.lanes.get(laneKey);
      if (!currentLane) return;
      const idx = currentLane.queue.indexOf(waiter);
      if (idx >= 0) {
        currentLane.queue.splice(idx, 1);
        waiter.reject(
          error ??
            Object.assign(new Error("request cancelled while queued"), {
              error_code: "EGO_CANCELLED",
            }),
        );
        this.pump(laneKey);
      }
    });
    lane.queue.push(waiter);
    this.pump(laneKey);
    await acquired;
    try {
      options.onStart?.();
      return await task();
    } finally {
      this.release(laneKey, options.kind);
    }
  }

  private readCap(): number {
    return this.fixedReadConcurrency ?? resolveSpaceReadConcurrency();
  }

  private effectivePriority(waiter: SpaceWaiter, nowMs: number): number {
    const waited = Math.max(0, nowMs - waiter.enqueuedAt);
    const boost = Math.floor(waited / this.agingIntervalMs);
    return waiter.basePriority + boost;
  }

  private pickBestIndex(queue: SpaceWaiter[], nowMs: number): number {
    let bestIdx = 0;
    let bestScore = this.effectivePriority(queue[0], nowMs);
    let bestSeq = queue[0].seq;
    for (let i = 1; i < queue.length; i += 1) {
      const item = queue[i];
      const score = this.effectivePriority(item, nowMs);
      if (score > bestScore || (score === bestScore && item.seq < bestSeq)) {
        bestIdx = i;
        bestScore = score;
        bestSeq = item.seq;
      }
    }
    return bestIdx;
  }

  private release(laneKey: string, kind: SpaceRequestKind) {
    const lane = this.lanes.get(laneKey);
    if (!lane) return;
    if (kind === "read") {
      lane.activeReaders = Math.max(0, lane.activeReaders - 1);
    } else {
      lane.activeWriter = false;
    }
    this.pump(laneKey);
  }

  private pump(laneKey: string) {
    const lane = this.lanes.get(laneKey);
    if (!lane) return;
    const cap = this.readCap();
    while (!lane.activeWriter && lane.queue.length > 0) {
      const nowMs = this.now();
      const bestIdx = this.pickBestIndex(lane.queue, nowMs);
      const next = lane.queue[bestIdx];
      if (next.kind === "write") {
        if (lane.activeReaders > 0) break;
        lane.queue.splice(bestIdx, 1);
        lane.activeWriter = true;
        next.grant();
        break;
      }
      if (lane.activeReaders >= cap) break;
      lane.queue.splice(bestIdx, 1);
      lane.activeReaders += 1;
      next.grant();
    }
    if (
      lane.activeReaders === 0 &&
      !lane.activeWriter &&
      lane.queue.length === 0
    ) {
      this.lanes.delete(laneKey);
    }
  }
}

type Session = {
  spaceId: number;
  targetId: string;
  chromeId?: string;
  parent?: string;
  internal?: boolean;
};
type Client = {
  socket: Socket;
  sessions: Map<string, Session>;
  discovery: Set<number>;
};
const sessionDomains = new Set([
  "Accessibility",
  "Animation",
  "Audits",
  "CSS",
  "Debugger",
  "DOM",
  "DOMDebugger",
  "DOMSnapshot",
  "Emulation",
  "Fetch",
  "Input",
  "Inspector",
  "Log",
  "Media",
  "Network",
  "Overlay",
  "Page",
  "Performance",
  "Profiler",
  "Runtime",
  "WebAudio",
  "WebAuthn",
]);

const policyControlFlags = [
  "DOWNLOAD",
  "UPLOAD",
  "DIALOG",
  "PERM",
  "EVAL",
  "AUDIT",
];
function policyControls(env: NodeJS.ProcessEnv): Array<[string, boolean]> {
  return policyControlFlags.map((name) => [
    name,
    env[`EGO_BROWSER_POLICY_${name}`] === "0",
  ]);
}

function pathUnder(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === "" ||
    (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  );
}

export interface LinuxHostOptions {
  heavyConcurrency?: number;
  heavyAgingMs?: number;
  readProcFile?: ProcFileReader;
  now?: () => number;
}

export class LinuxHost {
  readonly spaces: LinuxTaskSpaces;
  readonly directory: string;
  readonly recoveryKey: string;
  private store?: SpaceStore;
  private diffStore?: DiffBaselineStore;
  private cookieStore?: CookieBundleStore;
  private storageBundles?: StorageStateBundleStore;
  private chromeVersion?: {
    version: string;
    supported: boolean;
    reason: string;
    testedRange: string;
  };
  private locks?: AccountLocks;
  private workspaceLocks?: WorkspaceLocks;
  private generation = 0;
  private recovering?: Promise<void>;
  private recoveryDone?: () => void;
  private lastRestartAt = 0;
  private restartTimestamps: number[] = [];
  private recoveredFrom: Record<string, string> = {};
  private crashedTargets = new Set<string>();
  private degradedSpaces = new Map<
    number,
    { reason: string; failedOrdinals: number[] }
  >();
  private spaceTabs = new Map<
    number,
    Map<
      string,
      { ordinal: number; url: string; title: string; openerOrdinal?: number }
    >
  >();
  private clients = new Set<Client>();
  private targets = new Map<string, any>();
  private tabOwner = new Map<string, number>();
  private epochs = new Map<number, number>();
  private active = new Map<number, string>();
  private axSessions = new Map<string, string>();
  private axAttaching = new Map<string, Promise<string>>();
  private axTargets = new Map<string, string>();
  private diffBaselines = new Map<string, DiffBaseline>();
  private diffBaselineMeta = new Map<
    string,
    { lastUsedAt: number; hostGeneration?: number }
  >();
  private diffBaselineLoad: Promise<void> = Promise.resolve();
  private diffBaselinesLoaded = false;
  private diffDeletedTargetsBeforeLoad = new Set<string>();
  private diffSeq = new Map<string, number>();
  private spaEpoch = new Map<string, number>();
  private pageEnabled = new Set<string>();
  private overridden = new Set<string>();
  readonly policy: SecurityPolicy = resolveSecurityPolicy();
  private readonly upload: UploadContext;
  private audit?: AuditLog;
  private downloadRoot = "";
  private downloads = new Map<
    string,
    { spaceId: number; name: string; rawName?: string; blocked?: string }
  >();
  private downloadInfo = new Map<number, any>();
  private dialogHistory: any[] = [];
  private dialogTimers = new Map<string, NodeJS.Timeout>();
  private permissionsUnenforced = false;
  private downloadTotal = 0;
  private downloadDenied = 0;
  private identity: Promise<{ ua: string; version: string } | null> | undefined;
  private prewarm = process.env.EGO_AX_PREWARM !== "0";
  private themeHandler?: (mode: ThemeMode) => Promise<ThemeApplyResult>;
  private lanes = new Map<string, Promise<unknown>>();
  private controlTail: Promise<unknown> = Promise.resolve();
  private spaceScheduler = new SpaceScheduler();
  private inflight = new Map<
    Client,
    Map<
      number,
      {
        cancelled: boolean;
        started: boolean;
        abort?: () => void;
        reject?: (error: any) => void;
        cancelQueued?: (error?: Error) => void;
        method: string;
        spaceId: number | null;
      }
    >
  >();
  private readonly heavySemaphore: Semaphore;
  private readonly readProcFile?: ProcFileReader;
  private readonly now: () => number;
  private actionRules: PolicyRule[] = [];
  private actionRuleErrors: string[] = [];
  private taintedOrigins = new Map<number, Set<string>>();
  private memoryBytes = new Map<number, number>();
  private memorySource = new Map<number, "pss" | "cdp">();
  private memorySampledAt = new Map<number, number>();
  private tabLastUsed = new Map<string, number>();
  private downloadBytes = new Map<number, number>();
  private quotaWarned = new Set<string>();
  private quotaState = new Map<number, string>();
  readonly instanceId = randomUUID();
  readonly startedAt = Date.now();
  private defaultChrome: ChromeInstance;
  private readonly chromeContext = new AsyncLocalStorage<{
    chrome: ChromeInstance;
    chromeId: string;
  }>();
  private chromes = new Map<
    string,
    {
      chrome: ChromeInstance;
      profileId: string;
      profileName: string;
      state: "up" | "down";
      closing?: boolean;
      lastUsed: number;
      policy: RestartPolicy;
      watchdog?: BrowserWatchdog;
    }
  >();
  private targetChrome = new Map<string, string>();
  private profileChrome = new Map<string, string>();
  private instanceStarting = new Map<string, Promise<any>>();
  private instanceRestarting = new Map<string, Promise<void>>();
  private readonly profileIsolation = process.env.EGO_PROFILE_ISOLATION === "1";

  get chrome(): ChromeInstance {
    return this.chromeContext.getStore()?.chrome ?? this.defaultChrome;
  }
  set chrome(next: ChromeInstance) {
    this.defaultChrome = next;
  }
  get currentChromeId(): string {
    return this.chromeContext.getStore()?.chromeId ?? DEFAULT_PROFILE;
  }

  constructor(
    initialChrome: ChromeInstance,
    stateDir = "",
    options: LinuxHostOptions = {},
  ) {
    this.defaultChrome = initialChrome;
    const chrome = initialChrome;
    this.directory = stateDir;
    this.now = options.now ?? Date.now;
    this.readProcFile = options.readProcFile;
    const heavyPermits =
      typeof options.heavyConcurrency === "number" &&
      Number.isInteger(options.heavyConcurrency) &&
      options.heavyConcurrency >= 1
        ? options.heavyConcurrency
        : 2;
    this.heavySemaphore = new Semaphore({
      permits: heavyPermits,
      ...(typeof options.heavyAgingMs === "number" && options.heavyAgingMs > 0
        ? { agingMs: options.heavyAgingMs }
        : {}),
      now: this.now,
    });
    this.recoveryKey = createHash("sha256")
      .update(stateDir || "no-directory")
      .digest("hex")
      .slice(0, 16);
    this.spaces = new LinuxTaskSpaces(chrome.bridge.call);
    this.chromes.set(DEFAULT_PROFILE, {
      chrome,
      profileId: DEFAULT_PROFILE,
      profileName: "Default",
      state: "up",
      lastUsed: Date.now(),
      policy: new RestartPolicy(),
    });
    chrome.bridge.onEvent = (event) => this.onEvent(event);
    this.upload = createUploadContext({
      env: process.env,
      stateDir: stateDir || undefined,
      agentWorkspace: process.env.EGO_BROWSER_AGENT_WORKSPACE,
    });
    if (stateDir) {
      this.store = new SpaceStore(stateDir);
      this.diffStore = new DiffBaselineStore(stateDir, { now: this.now });
      this.diffBaselineLoad = this.loadDiffBaselines();
      this.cookieStore = new CookieBundleStore(stateDir);
      this.storageBundles = new StorageStateBundleStore(stateDir);
      this.locks = new AccountLocks(stateDir);
      this.workspaceLocks = new WorkspaceLocks(stateDir, this.instanceId);
      this.downloadRoot = joinPath(stateDir, "downloads");
      if (this.policy.audit.enabled)
        this.audit = new AuditLog({
          dir: joinPath(stateDir, "audit"),
          tier: this.policy.tier,
          hashChain: this.policy.audit.hashChain,
          onError: (error) =>
            process.stderr.write(
              `[ego-browser] audit write failed: ${error.message}\n`,
            ),
        });
      this.loadActionRules();
      void this.audit
        ?.write({
          action: "policy.init",
          decision: "allow",
          result: {
            ok: true,
            mode: this.policy.tier,
            disabled:
              this.policy.tier === "strict"
                ? []
                : policyControls(process.env)
                    .filter(([, disabled]) => disabled)
                    .map(([name]) => name),
            ignored:
              this.policy.tier === "strict"
                ? policyControls(process.env)
                    .filter(([, disabled]) => disabled)
                    .map(([name]) => name)
                : [],
          },
        })
        .catch(() => {});
    }
  }
  private auditWrite(entry: any) {
    return this.audit?.write(entry).catch(() => {}) ?? Promise.resolve();
  }

  async supervisorAudit(action: string, origin?: string) {
    await this.auditWrite({
      action: `supervisor.${action}`,
      ...(origin ? { origin } : {}),
      decision: "allow",
      result: { ok: true, generation: this.generation },
    });
  }

  get hostGeneration(): number {
    return this.generation;
  }
  get recoveredTargets(): Record<string, string> {
    return { ...this.recoveredFrom };
  }
  get isRecovering(): boolean {
    return Boolean(this.recovering);
  }
  /** Installed by runLinuxHost; owns the controlled Chrome restart. */
  setThemeHandler(handler: (mode: ThemeMode) => Promise<ThemeApplyResult>) {
    this.themeHandler = handler;
  }

  /**
   * Write the resolved shell into every home tab URL before a theme restart.
   * A restored tab then loads `?theme=<resolved>` directly, so a fast restart
   * cannot fall back to a localStorage write that never reached disk.
   */
  stageHomeTheme(resolved: ResolvedTheme): void {
    const home = homeUrl();
    if (!home) return;
    let changed = false;
    for (const tabs of this.spaceTabs.values()) {
      for (const tab of tabs.values()) {
        const next = themeUrlWithResolved(tab.url, resolved, home);
        if (next && next !== tab.url) {
          tab.url = next;
          changed = true;
        }
      }
    }
    if (changed) this.persistSoon();
  }

  /** Persist a theme mode and restart Chrome into the matching shell. */
  async applyTheme(mode: ThemeMode): Promise<ThemeApplyResult> {
    if (!this.themeHandler)
      throw egoError(
        "EGO_OPERATION_FAILED",
        "theme switching is unavailable in this host",
      );
    return this.themeHandler(mode);
  }

  beginRecovery(): void {
    if (this.recovering) return;
    this.recovering = new Promise<void>((resolve) => {
      this.recoveryDone = resolve;
    });
  }
  endRecovery(): void {
    this.recoveryDone?.();
    this.recoveryDone = undefined;
    this.recovering = undefined;
  }
  get restartHistory(): number[] {
    return [...this.restartTimestamps];
  }
  set restartHistory(values: number[]) {
    this.restartTimestamps = values.filter((value) => Number.isFinite(value));
  }
  noteRestartTimestamp(at: number): void {
    this.restartTimestamps = [...this.restartTimestamps, at].slice(-20);
  }

  private persistSoon(): void {
    if (!this.store) return;
    try {
      this.store.schedule(this.stateSnapshot());
    } catch {}
  }

  private async loadDiffBaselines(): Promise<void> {
    if (!this.diffStore) {
      this.diffBaselinesLoaded = true;
      return;
    }
    try {
      const loaded = await this.diffStore.load({ now: this.now() });
      let prunedBeforeLoad = false;
      for (const [key, entry] of loaded) {
        const sep = key.indexOf("\u0000");
        const targetId = sep >= 0 ? key.slice(0, sep) : key;
        if (this.diffDeletedTargetsBeforeLoad.has(targetId)) {
          prunedBeforeLoad = true;
          continue;
        }
        if (this.diffBaselines.has(key)) continue;
        this.diffBaselines.set(key, entry.baseline);
        this.diffBaselineMeta.set(key, {
          lastUsedAt: entry.lastUsedAt,
          ...(entry.hostGeneration !== undefined
            ? { hostGeneration: entry.hostGeneration }
            : {}),
        });
        this.diffSeq.set(
          key,
          Math.max(this.diffSeq.get(key) ?? 0, entry.baseline.seq),
        );
      }
      this.diffDeletedTargetsBeforeLoad.clear();
      this.diffBaselinesLoaded = true;
      if (prunedBeforeLoad) this.persistDiffBaselinesSoon();
    } catch {
      this.diffBaselinesLoaded = true;
    }
  }

  private persistDiffBaselinesSoon(): void {
    const now = this.now();
    const combined = new Map<string, PersistedDiffBaselineEntry>();
    for (const [key, baseline] of this.diffBaselines) {
      const meta = this.diffBaselineMeta.get(key);
      combined.set(key, {
        baseline,
        lastUsedAt: meta?.lastUsedAt ?? now,
        ...(meta?.hostGeneration !== undefined
          ? { hostGeneration: meta.hostGeneration }
          : {}),
      });
    }
    const bounded = pruneAndEvictDiffBaselines(combined, {
      now,
      ttlMs: DEFAULT_DIFF_BASELINE_TTL_MS,
      maxEntries: MAX_DIFF_BASELINE_ENTRIES,
    });
    for (const key of [...this.diffBaselines.keys()]) {
      if (bounded.has(key)) continue;
      this.diffBaselines.delete(key);
      this.diffBaselineMeta.delete(key);
      this.diffSeq.delete(key);
    }
    if (!this.diffStore) return;
    try {
      this.diffStore.schedule(bounded);
    } catch {}
  }

  private deleteDiffBaselinesForTarget(targetId: string): void {
    if (!this.diffBaselinesLoaded)
      this.diffDeletedTargetsBeforeLoad.add(targetId);
    const prefix = `${targetId}\u0000`;
    let deleted = false;
    for (const key of [...this.diffBaselines.keys()]) {
      if (!key.startsWith(prefix)) continue;
      this.diffBaselines.delete(key);
      this.diffBaselineMeta.delete(key);
      this.diffSeq.delete(key);
      deleted = true;
    }
    if (deleted && this.diffBaselinesLoaded) this.persistDiffBaselinesSoon();
  }

  async flushDiffBaselines(): Promise<void> {
    await this.diffBaselineLoad;
    await this.diffStore?.flush();
  }

  private stateSnapshot(): PersistedState {
    const spaces = this.spaces.snapshot().map((space) => {
      const tabs = [...(this.spaceTabs.get(space.id)?.entries() ?? [])]
        .map(([targetId, tab]) => ({ targetId, ...tab }))
        .sort((a, b) => a.ordinal - b.ordinal)
        .slice(0, 20);
      return {
        id: space.id,
        name: space.name,
        ownership: space.ownership,
        createdBy: space.createdBy,
        profileId: space.profileId,
        profileName: space.profileName,
        createdAt: space.createdAt,
        isolation: space.isolation,
        instanceId: space.instanceId,
        ...(space.bundleId ? { bundleId: space.bundleId } : {}),
        ...(space.chromeId ? { chromeId: space.chromeId } : {}),
        quota: space.quota,
        lockIds: [...space.lockIds],
        epoch: this.epochs.get(space.id) ?? 0,
        activeOrdinal: tabs.find(
          (tab) => tab.targetId === this.active.get(space.id),
        )?.ordinal,
        tabs,
        ...(this.degradedSpaces.has(space.id)
          ? { degraded: this.degradedSpaces.get(space.id) }
          : {}),
      };
    });
    return {
      version: 1,
      hostInstanceId: this.instanceId,
      generation: this.generation,
      tier: this.policy.tier,
      nextId: this.spaces.currentNextId(),
      savedAt: Date.now(),
      counters: {
        downloadTotal: this.downloadTotal,
        downloadDenied: this.downloadDenied,
      },
      restartTimestamps: [...this.restartTimestamps],
      spaces,
    };
  }

  /** Capture a tab as soon as Chrome reports it. */
  private noteTarget(info: any): void {
    if (!info?.targetId || info.type !== "page") return;
    let space = info.browserContextId
      ? this.spaces.findByContext(info.browserContextId)
      : undefined;
    if (!space && info.openerId) {
      const owner = this.tabOwner.get(info.openerId);
      if (owner !== undefined) space = this.spaces.require(owner, false);
    }
    if (!space && this.currentChromeId !== DEFAULT_PROFILE)
      space = this.spaces
        .snapshot()
        .find(
          (item) =>
            item.isolation === "profile" &&
            item.chromeId === this.currentChromeId,
        );
    if (!space) return;
    if (space.isolation === "shared" && !this.tabOwner.has(info.targetId))
      this.tabOwner.set(info.targetId, space.id);
    let tabs = this.spaceTabs.get(space.id);
    if (!tabs) {
      tabs = new Map();
      this.spaceTabs.set(space.id, tabs);
    }
    const known = tabs.get(info.targetId);
    const nextUrl = String(info.url ?? "about:blank");
    if (
      !known ||
      known.url !== nextUrl ||
      !this.tabLastUsed.has(info.targetId)
    ) {
      this.touchTab(info.targetId);
    }
    const ordinal =
      known?.ordinal ??
      Math.max(0, ...[...tabs.values()].map((tab) => tab.ordinal)) + 1;
    tabs.set(info.targetId, {
      ordinal: Math.min(ordinal, 20),
      url: nextUrl,
      title: String(info.title ?? ""),
      ...(known?.openerOrdinal ? { openerOrdinal: known.openerOrdinal } : {}),
    });
    this.persistSoon();
  }

  private touchTab(targetId: string | undefined, at = this.now()): void {
    if (!targetId) return;
    this.tabLastUsed.set(targetId, at);
  }

  private forgetTarget(targetId: unknown): void {
    if (typeof targetId !== "string") return;
    this.tabLastUsed.delete(targetId);
    this.deleteDiffBaselinesForTarget(targetId);
    for (const [spaceId, tabs] of this.spaceTabs) {
      if (!tabs.delete(targetId)) continue;
      if (this.active.get(spaceId) === targetId) this.active.delete(spaceId);
      this.persistSoon();
    }
  }

  /** Reload one crashed renderer once; other tabs and spaces are untouched. */
  private async reloadCrashedTarget(targetId: string): Promise<void> {
    if (this.crashedTargets.has(targetId)) return;
    this.crashedTargets.add(targetId);
    const info = this.targets.get(targetId);
    const space = info?.browserContextId
      ? this.spaces.findByContext(info.browserContextId)
      : undefined;
    try {
      const { sessionId } = await this.chrome.bridge.call(
        "Target.attachToTarget",
        { targetId, flatten: true },
      );
      await this.chrome.bridge.call(
        "Page.reload",
        { ignoreCache: true },
        sessionId,
        10_000,
      );
      await this.supervisorAudit("crash", info?.url);
    } catch {
      if (space)
        this.degradedSpaces.set(space.id, {
          reason: "renderer_crashed",
          failedOrdinals: [],
        });
      this.persistSoon();
    }
  }

  /** Load persisted spaces and recreate contexts/targets after a host restart. */
  async bootstrap(state?: PersistedState): Promise<void> {
    await this.diffBaselineLoad;
    this.spaces.setNextId(state?.nextId ?? 0);
    if (!state) {
      this.persistSoon();
      return;
    }
    this.generation = state.generation;
    if (process.env.EGO_RECOVERY === "0") {
      await this.supervisorAudit("recover");
      this.persistSoon();
      return;
    }
    if (this.policy.tier === "open") {
      await this.supervisorAudit("recover");
      this.generation = state.generation + 1;
      this.persistSoon();
      return;
    }
    const result = await this.recreateSpaces(state.spaces);
    this.recoveredFrom = result.mapping;
    this.generation = state.generation + 1;
    await this.supervisorAudit("recover");
    this.persistSoon();
  }

  private async recreateSpaces(spaces: PersistedSpace[]): Promise<{
    mapping: Record<string, string>;
  }> {
    const mapping: Record<string, string> = {};
    const restored: any[] = [];
    const queue = spaces.slice(0, 8);
    const worker = async () => {
      for (;;) {
        const saved = queue.shift();
        if (!saved) return;
        try {
          const profileInstance =
            saved.isolation === "profile" &&
            this.profileIsolation &&
            saved.profileId &&
            saved.profileId !== "Default"
              ? await this.ensureProfileInstance(
                  saved.profileId,
                  saved.profileName || saved.profileId,
                )
              : undefined;
          const browserContextId =
            saved.isolation === "shared" || saved.isolation === "profile"
              ? ""
              : (
                  await this.chrome.bridge.call("Target.createBrowserContext", {
                    disposeOnDetach: false,
                  })
                ).browserContextId;
          const space = {
            id: saved.id,
            taskId: saved.name,
            name: saved.name,
            ownership: saved.ownership,
            createdBy: saved.createdBy,
            browserContextId,
            profileId: saved.profileId || "Default",
            profileName: saved.profileName || "Isolated Linux sessions",
            createdAt: Number.isFinite(saved.createdAt)
              ? saved.createdAt
              : Date.now(),
            isolation: saved.isolation ?? "ephemeral",
            instanceId: saved.instanceId || randomUUID(),
            ...(saved.bundleId ? { bundleId: saved.bundleId } : {}),
            ...(saved.chromeId ? { chromeId: saved.chromeId } : {}),
            quota: saved.quota ?? {
              tabs: 8,
              memoryBytes: 1024 * 1024 * 1024,
              downloadBytes: 500 * 1024 * 1024,
              taskMs: 30 * 60_000,
              idleMs: 10 * 60_000,
            },
            lockIds: [...(saved.lockIds ?? [])],
          };
          if (profileInstance)
            await this.chromeContext.run(
              { chrome: profileInstance.chrome, chromeId: saved.profileId! },
              () => this.applySpacePolicy(space).catch(() => {}),
            );
          else await this.applySpacePolicy(space).catch(() => {});
          const tabs = new Map<
            string,
            { ordinal: number; url: string; title: string }
          >();
          const failedOrdinals: number[] = [];
          let activeTarget: string | undefined;
          for (const tab of [...saved.tabs]
            .sort((a, b) => a.ordinal - b.ordinal)
            .slice(0, 20)) {
            try {
              const createTarget = () =>
                this.chrome.bridge.call(
                  "Target.createTarget",
                  {
                    url: tab.url || "about:blank",
                    ...(browserContextId ? { browserContextId } : {}),
                  },
                  undefined,
                  10_000,
                );
              const created = profileInstance
                ? await this.chromeContext.run(
                    {
                      chrome: profileInstance.chrome,
                      chromeId: saved.profileId!,
                    },
                    createTarget,
                  )
                : await createTarget();
              if (created?.targetId) {
                mapping[tab.targetId] = created.targetId;
                if (profileInstance)
                  this.targetChrome.set(created.targetId, saved.profileId!);
                if (saved.isolation === "shared")
                  this.tabOwner.set(created.targetId, saved.id);
                tabs.set(created.targetId, {
                  ordinal: tab.ordinal,
                  url: tab.url || "about:blank",
                  title: tab.title || "",
                });
                this.touchTab(created.targetId);
                if (tab.ordinal === saved.activeOrdinal)
                  activeTarget = created.targetId;
              }
            } catch {
              failedOrdinals.push(tab.ordinal);
            }
          }
          if (!tabs.size) {
            try {
              const createTarget = () =>
                this.chrome.bridge.call(
                  "Target.createTarget",
                  {
                    url: "about:blank",
                    ...(browserContextId ? { browserContextId } : {}),
                  },
                  undefined,
                  10_000,
                );
              const created = profileInstance
                ? await this.chromeContext.run(
                    {
                      chrome: profileInstance.chrome,
                      chromeId: saved.profileId!,
                    },
                    createTarget,
                  )
                : await createTarget();
              if (created?.targetId) {
                tabs.set(created.targetId, {
                  ordinal: 1,
                  url: "about:blank",
                  title: "",
                });
                this.touchTab(created.targetId);
                activeTarget = created.targetId;
              }
            } catch {
              failedOrdinals.push(1);
            }
          }
          if (!activeTarget && tabs.size)
            activeTarget = tabs.keys().next().value as string;
          if (activeTarget) {
            this.active.set(saved.id, activeTarget);
            const activate = () =>
              this.chrome.bridge
                .call("Target.activateTarget", { targetId: activeTarget })
                .catch(() => {});
            if (profileInstance)
              await this.chromeContext.run(
                { chrome: profileInstance.chrome, chromeId: saved.profileId! },
                activate,
              );
            else await activate();
          }
          this.spaceTabs.set(saved.id, tabs);
          if (failedOrdinals.length)
            this.degradedSpaces.set(saved.id, {
              reason: tabs.size ? "tabs_failed" : "space_failed",
              failedOrdinals,
            });
          this.epochs.set(saved.id, (saved.epoch || 0) + 1);
          if (saved.bundleId) {
            try {
              await this.injectCookieBundle(space, saved.bundleId);
            } catch {
              failedOrdinals.push(0);
            }
          }
          restored.push({
            ...space,
            degraded:
              failedOrdinals.length && tabs.size
                ? {
                    reason: "tabs_failed",
                    failedOrdinals,
                  }
                : failedOrdinals.length
                  ? { reason: "space_failed", failedOrdinals }
                  : undefined,
          });
        } catch {
          restored.push({
            id: saved.id,
            taskId: saved.name,
            name: saved.name,
            ownership: saved.ownership,
            createdBy: saved.createdBy,
            browserContextId: "",
            profileId: saved.profileId || "Default",
            profileName: saved.profileName || "Isolated Linux sessions",
            createdAt: saved.createdAt || Date.now(),
            degraded: { reason: "context_failed", failedOrdinals: [] },
          });
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    this.spaces.restore(
      restored.map(({ degraded: _degraded, ...space }) => space),
      this.spaces.currentNextId(),
    );
    this.remapDiffBaselines(mapping);
    return { mapping };
  }

  private remapDiffBaselines(mapping: Record<string, string>): void {
    const entries = Object.entries(mapping);
    if (!entries.length || !this.diffBaselines.size) return;
    let changed = false;
    for (const [oldTargetId, newTargetId] of entries) {
      if (!oldTargetId || !newTargetId || oldTargetId === newTargetId) continue;
      const oldPrefix = `${oldTargetId}\u0000`;
      const newPrefix = `${newTargetId}\u0000`;
      for (const key of [...this.diffBaselines.keys()]) {
        if (!key.startsWith(oldPrefix)) continue;
        const nextKey = `${newPrefix}${key.slice(oldPrefix.length)}`;
        const baseline = this.diffBaselines.get(key);
        const meta = this.diffBaselineMeta.get(key);
        const seq = this.diffSeq.get(key);
        this.diffBaselines.delete(key);
        this.diffBaselineMeta.delete(key);
        this.diffSeq.delete(key);
        if (baseline && !this.diffBaselines.has(nextKey)) {
          this.diffBaselines.set(nextKey, baseline);
          if (meta) this.diffBaselineMeta.set(nextKey, meta);
          if (seq !== undefined) this.diffSeq.set(nextKey, seq);
        }
        changed = true;
      }
    }
    if (changed) this.persistDiffBaselinesSoon();
  }

  /** Close one task space without touching other spaces sharing the context. */
  private async closeSpace(spaceId: number): Promise<string> {
    const space = this.spaces.require(spaceId, false);
    for (const targetId of this.spaceTabs.get(spaceId)?.keys() ?? [])
      this.deleteDiffBaselinesForTarget(targetId);
    if (space?.isolation === "shared" || space?.isolation === "profile") {
      for (const target of await this.targetsFor(spaceId).catch(() => [])) {
        this.tabOwner.delete(target.targetId);
        this.targetChrome.delete(target.targetId);
        this.deleteDiffBaselinesForTarget(target.targetId);
        await this.chrome.bridge
          .call("Target.closeTarget", { targetId: target.targetId })
          .catch(() => {});
      }
      this.spaceTabs.delete(spaceId);
      this.active.delete(spaceId);
      this.epochs.delete(spaceId);
    }
    return this.spaces.closeTaskSpace(spaceId);
  }

  /** Restart Chrome in place and recreate every space without dropping clients. */
  async restartChrome(next: ChromeInstance, reason: string): Promise<void> {
    const saved = this.stateSnapshot();
    this.lastRestartAt = Date.now();
    await this.performRestart(next, saved, reason);
  }

  private clearCrashState(): void {
    this.targets.clear();
    this.active.clear();
    this.axSessions.clear();
    this.axAttaching.clear();
    this.axTargets.clear();
    this.diffBaselines.clear();
    this.diffBaselineMeta.clear();
    this.diffSeq.clear();
    this.persistDiffBaselinesSoon();
    this.spaEpoch.clear();
    this.pageEnabled.clear();
    this.overridden.clear();
    this.downloads.clear();
    this.downloadInfo.clear();
    this.permissionOrigins.clear();
    this.permissionsUnenforced = false;
    this.identity = undefined;
    for (const timer of this.dialogTimers.values()) clearTimeout(timer);
    this.dialogTimers.clear();
    this.spaceTabs.clear();
    this.tabLastUsed.clear();
    this.degradedSpaces.clear();
    this.crashedTargets.clear();
    for (const space of this.spaces.snapshot())
      this.epochs.set(space.id, (this.epochs.get(space.id) ?? 0) + 1);
    for (const client of this.clients) {
      client.sessions.clear();
      client.discovery.clear();
    }
  }

  private async performRestart(
    next: ChromeInstance,
    saved: PersistedState,
    reason: string,
  ): Promise<void> {
    const previous = this.chrome;
    this.clearCrashState();
    await previous.close().catch(() => {});
    this.chrome = next;
    this.spaces.setCdp(next.bridge.call);
    this.chrome.bridge.onEvent = (event) => this.onEvent(event);
    this.identity = undefined;
    await this.chrome.bridge.call("Target.setDiscoverTargets", {
      discover: true,
    });
    const result = await this.recreateSpaces(saved.spaces);
    this.recoveredFrom = result.mapping;
    this.generation = saved.generation + 1;
    await this.supervisorAudit("restart");
    this.notifyHostRestarted();
    this.persistSoon();
    void this.store?.flush().catch(() => {});
    void reason;
  }

  private notifyHostRestarted(): void {
    for (const space of this.spaces.snapshot()) {
      const event = {
        method: "Ego.hostRestarted",
        params: {
          features: [
            "isolation",
            "quota",
            "locks",
            ...(this.profileIsolation ? ["profiles"] : []),
          ],
          profileInstances: this.instanceList(),
          generation: this.generation,
          hostInstanceId: this.instanceId,
          recoveredFrom: this.recoveredFrom,
          spaceId: space.id,
        },
      };
      for (const client of this.clients)
        this.send(client, { event, spaceId: space.id });
    }
  }

  recoveryErrorCode(error: any): string | undefined {
    if (!this.lastRestartAt) return undefined;
    if (Date.now() - this.lastRestartAt > 60_000) return undefined;
    const message = String(error?.message ?? "");
    if (
      /Chrome exited|pipe|closed|Invalid CDP|disconnected|Session with given id not found/i.test(
        message,
      )
    )
      return "EGO_BROWSER_RESTARTED";
    return undefined;
  }

  private async waitForRecovery(timeoutMs = 20_000): Promise<void> {
    if (!this.recovering) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.recovering,
        new Promise<void>((_, reject) => {
          timer = setTimeout(() => {
            const error: any = new Error(
              "Chrome is still recovering; retry shortly",
            );
            error.error_code = "EGO_BROWSER_RECOVERING";
            error.retryAfterMs = 1000;
            reject(error);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  /**
   * Attach the host's own AX session to a page and keep it for the page's
   * lifetime. It is not a client session: its events are never forwarded and
   * snapshots reuse it, so the first snapshot does not pay attach costs.
   */
  /** Browser UA and version, or null when the bridge cannot answer. */
  private browserIdentity() {
    return (this.identity ??= this.chrome.bridge
      .call("Browser.getVersion")
      .then((value: any) => {
        const product = String(value?.product ?? "");
        return {
          ua: String(value?.userAgent ?? ""),
          version: product.includes("/") ? product.split("/")[1] : "",
        };
      })
      .catch(() => null));
  }
  /**
   * Per-page emulation overrides: a headless UA without "HeadlessChrome",
   * plus opt-in timezone and locale. Runs on the host's own AX session; the
   * override belongs to the page, so client sessions inherit it.
   */
  private async applyOverrides(sessionId: string, targetId: string) {
    if (this.overridden.has(targetId)) return;
    const env = process.env;
    const identity = await this.browserIdentity();
    if (
      identity?.ua.includes("HeadlessChrome/") &&
      env.EGO_BROWSER_UA_OVERRIDE !== "0"
    ) {
      const version = identity.version;
      const major = version.split(".")[0] || "0";
      const language =
        env.EGO_BROWSER_LANG?.trim() ||
        env.EGO_BROWSER_LOCALE?.trim() ||
        "en-US";
      const brands = [
        { brand: "Chromium", version: major },
        { brand: "Google Chrome", version: major },
        { brand: "Not;A=Brand", version: "99" },
      ];
      await this.chrome.bridge
        .call(
          "Emulation.setUserAgentOverride",
          {
            userAgent: identity.ua.replace(/HeadlessChrome\//g, "Chrome/"),
            acceptLanguage: language,
            platform: "Linux x86_64",
            userAgentMetadata: {
              brands,
              fullVersionList: brands.map((item) =>
                item.version === "99"
                  ? { brand: item.brand, version: "99.0.0.0" }
                  : { brand: item.brand, version },
              ),
              fullVersion: version,
              platform: "Linux",
              platformVersion: "",
              architecture: "x86",
              model: "",
              mobile: false,
              bitness: "64",
              wow64: false,
            },
          },
          sessionId,
        )
        .catch(() => {});
    }
    const timezone = env.EGO_BROWSER_TIMEZONE?.trim();
    if (timezone)
      await this.chrome.bridge
        .call(
          "Emulation.setTimezoneOverride",
          { timezoneId: timezone },
          sessionId,
        )
        .catch(() => {});
    const locale = env.EGO_BROWSER_LOCALE?.trim();
    if (locale)
      await this.chrome.bridge
        .call("Emulation.setLocaleOverride", { locale }, sessionId)
        .catch(() => {});
    this.overridden.add(targetId);
  }
  /**
   * Collect every iframe subtree below a Page for snapshot recursion. The
   * Page's frame tree supplies same-process frames; OOPIF targets get one
   * ephemeral session each and their frame trees are spliced into the merged
   * tree, so frames of both kinds nest in one depth-first plan. Each frame's
   * owner node is resolved in the session that owns its parent document.
   * Attached OOPIF sessions are detached by the returned cleanup;
   * same-process frames reuse the Page session and need no extra attach.
   */
  private async collectSnapshotFrames(
    pageTargetId: string,
    pageSessionId: string,
    check: () => void,
  ): Promise<{ frames: SnapshotFrame[]; detach: () => Promise<void> }> {
    const sessions: string[] = [];
    const detach = async () => {
      for (const sessionId of sessions)
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
      sessions.length = 0;
    };
    const oopifEnabled = process.env.EGO_OOPIF_SNAPSHOT !== "0";
    const sameProcessEnabled = process.env.EGO_SAME_PROCESS_IFRAME !== "0";
    if (!oopifEnabled && !sameProcessEnabled) return { frames: [], detach };
    const call = (method: string, params: any = {}, sessionId?: string) => {
      check();
      return this.chrome.bridge.call(method, params, sessionId);
    };
    try {
      const [{ frameTree }, targetsResult] = await Promise.all([
        call("Page.getFrameTree", {}, pageSessionId),
        oopifEnabled
          ? this.chrome.bridge.call("Target.getTargets")
          : Promise.resolve({ targetInfos: [] }),
      ]);
      const pageRootFrameId = frameTree?.frame?.id;
      if (typeof pageRootFrameId !== "string") return { frames: [], detach };
      // frameId -> session that owns that frame's document.
      const frameSession = new Map<string, string>();
      const visit = (node: any, sessionId: string) => {
        const frameId = node?.frame?.id;
        if (typeof frameId !== "string") return;
        frameSession.set(frameId, sessionId);
        for (const child of node.childFrames ?? []) visit(child, sessionId);
      };
      visit(frameTree, pageSessionId);
      const findNode = (node: any, frameId: string): any => {
        if (node?.frame?.id === frameId) return node;
        for (const child of node.childFrames ?? []) {
          const found = findNode(child, frameId);
          if (found) return found;
        }
        return undefined;
      };

      type FrameRecord = {
        targetId: string;
        sessionId: string;
        frameId: string;
        parentFrameId: string;
        tree: any;
      };
      const records: FrameRecord[] = [];
      const knownParents = new Set<string>(frameSession.keys());
      const byTargetId = new Map<string, string>();
      const seen = new Set<string>();
      if (oopifEnabled) {
        const { targetInfos = [] } = targetsResult;
        const pageInfo = this.targets.get(pageTargetId);
        const context = pageInfo?.browserContextId;
        const chromeId =
          this.targetChrome.get(pageTargetId) ?? this.currentChromeId;
        const candidates = new Map<string, any>();
        for (const info of targetInfos) {
          if (info?.type !== "iframe") continue;
          if (
            context !== undefined &&
            info.browserContextId !== undefined &&
            info.browserContextId !== context
          )
            continue;
          if ((this.targetChrome.get(info.targetId) ?? chromeId) !== chromeId)
            continue;
          const parentFrameId = info.parentFrameId ?? info.parentId;
          if (typeof parentFrameId !== "string") continue;
          candidates.set(info.targetId, { info, parentFrameId });
        }

        const attach = async (info: any): Promise<FrameRecord | undefined> => {
          let sessionId: string;
          try {
            ({ sessionId } = await this.chrome.bridge.call(
              "Target.attachToTarget",
              { targetId: info.targetId, flatten: true },
            ));
          } catch {
            return undefined;
          }
          sessions.push(sessionId);
          try {
            const child = await call("Page.getFrameTree", {}, sessionId);
            const frameId = child?.frameTree?.frame?.id;
            if (typeof frameId !== "string") return undefined;
            return {
              targetId: info.targetId,
              sessionId,
              frameId,
              parentFrameId: info.parentFrameId ?? info.parentId,
              tree: child.frameTree,
            };
          } catch {
            return undefined;
          }
        };
        // Grow the owned frontier from the Page tree, splicing each OOPIF's
        // own frame tree under its parent so nested frames stay discoverable.
        let grew = true;
        while (grew) {
          grew = false;
          for (const [targetId, candidate] of candidates) {
            if (seen.has(targetId)) continue;
            if (!knownParents.has(candidate.parentFrameId)) continue;
            seen.add(targetId);
            const record = await attach(candidate.info);
            if (!record) continue;
            const parentFrameId =
              byTargetId.get(record.parentFrameId) ?? record.parentFrameId;
            if (!frameSession.has(record.frameId)) {
              const parentNode = findNode(frameTree, parentFrameId);
              if (parentNode) {
                parentNode.childFrames ??= [];
                parentNode.childFrames.push(record.tree);
                visit(record.tree, record.sessionId);
                for (const frameId of frameSession.keys())
                  knownParents.add(frameId);
              }
            }
            records.push(record);
            byTargetId.set(record.targetId, record.frameId);
            knownParents.add(record.frameId);
            knownParents.add(record.targetId);
            grew = true;
          }
        }
      }

      const planned = planChildFrames(
        frameTree,
        records.map((record) => ({
          targetId: record.targetId,
          type: "iframe",
          frameId: record.frameId,
          parentFrameId: record.parentFrameId,
        })),
      );
      const frames: SnapshotFrame[] = [];
      for (const frame of planned.frames) {
        if (frame.kind === "oopif" && !oopifEnabled) continue;
        if (frame.kind === "same-process" && !sameProcessEnabled) continue;
        const sessionId = frameSession.get(frame.frameId) ?? pageSessionId;
        const parentSession = frame.parentFrameId
          ? (frameSession.get(frame.parentFrameId) ?? pageSessionId)
          : pageSessionId;
        let ownerBackendNodeId: number | undefined;
        try {
          const owner = await call(
            "DOM.getFrameOwner",
            { frameId: frame.frameId },
            parentSession,
          );
          if (Number.isSafeInteger(owner?.backendNodeId))
            ownerBackendNodeId = owner.backendNodeId;
        } catch {}
        frames.push({
          frameId: frame.frameId,
          parentFrameId: frame.parentFrameId,
          ...(ownerBackendNodeId === undefined ? {} : { ownerBackendNodeId }),
          cdp: (method, params) =>
            frame.kind === "same-process" &&
            method === "Accessibility.getFullAXTree" &&
            params?.frameId === undefined
              ? call(
                  method,
                  { ...(params ?? {}), frameId: frame.frameId },
                  sessionId,
                )
              : call(method, params, sessionId),
        });
      }
      return { frames, detach };
    } catch {
      await detach();
      return { frames: [], detach };
    }
  }
  /**
   * Record the running Chrome version and apply the version policy. Outside
   * the tested range the host still starts (an audit entry explains why);
   * EGO_CHROME_STRICT_VERSION=1 turns that into a startup failure.
   */
  async loadChromeVersionPolicy() {
    const identity = await this.browserIdentity();
    const raw = identity?.version ?? "";
    const parsed =
      parseChromeVersion(raw) ?? parseChromeVersion(identity?.ua ?? "");
    const support = describeChromeSupport(parsed);
    const info = {
      version: raw || "unknown",
      ...support,
    };
    this.chromeVersion = info;
    await this.auditWrite({
      action: "chrome.version",
      decision: "allow",
      ...(support.supported ? {} : { reason: "unsupported_chrome_version" }),
      result: {
        version: info.version,
        supported: support.supported,
        testedRange: support.testedRange,
      },
    });
    if (!support.supported && process.env.EGO_CHROME_STRICT_VERSION === "1")
      throw egoError("EGO_UNSUPPORTED_CHROME_VERSION", support.reason);
    return info;
  }
  private attachAx(targetId: string): Promise<string> {
    const known = this.axSessions.get(targetId);
    if (known) return Promise.resolve(known);
    let pending = this.axAttaching.get(targetId);
    if (pending) return pending;
    pending = (async () => {
      try {
        const { sessionId } = await this.chrome.bridge.call(
          "Target.attachToTarget",
          { targetId, flatten: true },
        );
        this.axSessions.set(targetId, sessionId);
        this.axTargets.set(sessionId, targetId);
        await this.applyOverrides(sessionId, targetId);
        await this.chrome.bridge
          .call("Accessibility.enable", {}, sessionId)
          .catch(() => {});
        // Page events carry the theme fragment from the bundled home page.
        // The session is host-owned, so these events stay internal.
        if (!this.pageEnabled.has(sessionId)) {
          await this.chrome.bridge
            .call("Page.enable", {}, sessionId)
            .catch(() => {});
          this.pageEnabled.add(sessionId);
        }
        return sessionId;
      } finally {
        this.axAttaching.delete(targetId);
      }
    })();
    this.axAttaching.set(targetId, pending);
    return pending;
  }
  add(socket: Socket): Client {
    const client: Client = {
      socket,
      sessions: new Map(),
      discovery: new Set(),
    };
    this.clients.add(client);
    socket.on("close", () => {
      this.clients.delete(client);
      for (const sessionId of client.sessions.keys())
        void this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
    });
    return client;
  }
  private send(client: Client, message: unknown) {
    if (!client.socket.destroyed)
      client.socket.write(JSON.stringify(message) + "\n");
  }
  private onEvent(event: any) {
    void this.handleBrowserEvents(event);
    const info = event.params?.targetInfo;
    if (info?.targetId) {
      this.targets.set(info.targetId, info);
      this.targetChrome.set(info.targetId, this.currentChromeId);
      if (
        event.method === "Target.targetCreated" ||
        event.method === "Target.targetInfoChanged"
      )
        this.noteTarget(info);
    }
    if (event.method === "Target.targetDestroyed")
      this.forgetTarget(event.params?.targetId);
    if (
      (event.method === "Target.targetCrashed" ||
        event.method === "Inspector.targetCrashed") &&
      typeof event.params?.targetId === "string"
    )
      void this.reloadCrashedTarget(event.params.targetId);
    for (const client of this.clients) {
      if (event.sessionId) {
        const session = client.sessions.get(event.sessionId);
        if (!session || session.internal) continue;
        try {
          this.spaces.require(session.spaceId);
        } catch {
          continue;
        }
        if (event.method === "Target.attachedToTarget") {
          client.sessions.set(event.params.sessionId, {
            spaceId: session.spaceId,
            targetId: info.targetId,
            chromeId: this.currentChromeId,
            parent: event.sessionId,
          });
        }
        this.send(client, { event, spaceId: session.spaceId });
        if (event.method === "Target.detachedFromTarget")
          this.forgetSession(client, event.params.sessionId);
      } else if (event.method === "Target.detachedFromTarget") {
        const session = client.sessions.get(event.params.sessionId);
        if (!session) continue;
        try {
          this.spaces.require(session.spaceId);
          if (!session.internal)
            this.send(client, { event, spaceId: session.spaceId });
        } catch {}
        this.forgetSession(client, event.params.sessionId);
      } else if (
        [
          "Target.targetCreated",
          "Target.targetInfoChanged",
          "Target.targetDestroyed",
        ].includes(event.method)
      ) {
        const target = info ?? this.targets.get(event.params.targetId);
        if (!target) continue;
        for (const id of client.discovery) {
          try {
            if (
              this.spaces.require(id).browserContextId ===
              target.browserContextId
            )
              this.send(client, { event, spaceId: id });
          } catch {}
        }
      }
    }
    if (event.method === "Target.targetCreated") {
      if (
        info?.type === "page" &&
        this.spaces.findByContext(info.browserContextId) &&
        this.prewarm
      )
        void this.attachAx(info.targetId).catch(() => {});
    } else if (event.method === "Target.detachedFromTarget") {
      for (const [targetId, sessionId] of this.axSessions)
        if (sessionId === event.params.sessionId) {
          this.axSessions.delete(targetId);
          this.axTargets.delete(sessionId);
          this.pageEnabled.delete(sessionId);
        }
    }
    if (event.method === "Page.navigatedWithinDocument" && event.sessionId) {
      const targetId = this.axTargets.get(event.sessionId);
      if (targetId)
        this.spaEpoch.set(targetId, (this.spaEpoch.get(targetId) ?? 0) + 1);
      if (themeSwitchEnabled()) {
        const mode = themeModeFromUrl(
          String(event.params?.url ?? ""),
          homeUrl(),
        );
        if (mode) void this.applyTheme(mode).catch(() => {});
      }
    }
    if (event.method === "Target.targetDestroyed") {
      this.targets.delete(event.params.targetId);
      this.axSessions.delete(event.params.targetId);
      this.overridden.delete(event.params.targetId);
      this.spaEpoch.delete(event.params.targetId);
      this.deleteDiffBaselinesForTarget(event.params.targetId);
      for (const [id, targetId] of this.active)
        if (targetId === event.params.targetId) this.active.delete(id);
      for (const client of this.clients)
        for (const [id, session] of client.sessions)
          if (session.targetId === event.params.targetId)
            this.forgetSession(client, id);
    }
  }
  private async handleBrowserEvents(event: any) {
    if (event.method === "Browser.downloadWillBegin") {
      const params = event.params ?? {};
      const decision = downloadDecision(this.policy, {
        name: params.suggestedFilename ?? "download",
        totalBytes: 0,
      });
      this.downloadTotal += 1;
      if (decision.blocked) this.downloadDenied += 1;
      const downloadSpace = params.browserContextId
        ? this.spaces.findByContext(params.browserContextId)
        : undefined;
      if (downloadSpace) {
        try {
          await this.requireAction(
            downloadSpace.id,
            "download",
            typeof params.url === "string" ? params.url : undefined,
          );
        } catch (error: any) {
          this.downloadDenied += 1;
          this.downloads.set(params.guid, {
            spaceId: downloadSpace.id,
            name: sanitizeDownloadName(params.suggestedFilename),
            blocked: error?.error_code ?? "download_denied",
          });
          await this.chrome.bridge
            .call("Browser.cancelDownload", { guid: params.guid })
            .catch(() => {});
          return;
        }
      }
      this.downloads.set(params.guid, {
        spaceId: downloadSpace?.id ?? 0,
        name: sanitizeDownloadName(params.suggestedFilename),
        rawName: String(params.suggestedFilename ?? "download"),
        ...(decision.blocked ? { blocked: decision.blocked } : {}),
      });
      if (decision.blocked) {
        await this.chrome.bridge
          .call("Browser.cancelDownload", { guid: params.guid })
          .catch(() => {});
        await this.auditWrite({
          action: "download",
          decision: "deny",
          reason: decision.blocked,
          result: { ok: false },
        });
      }
      return;
    }
    if (event.method === "Browser.downloadProgress") {
      const params = event.params ?? {};
      if (params.state === "inProgress") {
        const total = Number(params.totalBytes ?? 0);
        const received = Number(params.receivedBytes ?? 0);
        const known = this.downloads.get(params.guid);
        if (known?.spaceId) {
          const space = this.spaces.require(known.spaceId, false);
          const used =
            (this.downloadBytes.get(known.spaceId) ?? 0) +
            Math.max(total, received);
          if (space && used > space.quota.downloadBytes) {
            this.quotaState.set(known.spaceId, "exceeded");
            await this.chrome.bridge
              .call("Browser.cancelDownload", { guid: params.guid })
              .catch(() => {});
            this.downloadDenied += 1;
            await this.auditWrite({
              taskSpace: known.spaceId,
              action: "download",
              decision: "deny",
              reason: "quota_download",
              result: {
                ok: false,
                bytes: received,
                quotaKind: "download",
                limit: space.quota.downloadBytes,
                used,
              },
            });
            return;
          }
        }
        if (
          Math.max(total, received) > this.policy.download.maxBytes &&
          !this.downloads.get(params.guid)?.blocked
        ) {
          this.downloads.set(params.guid, {
            spaceId: 0,
            name: "download",
            blocked: "download_too_large",
          });
          await this.chrome.bridge
            .call("Browser.cancelDownload", { guid: params.guid })
            .catch(() => {});
          await this.auditWrite({
            action: "download",
            decision: "deny",
            reason: "download_too_large",
            result: { ok: false, bytes: received },
          });
        }
        return;
      }
      if (params.state !== "completed" || !this.downloadRoot) return;
      let spaceDir: string | undefined;
      let source: string | undefined;
      for (const entry of await readdir(this.downloadRoot).catch(() => [])) {
        if (entry === "tasks") continue;
        const candidate = joinPath(this.downloadRoot, entry, params.guid);
        if (
          await stat(candidate)
            .then((s) => s.isFile())
            .catch(() => false)
        ) {
          spaceDir = entry;
          source = candidate;
          break;
        }
      }
      if (!source || !spaceDir) return;
      const quotaSpaceId = Number(spaceDir);
      const sourceInfo = await stat(source).catch(() => undefined);
      const quotaSpace = this.spaces.require(quotaSpaceId, false);
      if (
        quotaSpace &&
        (this.downloadBytes.get(quotaSpaceId) ?? 0) + (sourceInfo?.size ?? 0) >
          quotaSpace.quota.downloadBytes
      ) {
        await unlink(source).catch(() => {});
        this.quotaState.set(quotaSpaceId, "exceeded");
        this.downloadBytes.set(
          quotaSpaceId,
          (this.downloadBytes.get(quotaSpaceId) ?? 0) + (sourceInfo?.size ?? 0),
        );
        this.downloadDenied += 1;
        await this.auditWrite({
          taskSpace: quotaSpaceId,
          action: "download",
          decision: "deny",
          reason: "quota_download",
          result: {
            ok: false,
            bytes: sourceInfo?.size ?? 0,
            quotaKind: "download",
            limit: quotaSpace.quota.downloadBytes,
            used:
              (this.downloadBytes.get(quotaSpaceId) ?? 0) +
              (sourceInfo?.size ?? 0),
          },
        });
        return;
      }
      const known = this.downloads.get(params.guid);
      if (known?.blocked) {
        await unlink(source).catch(() => {});
        await this.auditWrite({
          taskSpace: Number(spaceDir),
          action: "download",
          decision: "deny",
          reason: known.blocked,
        });
        return;
      }
      const rawName = known?.rawName ?? known?.name ?? "download";
      const decision = downloadDecision(this.policy, { name: rawName });
      const name = sanitizeDownloadName(rawName);
      const tasks = joinPath(this.downloadRoot, "tasks", spaceDir);
      await mkdir(tasks, { recursive: true, mode: 0o700 }).catch(() => {});
      const target = joinPath(
        tasks,
        `${Date.now()}-${params.guid.slice(0, 8)}-${name}`,
      );
      if (decision.blocked) {
        await unlink(source).catch(() => {});
        await this.auditWrite({
          taskSpace: Number(spaceDir),
          action: "download",
          decision: "deny",
          reason: decision.blocked,
        });
        return;
      }
      await rename(source, target).catch(() => {});
      await chmod(target, 0o600).catch(() => {});
      const info = await stat(target).catch(() => undefined);
      this.downloadBytes.set(
        Number(spaceDir),
        (this.downloadBytes.get(Number(spaceDir)) ?? 0) + (info?.size ?? 0),
      );
      this.downloadInfo.set(Number(spaceDir), {
        path: redactPath(target),
        rawPath: target,
        size: info?.size ?? 0,
        suggestedFilename: name,
        blocked: false,
      });
      await this.auditWrite({
        taskSpace: Number(spaceDir),
        action: "download",
        decision: "allow",
        result: { ok: true, bytes: info?.size ?? 0 },
      });
      return;
    }
    if (
      event.method === "Page.javascriptDialogOpening" ||
      event.method === "Page.javascriptDialogClosed"
    ) {
      await this.handleDialogEvent(event);
    }
  }

  private async handleDialogEvent(event: any) {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    if (event.method === "Page.javascriptDialogClosed") {
      const timer = this.dialogTimers.get(sessionId);
      if (timer) clearTimeout(timer);
      this.dialogTimers.delete(sessionId);
      return;
    }
    const params = event.params ?? {};
    const kind = dialogKind(params.type);
    let spaceId = 0;
    for (const client of this.clients)
      for (const [id, session] of client.sessions)
        if (id === sessionId) spaceId = session.spaceId;
    const messageHash = createHash("sha256")
      .update(String(params.message ?? ""))
      .digest("hex");
    const decision = dialogDecision(this.policy, kind);
    this.dialogHistory.push({
      kind,
      messageHash,
      decision: decision.hold ? "hold" : "auto",
      by: decision.hold ? "policy-hold" : "policy",
    });
    if (this.dialogHistory.length > 40) this.dialogHistory.shift();
    await this.auditWrite({
      taskSpace: spaceId || undefined,
      action: `dialog.${kind}`,
      decision: decision.hold ? "hold" : "allow",
      result: { ok: true },
    });
    const handle = () =>
      this.chrome.bridge
        .call(
          "Page.handleJavaScriptDialog",
          { accept: decision.accept, promptText: decision.promptText },
          sessionId,
        )
        .catch(() => {});
    if (!decision.hold) {
      await handle();
      return;
    }
    if (this.policy.dialog.ttlMs > 0) {
      const timer = setTimeout(() => {
        this.dialogTimers.delete(sessionId);
        void handle();
        void this.auditWrite({
          taskSpace: spaceId || undefined,
          action: `dialog.${kind}`,
          decision: "deny",
          reason: "dialog_ttl",
        });
      }, this.policy.dialog.ttlMs);
      timer.unref?.();
      this.dialogTimers.set(sessionId, timer);
    }
  }

  private forgetSession(client: Client, id: string) {
    for (const [child, value] of client.sessions)
      if (value.parent === id) this.forgetSession(client, child);
    client.sessions.delete(id);
  }
  private async targetsFor(spaceId: number) {
    const space = this.spaces.require(spaceId);
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    for (const target of targetInfos) this.targets.set(target.targetId, target);
    if (space.isolation === "profile")
      return targetInfos.filter(
        (target: any) =>
          this.targetChrome.get(target.targetId) === space.chromeId &&
          target.type === "page",
      );
    if (space.isolation === "shared")
      return targetInfos.filter(
        (target: any) => this.tabOwner.get(target.targetId) === space.id,
      );
    return targetInfos.filter(
      (target: any) => target.browserContextId === space.browserContextId,
    );
  }
  private async target(spaceId: number, targetId: string) {
    const target = (await this.targetsFor(spaceId)).find(
      (target: any) => target.targetId === targetId,
    );
    if (!target) {
      const owner = this.tabOwner.get(targetId);
      if (owner !== undefined && owner !== spaceId)
        throw egoError(
          "EGO_TAB_OWNED_BY_OTHER",
          "This tab belongs to another task space",
        );
      if (this.degradedSpaces.has(spaceId))
        throw egoError(
          "EGO_SPACE_DEGRADED",
          "This task space lost tabs during recovery; open a new tab",
        );
      throw egoError(
        "EGO_WEB_CONTENTS_UNAVAILABLE",
        "Target does not belong to the selected task space",
      );
    }
    return target;
  }
  private async captureFocusedTarget(spaceId: number) {
    const space = this.spaces.require(spaceId, false);
    if (this.chrome.headless) return;
    const { targetInfos } = await this.chrome.bridge.call("Target.getTargets");
    for (const target of targetInfos.filter(
      (t: any) =>
        t.type === "page" && t.browserContextId === space.browserContextId,
    )) {
      const { sessionId } = await this.chrome.bridge.call(
        "Target.attachToTarget",
        { targetId: target.targetId, flatten: true },
      );
      try {
        const { result } = await this.chrome.bridge.call(
          "Runtime.evaluate",
          {
            expression: "document.hasFocus()",
            returnByValue: true,
            timeout: 500,
          },
          sessionId,
          750,
        );
        if (result?.value === true) {
          this.active.set(spaceId, target.targetId);
          return;
        }
      } catch {
        // A modal dialog can prevent a focus probe; keep the last known tab.
      } finally {
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
      }
    }
  }
  private async revoke(spaceId: number) {
    this.epochs.set(spaceId, (this.epochs.get(spaceId) ?? 0) + 1);
    const space = this.spaces.require(spaceId, false);
    for (const [targetId, sessionId] of this.axSessions) {
      if (
        this.targets.get(targetId)?.browserContextId !== space.browserContextId
      )
        continue;
      this.axSessions.delete(targetId);
      await this.chrome.bridge
        .call("Target.detachFromTarget", { sessionId })
        .catch(() => {});
    }
    for (const client of this.clients) {
      for (const [sessionId, session] of client.sessions) {
        if (session.spaceId !== spaceId) continue;
        // Detaching releases paused auto-attached children before user control.
        await this.chrome.bridge
          .call("Target.detachFromTarget", { sessionId })
          .catch(() => {});
        this.forgetSession(client, sessionId);
      }
      client.discovery.delete(spaceId);
    }
  }
  private async applySpacePolicy(space: any) {
    const policy = this.policy;
    if (policy.permissions.enforce) {
      let unenforced = false;
      for (const name of policy.permissions.denied) {
        try {
          await this.chrome.bridge.call("Browser.setPermission", {
            permission: { name },
            setting: "denied",
            browserContextId: space.browserContextId,
          });
        } catch (error: any) {
          if (error?.code === -32601) unenforced = true;
        }
      }
      this.permissionsUnenforced = unenforced;
    }
    if (this.downloadRoot && policy.tier !== "open") {
      const downloadPath = joinPath(this.downloadRoot, String(space.id));
      await mkdir(downloadPath, { recursive: true, mode: 0o700 }).catch(
        () => {},
      );
      try {
        await this.chrome.bridge.call("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          browserContextId: space.browserContextId,
          downloadPath,
          eventsEnabled: true,
        });
      } catch (error) {
        await this.auditWrite({
          taskSpace: space.id,
          action: "download.behavior",
          decision: "deny",
          reason: "download_behavior_unavailable",
          result: { ok: false },
        });
      }
    }
  }

  private permissionOrigins = new Set<string>();

  private async applyPermissionsForOrigin(spaceId: number, url: unknown) {
    if (!this.policy.permissions.enforce || typeof url !== "string") return;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      return;
    }
    if (!origin || origin === "null") return;
    const key = `${spaceId}|${origin}`;
    if (this.permissionOrigins.has(key)) return;
    const space = this.spaces.require(spaceId, false);
    let unenforced = false;
    const errors: string[] = [];
    let applied = 0;
    for (const name of this.policy.permissions.denied) {
      try {
        await this.chrome.bridge.call("Browser.setPermission", {
          permission: { name },
          setting: "denied",
          origin,
          browserContextId: space.browserContextId,
        });
        applied += 1;
      } catch (error: any) {
        if (error?.code === -32601) unenforced = true;
        else
          errors.push(
            `${name}:${String(error?.message ?? error).slice(0, 60)}`,
          );
      }
    }
    this.permissionsUnenforced = unenforced;
    if (!unenforced) this.permissionOrigins.add(key);
    await this.auditWrite({
      taskSpace: spaceId,
      action: "permissions",
      origin,
      decision: unenforced ? "hold" : "allow",
      reason: unenforced ? "permissions_unenforced" : undefined,
      result: {
        ok: errors.length === 0,
        applied,
        errors: errors.length ? errors : undefined,
        context: space.browserContextId,
      },
    });
  }

  private async enforceCdpPolicy(spaceId: number, method: string, params: any) {
    const policy = this.policy;
    if (policy.tier === "open") return;
    if (method === "Page.navigate")
      await this.applyPermissionsForOrigin(spaceId, params?.url);
    if (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") {
      const source =
        method === "Runtime.evaluate"
          ? params?.expression
          : (params?.functionDeclaration ?? params?.expression);
      const verdict = evalDenied(policy, source);
      await this.auditWrite({
        taskSpace: spaceId,
        action: "eval",
        decision: verdict.denied ? "deny" : "allow",
        reason: verdict.denied ? "eval_requires_opt_in" : undefined,
        sha256: verdict.sha256,
        result: { ok: !verdict.denied, bytes: verdict.length },
      });
      if (verdict.denied) throw new PolicyError("eval_requires_opt_in");
      return;
    }
    if (method === "DOM.setFileInputFiles") {
      const result = await assertUploadAllowed(
        Array.isArray(params?.files) ? params.files : [],
        this.upload,
      ).catch(async (error) => {
        await this.auditWrite({
          taskSpace: spaceId,
          action: "upload",
          decision: "deny",
          reason: error?.reason ?? "upload_denied",
        });
        throw error;
      });
      await this.requireAction(spaceId, "upload");
      await this.auditWrite({
        taskSpace: spaceId,
        action: "upload",
        decision: "allow",
        result: { ok: true, bytes: result.totalBytes },
        sha256: result.files
          .map((file: any) => file.sha256)
          .filter(Boolean)
          .join(","),
      });
      return;
    }
    // The harness itself arms downloads and file-chooser interception through
    // these two methods. Allow only the shapes it uses: a download directory
    // rooted at the host's own download root, and boolean chooser toggles.
    // Uploads still pass through DOM.setFileInputFiles above.
    if (method === "Page.setDownloadBehavior") {
      const behavior = params?.behavior;
      const downloadRoots = [
        this.downloadRoot,
        joinPath(runtimeStateDir(), "downloads"),
      ].filter(Boolean);
      const safe =
        behavior === "default" ||
        (behavior === "allowAndName" &&
          typeof params?.downloadPath === "string" &&
          downloadRoots.some((root) =>
            pathUnder(resolve(root), resolve(params.downloadPath)),
          ));
      if (safe) return;
    }
    if (
      method === "Page.setInterceptFileChooserDialog" &&
      typeof params?.enabled === "boolean"
    )
      return;
    // Target./Browser.* are routed by the host itself, but explicit policy
    // denials still apply before that routing.
    const hosted =
      method.startsWith("Target.") || method.startsWith("Browser.");
    const blocked = hosted
      ? policy.cdp.blacklist.some(
          (entry) =>
            entry === method ||
            (entry.endsWith(".*") && method.startsWith(entry.slice(0, -1))),
        )
      : cdpBlocked(policy, method);
    if (blocked) {
      await this.auditWrite({
        taskSpace: spaceId,
        action: `cdp.${method}`,
        decision: "deny",
        reason: "cdp_blocked",
      });
      throw new PolicyError("cdp_blocked");
    }
  }

  async cdp(client: Client, spaceId: number, message: any) {
    const space = this.spaces.require(spaceId);
    const epoch = this.epochs.get(spaceId) ?? 0;
    const check = () => {
      this.spaces.require(spaceId);
      if ((this.epochs.get(spaceId) ?? 0) !== epoch)
        throw egoError(
          "EGO_TASK_SPACE_INACTIVE",
          "Task control changed during the command",
        );
      if (client.socket.destroyed)
        throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
    };
    const { method, sessionId } = message;
    const params = { ...(message.params ?? {}) };
    if (method === "Runtime.evaluate" && "readOnly" in params) {
      delete params.readOnly;
    }
    if (typeof method !== "string") invalid("CDP method required");
    await this.enforceCdpPolicy(spaceId, method, params);
    let session: Session | undefined;
    if (sessionId) {
      session = client.sessions.get(sessionId);
      if (!session || session.spaceId !== spaceId)
        throw egoError(
          "EGO_CDP_SEND_FAILED",
          "Session does not belong to the selected task space",
        );
      if ((session.chromeId ?? DEFAULT_PROFILE) !== this.currentChromeId)
        throw egoError(
          "EGO_TAB_OWNED_BY_OTHER",
          "Session belongs to another Chrome instance",
        );
    }
    if (method.startsWith("Target.") || method.startsWith("Browser.")) {
      if (method === "Browser.getVersion")
        return this.chrome.bridge.call(method);
      if (method === "Target.getTargets")
        return { targetInfos: await this.targetsFor(spaceId) };
      if (method === "Target.setDiscoverTargets") {
        if (params.discover) client.discovery.add(spaceId);
        else client.discovery.delete(spaceId);
        return {};
      }
      if (method === "Target.setAutoAttach" && session) {
        if (params.flatten !== true)
          invalid("Only flat sessions are supported");
        // Do not suspend pages in another CLI's background task. The runtime
        // supports waitingForDebugger=false and still initializes child sessions.
        return this.chrome.bridge.call(
          method,
          { ...params, waitForDebuggerOnStart: false },
          sessionId,
        );
      }
      if (method === "Target.detachFromTarget") {
        const owned = client.sessions.get(params.sessionId as string);
        if (!owned || owned.spaceId !== spaceId)
          throw egoError("EGO_CDP_SEND_FAILED", "Unknown task session");
        const result = await this.chrome.bridge.call(method, {
          sessionId: params.sessionId,
        });
        this.forgetSession(client, params.sessionId as string);
        return result;
      }
      if (method === "Browser.cancelDownload")
        return this.chrome.bridge.call(method, {
          guid: params.guid,
          browserContextId: space.browserContextId,
        });
      if (method === "Target.createTarget") {
        await this.enforceQuota(spaceId, "tabs");
        const result = await this.chrome.bridge.call(method, {
          url: params.url ?? "about:blank",
          ...(space.isolation === "shared"
            ? {}
            : { browserContextId: space.browserContextId }),
        });
        if (space.isolation === "shared")
          this.tabOwner.set(result.targetId, spaceId);
        check();
        this.active.set(spaceId, result.targetId);
        this.touchTab(result.targetId);
        this.persistSoon();
        return result;
      }
      if (
        [
          "Target.getTargetInfo",
          "Target.attachToTarget",
          "Target.activateTarget",
          "Target.closeTarget",
        ].includes(method)
      ) {
        const targetId = (params.targetId ?? session?.targetId) as string;
        if (
          this.chrome.headless &&
          method === "Target.activateTarget" &&
          this.active.get(spaceId) === targetId &&
          this.targets.has(targetId) &&
          !this.degradedSpaces.has(spaceId) &&
          (this.tabOwner.get(targetId) === undefined ||
            this.tabOwner.get(targetId) === spaceId)
        ) {
          this.touchTab(targetId);
          return {};
        }
        await this.target(spaceId, targetId);
        this.touchTab(targetId);
        check();
        const result = await this.chrome.bridge.call(method, {
          targetId,
          ...(method === "Target.attachToTarget" ? { flatten: true } : {}),
        });
        if (method === "Target.attachToTarget") {
          await this.chrome.bridge
            .call(
              "Emulation.setFocusEmulationEnabled",
              { enabled: true },
              result.sessionId,
            )
            .catch(() => {});
          try {
            check();
          } catch (error) {
            await this.chrome.bridge
              .call("Target.detachFromTarget", { sessionId: result.sessionId })
              .catch(() => {});
            throw error;
          }
          client.sessions.set(result.sessionId, {
            spaceId,
            targetId,
            chromeId: this.currentChromeId,
          });
          this.touchTab(targetId);
        }
        if (method === "Target.activateTarget") {
          this.active.set(spaceId, targetId);
          this.touchTab(targetId);
        }
        if (method === "Target.closeTarget") {
          this.tabOwner.delete(targetId);
          this.targetChrome.delete(targetId);
          this.forgetTarget(targetId);
        }
        return result;
      }
      throw egoError(
        "EGO_CDP_SEND_FAILED",
        `Unsupported task-scoped CDP method: ${method}`,
      );
    }
    if (!session || !sessionDomains.has(method.split(".")[0]))
      throw egoError(
        "EGO_CDP_SEND_FAILED",
        `Unsupported task-scoped CDP method: ${method}`,
      );
    this.touchTab(session.targetId);
    return this.chrome.bridge.call(method, params, sessionId);
  }
  private quotaStateFor(space: any) {
    const tabs = this.spaceTabs.get(space.id)?.size ?? 0;
    const memory = this.memoryBytes.get(space.id) ?? 0;
    const download = this.downloadBytes.get(space.id) ?? 0;
    const limits = space.quota;
    const ratios = [
      tabs / limits.tabs,
      memory / limits.memoryBytes,
      download / limits.downloadBytes,
    ];
    const used = Math.max(...ratios);
    return {
      used,
      state: used >= 1 ? "exceeded" : used >= 0.8 ? "warning" : "ok",
      kind: used >= 1 ? "mixed" : used >= 0.8 ? "mixed" : "ok",
    };
  }

  private quotaError(kind: string, limit: number, used: number) {
    return Object.assign(
      new Error(`quota exceeded: ${kind} (${used}/${limit})`),
      {
        error_code: "EGO_QUOTA_EXCEEDED",
        details: { kind, limit, used },
      },
    );
  }

  private chromePid(chrome: ChromeInstance = this.chrome): number | undefined {
    const candidate = chrome as ChromeInstance & {
      pid?: number;
      child?: { pid?: number };
    };
    const pid =
      candidate?.process?.pid ?? candidate?.pid ?? candidate?.child?.pid;
    return Number.isInteger(pid) && (pid as number) > 0 ? pid : undefined;
  }

  private async reclaimIdleTabsForSpace(
    space: any,
    targetChrome: ChromeInstance,
    memoryUsageBytes: number,
    memoryQuotaBytes: number,
    source: "pss" | "cdp",
  ): Promise<string[]> {
    if (space?.ownership && space.ownership !== "agent") return [];
    const pageTargets = (
      await this.targetsFor(space.id).catch(() => [])
    ).filter(
      (target: any) =>
        target?.type === "page" && typeof target.targetId === "string",
    );
    const tabIds =
      pageTargets.length > 0
        ? pageTargets.map((target: any) => String(target.targetId))
        : [...(this.spaceTabs.get(space.id)?.keys() ?? [])];
    if (tabIds.length <= 1) return [];
    const activeTargetId = this.active.get(space.id) ?? tabIds[0];
    const nowMs = this.now();
    const fallbackUsedAt = Number.isFinite(space?.createdAt)
      ? Number(space.createdAt)
      : nowMs;
    const candidates = tabIds.map((tabId) => ({
      tabId,
      active: tabId === activeTargetId,
      lastUsedAt: this.tabLastUsed.get(tabId) ?? fallbackUsedAt,
    }));
    const selected = selectReclaimableBackgroundTabs(
      candidates,
      memoryUsageBytes,
      memoryQuotaBytes,
      nowMs,
      { idleMs: 60_000, memoryRatio: 1.2, minTabs: 1 },
    );
    if (selected.length === 0) return [];
    const reclaimedTabIds: string[] = [];
    let remainingCount = tabIds.length;
    for (const tabId of selected) {
      if (tabId === activeTargetId || remainingCount <= 1) continue;
      try {
        await targetChrome.bridge.call("Target.closeTarget", {
          targetId: tabId,
        });
        remainingCount -= 1;
        reclaimedTabIds.push(tabId);
        this.tabOwner.delete(tabId);
        this.targetChrome.delete(tabId);
        this.targets.delete(tabId);
        this.axSessions.delete(tabId);
        this.overridden.delete(tabId);
        this.spaEpoch.delete(tabId);
        this.forgetTarget(tabId);
      } catch {
        // Ignore individual close failures so remaining idle tabs still reclaim.
      }
    }
    if (reclaimedTabIds.length > 0) {
      await this.auditWrite({
        taskSpace: space.id,
        action: "quota.reclaim",
        decision: "allow",
        reason: "memory_pressure",
        result: {
          ok: true,
          kind: source,
          bytes: memoryUsageBytes,
          totalBytes: memoryQuotaBytes,
          count: reclaimedTabIds.length,
        },
      });
    }
    return reclaimedTabIds;
  }

  private async sampleMemory(space: any, allowReclaim = true): Promise<number> {
    const targetChrome = space?.chromeId
      ? (this.chromes.get(space.chromeId)?.chrome ?? this.chrome)
      : this.chrome;
    const pid = this.chromePid(targetChrome);
    let sampled: number | null = null;
    let source: "pss" | "cdp" = "cdp";
    if (pid !== undefined) {
      sampled = await readProcessPssBytes(pid, this.readProcFile);
      if (sampled !== null) source = "pss";
    }
    if (sampled === null) {
      let heap = 0;
      try {
        const metrics = await targetChrome.bridge.call(
          "Performance.getMetrics",
        );
        const rows = Array.isArray(metrics?.metrics) ? metrics.metrics : [];
        heap = Number(
          rows.find((row: any) => row.name === "JSHeapUsedSize")?.value ?? 0,
        );
      } catch {}
      let counters: any = {};
      try {
        counters = await targetChrome.bridge.call("Memory.getDOMCounters");
      } catch {}
      sampled =
        heap +
          Number(counters?.nodes ?? 0) * 1024 +
          Number(counters?.jsEventListeners ?? 0) * 256 ||
        ((this.spaceTabs.get(space.id)?.size ?? 1) + 1) * 1024 * 1024;
    }
    this.memoryBytes.set(space.id, sampled);
    this.memorySource.set(space.id, source);
    this.memorySampledAt.set(space.id, this.now());

    const memoryQuotaBytes = Number(space?.quota?.memoryBytes ?? 0);
    if (
      allowReclaim &&
      memoryQuotaBytes > 0 &&
      sampled >= memoryQuotaBytes * 1.2
    ) {
      const reclaimed = await this.reclaimIdleTabsForSpace(
        space,
        targetChrome,
        sampled,
        memoryQuotaBytes,
        source,
      );
      if (reclaimed.length > 0 && source === "pss" && pid !== undefined) {
        const refreshed = await readProcessPssBytes(pid, this.readProcFile);
        if (refreshed !== null) {
          sampled = refreshed;
          this.memoryBytes.set(space.id, sampled);
          this.memorySampledAt.set(space.id, this.now());
        }
      }
    }

    this.maybeWarnQuota(space);
    return sampled;
  }

  private maybeWarnQuota(space: any) {
    const state = this.quotaStateFor(space);
    const previous = this.quotaState.get(space.id) ?? "ok";
    this.quotaState.set(space.id, state.state);
    if (state.state === "ok" || previous === state.state) return;
    const key = `${space.id}:${state.state}`;
    if (this.quotaWarned.has(key)) return;
    this.quotaWarned.add(key);
    for (const client of this.clients)
      this.send(client, {
        event: {
          method: "Ego.quotaWarning",
          params: {
            spaceId: space.id,
            kind: state.kind,
            used: state.used,
            quota: space.quota,
          },
        },
        spaceId: space.id,
      });
  }

  private async enforceQuota(
    spaceId: number,
    kind: "tabs" | "memory" | "download" | "heavy",
  ): Promise<void> {
    if (process.env.EGO_QUOTA === "off") return;
    const nowMs = this.now();
    if (process.env.EGO_QUOTA === "warn") {
      const space = this.spaces.require(spaceId, false);
      const last = this.memorySampledAt.get(spaceId);
      if (space && (last === undefined || nowMs - last > 10_000))
        await this.sampleMemory(space);
      return;
    }
    const space = this.spaces.require(spaceId, false);
    const limits = space.quota;
    if (kind === "tabs") {
      const tabs = (await this.targetsFor(space.id).catch(() => [])).filter(
        (target: any) => target.type === "page",
      ).length;
      if (tabs + 1 > limits.tabs)
        throw this.quotaError("tabs", limits.tabs, tabs + 1);
    }
    const last = this.memorySampledAt.get(space.id);
    if (kind === "heavy" || last === undefined || nowMs - last > 10_000) {
      const memory = await this.sampleMemory(space);
      if (memory > limits.memoryBytes)
        throw this.quotaError("memory", limits.memoryBytes, memory);
    }
    const download = this.downloadBytes.get(space.id) ?? 0;
    if (download > limits.downloadBytes)
      throw this.quotaError("download", limits.downloadBytes, download);
    this.maybeWarnQuota(space);
  }

  async loadLocks(): Promise<void> {
    await this.locks?.load();
  }

  private async cookieMetadata(bundleId: string) {
    if (!this.cookieStore)
      throw egoError(
        "EGO_COOKIE_INJECT_FAILED",
        "cookie bundles are unavailable",
      );
    return this.cookieStore.load(bundleId);
  }

  private async injectCookieBundle(space: any, bundleId: string) {
    if (process.env.EGO_COOKIE_BUNDLE === "0") return;
    const bundle = await this.cookieMetadata(bundleId);
    const { cookies, dropped } = normalizeCookieBundle(
      bundle.cookies,
      bundle.domains,
    );
    try {
      await this.chrome.bridge.call("Storage.setCookies", {
        cookies,
        ...(space.isolation === "ephemeral"
          ? { browserContextId: space.browserContextId }
          : {}),
      });
      await this.auditWrite({
        taskSpace: space.id,
        action: "cookie.inject",
        decision: "allow",
        result: {
          ok: true,
          bundleId,
          cookieCount: cookies.length,
          dropped,
        },
      });
    } catch (error: any) {
      await this.auditWrite({
        taskSpace: space.id,
        action: "cookie.inject",
        decision: "deny",
        reason: String(error?.message ?? error),
        result: { ok: false, bundleId, cookieCount: cookies.length, dropped },
      });
      throw Object.assign(
        new Error(`cookie injection failed: ${error?.message ?? error}`),
        {
          error_code: "EGO_COOKIE_INJECT_FAILED",
          details: { dropped, reason: String(error?.message ?? error) },
        },
      );
    }
  }

  private loadActionRules(): void {
    const configured = process.env.EGO_BROWSER_POLICY_FILE;
    const path = configured
      ? configured
      : this.directory
        ? joinPath(this.directory, "policy.json")
        : "";
    if (!path) return;
    try {
      const raw = readFileSync(path, "utf8");
      const parsed = parsePolicyFile(raw);
      this.actionRuleErrors = parsed.errors;
      this.actionRules = parsed.rules.filter((rule) => {
        if (this.policy.tier === "open") return true;
        if (rule.decision === "allow") return false;
        if (
          rule.decision === "confirm" &&
          (rule.action === "payment" || rule.action === "credential")
        )
          return false;
        return true;
      });
    } catch (error: any) {
      if (error?.code !== "ENOENT")
        this.actionRuleErrors = [`read failed: ${error?.message ?? error}`];
    }
    if (this.actionRuleErrors.length)
      void this.auditWrite({
        action: "policy.rules",
        decision: "hold",
        result: { ok: false, errors: this.actionRuleErrors.slice(0, 20) },
      });
  }

  private markTaint(spaceId: number): void {
    if (process.env.EGO_TAINT_TRACKING === "0") return;
    const origin = this.spaceOrigin(spaceId);
    if (!origin) return;
    let set = this.taintedOrigins.get(spaceId);
    if (!set) {
      set = new Set();
      this.taintedOrigins.set(spaceId, set);
    }
    set.add(origin);
  }

  private spaceOrigin(spaceId: number): string {
    const targetId = this.active.get(spaceId);
    const info = targetId ? this.targets.get(targetId) : undefined;
    const raw = String(info?.url ?? "");
    try {
      return new URL(raw).origin;
    } catch {
      return "";
    }
  }

  private taintedFrom(spaceId: number, toOrigin: string): string[] {
    if (process.env.EGO_TAINT_TRACKING === "0") return [];
    const set = this.taintedOrigins.get(spaceId);
    if (!set?.size) return [];
    return [...set].filter((origin) => origin !== toOrigin);
  }

  private async confirmDecision(input: {
    spaceId: number;
    action: string;
    origin: string;
    reason: string;
  }): Promise<void> {
    const by = async (decision: string, how: string) => {
      await this.auditWrite({
        taskSpace: input.spaceId,
        action: "policy.action",
        ...(input.origin ? { origin: input.origin } : {}),
        decision,
        reason: input.reason,
        result: { ok: decision === "allow", action: input.action, by: how },
      });
    };
    if (process.env.EGO_CONFIRM_ALLOW === "1") {
      await by("allow", "env-allow");
      return;
    }
    const command = process.env.EGO_CONFIRM_CMD;
    if (command) {
      const approved = await new Promise<boolean>((resolve) => {
        const child = execFile(
          "/bin/sh",
          ["-c", command],
          {
            timeout: 120_000,
            killSignal: "SIGKILL",
            maxBuffer: 64 * 1024,
          },
          (error) => resolve(!error),
        );
        child.stdin?.end(
          JSON.stringify({
            action: input.action,
            origin: input.origin,
            reason: input.reason,
          }),
        );
      });
      if (approved) {
        await by("allow", "confirm-cmd");
        return;
      }
      await by("deny", "confirm-cmd");
      throw Object.assign(new Error("user declined the action"), {
        error_code: "EGO_POLICY_DENIED",
        details: { reason: "user_declined", action: input.action },
      });
    }
    await by("hold", "confirm-required");
    throw Object.assign(
      new Error(
        `confirmation required for ${input.action} at ${input.origin || "unknown origin"}`,
      ),
      {
        error_code: "EGO_CONFIRM_REQUIRED",
        details: {
          action: input.action,
          origin: input.origin,
          reason: input.reason,
        },
      },
    );
  }

  private async requireAction(
    spaceId: number,
    action: any,
    toOriginInput?: string,
  ): Promise<void> {
    if (process.env.EGO_ACTION_POLICY === "0") return;
    const space = this.spaces.require(spaceId, false);
    if (!space) return;
    let toOrigin = this.spaceOrigin(spaceId);
    if (toOriginInput) {
      try {
        toOrigin = new URL(toOriginInput).origin;
      } catch {}
    }
    const decision = decideAction({
      origin: toOrigin,
      action,
      tier: this.policy.tier as any,
      rules: this.actionRules,
    });
    const cross = this.taintedFrom(spaceId, toOrigin);
    if (
      decision.decision === "allow" &&
      cross.length &&
      ["navigate", "submit", "upload"].includes(action)
    ) {
      await this.confirmDecision({
        spaceId,
        action,
        origin: toOrigin,
        reason: `tainted ${cross[0]} -> ${toOrigin}`,
      });
      return;
    }
    if (decision.decision === "allow") {
      await this.auditWrite({
        taskSpace: spaceId,
        action: "policy.action",
        ...(toOrigin ? { origin: toOrigin } : {}),
        decision: "allow",
        reason: decision.reason,
        result: { ok: true, action, by: "default" },
      });
      return;
    }
    if (decision.decision === "deny") {
      await this.auditWrite({
        taskSpace: spaceId,
        action: "policy.action",
        ...(toOrigin ? { origin: toOrigin } : {}),
        decision: "deny",
        reason: decision.reason,
        result: { ok: false, action, by: "default" },
      });
      throw Object.assign(new Error(`action denied: ${decision.reason}`), {
        error_code: "EGO_POLICY_DENIED",
        details: { reason: "policy", action },
      });
    }
    const crossOrigin = cross;
    const reason = crossOrigin.length
      ? `${decision.reason}; tainted ${crossOrigin[0]} -> ${toOrigin}`
      : decision.reason;
    await this.confirmDecision({ spaceId, action, origin: toOrigin, reason });
  }

  private instanceLimit(): number {
    const configured = Number(process.env.EGO_MAX_PROFILE_INSTANCES);
    return Number.isInteger(configured) && configured > 0
      ? Math.min(configured, 8)
      : 3;
  }

  async closeProfileInstances(): Promise<void> {
    for (const id of [...this.profileChrome.keys()])
      await this.stopProfileInstance(id).catch(() => {});
  }

  private instanceFor(id: string): any {
    const chromeId = this.profileChrome.get(id) ?? id;
    return this.chromes.get(chromeId);
  }

  private async stopProfileInstance(id: string): Promise<void> {
    const chromeId = this.profileChrome.get(id) ?? id;
    const instance = this.chromes.get(chromeId);
    if (!instance) {
      this.profileChrome.delete(id);
      return;
    }
    instance.closing = true;
    instance.watchdog?.stop();
    await instance.chrome.bridge
      .call("Browser.close", {}, undefined, 2_000)
      .catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    const exited = await new Promise<boolean>((resolve) => {
      if (
        !instance.chrome.process.pid ||
        instance.chrome.process.exitCode !== null ||
        instance.chrome.process.signalCode !== null
      )
        return resolve(true);
      const timer = setTimeout(() => resolve(false), 3_000);
      instance.chrome.process.once("exit", () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!exited) {
      try {
        instance.chrome.process.kill("SIGKILL");
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await instance.chrome.close().catch(() => {});
    this.chromes.delete(chromeId);
    this.profileChrome.delete(id);
    for (const [targetId, owner] of [...this.targetChrome])
      if (owner === chromeId) this.targetChrome.delete(targetId);
  }

  private instanceList() {
    return [...this.chromes.entries()]
      .filter(([id]) => id !== DEFAULT_PROFILE)
      .map(([id, instance]) => {
        this.checkInstanceLiveness(id, instance);
        return {
          id,
          profileId: instance.profileId,
          state: instance.state,
          lastUsed: instance.lastUsed,
        };
      });
  }

  private checkInstanceLiveness(id: string, instance: any): void {
    if (
      instance.state === "up" &&
      !instance.closing &&
      (instance.chrome.process.exitCode !== null ||
        instance.chrome.process.signalCode !== null)
    )
      void this.restartProfileInstance(id).catch(() => {});
  }

  private watchProfileInstance(id: string, instance: any): void {
    const crash = () => {
      if (instance.closing) return;
      void this.restartProfileInstance(id).catch(() => {});
    };
    instance.chrome.bridge.onClose = crash;
    instance.chrome.process.once("exit", crash);
    instance.watchdog = new BrowserWatchdog(
      () =>
        instance.chrome.bridge
          .call("Browser.getVersion", {}, undefined, 5_000)
          .catch((error: any) => {
            throw error;
          }),
      () => {
        try {
          instance.chrome.process.kill("SIGKILL");
        } catch {}
      },
      { intervalMs: 10_000, timeoutMs: 5_000, failures: 3 },
    );
    instance.watchdog.start();
  }

  private async launchProfileInstance(
    id: string,
    profileName: string,
  ): Promise<any> {
    const dir = profileDir(id);
    const chrome = await launchChrome(this.directory, process.env, {
      id,
      profileDir: joinPath(dir, "data"),
    });
    chrome.bridge.onEvent = (event) =>
      this.chromeContext.run({ chrome, chromeId: id }, () =>
        this.onEvent(event),
      );
    await chrome.bridge.call("Target.setDiscoverTargets", { discover: true });
    const configuredMax = Number(process.env.EGO_SUPERVISOR_MAX_RESTARTS);
    const instance = {
      chrome,
      profileId: id,
      profileName,
      state: "up" as const,
      lastUsed: Date.now(),
      supervisor: new InstanceSupervisor({
        ...(Number.isInteger(configuredMax) && configuredMax > 0
          ? { maxRestarts: configuredMax }
          : {}),
      }),
      policy: new RestartPolicy({
        ...(Number.isInteger(configuredMax) && configuredMax > 0
          ? { maxRestarts: configuredMax }
          : {}),
      }),
      watchdog: undefined as BrowserWatchdog | undefined,
    };
    this.chromes.set(id, instance);
    this.profileChrome.set(id, id);
    this.watchProfileInstance(id, instance);
    return instance;
  }

  async ensureProfileInstance(id: string, profileName = id): Promise<any> {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    const existing = this.chromes.get(id);
    if (existing?.state === "up") return existing;
    const starting = this.instanceStarting.get(id);
    if (starting) return starting;
    const promise = (async () => {
      if (!(await listProfileDirs()).some((profile) => profile.id === id))
        throw egoError("EGO_PROFILE_NOT_FOUND", `profile not found: ${id}`);
      if (existing?.state === "down")
        throw egoError("EGO_INSTANCE_DOWN", `profile instance is down: ${id}`);
      if (this.instanceList().length >= this.instanceLimit())
        throw egoError(
          "EGO_QUOTA_EXCEEDED",
          `profile instance limit reached (${this.instanceLimit()})`,
        );
      const instance = await this.launchProfileInstance(id, profileName);
      await this.supervisorAudit("restart", `profile:${id}`);
      return instance;
    })();
    this.instanceStarting.set(id, promise);
    try {
      return await promise;
    } finally {
      this.instanceStarting.delete(id);
    }
  }

  private async restartProfileInstance(id: string): Promise<void> {
    const active = this.instanceRestarting.get(id);
    if (active) return active;
    const instance = this.chromes.get(id);
    if (!instance || instance.state === "down") return;
    const job = this.restartProfileInstanceOnce(id, instance);
    this.instanceRestarting.set(id, job);
    try {
      await job;
    } finally {
      this.instanceRestarting.delete(id);
    }
  }

  private async restartProfileInstanceOnce(
    id: string,
    instance: any,
  ): Promise<void> {
    const decision = instance.supervisor.noteCrash();
    await new SupervisorLog(this.directory).append({
      event: "crash",
      reason: "profile_instance",
      chromeId: id,
      attempt: decision.attempt,
    });
    if ("reason" in decision) {
      instance.state = "down";
      instance.supervisor.markDown();
      instance.watchdog?.stop();
      for (const space of this.spaces.snapshot())
        if (space.chromeId === id)
          this.degradedSpaces.set(space.id, {
            reason: "instance_down",
            failedOrdinals: [],
          });
      this.persistSoon();
      await this.supervisorAudit("crash", `profile:${id}`);
      return;
    }
    try {
      if (decision.delayMs)
        await new Promise((resolve) => setTimeout(resolve, decision.delayMs));
      const previousTabs = new Map<
        number,
        Map<string, { ordinal: number; url: string; title: string }>
      >();
      for (const space of this.spaces.snapshot()) {
        if (space.chromeId !== id) continue;
        previousTabs.set(space.id, new Map(this.spaceTabs.get(space.id) ?? []));
        this.spaceTabs.delete(space.id);
      }
      for (const [targetId, chromeId] of [...this.targetChrome])
        if (chromeId === id) this.targetChrome.delete(targetId);
      instance.closing = true;
      await instance.chrome.bridge
        .call("Browser.close", {}, undefined, 1_000)
        .catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 500));
      await instance.chrome.close().catch(() => {});
      instance.watchdog?.stop();
      const next = await this.launchProfileInstance(id, instance.profileName);
      next.closing = false;
      next.policy = instance.policy;
      next.supervisor = instance.supervisor;
      next.supervisor.markUp();
      const recoveredFrom: Record<string, string> = {};
      // Recreate this instance's spaces from their known tabs.
      for (const [targetId, chromeId] of [...this.targetChrome])
        if (chromeId === id) this.targetChrome.delete(targetId);
      for (const space of this.spaces.snapshot()) {
        if (space.chromeId !== id) continue;
        this.spaceTabs.delete(space.id);
        const oldTabs = previousTabs.get(space.id) ?? new Map();
        const newTabs = new Map<
          string,
          { ordinal: number; url: string; title: string }
        >();
        let active: string | undefined;
        for (const [oldTarget, tab] of oldTabs) {
          this.targetChrome.delete(oldTarget);
          try {
            const created = await next.chrome.bridge.call(
              "Target.createTarget",
              { url: tab.url || "about:blank" },
              undefined,
              10_000,
            );
            if (created?.targetId) {
              this.targetChrome.set(created.targetId, id);
              recoveredFrom[oldTarget] = created.targetId;
              newTabs.set(created.targetId, tab);
              if (this.active.get(space.id) === oldTarget)
                active = created.targetId;
            }
          } catch {}
        }
        if (newTabs.size) this.spaceTabs.set(space.id, newTabs);
        for (const spaceItem of this.spaces.snapshot()) {
          if (spaceItem.chromeId !== id) continue;
          const event = {
            method: "Ego.hostRestarted",
            params: {
              generation: this.generation,
              hostInstanceId: this.instanceId,
              recoveredFrom,
              chromeId: id,
              spaceId: spaceItem.id,
            },
          };
          for (const client of this.clients)
            this.send(client, { event, spaceId: spaceItem.id });
        }
        if (active) {
          this.active.set(space.id, active);
          await next.chrome.bridge
            .call("Target.activateTarget", { targetId: active })
            .catch(() => {});
        }
        this.epochs.set(space.id, (this.epochs.get(space.id) ?? 0) + 1);
      }
      await this.supervisorAudit("restart", `profile:${id}`);
      this.persistSoon();
    } catch (error) {
      instance.state = "down";
      await new SupervisorLog(this.directory).append({
        event: "giveup",
        reason: "profile_restart_failed",
        chromeId: id,
        error: String((error as Error)?.message ?? error).slice(0, 300),
      });
      this.persistSoon();
    }
  }

  private async profileCreate(name: string) {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    return createProfile(name);
  }

  private async profileDelete(id: string) {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    if (id === DEFAULT_PROFILE || id === "Default")
      throw egoError("EGO_POLICY_DENIED", "default profile cannot be deleted");
    const chromeId = this.profileChrome.get(id) ?? id;
    const instance = this.chromes.get(chromeId) ?? this.instanceFor(id);
    for (const space of this.spaces.snapshot()) {
      if (space.profileId !== id) continue;
      await this.locks?.releaseSpace(space.id);
      if (instance)
        await this.chromeContext.run(
          { chrome: instance.chrome, chromeId },
          () => this.closeSpace(space.id),
        );
      else await this.closeSpace(space.id);
    }
    await this.stopProfileInstance(id);
    const dataDir = joinPath(profileDir(id), "data");
    const lockCleared = await clearStaleSingleton(dataDir).catch(() => false);
    if (!lockCleared) {
      const lock = await lstat(joinPath(dataDir, "SingletonLock")).catch(
        () => undefined,
      );
      if (lock)
        throw egoError(
          "EGO_PROFILE_IN_USE",
          `profile ${id} is still locked by a live Chrome process`,
        );
    }
    const moved = await markProfileDeleting(id);
    await clearStaleSingleton(joinPath(moved.movedTo, "data")).catch(
      () => false,
    );
    await removeProfileDir(moved.movedTo);
    this.persistSoon();
    return { deleted: id };
  }

  async profileRestart(id: string): Promise<{ restarted: boolean }> {
    if (!this.profileIsolation)
      throw egoError("EGO_POLICY_DENIED", "profile isolation is disabled");
    await this.restartProfileInstance(id);
    return { restarted: this.chromes.get(id)?.state === "up" };
  }

  quotaReport(spaceId: number) {
    const space = this.spaces.require(spaceId, false);
    const memorySource = this.memorySource.get(spaceId);
    return {
      tabs: this.spaceTabs.get(spaceId)?.size ?? 0,
      memoryBytes: this.memoryBytes.get(spaceId) ?? 0,
      ...(memorySource ? { memorySource } : {}),
      downloadBytes: this.downloadBytes.get(spaceId) ?? 0,
      limits: space.quota,
      state: this.quotaStateFor(space),
    };
  }

  queueStats(): { heavy: SemaphoreStats } {
    return {
      heavy: this.heavySemaphore.stats(),
    };
  }

  enqueue(client: Client, request: any) {
    if (request.method === "cancel") return this.cancelRequest(client, request);
    const spaceId =
      typeof request.spaceId === "number" ? request.spaceId : null;
    // A workspace lock waiting on `waitMs` must not stall the control lane:
    // the peer's release/renew would queue behind the wait and never unblock it.
    // Acquires for one lock name share a lane; release and renew stay on control.
    const lockLane =
      request.method === "workspaceLockAcquire"
        ? `workspace-lock:${String(request.args?.[0] ?? "")}`
        : null;
    const globalMode = process.env.EGO_QUEUE_MODE === "global";
    const cdpMethod =
      request.method === "cdp" ? String(request.args?.[0]?.method ?? "") : "";
    const cdpDomain = cdpMethod.includes(".") ? cdpMethod.split(".")[0] : "";
    const isUrgentDialog =
      request.method === "cdp" && cdpMethod === "Page.handleJavaScriptDialog";
    const isUnsupportedCdpDomain =
      request.method === "cdp" &&
      Boolean(cdpMethod) &&
      !cdpMethod.startsWith("Target.") &&
      !cdpMethod.startsWith("Browser.") &&
      !sessionDomains.has(cdpDomain);
    const isSpaceControl = [
      "handOffTaskSpace",
      "completeTaskSpace",
      "closeTaskSpace",
    ].includes(request.method);
    const control =
      globalMode ||
      (spaceId === null && !lockLane) ||
      isSpaceControl ||
      ["hello", "stop", "listTaskSpaces", "createTaskSpace"].includes(
        request.method,
      );
    const record = this.trackRequest(client, request, spaceId);
    const queuedAt = Date.now();
    const progress = setInterval(() => {
      if (record.started || record.cancelled) return;
      this.send(client, {
        progress: request.id,
        spaceId,
        waitMs: Date.now() - queuedAt,
      });
    }, 5_000);
    progress.unref?.();
    let cancelReject: ((error: any) => void) | undefined;
    const cancelled = new Promise((_, reject) => {
      cancelReject = reject;
    });
    record.reject = (error) => cancelReject?.(error);
    cancelled.catch(() => {});

    const runDispatched = async () => {
      clearInterval(progress);
      if (record.cancelled)
        throw Object.assign(new Error("request cancelled while queued"), {
          error_code: "EGO_CANCELLED",
        });
      record.started = true;
      const timeoutMs = this.requestTimeout(request);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          record.abort?.();
          reject(
            Object.assign(new Error(`request timed out after ${timeoutMs}ms`), {
              error_code: "EGO_OPERATION_FAILED",
            }),
          );
        }, timeoutMs);
      });
      try {
        return await Promise.race([
          this.dispatch(client, request),
          cancelled,
          timeout,
        ]);
      } finally {
        if (timer) clearTimeout(timer);
        this.untrackRequest(client, request.id);
      }
    };

    // Per-space RWLock + priority scheduling for all normal space-scoped calls
    // (including `snapshot` and `cdp`, except urgent dialog dismissal and
    // fast-fail unsupported CDP domains so modal alerts never deadlock).
    if (
      !globalMode &&
      spaceId !== null &&
      !lockLane &&
      !control &&
      !isUrgentDialog &&
      !isUnsupportedCdpDomain
    ) {
      const kind = classifySpaceRequest(request);
      const priority = resolveRequestPriority(request, request.args?.[0]);
      return this.spaceScheduler
        .schedule(
          `space:${spaceId}`,
          {
            kind,
            priority,
            onCancelHook: (cancelFn) => {
              record.cancelQueued = cancelFn;
            },
          },
          runDispatched,
        )
        .finally(() => {
          clearInterval(progress);
          this.untrackRequest(client, request.id);
          this.persistSoon();
        });
    }

    if (!globalMode && (isUrgentDialog || isUnsupportedCdpDomain)) {
      return runDispatched().finally(() => {
        clearInterval(progress);
        this.untrackRequest(client, request.id);
        this.persistSoon();
      });
    }

    const laneKey = control ? "control" : (lockLane ?? `space:${spaceId}`);
    const tail = control
      ? this.controlTail
      : (this.lanes.get(laneKey) ?? Promise.resolve());
    const job = tail
      .catch(() => {})
      .then(runDispatched)
      .finally(() => {
        clearInterval(progress);
        this.untrackRequest(client, request.id);
        this.persistSoon();
      });
    if (!["cdp", "snapshot"].includes(request.method)) {
      const settled = job.catch(() => {});
      if (control) this.controlTail = settled;
      else this.lanes.set(laneKey, settled);
    }
    return job;
  }

  private requestTimeout(request: any): number {
    const params = request.args?.[0];
    if (
      request.method === "cdp" &&
      ["Page.captureScreenshot", "Page.printToPDF"].includes(params?.method)
    )
      return 60_000;
    return 29_000;
  }

  private trackRequest(client: Client, request: any, spaceId: number | null) {
    let map = this.inflight.get(client);
    if (!map) {
      map = new Map();
      this.inflight.set(client, map);
    }
    const record: {
      cancelled: boolean;
      started: boolean;
      abort?: () => void;
      reject?: (error: any) => void;
      cancelQueued?: (error?: Error) => void;
      method: string;
      spaceId: number | null;
    } = {
      cancelled: false,
      started: false,
      method: request.method,
      spaceId,
    };
    map.set(request.id, record);
    if (
      request.method === "cdp" &&
      request.args?.[0]?.method === "Page.navigate"
    ) {
      const params = request.args[0];
      record.abort = () => {
        if (params.sessionId)
          void this.chrome.bridge
            .call("Page.stopLoading", {}, params.sessionId)
            .catch(() => {});
      };
    }
    return record;
  }
  private untrackRequest(client: Client, id: number) {
    this.inflight.get(client)?.delete(id);
  }
  private cancelRequest(client: Client, request: any) {
    const id = Number(request.args?.[0]);
    const record = this.inflight.get(client)?.get(id);
    if (!record) return { cancelled: false };
    record.cancelled = true;
    record.abort?.();
    if (record.started) {
      record.reject?.(
        Object.assign(new Error("request cancelled"), {
          error_code: "EGO_CANCELLED",
        }),
      );
    } else {
      record.cancelQueued?.(
        Object.assign(new Error("request cancelled while queued"), {
          error_code: "EGO_CANCELLED",
        }),
      );
    }
    return { cancelled: true };
  }
  /** Storage-state bundles obey the rollback flag and the strict policy. */
  private storageStateStore(): StorageStateBundleStore {
    if (process.env.EGO_STORAGE_STATE === "0")
      throw egoError("EGO_UNSUPPORTED", "storage state bundles are disabled");
    if (this.policy.tier === "strict")
      throw egoError(
        "EGO_POLICY_DENIED",
        "storage state export/import is denied by the security policy",
      );
    if (!this.storageBundles)
      throw egoError(
        "EGO_UNSUPPORTED",
        "storage state bundles are unavailable",
      );
    return this.storageBundles;
  }

  private canonicalOrigins(raw: unknown): string[] | undefined {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string"))
      invalid("origins must be an array of origin strings");
    const origins: string[] = [];
    for (const item of raw as string[]) {
      try {
        origins.push(originKey(item));
      } catch {
        invalid(`invalid storage-state origin: ${item}`);
      }
    }
    return [...new Set(origins)];
  }

  private async evaluateValue(sessionId: string, expression: string) {
    const response = await this.chrome.bridge.call(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      sessionId,
    );
    return response?.result?.value;
  }

  /** Page tabs of this space grouped by their current document origin. */
  private async pageOriginSessions(
    spaceId: number,
  ): Promise<Map<string, string[]>> {
    const byOrigin = new Map<string, string[]>();
    const tabs = (await this.targetsFor(spaceId)).filter(
      (target: any) => target.type === "page",
    );
    for (const tab of tabs) {
      try {
        const sessionId = await this.attachAx(tab.targetId);
        const origin = await this.evaluateValue(sessionId, "location.origin");
        if (typeof origin !== "string") continue;
        const key = originKey(origin);
        const sessions = byOrigin.get(key) ?? [];
        sessions.push(sessionId);
        byOrigin.set(key, sessions);
      } catch {
        // A tab that is closing or has an opaque origin has nothing to copy.
      }
    }
    return byOrigin;
  }

  private async readOriginStorage(
    sessionId: string,
  ): Promise<{ localStorage: StorageItem[]; sessionStorage: StorageItem[] }> {
    const read = async (kind: "localStorage" | "sessionStorage") => {
      const value = await this.evaluateValue(
        sessionId,
        `(() => { try { return Object.entries(window.${kind}); } catch { return []; } })()`,
      );
      if (!Array.isArray(value)) return [];
      return value.flatMap((pair: unknown) =>
        Array.isArray(pair) &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string"
          ? [{ name: pair[0] as string, value: pair[1] as string }]
          : [],
      );
    };
    return {
      localStorage: await read("localStorage"),
      sessionStorage: await read("sessionStorage"),
    };
  }

  private async writeOriginStorage(
    sessionId: string,
    kind: "localStorage" | "sessionStorage",
    items: StorageItem[],
    merge: boolean,
  ): Promise<void> {
    const pairs = JSON.stringify(items.map((item) => [item.name, item.value]));
    await this.chrome.bridge.call(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const storage = window.${kind};
          ${merge ? "" : "storage.clear();"}
          const data = ${pairs};
          for (const [key, value] of data) storage.setItem(key, value);
          return data.length;
        })()`,
        returnByValue: true,
      },
      sessionId,
    );
  }

  private withHeavySlot<T>(
    options: AcquireOptions,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.heavySemaphore.run(fn, options);
  }
  private async dispatch(client: Client, request: any): Promise<any> {
    const space =
      typeof request.spaceId === "number"
        ? this.spaces.require(request.spaceId, false)
        : undefined;
    if (space?.isolation === "profile") {
      const instance = this.chromes.get(space.chromeId ?? "");
      this.checkInstanceLiveness(space.chromeId ?? "", instance);
      if (!instance || instance.state !== "up")
        throw egoError(
          "EGO_INSTANCE_DOWN",
          `Chrome profile instance is unavailable: ${space.chromeId ?? "unknown"}`,
        );
      if (
        instance.chrome.process.exitCode !== null ||
        instance.chrome.process.signalCode !== null
      ) {
        void this.restartProfileInstance(space.chromeId!).catch(() => {});
        throw egoError(
          "EGO_INSTANCE_DOWN",
          `Chrome profile instance is restarting: ${space.chromeId}`,
        );
      }
      instance.lastUsed = Date.now();
      return this.chromeContext.run(
        { chrome: instance.chrome, chromeId: space.chromeId! },
        () => this.dispatchInner(client, request),
      );
    }
    return this.dispatchInner(client, request);
  }

  private async dispatchInner(client: Client, request: any): Promise<any> {
    if (
      this.recovering &&
      !["hello", "stop"].includes(request.method) &&
      !(request.method === "listTaskSpaces")
    )
      await this.waitForRecovery();
    if (
      typeof request.spaceId === "number" &&
      this.locks &&
      this.spaces.require(request.spaceId, false)?.bundleId &&
      process.env.EGO_ACCOUNT_LOCK !== "off" &&
      !["releaseAccountLock", "closeTaskSpace", "completeTaskSpace"].includes(
        request.method,
      )
    ) {
      await this.locks.verify(
        request.spaceId,
        this.spaces.require(request.spaceId, false)?.lockIds ?? [],
      );
      await this.locks.touchSpace(request.spaceId);
    }
    if (client.socket.destroyed)
      throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
    const { method, spaceId, args = [] } = request;
    switch (method) {
      case "hello":
        return {
          instanceId: this.instanceId,
          hostVersion: HOST_VERSION,
          startedAt: this.startedAt,
          headless: this.chrome.headless,
          generation: this.generation,
          recovering: Boolean(this.recovering),
          recoveryKey: this.recoveryKey,
          recoveredFrom: this.recoveredFrom,
          chromeBinary: this.chrome.binary,
          chromeChannel: classifyChromeBinary(
            this.chrome.binary,
            this.chromeVersion?.version,
          ),
          queues: this.queueStats(),
          ...(this.chromeVersion ? { chromeVersion: this.chromeVersion } : {}),
        };
      case "queueStats":
        return this.queueStats();
      case "setTheme": {
        const mode = args[0];
        if (!isThemeMode(mode)) invalid("Theme must be system, light or dark");
        return await this.applyTheme(mode);
      }
      case "dialogs":
        return { dialogs: this.dialogHistory.slice(-20) };
      case "downloadStats":
        return {
          total: this.downloadTotal,
          denied: this.downloadDenied,
        };
      case "mcpAudit": {
        const payload = args[0] ?? {};
        const tool = String(payload.tool ?? "");
        const kind = String(payload.kind ?? "call");
        if (!/^[a-z_]+$/.test(tool) || tool.length > 64)
          invalid("mcpAudit requires a valid tool name");
        if (!/^[\w.-]+$/.test(kind) || kind.length > 64)
          invalid("mcpAudit requires a valid kind");
        const params =
          payload.params && typeof payload.params === "object"
            ? payload.params
            : {};
        if (Buffer.byteLength(JSON.stringify(params), "utf8") > 16 * 1024)
          invalid("mcpAudit params are too large");
        const clientInfo =
          payload.clientInfo && typeof payload.clientInfo === "object"
            ? payload.clientInfo
            : undefined;
        await this.auditWrite({
          taskSpace: Number.isInteger(payload.taskSpace)
            ? payload.taskSpace
            : spaceId,
          action: `mcp:${tool}.${kind}`,
          ...(typeof payload.origin === "string"
            ? { origin: payload.origin }
            : {}),
          decision: payload.ok === false ? "deny" : "allow",
          result: {
            ok: payload.ok !== false,
            tool,
            kind,
            ...(clientInfo ? { clientInfo } : {}),
            params,
          },
        });
        return { ok: true };
      }
      case "profileCreate":
        return this.profileCreate(String(args[0] ?? ""));
      case "profileDelete":
        return this.profileDelete(String(args[0] ?? ""));
      case "profileRestart":
        return this.profileRestart(String(args[0] ?? ""));
      case "cookieBundleImport": {
        if (process.env.EGO_COOKIE_BUNDLE === "0")
          throw egoError("EGO_POLICY_DENIED", "cookie bundles are disabled");
        if (!this.cookieStore)
          throw egoError(
            "EGO_COOKIE_INJECT_FAILED",
            "cookie bundles are unavailable",
          );
        const payload = args[0] ?? {};
        const bundleId =
          typeof payload.bundleId === "string" && payload.bundleId
            ? payload.bundleId
            : randomUUID();
        const domains = Array.isArray(payload.domains)
          ? payload.domains.map(String)
          : [];
        const normalized = normalizeCookieBundle(payload.cookies, domains);
        await this.cookieStore.save(bundleId, normalized.cookies, {
          domains,
          ...(payload.account ? { account: String(payload.account) } : {}),
          ...(payload.origin ? { origin: String(payload.origin) } : {}),
        });
        return {
          bundleId,
          count: normalized.cookies.length,
          dropped: normalized.dropped,
          ...(payload.account
            ? { accountHash: accountKey(payload.origin ?? "", payload.account) }
            : {}),
        };
      }
      case "cookieBundleExport": {
        if (!this.cookieStore)
          throw egoError(
            "EGO_COOKIE_INJECT_FAILED",
            "cookie bundles are unavailable",
          );
        const payload = args[0] ?? {};
        const space = this.spaces.require(payload.spaceId ?? spaceId, false);
        const result = await this.chrome.bridge.call("Storage.getCookies", {
          ...(space.isolation === "ephemeral"
            ? { browserContextId: space.browserContextId }
            : {}),
        });
        const bundleId =
          typeof payload.bundleId === "string" && payload.bundleId
            ? payload.bundleId
            : randomUUID();
        const normalized = normalizeCookieBundle(result.cookies ?? []);
        await this.cookieStore.save(bundleId, normalized.cookies, {
          domains: payload.domains ?? [],
        });
        return {
          bundleId,
          count: normalized.cookies.length,
          dropped: normalized.dropped,
        };
      }
      case "cookieBundleDelete":
        await this.cookieStore?.delete(String(args[0] ?? ""));
        return { deleted: true };
      case "storageStateExport": {
        const store = this.storageStateStore();
        const payload = args[0] ?? {};
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          invalid("storage state options must be an object");
        const requested = this.canonicalOrigins(payload.origins);
        const space = this.spaces.require(spaceId);
        const warnings: string[] = [];
        const cookiesResponse = await this.chrome.bridge.call(
          "Storage.getCookies",
          space.isolation === "ephemeral"
            ? { browserContextId: space.browserContextId }
            : {},
        );
        let cookies = normalizeCookieBundle(
          cookiesResponse?.cookies ?? [],
        ).cookies;
        const byOrigin = await this.pageOriginSessions(spaceId);
        const origins: StorageOrigin[] = [];
        for (const [origin, sessions] of byOrigin) {
          if (requested && !requested.includes(origin)) continue;
          const storage = await this.readOriginStorage(sessions[0]);
          origins.push({
            origin,
            localStorage: storage.localStorage,
            ...(storage.sessionStorage.length
              ? { sessionStorage: storage.sessionStorage }
              : {}),
          });
        }
        if (requested) {
          for (const origin of requested)
            if (!byOrigin.has(origin))
              warnings.push(`no open tab for ${origin}`);
          const hosts = requested.map((origin) => new URL(origin).hostname);
          cookies = requested.length
            ? normalizeCookieBundle(cookies, hosts).cookies
            : [];
        }
        const validated = validateStorageState({ version: 1, origins });
        if (!validated.state)
          throw egoError("EGO_INVALID_ARGUMENT", "storage state is invalid");
        for (const error of validated.errors.slice(0, 5)) warnings.push(error);
        const state = validated.state;
        const counts = redactStorageStateForAudit(state);
        const originList = state.origins.map((origin) => origin.origin);
        const bundleId = randomUUID();
        const saved = await store.save(
          bundleId,
          { storage: state, cookies },
          originList,
        );
        await this.auditWrite({
          action: "storageState.export",
          decision: "allow",
          result: {
            op: "export",
            bundleId,
            origins: originList.length,
            keys: counts.keys,
            bytes: saved.bytes,
            sha256: saved.sha256,
          },
        });
        return {
          bundleId,
          origins: originList.length,
          keys: counts.keys,
          bytes: saved.bytes,
          sha256: saved.sha256,
          cookies: cookies.length,
          ...(warnings.length ? { warnings } : {}),
        };
      }
      case "storageStateImport": {
        const store = this.storageStateStore();
        const bundleId = args[0];
        if (typeof bundleId !== "string" || bundleId.length === 0)
          invalid("bundleId must be a non-empty string");
        const payload = args[1] ?? {};
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          invalid("storage state options must be an object");
        const requested = this.canonicalOrigins(payload.origins);
        const merge = payload.merge === true;
        let loaded;
        try {
          loaded = await store.load(bundleId);
        } catch (error: any) {
          if (error?.error_code) throw error;
          throw egoError(
            "EGO_INVALID_ARGUMENT",
            "storage state bundle could not be read",
          );
        }
        const validated = validateStorageState(loaded.storage);
        if (!validated.state)
          throw egoError(
            "EGO_INVALID_ARGUMENT",
            "storage state bundle is invalid",
          );
        const state = requested
          ? filterStorageState(validated.state, requested)
          : validated.state;
        const space = this.spaces.require(spaceId);
        const hosts = requested
          ? requested.map((origin) => new URL(origin).hostname)
          : [];
        const cookies = requested
          ? requested.length
            ? normalizeCookieBundle(loaded.cookies, hosts).cookies
            : []
          : normalizeCookieBundle(loaded.cookies).cookies;
        if (cookies.length)
          await this.chrome.bridge.call("Storage.setCookies", {
            cookies,
            ...(space.isolation === "ephemeral"
              ? { browserContextId: space.browserContextId }
              : {}),
          });
        const byOrigin = await this.pageOriginSessions(spaceId);
        const skipped: string[] = [];
        for (const originState of state.origins) {
          const sessions = byOrigin.get(originState.origin);
          if (!sessions?.length) {
            skipped.push(originState.origin);
            continue;
          }
          for (const sessionId of sessions) {
            await this.writeOriginStorage(
              sessionId,
              "localStorage",
              originState.localStorage,
              merge,
            );
            if (originState.sessionStorage)
              await this.writeOriginStorage(
                sessionId,
                "sessionStorage",
                originState.sessionStorage,
                merge,
              );
          }
        }
        const counts = redactStorageStateForAudit(state);
        await this.auditWrite({
          action: "storageState.import",
          decision: "allow",
          result: {
            op: "import",
            bundleId,
            origins: state.origins.length,
            keys: counts.keys,
            bytes: loaded.bytes,
            sha256: loaded.sha256,
          },
        });
        return {
          origins: state.origins.length,
          cookies: cookies.length,
          keys: counts.keys,
          skipped,
        };
      }
      case "sessionStateHydrate": {
        if (this.policy.tier === "strict")
          throw egoError(
            "EGO_POLICY_DENIED",
            "session state hydration is denied by strict security policy",
          );
        const payload = args[0] ?? {};
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          invalid("session state hydration payload must be an object");
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(String(payload.url ?? ""));
        } catch {
          throw egoError("EGO_INVALID_ARGUMENT", "invalid hydration url");
        }
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:")
          throw egoError(
            "EGO_INVALID_ARGUMENT",
            "hydration url must use http: or https:",
          );
        const space = this.spaces.require(spaceId);
        const rawCookies = Array.isArray(payload.cookies)
          ? payload.cookies
          : [];
        const normalizedCookies = normalizeCookieBundle(rawCookies, [
          parsedUrl.hostname,
        ]).cookies.flatMap((c) => {
          if (c.secure && parsedUrl.protocol !== "https:") return [];
          const cookieDomain =
            typeof c.domain === "string" ? c.domain.trim() : "";
          const isHostOnly =
            !cookieDomain || cookieDomain === parsedUrl.hostname;
          return [
            {
              name: c.name,
              value: c.value,
              path: c.path || "/",
              ...(isHostOnly
                ? { url: `${parsedUrl.origin}${c.path || "/"}` }
                : { domain: cookieDomain }),
              ...(typeof c.expires === "number" && c.expires > 0
                ? { expires: c.expires }
                : {}),
              ...(c.secure ? { secure: true } : {}),
              ...(c.httpOnly ? { httpOnly: true } : {}),
              ...(c.sameSite === "Strict" ||
              c.sameSite === "Lax" ||
              c.sameSite === "None"
                ? { sameSite: c.sameSite }
                : {}),
            },
          ];
        });
        if (normalizedCookies.length > 0) {
          await this.chrome.bridge.call("Storage.setCookies", {
            cookies: normalizedCookies,
            ...(space.isolation === "ephemeral"
              ? { browserContextId: space.browserContextId }
              : {}),
          });
        }
        let preJsIdentifier: string | undefined;
        let resolvedTargetId: string | undefined;
        const preJsSource =
          typeof payload.preJsSource === "string" ? payload.preJsSource : "";
        if (preJsSource.length > 0) {
          if (preJsSource.length > 256 * 1024)
            throw egoError(
              "EGO_INVALID_ARGUMENT",
              "preJsSource exceeds 256 KiB limit",
            );
          const tabs = (await this.targetsFor(spaceId)).filter(
            (target: any) => target.type === "page",
          );
          const chosen =
            (typeof payload.targetId === "string" && payload.targetId
              ? tabs.find((t: any) => t.targetId === payload.targetId)
              : undefined) ?? tabs[0];
          if (chosen?.targetId) {
            resolvedTargetId = String(chosen.targetId);
            this.touchTab(resolvedTargetId);
            const sessionId = await this.attachAx(resolvedTargetId);
            const added = await this.chrome.bridge.call(
              "Page.addScriptToEvaluateOnNewDocument",
              { source: preJsSource },
              sessionId,
            );
            if (typeof added?.identifier === "string" && added.identifier)
              preJsIdentifier = added.identifier;
          }
        }
        await this.auditWrite({
          action: "sessionState.hydrate",
          decision: "allow",
          result: {
            origin: parsedUrl.origin,
            cookies: normalizedCookies.length,
            preJsInjected: Boolean(preJsIdentifier),
          },
        });
        return {
          ok: true,
          cookiesSet: normalizedCookies.length,
          ...(preJsIdentifier ? { preJsIdentifier } : {}),
          ...(resolvedTargetId ? { targetId: resolvedTargetId } : {}),
        };
      }
      case "sessionStateCleanup": {
        const payload = args[0] ?? {};
        const identifier =
          typeof payload.identifier === "string" ? payload.identifier : "";
        const targetId =
          typeof payload.targetId === "string" ? payload.targetId : "";
        if (!identifier || !targetId) return { cleaned: false };
        try {
          const sessionId = await this.attachAx(targetId);
          await this.chrome.bridge.call(
            "Page.removeScriptToEvaluateOnNewDocument",
            { identifier },
            sessionId,
          );
          return { cleaned: true };
        } catch {
          return { cleaned: false };
        }
      }
      case "sessionStateReadCookies": {
        if (this.policy.tier === "strict")
          throw egoError(
            "EGO_POLICY_DENIED",
            "cookie read is denied by strict security policy",
          );
        const space = this.spaces.require(spaceId);
        const result = await this.chrome.bridge.call("Storage.getCookies", {
          ...(space.isolation === "ephemeral"
            ? { browserContextId: space.browserContextId }
            : {}),
        });
        const normalized = normalizeCookieBundle(result?.cookies ?? []);
        return { cookies: normalized.cookies, dropped: normalized.dropped };
      }
      case "acquireAccountLock": {
        if (!this.locks)
          throw egoError("EGO_OPERATION_FAILED", "locks unavailable");
        const payload = args[0] ?? {};
        const lock = await this.locks.acquire(
          String(payload.origin ?? ""),
          String(payload.account ?? ""),
          {
            ...(typeof payload.spaceId === "number"
              ? { spaceId: payload.spaceId }
              : {}),
            ...(payload.ttlMs ? { ttlMs: Number(payload.ttlMs) } : {}),
            ...(payload.waitMs ? { waitMs: Number(payload.waitMs) } : {}),
          },
        );
        return {
          ...lock,
          accountHash: accountKey(payload.origin ?? "", payload.account ?? ""),
        };
      }
      case "renewAccountLock":
        if (!this.locks)
          throw egoError("EGO_OPERATION_FAILED", "locks unavailable");
        return this.locks.renew(String(args[0] ?? ""));
      case "releaseAccountLock":
        return (
          this.locks?.release(String(args[0] ?? "")) ?? { released: false }
        );
      case "workspaceLockAcquire": {
        if (!this.workspaceLocks)
          throw egoError("EGO_OPERATION_FAILED", "workspace locks unavailable");
        const payload = args[1] ?? {};
        return this.workspaceLocks.acquire(String(args[0] ?? ""), {
          ...(typeof payload.ttlMs === "number"
            ? { ttlMs: Number(payload.ttlMs) }
            : {}),
          ...(typeof payload.waitMs === "number"
            ? { waitMs: Number(payload.waitMs) }
            : {}),
        });
      }
      case "workspaceLockRenew":
        if (!this.workspaceLocks)
          throw egoError("EGO_OPERATION_FAILED", "workspace locks unavailable");
        return this.workspaceLocks.renew(
          String(args[0] ?? ""),
          typeof args[1] === "number" ? args[1] : undefined,
        );
      case "workspaceLockRelease":
        return (
          this.workspaceLocks?.release(String(args[0] ?? "")) ?? {
            released: false,
          }
        );
      case "workspaceLockList":
        return { locks: (await this.workspaceLocks?.list()) ?? [] };
      case "actionGate": {
        const action = String(args[0] ?? "");
        await this.requireAction(
          spaceId,
          action,
          typeof args[1] === "string" ? args[1] : undefined,
        );
        return { decision: "allow", action };
      }
      case "markTaint": {
        this.markTaint(spaceId);
        return { tainted: true };
      }
      case "quota": {
        const id = typeof args[0] === "number" ? args[0] : spaceId;
        if (typeof id !== "number") invalid("quota requires a space id");
        return this.quotaReport(id);
      }
      case "cancel":
        return this.cancelRequest(client, request);
      case "networkBodyAudit": {
        const payload = args[0] ?? {};
        const requestId = String(payload.requestId ?? "");
        if (!requestId || requestId.length > 200)
          invalid("networkBodyAudit requires a requestId");
        const size = Number(payload.size);
        const sha256 = String(payload.sha256 ?? "");
        if (!Number.isFinite(size) || size < 0 || size > 1024 * 1024)
          invalid("networkBodyAudit size is invalid");
        if (!/^[0-9a-f]{64}$/.test(sha256))
          invalid("networkBodyAudit sha256 is invalid");
        await this.auditWrite({
          taskSpace: spaceId,
          action: "network.body",
          op: "network.body",
          ...(typeof payload.origin === "string"
            ? { origin: payload.origin }
            : {}),
          sha256,
          decision: "allow",
          result: { ok: true, size, requestId },
        });
        return { ok: true };
      }
      case "downloadInfo":
        return this.downloadInfo.get(spaceId) ?? null;
      case "listProfiles": {
        const profiles = [
          {
            id: "Default",
            name: "Isolated Linux sessions",
            isDefault: true,
            kind: "default",
            inUse: true,
            running: true,
          },
        ];
        if (this.profileIsolation) {
          const used = new Set(
            this.spaces
              .snapshot()
              .filter((space) => space.isolation === "profile")
              .map((space) => space.profileId),
          );
          for (const profile of await listProfileDirs()) {
            profiles.push({
              id: profile.id,
              name: profile.name,
              isDefault: false,
              kind: "profile",
              inUse: used.has(profile.id),
              running: this.chromes.get(profile.id)?.state === "up",
            } as any);
          }
        }
        return { profiles };
      }
      case "listTaskSpaces": {
        const result = await this.spaces.listTaskSpaces();
        return {
          ...result,
          quotas: Object.fromEntries(
            result.taskSpaces.map((space: any) => [
              space.id,
              this.quotaReport(space.id),
            ]),
          ),
          generation: this.generation,
          recoveryKey: this.recoveryKey,
          recoveredFrom: this.recoveredFrom,
          recovering: Boolean(this.recovering),
          degraded: Object.fromEntries(this.degradedSpaces),
        };
      }
      case "createTaskSpace": {
        let profileId = args[1];
        let options = args[2] ?? {};
        if (profileId && typeof profileId === "object") {
          options = profileId;
          profileId = undefined;
        }
        let isolation = options?.isolation ?? "ephemeral";
        let autoLock;
        if (
          options?.cookieBundleId &&
          this.cookieStore &&
          this.locks &&
          process.env.EGO_ACCOUNT_LOCK !== "off" &&
          process.env.EGO_COOKIE_BUNDLE !== "0"
        ) {
          const meta = await this.cookieStore.load(
            String(options.cookieBundleId),
          );
          if (meta.account) {
            autoLock = await this.locks.acquire(
              meta.origin ?? "",
              meta.account,
              { ttlMs: 120_000 },
            );
          }
        }
        if (
          isolation !== "ephemeral" &&
          isolation !== "shared" &&
          isolation !== "profile"
        )
          invalid("isolation must be ephemeral, shared or profile");
        if (isolation !== "ephemeral" && this.policy.tier === "strict") {
          await this.auditWrite({
            action: "isolation",
            decision: "deny",
            reason: "strict_tier",
            result: { ok: false, isolation: String(isolation) },
          });
          throw egoError(
            "EGO_POLICY_DENIED",
            "shared/profile isolation is not available in strict mode",
          );
        }
        const profileRequested = isolation === "profile";
        if (profileRequested && !this.profileIsolation) isolation = "shared";
        if (profileRequested && this.profileIsolation) {
          const targetProfile = String(
            options?.profileId ||
              (typeof profileId === "string" ? profileId : ""),
          );
          if (!targetProfile || targetProfile === "Default")
            invalid("profile isolation requires a profileId");
          if (
            this.spaces
              .snapshot()
              .some(
                (space) =>
                  space.isolation === "profile" &&
                  space.profileId === targetProfile,
              )
          )
            throw egoError(
              "EGO_PROFILE_IN_USE",
              `profile is already used by another task space: ${targetProfile}`,
            );
          const instance = await this.ensureProfileInstance(
            targetProfile,
            targetProfile,
          );
          const space = await this.spaces.createTaskSpace(
            args[0],
            targetProfile,
            {
              ...options,
              isolation: "profile",
              chromeId: targetProfile,
              profileId: targetProfile,
              profileName: targetProfile,
            },
          );
          try {
            await this.chromeContext.run(
              { chrome: instance.chrome, chromeId: targetProfile },
              async () => {
                await this.applySpacePolicy(space).catch(() => {});
                const created = await this.chrome.bridge.call(
                  "Target.createTarget",
                  { url: "about:blank" },
                );
                if (created?.targetId) {
                  this.targetChrome.set(created.targetId, targetProfile);
                  this.touchTab(created.targetId);
                }
                if (options?.cookieBundleId)
                  await this.injectCookieBundle(
                    space,
                    String(options.cookieBundleId),
                  );
              },
            );
          } catch (error) {
            await this.spaces.closeTaskSpace(space.id).catch(() => {});
            if (
              !this.spaces
                .snapshot()
                .some((item) => item.chromeId === targetProfile)
            ) {
              instance.watchdog?.stop();
              await instance.chrome.close().catch(() => {});
              this.chromes.delete(targetProfile);
            }
            throw error;
          }
          return space;
        }
        if (
          isolation === "shared" &&
          (process.env.EGO_ISOLATION_SHARED === "0" ||
            this.policy.tier === "strict")
        )
          throw egoError("EGO_POLICY_DENIED", "shared isolation is disabled");
        const space = await this.spaces.createTaskSpace(
          args[0],
          typeof profileId === "string" ? profileId : undefined,
          { ...options, isolation },
        );
        if (autoLock) {
          this.locks?.bind(autoLock.lockId, space.id);
          space.lockIds.push(autoLock.lockId);
        }
        try {
          await this.applySpacePolicy(space);
          const created = await this.chrome.bridge.call("Target.createTarget", {
            url: "about:blank",
            ...(space.isolation === "shared"
              ? {}
              : { browserContextId: space.browserContextId }),
          });
          if (space.isolation === "shared" && created?.targetId)
            this.tabOwner.set(created.targetId, space.id);
          this.touchTab(created?.targetId);
          if (options?.cookieBundleId)
            await this.injectCookieBundle(
              space,
              String(options.cookieBundleId),
            );
        } catch (error) {
          if (autoLock)
            await this.locks?.release(autoLock.lockId).catch(() => {});
          await this.spaces.closeTaskSpace(space.id).catch(() => {});
          throw error;
        }
        return space;
      }
      case "claimTaskSpace": {
        await this.captureFocusedTarget(args[0]);
        await this.locks?.setSpaceTtl(args[0], 120_000);
        return this.spaces.claimTaskSpace(args[0], args[1]);
      }
      case "takeOverTaskSpace": {
        await this.captureFocusedTarget(spaceId);
        return this.spaces.takeOverTaskSpace(spaceId);
      }
      case "checkTaskSpaceCompletion": {
        this.spaces.require(spaceId);
        if (this.chrome.headless)
          throw egoError(
            "EGO_OPERATION_FAILED",
            "User handoff requires a headed Linux host",
          );
        return {};
      }
      case "listTabs": {
        const tabs = (await this.targetsFor(spaceId)).filter(
          (target: any) => target.type === "page",
        );
        return {
          tabs: tabs.map((t: any, index: number) => ({
            ...t,
            index,
            active:
              t.targetId === (this.active.get(spaceId) ?? tabs[0]?.targetId),
          })),
        };
      }
      case "createTab": {
        const space = this.spaces.require(spaceId);
        if (typeof args[0] !== "string") invalid("Tab URL must be a string");
        await this.enforceQuota(spaceId, "tabs");
        const result = await this.chrome.bridge.call("Target.createTarget", {
          url: args[0],
          ...(space.isolation === "shared"
            ? {}
            : { browserContextId: space.browserContextId }),
        });
        if (space.isolation === "shared")
          this.tabOwner.set(result.targetId, spaceId);
        this.active.set(spaceId, result.targetId);
        this.touchTab(result.targetId);
        this.persistSoon();
        return result;
      }
      case "cdp": {
        const epoch = this.epochs.get(spaceId) ?? 0;
        if (args[0]?.method === "Page.navigate")
          await this.requireAction(spaceId, "navigate", args[0]?.params?.url);
        const heavy = ["Page.captureScreenshot", "Page.printToPDF"].includes(
          args[0]?.method,
        );
        const runCdp = async () => {
          const result = await this.cdp(client, spaceId, args[0]);
          if (args[0]?.method === "Network.getResponseBody")
            this.markTaint(spaceId);
          return result;
        };
        let result;
        if (heavy) {
          await this.enforceQuota(spaceId, "heavy");
          const priority = resolveRequestPriority(request, args[0]);
          const tenantId =
            typeof spaceId === "number" ? String(spaceId) : undefined;
          result = await this.withHeavySlot({ priority, tenantId }, runCdp);
        } else {
          result = await runCdp();
        }
        this.spaces.require(spaceId);
        if ((this.epochs.get(spaceId) ?? 0) !== epoch)
          throw egoError(
            "EGO_TASK_SPACE_INACTIVE",
            "Task control changed during the command",
          );
        return result;
      }
      case "snapshot": {
        await this.enforceQuota(spaceId, "heavy");
        this.markTaint(spaceId);
        const epoch = this.epochs.get(spaceId) ?? 0;
        const check = () => {
          this.spaces.require(spaceId);
          if ((this.epochs.get(spaceId) ?? 0) !== epoch)
            throw egoError(
              "EGO_TASK_SPACE_INACTIVE",
              "Task control changed during snapshot",
            );
          if (client.socket.destroyed)
            throw egoError("EGO_TASK_HOST_DISCONNECTED", "Client disconnected");
        };
        const tabs = (await this.targetsFor(spaceId)).filter(
          (target: any) => target.type === "page",
        );
        const targetId = this.active.get(spaceId) ?? tabs[0]?.targetId;
        if (!targetId)
          throw egoError(
            "EGO_WEB_CONTENTS_UNAVAILABLE",
            "No page in task space",
          );
        if (!tabs.some((target: any) => target.targetId === targetId)) {
          await this.target(spaceId, targetId);
        }
        this.touchTab(targetId);
        check();
        const options = args[0] ?? {};
        const wantsDiff =
          options.diff === true && process.env.EGO_SNAPSHOT_DIFF !== "0";
        const snapshotWith = (
          sessionId: string,
          frames: SnapshotFrame[],
          diffInput?: any,
        ) =>
          new LinuxSnapshot(
            (method, params) => {
              check();
              return this.chrome.bridge.call(method, params, sessionId);
            },
            { axEnabled: true },
          ).snapshot(options, diffInput, frames);
        let sessionId = await this.attachAx(targetId);
        let diffInput: any;
        let diffKey: string | undefined;
        let startSeq = 0;
        if (wantsDiff) {
          await this.diffBaselineLoad;
          if (!this.pageEnabled.has(sessionId)) {
            await this.chrome.bridge
              .call("Page.enable", {}, sessionId)
              .catch(() => {});
            this.pageEnabled.add(sessionId);
          }
          const optionsKey = diffOptionsKey(options);
          diffKey = `${targetId}\u0000${optionsKey}`;
          startSeq = this.diffSeq.get(diffKey) ?? 0;
          let baseline = this.diffBaselines.get(diffKey);
          const meta = this.diffBaselineMeta.get(diffKey);
          if (
            baseline &&
            meta &&
            this.now() - meta.lastUsedAt > DEFAULT_DIFF_BASELINE_TTL_MS
          ) {
            this.diffBaselines.delete(diffKey);
            this.diffBaselineMeta.delete(diffKey);
            this.diffSeq.delete(diffKey);
            baseline = undefined;
            this.persistDiffBaselinesSoon();
          } else if (baseline && meta) {
            meta.lastUsedAt = this.now();
          }
          let documentKey = "";
          try {
            const { frameTree } = await this.chrome.bridge.call(
              "Page.getFrameTree",
              {},
              sessionId,
            );
            const frame = frameTree?.frame;
            if (frame) documentKey = `${frame.id}:${frame.loaderId ?? ""}`;
          } catch {}
          const hasOtherOptionsBaseline = [...this.diffBaselines.keys()].some(
            (key) => key.startsWith(`${targetId}\u0000`) && key !== diffKey,
          );
          diffInput = {
            baseline,
            hasOtherOptionsBaseline,
            optionsKey,
            documentKey,
            spaEpoch: this.spaEpoch.get(targetId) ?? 0,
          };
        }
        let result;
        const wantsFrames =
          options.mode !== undefined &&
          options.mode !== "legacy" &&
          options.scope !== "subtree" &&
          process.env.EGO_SNAPSHOT_PRUNE !== "0";
        let frameState: {
          frames: SnapshotFrame[];
          detach: () => Promise<void>;
        } = { frames: [], detach: async () => {} };
        if (wantsFrames) {
          frameState = await this.collectSnapshotFrames(
            targetId,
            sessionId,
            check,
          );
        }
        try {
          try {
            result = await snapshotWith(
              sessionId,
              frameState.frames,
              diffInput,
            );
          } catch (error) {
            if (!/session.*not found/i.test(error?.message ?? "")) throw error;
            await frameState.detach();
            this.axSessions.delete(targetId);
            this.axTargets.delete(sessionId);
            this.pageEnabled.delete(sessionId);
            check();
            sessionId = await this.attachAx(targetId);
            frameState = wantsFrames
              ? await this.collectSnapshotFrames(targetId, sessionId, check)
              : { frames: [], detach: async () => {} };
            result = await snapshotWith(
              sessionId,
              frameState.frames,
              diffInput,
            );
          }
        } finally {
          await frameState.detach();
        }
        check();
        if (wantsDiff && diffInput && diffKey) {
          // Seq CAS: a concurrent snapshot that committed first wins.
          if ((this.diffSeq.get(diffKey) ?? 0) === startSeq) {
            this.diffBaselines.set(
              diffKey,
              captureBaseline({
                seq: startSeq + 1,
                snapshotId: randomUUID(),
                optionsKey: diffInput.optionsKey,
                documentKey: diffInput.documentKey,
                spaEpoch: diffInput.spaEpoch,
                truncated: result.diffTruncated === true,
                nodes: result.diffNodes ?? [],
              }),
            );
            this.diffSeq.set(diffKey, startSeq + 1);
            this.diffBaselineMeta.set(diffKey, {
              lastUsedAt: this.now(),
              hostGeneration: this.generation,
            });
            this.persistDiffBaselinesSoon();
          }
          delete result.diffNodes;
          delete result.diffTruncated;
        }
        return result;
      }

      case "handOffTaskSpace":
      case "completeTaskSpace": {
        this.spaces.require(spaceId);
        if (this.chrome.headless)
          throw egoError(
            "EGO_OPERATION_FAILED",
            "User handoff requires a headed Linux host; start with EGO_LINUX_HEADLESS=0 and a display",
          );
        const tabs = await this.targetsFor(spaceId);
        const targetId =
          this.active.get(spaceId) ??
          tabs.find((t: any) => t.type === "page")?.targetId;
        if (targetId) {
          this.touchTab(targetId);
          await this.chrome.bridge.call("Target.activateTarget", { targetId });
        }
        if (method === "handOffTaskSpace")
          await this.locks?.setSpaceTtl(spaceId, 15 * 60_000);
        await this.revoke(spaceId);
        return method === "handOffTaskSpace"
          ? this.spaces.handOffTaskSpace(spaceId)
          : this.spaces.completeTaskSpace(spaceId);
      }
      case "closeTaskSpace": {
        this.spaces.require(spaceId);
        await this.locks?.releaseSpace(spaceId);
        await this.revoke(spaceId);
        return this.closeSpace(spaceId);
      }
      default:
        invalid(`Unsupported Linux host operation: ${method}`);
    }
  }
}

function diffOptionsKey(options: any): string {
  return [
    options.mode ?? "legacy",
    options.scope ?? "full_page",
    options.root ?? 0,
    options.includeStableLocator === true,
    options.includeActionMarks !== false,
    "prune2",
  ].join("|");
}

export async function runLinuxHost(directory: string) {
  // `CAIRN_THEME` is a one-launch override: persist it, then drop it so later
  // restarts in this host follow the stored preference instead of the value
  // the process happened to inherit.
  const requestedTheme = environmentTheme(process.env);
  if (requestedTheme) {
    await writeThemePreference(requestedTheme);
    delete process.env.CAIRN_THEME;
    delete process.env.EGO_THEME;
  }
  // The shell the running Chrome was launched with. Preference writes happen
  // before the restart request, so the file cannot be the comparison baseline.
  let currentShell: ResolvedTheme = resolveTheme(
    preferredThemeMode(process.env),
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error(
      "Linux host directory must be owned by this user with mode 0700",
    );
  const socketPath = join(directory, "host.sock");
  await sweepDeletingProfiles().catch(() => {});
  const store = new SpaceStore(directory);
  const supervisorLog = new SupervisorLog(directory);
  const configuredMax = Number(process.env.EGO_SUPERVISOR_MAX_RESTARTS);
  const policy = new RestartPolicy({
    ...(Number.isInteger(configuredMax) && configuredMax > 0
      ? { maxRestarts: configuredMax }
      : {}),
  });
  const ttlMs =
    Number(process.env.EGO_RECOVERY_TTL_MS) > 0
      ? Number(process.env.EGO_RECOVERY_TTL_MS)
      : undefined;
  const saved = await store.load({ ...(ttlMs ? { ttlMs } : {}) });
  if (saved?.restartTimestamps?.length) policy.restore(saved.restartTimestamps);
  let chrome: ChromeInstance | undefined;
  let host: LinuxHost;
  let lastActivity = Date.now();
  let stopping = false;
  let recovering = false;
  let crashTimer: NodeJS.Timeout | undefined;
  let watchdog: BrowserWatchdog | undefined;
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const sockets = new Set<Socket>();
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    let client: Client;
    const clientReady = ready.then(() => (client = host.add(socket)));
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 8 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let request: any;
        try {
          request = JSON.parse(line);
        } catch {
          socket.destroy();
          return;
        }
        lastActivity = Date.now();
        void clientReady
          .then(async () => {
            if (request.method === "stop") {
              stopping = true;
              await store.delete().catch(() => {});
              await host?.flushDiffBaselines().catch(() => {});
              await chrome?.close().catch(() => {});
              socket.end(
                JSON.stringify({ id: request.id, result: {} }) + "\n",
                () => void close(),
              );
              return;
            }
            const result = await host.enqueue(client, request);
            if (!socket.destroyed)
              socket.write(JSON.stringify({ id: request.id, result }) + "\n");
          })
          .catch((error) => {
            if (!socket.destroyed) {
              const mapped = host?.recoveryErrorCode(error);
              if (mapped) error.error_code = mapped;
              socket.write(
                JSON.stringify({
                  id: request.id,
                  error: {
                    message: error.message,
                    code: error.code,
                    error_code:
                      error.error_code ??
                      (request.method === "cdp"
                        ? undefined
                        : "EGO_OPERATION_FAILED"),
                    ...(error.details || error.retryAfterMs
                      ? {
                          data: {
                            ...(error.details ?? {}),
                            ...(error.retryAfterMs
                              ? { retryAfterMs: error.retryAfterMs }
                              : {}),
                          },
                        }
                      : {}),
                  },
                }) + "\n",
              );
            }
          });
      }
    });
  });
  process.umask(0o077);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  await chmod(socketPath, 0o600);
  let closing: Promise<void> | undefined;
  const close = (deleteState = true) =>
    (closing ??= (async () => {
      stopping = true;
      watchdog?.stop();
      if (crashTimer) clearTimeout(crashTimer);
      clearInterval(idle);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (deleteState) await store.delete().catch(() => {});
      await store.flush().catch(() => {});
      await host?.flushDiffBaselines().catch(() => {});
      await host?.closeProfileInstances().catch(() => {});
      await chrome?.close().catch(() => {});
      await unlink(socketPath).catch(() => {});
    })());
  const idle = setInterval(() => {
    if (!sockets.size && Date.now() - lastActivity > 30 * 60_000) void close();
  }, 60_000);
  const signal = () => void close();
  process.once("SIGTERM", signal);
  process.once("SIGINT", signal);

  const watchChrome = (instance: ChromeInstance) => {
    // A deliberate theme restart replaces `chrome` before the old process
    // exits; ignore late close/exit events from a superseded instance so they
    // never count as a crash.
    const current = () => instance === chrome;
    instance.bridge.onClose = (error) => {
      if (!current()) return;
      onCrash(
        /Invalid CDP/i.test(String(error?.message ?? "")) ? "corrupt" : "pipe",
        error ?? new Error("Chrome pipe closed"),
      );
    };
    instance.process.once("exit", () => {
      if (!current()) return;
      onCrash("exit", new Error("Chrome exited"));
    });
  };
  const onCrash = (reason: string, error?: Error) => {
    if (stopping || recovering || crashTimer) return;
    host?.beginRecovery();
    crashTimer = setTimeout(() => {
      crashTimer = undefined;
      void recoverChrome(reason, error);
    }, 500);
  };
  const recoverChrome = async (reason: string, error?: Error) => {
    if (stopping || recovering) return;
    const decision = policy.noteRestart();
    host?.noteRestartTimestamp(Date.now());
    await supervisorLog.append({
      event: "crash",
      reason,
      error: String(error?.message ?? "").slice(0, 300),
      attempt: decision.attempt,
    });
    await host?.supervisorAudit?.("crash").catch(() => {});
    if ("reason" in decision) {
      if (decision.reason === "circuit")
        await store.quarantine(new Error("restart circuit breaker"));
      await supervisorLog.append({ event: "giveup", reason: decision.reason });
      await store.flush().catch(() => {});
      await host?.flushDiffBaselines().catch(() => {});
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 10).unref?.();
      return;
    }
    recovering = true;
    host?.beginRecovery();
    try {
      if (decision.delayMs) await sleep(decision.delayMs);
      const next = await launchChrome(directory);
      currentShell = resolveTheme(preferredThemeMode(process.env));
      watchChrome(next);
      const previousChrome = chrome;
      chrome = next;
      if (!host) {
        host = new LinuxHost(next, directory);
        host.setThemeHandler(applyTheme);
        await next.bridge.call("Target.setDiscoverTargets", { discover: true });
        await host.loadChromeVersionPolicy();
        await host.bootstrap(undefined);
      } else {
        void previousChrome;
        await host.restartChrome(next, reason);
        await host.loadChromeVersionPolicy();
      }
      await supervisorLog.append({
        event: "restart",
        generation: host.hostGeneration,
        reason,
      });
    } catch (restartError: any) {
      await supervisorLog.append({
        event: "giveup",
        reason: "restart_failed",
        error: String(restartError?.message ?? restartError).slice(0, 400),
      });
      await store.flush().catch(() => {});
      await host?.flushDiffBaselines().catch(() => {});
      process.exitCode = 1;
      setTimeout(() => process.exit(1), 10).unref?.();
    } finally {
      recovering = false;
      host?.endRecovery();
    }
  };

  // A theme restart must load the shell that was just resolved, not one parsed
  // back out of this process's environment. The clone drops the one-launch
  // overrides so the child Chrome env cannot pin a later restart either.
  const themeRestartEnv = () => {
    const env = { ...process.env };
    delete env.CAIRN_THEME;
    delete env.EGO_THEME;
    return env;
  };
  /**
   * Write the preference, then restart Chrome only when the resolved shell
   * actually changes. The restart reuses the recovery path (host stays up and
   * spaces are recreated) but never touches the crash counter or circuit
   * breaker.
   */
  const applyTheme = async (mode: ThemeMode): Promise<ThemeApplyResult> => {
    const before = currentShell;
    await writeThemePreference(mode);
    const resolved = resolveTheme(mode);
    // Stage before the restart snapshot so restored home tabs carry the
    // resolved theme in their URL rather than relying on localStorage.
    host?.stageHomeTheme(resolved);
    if (!themeRestartNeeded(before, mode))
      return { mode, resolved, restarted: false };
    if (stopping || recovering || crashTimer)
      return { mode, resolved, restarted: false, deferred: true };
    recovering = true;
    host?.beginRecovery();
    try {
      await supervisorLog.append({
        event: "restart",
        reason: "theme",
        previous: before,
        next: resolved,
      });
      await chrome?.close().catch(() => {});
      const next = await launchChrome(directory, themeRestartEnv(), {
        themeMode: resolved,
      });
      watchChrome(next);
      chrome = next;
      if (!host) {
        host = new LinuxHost(next, directory);
        host.setThemeHandler(applyTheme);
        await next.bridge.call("Target.setDiscoverTargets", { discover: true });
        await host.loadChromeVersionPolicy();
        await host.bootstrap(undefined);
      } else {
        await host.restartChrome(next, "theme");
        await host.loadChromeVersionPolicy();
      }
      currentShell = resolved;
      await supervisorLog.append({
        event: "restart",
        generation: host.hostGeneration,
        reason: "theme",
        mode,
      });
      return { mode, resolved, restarted: true };
    } catch (restartError: any) {
      await supervisorLog.append({
        event: "giveup",
        reason: "theme_restart_failed",
        error: String(restartError?.message ?? restartError).slice(0, 400),
      });
      throw restartError;
    } finally {
      recovering = false;
      host?.endRecovery();
    }
  };

  void (async () => {
    try {
      chrome = await launchChrome(directory);
      watchChrome(chrome);
      host = new LinuxHost(chrome, directory);
      host.setThemeHandler(applyTheme);
      await host.loadChromeVersionPolicy();
      await host.loadLocks();
      if (saved) policy.restore(saved.restartTimestamps ?? []);
      await chrome.bridge.call("Target.setDiscoverTargets", { discover: true });
      await host.bootstrap(saved);
      watchdog = new BrowserWatchdog(
        () => chrome!.bridge.call("Browser.getVersion", {}, undefined, 5_000),
        (afterFails) => {
          void supervisorLog.append({ event: "hung", afterFails });
          try {
            chrome!.process.kill("SIGKILL");
          } catch {}
        },
        { intervalMs: 10_000, timeoutMs: 5_000, failures: 3 },
      );
      watchdog.start();
      resolveReady();
    } catch (startupError) {
      rejectReady(startupError as Error);
    }
  })();
  try {
    await ready;
  } catch (error) {
    await close(false);
    throw error;
  }
  void store.flush().catch(() => {});
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  runLinuxHost(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
