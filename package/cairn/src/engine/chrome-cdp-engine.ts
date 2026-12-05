import { cdp as defaultCdp } from "../cdp-eval.js";
import { taskSpace } from "../helpers.js";
import { normalizeCookieBundle, type CookieRecord } from "../linux/cookies.js";
import {
  filterStorageState,
  validateStorageState,
  type StorageItem,
  type StorageState,
} from "../security/storage-state.js";
import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  CreateContextOptions,
} from "./spi.js";
import type { CdpNavigateOptions, EngineNavigateOpts } from "./spi-helpers.js";
import type {
  DirtyInputDraft,
  EngineActionOutcome,
  EngineCapabilities,
  EngineKind,
  EngineNavigateResult,
  EngineNetworkEntry,
  EngineSnapshotOptions,
  EngineSnapshotResult,
  EphemeralDomDraft,
  PortableSessionBundle,
  SemanticActionCommand,
  SemanticNode,
} from "./types.js";

const MAX_COOKIES_PER_HYDRATE = 500;
const MAX_COOKIE_VALUE_BYTES = 8192;
const MAX_DIRTY_INPUTS = 200;
const FORBIDDEN_STORAGE_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export const CHROME_CDP_CAPABILITIES: EngineCapabilities = {
  javascript: true,
  screenshots: true,
  webgl: true,
  authInteractive: true,
  softNavigation: true,
  cowFork: false,
  nativeTaint: false,
  zeroCopyDelta: false,
};

export interface CdpTransport {
  call(
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<any>;
}

export interface CairnCompatiblePage {
  label?: string;
  targetId?: string;
  url(): Promise<string>;
  title(): Promise<string>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  snapshot(options?: Record<string, unknown>): Promise<unknown>;
  click(target: string, options?: Record<string, unknown>): Promise<unknown>;
  fill(
    target: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  selectOption?(
    target: string,
    value: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  press?(
    target: string,
    key: string,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  focus?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  scroll?(target: string, options?: Record<string, unknown>): Promise<unknown>;
  mouse?: {
    wheel(
      deltaX: number,
      deltaY: number,
      options?: Record<string, unknown>,
    ): Promise<unknown>;
  };
  evaluate<T = unknown>(
    expression: string | ((argument: any) => T | Promise<T>),
    argument?: unknown,
  ): Promise<T>;
  cdp?(
    method: string,
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<any>;
  network?(
    options?: Record<string, unknown>,
  ): Promise<{ entries?: EngineNetworkEntry[] }>;
  responseBody?(
    id: string,
    options?: { maxBytes?: number },
  ): Promise<{
    id: string;
    mime?: string;
    status?: number;
    body?: string;
    text?: string;
    json?: unknown;
    bytes?: number;
    truncated?: boolean;
  }>;
  close(): Promise<void>;
}

export interface CairnCompatibleTaskSpace {
  readonly id: number | string;
  readonly name: string;
  newPage(): Promise<CairnCompatiblePage>;
  pages?(): Promise<CairnCompatiblePage[]>;
  cdp?(
    method: string,
    params?: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<any>;
  finish?(options: { keep: "all" | string[] }): Promise<unknown>;
}

export interface EgoRuntimeLike {
  listTaskSpaces?: () => Promise<unknown>;
  storageStateExport?: (options?: Record<string, unknown>) => Promise<unknown>;
  storageStateImport?: (
    bundleId: string,
    options?: Record<string, unknown>,
  ) => Promise<unknown>;
  sessionStateHydrate?: (payload: Record<string, unknown>) => Promise<{
    ok?: boolean;
    error?: string;
    error_code?: string;
    cookiesSet?: number;
    preJsIdentifier?: string;
    targetId?: string;
  }>;
  sessionStateCleanup?: (payload: {
    targetId: string;
    identifier: string;
  }) => Promise<unknown>;
  sessionStateReadCookies?: (
    options?: Record<string, unknown>,
  ) => Promise<{ cookies?: CookieRecord[]; error?: string }>;
  cookieBundleExport?: (options?: Record<string, unknown>) => Promise<unknown>;
  cookieBundleImport?: (options?: Record<string, unknown>) => Promise<unknown>;
}

export interface ChromeCdpEngineOptions {
  spaceFactory?: (
    name: string,
    opts?: CreateContextOptions,
  ) => Promise<CairnCompatibleTaskSpace>;
  cdpClient?: CdpTransport;
  egoRuntime?: EgoRuntimeLike;
}

export interface CdpCookieParam {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: string;
  expires?: number;
  partitionKey?: unknown;
}

function assertHydratableUrl(rawUrl: string, allowBlank = false): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new TypeError("ChromeCdpEngine requires a non-empty URL");
  }
  if (allowBlank && rawUrl === "about:blank") {
    return new URL("about:blank");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new TypeError(`Invalid URL for ChromeCdpEngine: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `ChromeCdpEngine only allows http: and https: URLs (got ${parsed.protocol})`,
    );
  }
  return parsed;
}

function mapNavigateOptions(opts?: EngineNavigateOpts): CdpNavigateOptions {
  if (!opts) return {};
  const mapped: CdpNavigateOptions = {};
  if (opts.waitUntil === "quiescent") {
    mapped.waitUntil = "networkidle";
  } else if (
    opts.waitUntil === "load" ||
    opts.waitUntil === "domcontentloaded"
  ) {
    mapped.waitUntil = opts.waitUntil;
  }
  if (
    typeof opts.timeoutMs === "number" &&
    Number.isFinite(opts.timeoutMs) &&
    opts.timeoutMs > 0
  ) {
    mapped.timeout = opts.timeoutMs;
  }
  return mapped;
}

async function evalInPage<T = unknown>(
  page: CairnCompatiblePage,
  expression: string | ((argument: any) => T | Promise<T>),
  arg?: unknown,
): Promise<T> {
  if (arg === undefined) {
    return page.evaluate<T>(expression);
  }
  if (typeof expression === "function") {
    return page.evaluate<T>(expression, arg);
  }
  const serialized = JSON.stringify(arg);
  return page.evaluate<T>(
    `(() => { const __fn = (${expression}); return typeof __fn === "function" ? __fn(JSON.parse(${JSON.stringify(serialized)})) : __fn; })()`,
  );
}

/**
 * Sanitize cookies for CDP `Network.setCookies` / `Storage.setCookies`:
 * - Enforces `http:`/`https:` target URL scheme and bounded caps.
 * - Never emits `domain: ""` (uses `url` for host-only / `__Host-` cookies).
 * - Omits `expires` if missing or `<= 0`.
 * - Drops `secure: true` cookies when the target URL is `http://`.
 */
export function sanitizeCookiesForCdp(
  cookies: readonly CookieRecord[],
  targetUrl: string,
): CdpCookieParam[] {
  const parsedUrl = assertHydratableUrl(targetUrl, true);
  if (parsedUrl.protocol === "about:") {
    return [];
  }
  const isHttpsTarget = parsedUrl.protocol === "https:";
  const originUrl = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname || "/"}`;
  const { cookies: normalized } = normalizeCookieBundle(cookies);
  const out: CdpCookieParam[] = [];

  for (const cookie of normalized) {
    if (out.length >= MAX_COOKIES_PER_HYDRATE) break;
    if (/[\r\n\0]/.test(cookie.name) || /[\r\n\0]/.test(cookie.value)) {
      continue;
    }
    if (Buffer.byteLength(cookie.value, "utf8") > MAX_COOKIE_VALUE_BYTES) {
      continue;
    }
    if (cookie.secure === true && !isHttpsTarget) {
      continue;
    }
    const trimmedDomain = String(cookie.domain ?? "").trim();
    const isHostOnly =
      trimmedDomain.length === 0 || cookie.name.startsWith("__Host-");
    const param: CdpCookieParam = {
      name: cookie.name,
      value: cookie.value,
      path: cookie.path || "/",
      ...(isHostOnly ? { url: originUrl } : { domain: trimmedDomain }),
      ...(cookie.secure === true ? { secure: true } : {}),
      ...(cookie.httpOnly === true ? { httpOnly: true } : {}),
      ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
      ...(typeof cookie.expires === "number" &&
      Number.isFinite(cookie.expires) &&
      cookie.expires > 0
        ? { expires: cookie.expires }
        : {}),
      ...(cookie.partitionKey !== undefined
        ? { partitionKey: cookie.partitionKey }
        : {}),
    };
    out.push(param);
  }
  return out;
}

/**
 * Build a zero-microsecond `Page.addScriptToEvaluateOnNewDocument` script that
 * restores ONLY storage items matching `targetOrigin` before first page JS runs.
 * Guarded by a non-enumerable `Symbol.for("__cairn_hydrated")` idempotency lock
 * and safe against prototype pollution.
 */
export function buildStorageInjectorScript(
  storage: StorageState,
  targetUrl: string,
): { script: string; origin: string; itemCount: number } {
  const parsed = assertHydratableUrl(targetUrl, true);
  if (parsed.protocol === "about:") {
    return { script: "", origin: "", itemCount: 0 };
  }
  const targetOrigin = parsed.origin;
  const validated = validateStorageState(storage);
  if (!validated.state) {
    throw new Error(
      `Invalid storage state in bundle: ${validated.errors.join("; ")}`,
    );
  }
  const scoped = filterStorageState(validated.state, [targetOrigin]);
  const originEntry = scoped.origins.find((o) => o.origin === targetOrigin);
  const localPairs: Array<[string, string]> = [];
  const sessionPairs: Array<[string, string]> = [];

  if (originEntry) {
    for (const item of originEntry.localStorage ?? []) {
      if (!FORBIDDEN_STORAGE_KEYS.has(item.name)) {
        localPairs.push([item.name, item.value]);
      }
    }
    for (const item of originEntry.sessionStorage ?? []) {
      if (!FORBIDDEN_STORAGE_KEYS.has(item.name)) {
        sessionPairs.push([item.name, item.value]);
      }
    }
  }

  const itemCount = localPairs.length + sessionPairs.length;
  if (itemCount === 0) {
    return { script: "", origin: targetOrigin, itemCount: 0 };
  }

  const payloadJson = JSON.stringify({
    origin: targetOrigin,
    local: localPairs,
    session: sessionPairs,
  }).replace(/</g, "\\u003c");

  const script = `(function() {
  try {
    var data = ${payloadJson};
    if (typeof window === "undefined" || !window.location || window.location.origin !== data.origin) return;
    var guardKey = Symbol.for("__cairn_hydrated");
    if (window[guardKey]) return;
    Object.defineProperty(window, guardKey, {
      value: true,
      enumerable: false,
      configurable: true
    });
    var writeItems = function(store, pairs) {
      if (!store || !Array.isArray(pairs)) return;
      var setItem = typeof Storage !== "undefined" && Storage.prototype && typeof Storage.prototype.setItem === "function"
        ? Storage.prototype.setItem
        : null;
      for (var i = 0; i < pairs.length; i++) {
        var pair = pairs[i];
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        var k = pair[0];
        var v = pair[1];
        if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
        try {
          if (setItem) setItem.call(store, k, v);
          else store.setItem(k, v);
        } catch (_) {}
      }
    };
    writeItems(window.localStorage, data.local);
    writeItems(window.sessionStorage, data.session);
  } catch (_) {}
})();`;

  return { script, origin: targetOrigin, itemCount };
}

/**
 * In-page replay logic for `ephemeralDomDraft` (dirty inputs, scroll position,
 * and focus). Uses native prototype property descriptors and resets React's
 * `_valueTracker` before dispatching bubbling `input` and `change` events.
 */
export function replayDomDraftScriptFn(draft: EphemeralDomDraft): {
  replayed: number;
  scrollRestored: boolean;
  focusRestored: boolean;
} {
  const escapeCss = (val: string): string => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(val);
    }
    return String(val).replace(/([^\w-])/g, "\\$1");
  };

  const resolveByRoleOrLabel = (
    role?: string,
    labelText?: string,
  ): Element | null => {
    if (labelText) {
      const targetNorm = labelText.trim().toLowerCase();
      const labels = Array.from(document.querySelectorAll("label"));
      for (const label of labels) {
        const text = (label.textContent || "").trim().toLowerCase();
        if (text === targetNorm || text.includes(targetNorm)) {
          const forId = label.getAttribute("for");
          if (forId) {
            const byFor = document.getElementById(forId);
            if (byFor) return byFor;
          }
          const nested = label.querySelector(
            "input, textarea, select, [contenteditable='true']",
          );
          if (nested) return nested;
        }
      }
      const ariaMatches = Array.from(
        document.querySelectorAll("[aria-label], [placeholder]"),
      );
      for (const el of ariaMatches) {
        const aria = (
          el.getAttribute("aria-label") ||
          el.getAttribute("placeholder") ||
          ""
        )
          .trim()
          .toLowerCase();
        if (aria === targetNorm) return el;
      }
    }
    if (role) {
      const roleSelector = `[role="${escapeCss(role)}"]`;
      const candidates = Array.from(document.querySelectorAll(roleSelector));
      if (candidates.length === 1) return candidates[0];
      if (labelText) {
        const targetNorm = labelText.trim().toLowerCase();
        for (const el of candidates) {
          const name = (el.getAttribute("aria-label") || el.textContent || "")
            .trim()
            .toLowerCase();
          if (name === targetNorm) return el;
        }
      }
    }
    return null;
  };

  const resolveAnchor = (
    anchor: DirtyInputDraft["stableAnchor"],
  ): Element | null => {
    if (!anchor) return null;
    if (anchor.id) {
      const byId = document.getElementById(anchor.id);
      if (byId) return byId;
    }
    if (anchor.name) {
      const byName = document.querySelector(
        `[name="${escapeCss(anchor.name)}"]`,
      );
      if (byName) return byName;
    }
    if (anchor.role || anchor.labelText) {
      const byRoleOrLabel = resolveByRoleOrLabel(anchor.role, anchor.labelText);
      if (byRoleOrLabel) return byRoleOrLabel;
    }
    if (anchor.cssPath) {
      try {
        const byPath = document.querySelector(anchor.cssPath);
        if (byPath) return byPath;
      } catch {}
    }
    return null;
  };

  const dispatchInputChange = (el: Element): void => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  let replayed = 0;
  const inputs = Array.isArray(draft?.dirtyInputs) ? draft.dirtyInputs : [];
  for (const item of inputs) {
    const el = resolveAnchor(item.stableAnchor);
    if (!el) continue;

    if (item.inputType === "contenteditable") {
      (el as HTMLElement).textContent = String(item.value ?? "");
      el.dispatchEvent(new Event("input", { bubbles: true }));
      replayed += 1;
      continue;
    }

    if (item.inputType === "checkbox" || item.inputType === "radio") {
      const checked = Boolean(item.value);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "checked",
      )?.set;
      if (setter) setter.call(el, checked);
      else (el as HTMLInputElement).checked = checked;
      const tracker = (el as any)._valueTracker;
      if (tracker && typeof tracker.setValue === "function") {
        tracker.setValue(checked ? "false" : "true");
      }
      dispatchInputChange(el);
      replayed += 1;
      continue;
    }

    if (item.inputType === "select" || el.tagName === "SELECT") {
      const selectEl = el as HTMLSelectElement;
      if (Array.isArray(item.value) && selectEl.multiple) {
        const wanted = new Set(item.value.map(String));
        for (const opt of Array.from(selectEl.options)) {
          opt.selected = wanted.has(opt.value);
        }
      } else {
        const nextVal = Array.isArray(item.value)
          ? String(item.value[0] ?? "")
          : String(item.value ?? "");
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLSelectElement.prototype,
          "value",
        )?.set;
        if (setter) setter.call(selectEl, nextVal);
        else selectEl.value = nextVal;
      }
      dispatchInputChange(selectEl);
      replayed += 1;
      continue;
    }

    const nextValue = String(item.value ?? "");
    const proto =
      el.tagName === "TEXTAREA"
        ? window.HTMLTextAreaElement.prototype
        : window.HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, nextValue);
    else (el as HTMLInputElement | HTMLTextAreaElement).value = nextValue;

    const tracker = (el as any)._valueTracker;
    if (tracker && typeof tracker.setValue === "function") {
      tracker.setValue(nextValue === "" ? "__cairn_prev__" : "");
    }
    dispatchInputChange(el);
    replayed += 1;
  }

  let scrollRestored = false;
  if (
    draft?.scrollPosition &&
    typeof window !== "undefined" &&
    typeof window.scrollTo === "function"
  ) {
    window.scrollTo(
      Number(draft.scrollPosition.x) || 0,
      Number(draft.scrollPosition.y) || 0,
    );
    scrollRestored = true;
  }

  let focusRestored = false;
  if (draft?.focusedSelector) {
    try {
      const focusEl = document.querySelector(draft.focusedSelector);
      if (focusEl && typeof (focusEl as HTMLElement).focus === "function") {
        (focusEl as HTMLElement).focus({ preventScroll: true });
        focusRestored = true;
      }
    } catch {}
  }

  return { replayed, scrollRestored, focusRestored };
}

function extractDomAndStorageFn(): {
  url: string;
  origin: string;
  title: string;
  referrer: string;
  viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
    userAgent: string;
  };
  localStorage: StorageItem[];
  sessionStorage: StorageItem[];
  documentCookie: string;
  ephemeralDomDraft: EphemeralDomDraft;
} {
  const readStorage = (store: Storage | undefined): StorageItem[] => {
    const items: StorageItem[] = [];
    if (!store) return items;
    try {
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (typeof key !== "string") continue;
        const val = store.getItem(key);
        if (typeof val === "string") {
          items.push({ name: key, value: val });
        }
      }
    } catch {}
    return items;
  };

  const cssPathFor = (el: Element): string => {
    if (el.id) return `#${el.id}`;
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      let sel = cur.tagName.toLowerCase();
      if (cur.id) {
        sel = `#${cur.id}`;
        parts.unshift(sel);
        break;
      }
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter(
          (c) => c.tagName === cur!.tagName,
        );
        if (siblings.length > 1) {
          sel += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
        }
      }
      parts.unshift(sel);
      cur = parent;
    }
    return parts.join(" > ");
  };

  const labelFor = (el: Element): string | undefined => {
    const aria = el.getAttribute("aria-label");
    if (aria) return aria.trim();
    const id = el.getAttribute("id");
    if (id) {
      const explicit = document.querySelector(`label[for="${id}"]`);
      if (explicit?.textContent) return explicit.textContent.trim();
    }
    const parentLabel = el.closest("label");
    if (parentLabel?.textContent) return parentLabel.textContent.trim();
    return undefined;
  };

  const dirtyInputs: DirtyInputDraft[] = [];
  const controls = Array.from(
    document.querySelectorAll(
      'input, textarea, select, [contenteditable="true"]',
    ),
  );
  for (const el of controls) {
    const tag = el.tagName.toLowerCase();
    const typeAttr = (el.getAttribute("type") || "text").toLowerCase();
    const autocomplete = (el.getAttribute("autocomplete") || "").toLowerCase();
    const nameAttr = el.getAttribute("name") || undefined;
    const isSensitive =
      typeAttr === "password" ||
      autocomplete.includes("password") ||
      autocomplete === "cc-number" ||
      autocomplete === "cc-csc";

    if (el.getAttribute("contenteditable") === "true") {
      const text = el.textContent || "";
      if (text.length > 0) {
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            ...(el.getAttribute("role")
              ? { role: el.getAttribute("role")! }
              : {}),
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: "contenteditable",
          value: text,
          ...(isSensitive ? { isSensitive: true } : {}),
        });
      }
      continue;
    }

    if (tag === "input" && (typeAttr === "checkbox" || typeAttr === "radio")) {
      const inp = el as HTMLInputElement;
      if (inp.checked !== inp.defaultChecked || inp.checked) {
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            role: typeAttr,
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: typeAttr,
          value: inp.checked,
        });
      }
      continue;
    }

    if (tag === "select") {
      const sel = el as HTMLSelectElement;
      const changed = Array.from(sel.options).some(
        (opt) => opt.selected !== opt.defaultSelected,
      );
      if (changed || sel.selectedIndex > 0) {
        const value = sel.multiple
          ? Array.from(sel.selectedOptions).map((o) => o.value)
          : sel.value;
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            role: "combobox",
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: "select",
          value,
        });
      }
      continue;
    }

    if (tag === "input" || tag === "textarea") {
      const inp = el as HTMLInputElement | HTMLTextAreaElement;
      if (inp.value !== inp.defaultValue || inp.value.length > 0) {
        dirtyInputs.push({
          stableAnchor: {
            ...(el.id ? { id: el.id } : {}),
            ...(nameAttr ? { name: nameAttr } : {}),
            role: tag === "textarea" ? "textbox" : typeAttr,
            ...(labelFor(el) ? { labelText: labelFor(el) } : {}),
            cssPath: cssPathFor(el),
          },
          inputType: "text",
          value: inp.value,
          ...(isSensitive ? { isSensitive: true } : {}),
        });
      }
    }
  }

  const active = document.activeElement;
  const focusedSelector =
    active && active !== document.body && active !== document.documentElement
      ? cssPathFor(active)
      : undefined;

  return {
    url: window.location?.href || "",
    origin: window.location?.origin || "",
    title: document.title || "",
    referrer: document.referrer || "",
    viewport: {
      width: window.innerWidth || 1280,
      height: window.innerHeight || 720,
      deviceScaleFactor: window.devicePixelRatio || 1,
      userAgent: navigator.userAgent || "",
    },
    localStorage: readStorage(window.localStorage),
    sessionStorage: readStorage(window.sessionStorage),
    documentCookie: document.cookie || "",
    ephemeralDomDraft: {
      ...(focusedSelector ? { focusedSelector } : {}),
      scrollPosition: {
        x: window.scrollX || 0,
        y: window.scrollY || 0,
      },
      dirtyInputs,
    },
  };
}

function parseDocumentCookies(rawCookie: string, url: string): CookieRecord[] {
  if (!rawCookie) return [];
  let domain = "";
  try {
    domain = new URL(url).hostname;
  } catch {
    return [];
  }
  const cookies: CookieRecord[] = [];
  for (const part of rawCookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    cookies.push({ name, value, domain, path: "/" });
  }
  return cookies;
}

function parseSnapshotTextToNodes(text: string): SemanticNode[] {
  const nodes: SemanticNode[] = [];
  const lines = text.split(/\r?\n/);
  let nextRef = 1;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "root") continue;
    const refMatch = /\[ref=@?(\d+)\]|@(\d+)/.exec(trimmed);
    const ref = refMatch ? Number(refMatch[1] ?? refMatch[2]) : nextRef++;
    const roleMatch = /^-\s*([a-zA-Z0-9_-]+)|^([a-zA-Z0-9_-]+)/.exec(trimmed);
    const role = (roleMatch?.[1] ?? roleMatch?.[2] ?? "generic").toLowerCase();
    const nameMatch = /"([^"]*)"/.exec(trimmed);
    const name = nameMatch?.[1] ?? trimmed;
    nodes.push({
      ref,
      role,
      name,
      tag: role,
      cssPath: `[data-ref="${ref}"]`,
    });
  }
  return nodes;
}

export class ChromeCdpPage implements CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind = "chrome-cdp";
  readonly capabilities: EngineCapabilities = CHROME_CDP_CAPABILITIES;

  readonly #rawPage: CairnCompatiblePage;
  readonly #context: ChromeCdpContext;
  readonly #cdpClient?: CdpTransport;
  readonly #egoRuntime?: EgoRuntimeLike;
  readonly #proxyBindingId?: string;
  #epoch = 0;
  #closed = false;

  constructor(
    id: string,
    rawPage: CairnCompatiblePage,
    context: ChromeCdpContext,
    opts: {
      cdpClient?: CdpTransport;
      egoRuntime?: EgoRuntimeLike;
      proxyBindingId?: string;
    } = {},
  ) {
    this.id = id;
    this.#rawPage = rawPage;
    this.#context = context;
    this.#cdpClient = opts.cdpClient;
    this.#egoRuntime = opts.egoRuntime;
    this.#proxyBindingId = opts.proxyBindingId;
  }

  get rawPage(): CairnCompatiblePage {
    return this.#rawPage;
  }

  async #cdpCall(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<any> {
    if (typeof this.#rawPage.cdp === "function") {
      return this.#rawPage.cdp(method, params);
    }
    if (this.#cdpClient) {
      return this.#cdpClient.call(method, params);
    }
    return defaultCdp(method, params);
  }

  async url(): Promise<string> {
    return this.#rawPage.url();
  }

  async title(): Promise<string> {
    return this.#rawPage.title();
  }

  async navigate(
    url: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    const startedAt = performance.now();
    assertHydratableUrl(url, true);
    const cdpOpts = mapNavigateOptions(opts);
    await this.#rawPage.goto(
      url,
      cdpOpts as unknown as Record<string, unknown>,
    );
    this.#epoch += 1;
    const [landedUrl, pageTitle] = await Promise.all([
      this.#rawPage.url().catch(() => url),
      this.#rawPage.title().catch(() => ""),
    ]);
    return {
      engine: this.engineKind,
      url: landedUrl,
      status: 200,
      title: pageTitle,
      epoch: this.#epoch,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  async snapshot(opts?: EngineSnapshotOptions): Promise<EngineSnapshotResult> {
    const startedAt = performance.now();
    const snapOpts: Record<string, unknown> = {};
    if (opts?.mode === "text") snapOpts.mode = "compact";
    else if (opts?.mode) snapOpts.mode = opts.mode;
    if (opts?.maxTokens !== undefined) snapOpts.maxTokens = opts.maxTokens;
    if (opts?.budgetKb !== undefined) snapOpts.budgetKb = opts.budgetKb;

    const raw = await this.#rawPage.snapshot(snapOpts);
    const text =
      typeof raw === "string"
        ? raw
        : typeof (raw as any)?.text === "string"
          ? (raw as any).text
          : JSON.stringify(raw ?? "");
    const nodes = Array.isArray((raw as any)?.nodes)
      ? ((raw as any).nodes as SemanticNode[])
      : parseSnapshotTextToNodes(text);
    const [currentUrl, currentTitle] = await Promise.all([
      this.#rawPage.url().catch(() => ""),
      this.#rawPage.title().catch(() => ""),
    ]);

    return {
      engine: this.engineKind,
      epoch: this.#epoch,
      url: currentUrl,
      title: currentTitle,
      text,
      nodes,
      taintFlags: [],
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
      estimatedTokens: Math.ceil(Buffer.byteLength(text, "utf8") / 4),
    };
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    const startedAt = performance.now();
    switch (cmd.kind) {
      case "click":
        await this.#rawPage.click(cmd.target);
        break;
      case "fill":
        await this.#rawPage.fill(cmd.target, String(cmd.value ?? ""));
        break;
      case "select":
        if (typeof this.#rawPage.selectOption === "function") {
          await this.#rawPage.selectOption(cmd.target, String(cmd.value ?? ""));
        } else {
          throw new Error(
            "ChromeCdpPage: selectOption unsupported on raw page",
          );
        }
        break;
      case "check":
        await this.#rawPage.click(cmd.target);
        break;
      case "submit":
        await this.#rawPage.click(cmd.target, { action: "submit" });
        break;
      case "press":
        if (typeof this.#rawPage.press === "function") {
          await this.#rawPage.press(
            cmd.target,
            String(cmd.key ?? cmd.value ?? "Enter"),
          );
        } else {
          throw new Error("ChromeCdpPage: press unsupported on raw page");
        }
        break;
      case "scroll": {
        const delta = Number(cmd.value ?? 500);
        const yDelta = Number.isFinite(delta) ? delta : 500;
        if (typeof this.#rawPage.scroll === "function") {
          await this.#rawPage.scroll(cmd.target, { deltaY: yDelta });
        } else if (this.#rawPage.mouse?.wheel) {
          await this.#rawPage.mouse.wheel(0, yDelta);
        } else {
          await evalInPage(
            this.#rawPage,
            `window.scrollBy(0, ${JSON.stringify(yDelta)})`,
          );
        }
        break;
      }
      default:
        throw new TypeError(`Unsupported SemanticActionKind: ${cmd.kind}`);
    }
    this.#epoch += 1;
    const currentUrl = await this.#rawPage.url().catch(() => "");
    return {
      ok: true,
      engine: this.engineKind,
      url: currentUrl,
      epoch: this.#epoch,
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }

  async evaluate<T = unknown>(expression: string, arg?: unknown): Promise<T> {
    return evalInPage<T>(this.#rawPage, expression, arg);
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    if (typeof this.#rawPage.network !== "function") {
      return { entries: [] };
    }
    const res = await this.#rawPage.network({
      maxEntries: opts?.limit ?? 100,
    });
    return { entries: Array.isArray(res?.entries) ? res.entries : [] };
  }

  async responseBody(id: string, opts?: { maxBytes?: number }) {
    if (typeof this.#rawPage.responseBody !== "function") {
      return { id };
    }
    return this.#rawPage.responseBody(id, opts);
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    const extracted = await evalInPage<
      ReturnType<typeof extractDomAndStorageFn>
    >(this.#rawPage, extractDomAndStorageFn);

    const currentUrl =
      extracted?.url || (await this.#rawPage.url().catch(() => "about:blank"));
    const title =
      extracted?.title || (await this.#rawPage.title().catch(() => ""));

    let rawCookies: unknown[] = [];
    if (
      !this.#cdpClient &&
      typeof this.#egoRuntime?.sessionStateReadCookies === "function"
    ) {
      const hostRes = await this.#egoRuntime
        .sessionStateReadCookies({})
        .catch(() => undefined);
      if (Array.isArray(hostRes?.cookies)) {
        rawCookies = hostRes.cookies;
      }
    }
    if (rawCookies.length === 0) {
      try {
        const cdpCookies = await this.#cdpCall("Network.getAllCookies", {});
        if (Array.isArray(cdpCookies?.cookies)) {
          rawCookies = cdpCookies.cookies;
        }
      } catch {
        try {
          const storageCookies = await this.#cdpCall("Storage.getCookies", {});
          if (Array.isArray(storageCookies?.cookies)) {
            rawCookies = storageCookies.cookies;
          }
        } catch {
          rawCookies = parseDocumentCookies(
            extracted?.documentCookie || "",
            currentUrl,
          );
        }
      }
    }

    if (
      rawCookies.length === 0 &&
      typeof this.#egoRuntime?.cookieBundleExport === "function"
    ) {
      await this.#egoRuntime.cookieBundleExport({}).catch(() => {});
    }

    const { cookies } = normalizeCookieBundle(rawCookies);

    let storage: StorageState = { version: 1, origins: [] };
    if (
      extracted?.origin &&
      (extracted.origin.startsWith("http://") ||
        extracted.origin.startsWith("https://"))
    ) {
      const validated = validateStorageState({
        version: 1,
        origins: [
          {
            origin: extracted.origin,
            localStorage: extracted.localStorage ?? [],
            ...(extracted.sessionStorage?.length
              ? { sessionStorage: extracted.sessionStorage }
              : {}),
          },
        ],
      });
      if (validated.state) {
        storage = validated.state;
      }
    }

    return {
      schemaVersion: "1.0",
      sourceEngine: this.engineKind,
      timestampMs: Date.now(),
      currentUrl,
      ...(extracted?.referrer ? { referrer: extracted.referrer } : {}),
      ...(this.#proxyBindingId ? { proxyBindingId: this.#proxyBindingId } : {}),
      historyStack: [{ url: currentUrl, title }],
      viewport: extracted?.viewport ?? {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        userAgent: "",
      },
      cookies,
      storage,
      ephemeralDomDraft: extracted?.ephemeralDomDraft ?? {
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [],
      },
      taintManifest: [],
    };
  }

  /**
   * 6-step stateful hydration pipeline:
   * 1. Validate bundle URL scheme (`http:`/`https:`) & storage via `validateStorageState`.
   * 2. Inject sanitized cookies via CDP `Network.setCookies` (fallback `Storage.setCookies`).
   * 3. Register zero-microsecond `Page.addScriptToEvaluateOnNewDocument` origin-scoped injector.
   * 4. Navigate to `bundle.currentUrl`.
   * 5. Remove one-shot document injector via `Page.removeScriptToEvaluateOnNewDocument`.
   * 6. Replay `ephemeralDomDraft` (`dirtyInputs` via native setter + `_valueTracker`, scroll, focus).
   */
  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    if (!bundle || bundle.schemaVersion !== "1.0") {
      throw new Error(
        `Unsupported PortableSessionBundle schemaVersion: ${String((bundle as any)?.schemaVersion)}`,
      );
    }

    // Step 1: Validate URL scheme and StorageState via security/storage-state.ts
    const parsedUrl = assertHydratableUrl(bundle.currentUrl, false);
    const validatedStorage = validateStorageState(bundle.storage);
    if (!validatedStorage.state) {
      throw new Error(
        `Invalid storage state in bundle: ${validatedStorage.errors.join("; ")}`,
      );
    }

    // Step 2 & 3: Prepare cookies & origin-scoped pre-JS localStorage/sessionStorage injector
    const cdpCookies = sanitizeCookiesForCdp(
      bundle.cookies ?? [],
      parsedUrl.href,
    );
    const { script } = buildStorageInjectorScript(
      validatedStorage.state,
      parsedUrl.href,
    );

    const canUseHostHydration =
      !this.#cdpClient &&
      typeof this.#egoRuntime?.sessionStateHydrate === "function";

    let scriptIdentifier: string | undefined;
    let hydratedTargetId: string | undefined;
    let usedHostHydration = false;

    if (canUseHostHydration) {
      const hostRes = await this.#egoRuntime!.sessionStateHydrate!({
        url: parsedUrl.href,
        targetId: this.#rawPage.targetId,
        cookies: bundle.cookies ?? [],
        ...(script ? { preJsSource: script } : {}),
      });
      if (hostRes && !hostRes.error) {
        usedHostHydration = true;
        scriptIdentifier = hostRes.preJsIdentifier;
        hydratedTargetId = hostRes.targetId ?? this.#rawPage.targetId;
      } else if (hostRes?.error_code) {
        throw Object.assign(new Error(hostRes.error || hostRes.error_code), {
          error_code: hostRes.error_code,
        });
      }
    }

    if (!usedHostHydration) {
      if (cdpCookies.length > 0) {
        try {
          await this.#cdpCall("Network.setCookies", { cookies: cdpCookies });
        } catch {
          await this.#cdpCall("Storage.setCookies", { cookies: cdpCookies });
        }
      }
      if (script) {
        const reg = await this.#cdpCall(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: script,
          },
        );
        if (typeof reg?.identifier === "string" && reg.identifier.length > 0) {
          scriptIdentifier = reg.identifier;
        }
      }
    }

    // Step 4 & 5: Navigate and remove one-shot new-document injector
    try {
      await this.navigate(parsedUrl.href, { waitUntil: "load" });
    } finally {
      if (scriptIdentifier) {
        if (
          usedHostHydration &&
          hydratedTargetId &&
          typeof this.#egoRuntime?.sessionStateCleanup === "function"
        ) {
          await this.#egoRuntime
            .sessionStateCleanup({
              targetId: hydratedTargetId,
              identifier: scriptIdentifier,
            })
            .catch(() => {});
        } else if (!usedHostHydration) {
          await this.#cdpCall("Page.removeScriptToEvaluateOnNewDocument", {
            identifier: scriptIdentifier,
          }).catch(() => {});
        }
      }
    }

    // Step 6: Replay ephemeralDomDraft (dirty inputs, scrollPosition, focusedSelector)
    const draft = bundle.ephemeralDomDraft;
    if (
      draft &&
      (draft.dirtyInputs?.length > 0 ||
        draft.focusedSelector ||
        draft.scrollPosition?.x ||
        draft.scrollPosition?.y)
    ) {
      const boundedDraft: EphemeralDomDraft = {
        scrollPosition: draft.scrollPosition ?? { x: 0, y: 0 },
        ...(draft.focusedSelector
          ? { focusedSelector: draft.focusedSelector }
          : {}),
        dirtyInputs: (draft.dirtyInputs ?? []).slice(0, MAX_DIRTY_INPUTS),
      };
      await evalInPage(this.#rawPage, replayDomDraftScriptFn, boundedDraft);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#context._removePage(this.id);
    await this.#rawPage.close();
  }
}

export class ChromeCdpContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind = "chrome-cdp";

  readonly #taskSpace: CairnCompatibleTaskSpace;
  readonly #cdpClient?: CdpTransport;
  readonly #egoRuntime?: EgoRuntimeLike;
  readonly #proxyBindingId?: string;
  readonly #pages = new Map<string, ChromeCdpPage>();
  #pageSeq = 0;

  constructor(
    id: string,
    name: string,
    space: CairnCompatibleTaskSpace,
    opts: {
      cdpClient?: CdpTransport;
      egoRuntime?: EgoRuntimeLike;
      proxyBindingId?: string;
    } = {},
  ) {
    this.id = id;
    this.name = name;
    this.#taskSpace = space;
    this.#cdpClient = opts.cdpClient;
    this.#egoRuntime = opts.egoRuntime;
    this.#proxyBindingId = opts.proxyBindingId;
  }

  _removePage(pageId: string): void {
    this.#pages.delete(pageId);
  }

  async newPage(url?: string): Promise<ChromeCdpPage> {
    const rawPage = await this.#taskSpace.newPage();
    this.#pageSeq += 1;
    const pageId = `${this.id}:page-${this.#pageSeq}`;
    const wrapped = new ChromeCdpPage(pageId, rawPage, this, {
      cdpClient: this.#cdpClient,
      egoRuntime: this.#egoRuntime,
      proxyBindingId: this.#proxyBindingId,
    });
    this.#pages.set(pageId, wrapped);
    if (url) {
      await wrapped.navigate(url);
    }
    return wrapped;
  }

  async listPages(): Promise<CairnEnginePage[]> {
    return Array.from(this.#pages.values());
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const target = pageId
      ? this.#pages.get(pageId)
      : this.#pages.values().next().value;
    if (!target) {
      throw new Error(
        `ChromeCdpContext.exportBundle: page not found (${pageId ?? "default"})`,
      );
    }
    return target.dehydrate();
  }

  async importBundle(bundle: PortableSessionBundle): Promise<ChromeCdpPage> {
    const page = await this.newPage();
    try {
      await page.hydrate(bundle);
      return page;
    } catch (error) {
      await page.close().catch(() => {});
      throw error;
    }
  }

  async close(): Promise<void> {
    const openPages = Array.from(this.#pages.values());
    for (const page of openPages) {
      await page.close().catch(() => {});
    }
    this.#pages.clear();
    if (typeof this.#taskSpace.finish === "function") {
      await this.#taskSpace.finish({ keep: [] }).catch(() => {});
    }
  }
}

export class ChromeCdpEngine implements CairnEngine {
  readonly kind: EngineKind = "chrome-cdp";
  readonly displayName = "Chrome CDP Engine";
  readonly capabilities: EngineCapabilities = CHROME_CDP_CAPABILITIES;

  readonly #spaceFactory: (
    name: string,
    opts?: CreateContextOptions,
  ) => Promise<CairnCompatibleTaskSpace>;
  readonly #cdpClient?: CdpTransport;
  readonly #egoRuntime?: EgoRuntimeLike;
  #ctxSeq = 0;

  constructor(options: ChromeCdpEngineOptions = {}) {
    this.#spaceFactory =
      options.spaceFactory ??
      (async (name, opts) => {
        const tsOpts: Record<string, unknown> = {};
        if (opts?.profileId) tsOpts.profileId = opts.profileId;
        if (opts?.isolation) tsOpts.isolation = opts.isolation;
        return (await taskSpace(
          name,
          tsOpts,
        )) as unknown as CairnCompatibleTaskSpace;
      });
    this.#cdpClient = options.cdpClient;
    this.#egoRuntime =
      options.egoRuntime ??
      ((globalThis as Record<string, unknown>).ego as
        | EgoRuntimeLike
        | undefined);
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<ChromeCdpContext> {
    const space = await this.#spaceFactory(name, opts);
    this.#ctxSeq += 1;
    return new ChromeCdpContext(`cdp-ctx-${this.#ctxSeq}`, name, space, {
      cdpClient: this.#cdpClient,
      egoRuntime: this.#egoRuntime,
      proxyBindingId: opts?.proxyBindingId,
    });
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail?: string;
    estimatedMemoryMb?: number;
  }> {
    const hasEgo =
      typeof this.#egoRuntime?.listTaskSpaces === "function" ||
      this.#cdpClient !== undefined;
    return {
      ok: hasEgo,
      detail: hasEgo
        ? "Chrome CDP runtime ready"
        : "globalThis.ego runtime not attached",
      estimatedMemoryMb: 180,
    };
  }
}
