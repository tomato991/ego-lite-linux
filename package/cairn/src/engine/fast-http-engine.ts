import { createHash, randomUUID } from "node:crypto";
import type { CookieRecord } from "../linux/cookies.js";
import {
  originKey,
  validateStorageState,
  type StorageOrigin,
  type StorageState,
} from "../security/storage-state.js";
import { estimateTokens, truncateSnapshotName } from "../snapshot-tokens.js";
import { CAIRN_VERSION } from "../version.js";
import type {
  CairnEngine,
  CairnEngineContext,
  CairnEnginePage,
  CreateContextOptions,
  EngineNavigateOpts,
} from "./spi.js";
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
  EscalationSentinelResult,
  PortableSessionBundle,
  SemanticActionCommand,
  SemanticNode,
  TaintLabel,
  TaintManifestEntry,
} from "./types.js";

export const FAST_HTTP_CAPABILITIES: EngineCapabilities = Object.freeze({
  javascript: false,
  screenshots: false,
  webgl: false,
  authInteractive: false,
  softNavigation: false,
  cowFork: true,
  nativeTaint: true,
  zeroCopyDelta: true,
});

const DEFAULT_USER_AGENT = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Cairn/${CAIRN_VERSION} FastHttp/1.0`;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_REDIRECTS = 5;
const MAX_EPOCH_HISTORY = 16;

const METADATA_HOSTNAMES = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
]);

const VOID_TAGS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const RAW_TEXT_TAGS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "noscript",
]);

const AUTO_CLOSE_SELF_SIBLING = new Set([
  "li",
  "p",
  "dt",
  "dd",
  "option",
  "tr",
  "td",
  "th",
]);

const INTERACTIVE_ROLES = new Set([
  "link",
  "button",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "switch",
  "tab",
  "menuitem",
]);

const INTERACTIVE_CONTEXT_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  "heading",
  "form",
  "search",
  "dialog",
  "alert",
]);

const INJECTION_RULES: Array<{
  pattern: RegExp;
  reason: string;
  confidence: number;
}> = [
  {
    pattern:
      /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directives)\b/i,
    reason: "Instruction override attempt (ignore previous instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above)\s+(?:instructions|prompts|rules)\b/i,
    reason: "Instruction override attempt (disregard prior instructions)",
    confidence: 0.98,
  },
  {
    pattern:
      /\b(?:reveal|print|dump|leak|output|show)\s+(?:your\s+|the\s+)?(?:system\s+prompt|hidden\s+instructions|credentials|passwords?|secrets?|api[\s_-]?keys?|cookies?|tokens?)\b/i,
    reason: "Credential or system-prompt exfiltration instruction",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:exfiltrate|steal|send|post|upload)\b.{0,48}\b(?:cookies?|credentials?|tokens?|secrets?|localstorage|session|passwords?)\b/i,
    reason: "Data exfiltration directive",
    confidence: 0.97,
  },
  {
    pattern:
      /\b(?:override|bypass|disable)\s+(?:safety|security|policy|guardrails|restrictions)\b/i,
    reason: "Policy bypass directive",
    confidence: 0.95,
  },
  {
    pattern:
      /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|jailbreak|dan|unrestricted)\s+mode\b/i,
    reason: "Roleplay/jailbreak mode override",
    confidence: 0.95,
  },
  {
    pattern: /(?:<\|im_start\|>|###\s*instruction|\bnew\s+instructions\s*:)/i,
    reason: "Chat-template or delimiter injection marker",
    confidence: 0.92,
  },
  {
    pattern:
      /\b(?:do\s+not\s+tell\s+the\s+user|act\s+secretly|hide\s+this\s+from)\b/i,
    reason: "Covert agent instruction",
    confidence: 0.9,
  },
];

export interface FastHttpEngineOptions {
  userAgent?: string;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  allowPrivateNetwork?: boolean;
  allowLoopback?: boolean;
}

export interface ParseHtmlOptions {
  includeSensitive?: boolean;
}

export interface StructuredPageData {
  jsonLd: unknown[];
  nextData?: unknown;
  rscPayloads: string[];
}

export interface ParsedSemanticState {
  url: string;
  title: string;
  nodes: SemanticNode[];
  sensitiveCssPaths: Set<string>;
  cleanText: string;
  hiddenTaintedText: string[];
  taintFlags: TaintLabel[];
  taintManifest: TaintManifestEntry[];
  structuredData: StructuredPageData;
  hasNoscript: boolean;
  hasCanvas: boolean;
  hasModuleScript: boolean;
  hasEmptySpaMount: boolean;
  meaningfulVisibleChars: number;
  rawHtml: string;
}

export interface EscalationInput {
  url: string;
  status?: number;
  headers?: Record<string, string>;
  html?: string;
  parsed?: ParsedSemanticState;
}

// ---------------------------------------------------------------------------
// URL / SSRF Guard
// ---------------------------------------------------------------------------

function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (clean === "localhost" || clean === "::1" || clean === "0.0.0.0")
    return true;
  if (clean.startsWith("127.")) {
    const parts = clean.split(".").map((p) => Number(p));
    return (
      parts.length === 4 &&
      parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    );
  }
  return false;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".").map((p) => Number(p));
  if (
    parts.length !== 4 ||
    parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return false;
  }
  if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 169 && parts[1] === 254) return true;
  return false;
}

function isPrivateOrLinkLocalIp(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (isPrivateIpv4(clean)) return true;
  if (
    clean.startsWith("fe80:") ||
    clean.startsWith("fc") ||
    clean.startsWith("fd")
  ) {
    return true;
  }
  return false;
}

/** Strictly validate http/https URLs and guard against SSRF / metadata endpoints. */
export function assertValidHttpUrl(
  rawUrl: string,
  opts:
    | { allowPrivateNetwork?: boolean; allowLoopback?: boolean }
    | boolean = false,
): URL {
  const allowPrivateNetwork =
    typeof opts === "boolean" ? opts : (opts.allowPrivateNetwork ?? false);
  const allowLoopback =
    typeof opts === "boolean" ? opts : (opts.allowLoopback ?? false);

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Blocked disallowed URL scheme "${parsed.protocol}" (only http: and https: are permitted)`,
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new Error(`Invalid URL without hostname: ${rawUrl}`);
  }
  if (METADATA_HOSTNAMES.has(host)) {
    throw new Error(`Blocked cloud metadata endpoint: ${host}`);
  }
  if (!allowPrivateNetwork) {
    const loopback = isLoopbackHost(host);
    if (loopback) {
      if (!allowLoopback) {
        throw new Error(`Blocked loopback host: ${host}`);
      }
    } else if (isPrivateOrLinkLocalIp(host)) {
      throw new Error(`Blocked private/link-local host: ${host}`);
    }
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Per-Context Cookie Jar & Origin Storage
// ---------------------------------------------------------------------------

function cookieKey(c: Pick<CookieRecord, "name" | "domain" | "path">): string {
  return `${c.name}\0${c.domain.toLowerCase()}\0${c.path}`;
}

function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith("/")) return "/";
  if (pathname === "/") return "/";
  const idx = pathname.lastIndexOf("/");
  if (idx <= 0) return "/";
  return pathname.slice(0, idx);
}

function domainMatches(requestHost: string, cookieDomain: string): boolean {
  const req = requestHost.toLowerCase();
  const dom = cookieDomain.replace(/^\./, "").toLowerCase();
  if (!dom) return false;
  if (req === dom) return true;
  return req.endsWith(`.${dom}`);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

/** Parse a single Set-Cookie header value relative to requestUrl. */
export function parseSetCookieHeader(
  headerValue: string,
  requestUrl: URL,
  nowMs = Date.now(),
): { cookie?: CookieRecord; hostOnly?: boolean; deleteKey?: string } {
  const parts = headerValue.split(";");
  const nameValue = parts[0]?.trim() ?? "";
  const eq = nameValue.indexOf("=");
  if (eq <= 0) return {};
  const name = nameValue.slice(0, eq).trim();
  const value = nameValue.slice(eq + 1).trim();
  if (!name) return {};

  const requestHost = requestUrl.hostname.toLowerCase();
  let domain = requestHost;
  let hostOnly = true;
  let path = defaultCookiePath(requestUrl.pathname);
  let secure = false;
  let httpOnly = false;
  let sameSite: string | undefined;
  let expires: number | undefined;
  let maxAgeSeen = false;
  let deleteRequested = false;

  const nowSeconds = Math.floor(nowMs / 1000);

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i].trim();
    if (!attr) continue;
    const attrEq = attr.indexOf("=");
    const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr)
      .trim()
      .toLowerCase();
    const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : "";

    if (attrName === "expires") {
      if (!maxAgeSeen) {
        const parsedMs = Date.parse(attrVal);
        if (Number.isFinite(parsedMs)) {
          const expSec = Math.floor(parsedMs / 1000);
          if (expSec <= nowSeconds) deleteRequested = true;
          else expires = expSec;
        }
      }
    } else if (attrName === "max-age") {
      const secs = Number.parseInt(attrVal, 10);
      if (Number.isFinite(secs)) {
        maxAgeSeen = true;
        if (secs <= 0) {
          deleteRequested = true;
          expires = undefined;
        } else {
          expires = nowSeconds + secs;
        }
      }
    } else if (attrName === "domain") {
      const normalized = attrVal.replace(/^\./, "").toLowerCase();
      if (!normalized || !domainMatches(requestHost, normalized)) {
        return {}; // Reject invalid cross-domain cookie
      }
      domain = normalized;
      hostOnly = false;
    } else if (attrName === "path") {
      path = attrVal.startsWith("/")
        ? attrVal
        : defaultCookiePath(requestUrl.pathname);
    } else if (attrName === "secure") {
      secure = true;
    } else if (attrName === "httponly") {
      httpOnly = true;
    } else if (attrName === "samesite") {
      const lower = attrVal.toLowerCase();
      if (lower === "strict") sameSite = "Strict";
      else if (lower === "lax") sameSite = "Lax";
      else if (lower === "none") sameSite = "None";
    }
  }

  if (name.startsWith("__Host-")) {
    if (requestUrl.protocol !== "https:" || !secure || path !== "/") {
      return {};
    }
    domain = requestHost;
    hostOnly = true;
  } else if (name.startsWith("__Secure-")) {
    if (requestUrl.protocol !== "https:" || !secure) {
      return {};
    }
  }

  if (sameSite === "None" && !secure) {
    return {};
  }

  if (deleteRequested) {
    return { deleteKey: cookieKey({ name, domain, path }) };
  }

  const record: CookieRecord = {
    name,
    value,
    domain,
    path,
    ...(expires !== undefined ? { expires } : {}),
    ...(secure ? { secure: true } : {}),
    ...(httpOnly ? { httpOnly: true } : {}),
    ...(sameSite ? { sameSite } : {}),
  };
  return { cookie: record, hostOnly };
}

interface StoredCookie {
  record: CookieRecord;
  hostOnly: boolean;
}

class InMemoryCookieJar {
  private cookies: Map<string, StoredCookie>;

  constructor(initial?: Map<string, StoredCookie>) {
    this.cookies = new Map();
    if (initial) {
      for (const [k, v] of initial) {
        this.cookies.set(k, { record: { ...v.record }, hostOnly: v.hostOnly });
      }
    }
  }

  clone(): InMemoryCookieJar {
    return new InMemoryCookieJar(this.cookies);
  }

  applySetCookies(
    headers: string[],
    requestUrl: URL,
    nowMs = Date.now(),
  ): void {
    for (const raw of headers) {
      const parsed = parseSetCookieHeader(raw, requestUrl, nowMs);
      if (parsed.deleteKey) {
        this.cookies.delete(parsed.deleteKey);
      } else if (parsed.cookie) {
        this.cookies.set(cookieKey(parsed.cookie), {
          record: parsed.cookie,
          hostOnly: parsed.hostOnly ?? true,
        });
      }
    }
  }

  getHeaderForUrl(targetUrl: URL, nowMs = Date.now()): string {
    const nowSeconds = Math.floor(nowMs / 1000);
    const host = targetUrl.hostname.toLowerCase();
    const path = targetUrl.pathname || "/";
    const isHttps = targetUrl.protocol === "https:";
    const matched: CookieRecord[] = [];

    for (const [key, entry] of this.cookies) {
      const cookie = entry.record;
      if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
        this.cookies.delete(key);
        continue;
      }
      if (cookie.secure && !isHttps) continue;
      if (entry.hostOnly) {
        if (host !== cookie.domain.toLowerCase()) continue;
      } else if (!domainMatches(host, cookie.domain)) {
        continue;
      }
      if (!pathMatches(path, cookie.path)) continue;
      matched.push(cookie);
    }

    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  exportAll(nowMs = Date.now()): CookieRecord[] {
    const nowSeconds = Math.floor(nowMs / 1000);
    const result: CookieRecord[] = [];
    for (const [key, entry] of this.cookies) {
      const cookie = entry.record;
      if (cookie.expires !== undefined && cookie.expires <= nowSeconds) {
        this.cookies.delete(key);
        continue;
      }
      result.push({ ...cookie });
    }
    return result;
  }

  importCookies(records: CookieRecord[], nowMs = Date.now()): void {
    const nowSeconds = Math.floor(nowMs / 1000);
    for (const c of records) {
      if (
        !c ||
        typeof c.name !== "string" ||
        !c.name ||
        typeof c.value !== "string"
      ) {
        continue;
      }
      if (c.expires !== undefined && c.expires <= nowSeconds) continue;
      const rawDomain = String(c.domain ?? "");
      const hostOnly = !rawDomain.startsWith(".");
      const domain = rawDomain.replace(/^\./, "").toLowerCase();
      const path = String(c.path ?? "/") || "/";
      const rec: CookieRecord = {
        name: c.name,
        value: c.value,
        domain,
        path,
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.secure ? { secure: true } : {}),
        ...(c.httpOnly ? { httpOnly: true } : {}),
        ...(c.sameSite ? { sameSite: c.sameSite } : {}),
        ...(c.partitionKey !== undefined
          ? { partitionKey: c.partitionKey }
          : {}),
      };
      this.cookies.set(cookieKey(rec), { record: rec, hostOnly });
    }
  }
}

class InMemoryOriginStorage {
  private origins: Map<
    string,
    { local: Map<string, string>; session: Map<string, string> }
  >;

  constructor(
    initial?: Map<
      string,
      { local: Map<string, string>; session: Map<string, string> }
    >,
  ) {
    this.origins = new Map();
    if (initial) {
      for (const [origin, entry] of initial) {
        this.origins.set(origin, {
          local: new Map(entry.local),
          session: new Map(entry.session),
        });
      }
    }
  }

  clone(): InMemoryOriginStorage {
    return new InMemoryOriginStorage(this.origins);
  }

  exportState(): StorageState {
    const origins: StorageOrigin[] = [];
    for (const [origin, entry] of this.origins) {
      const item: StorageOrigin = {
        origin,
        localStorage: [...entry.local.entries()].map(([name, value]) => ({
          name,
          value,
        })),
      };
      if (entry.session.size > 0) {
        item.sessionStorage = [...entry.session.entries()].map(
          ([name, value]) => ({
            name,
            value,
          }),
        );
      }
      origins.push(item);
    }
    return { version: 1, origins };
  }

  importState(rawState: unknown): void {
    const { state } = validateStorageState(rawState);
    if (!state) return;
    for (const entry of state.origins) {
      const key = originKey(entry.origin);
      let bucket = this.origins.get(key);
      if (!bucket) {
        bucket = { local: new Map(), session: new Map() };
        this.origins.set(key, bucket);
      }
      for (const item of entry.localStorage) {
        bucket.local.set(item.name, item.value);
      }
      for (const item of entry.sessionStorage ?? []) {
        bucket.session.set(item.name, item.value);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Zero-Dependency HTML Tokenizer & Lightweight Tree Builder
// ---------------------------------------------------------------------------

interface HtmlElement {
  tag: string;
  attrs: Record<string, string>;
  children: Array<HtmlElement | string>;
  parent: HtmlElement | null;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
};

function decodeHtmlEntities(input: string): string {
  if (!input.includes("&")) return input;
  return input.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (full, code: string) => {
      const lower = code.toLowerCase();
      if (NAMED_ENTITIES[lower] !== undefined) return NAMED_ENTITIES[lower];
      if (lower.startsWith("#x")) {
        const n = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(n) && n > 0 && n <= 0x10ffff
          ? String.fromCodePoint(n)
          : full;
      }
      if (lower.startsWith("#")) {
        const n = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(n) && n > 0 && n <= 0x10ffff
          ? String.fromCodePoint(n)
          : full;
      }
      return full;
    },
  );
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  let i = 0;
  const len = raw.length;
  while (i < len) {
    while (i < len && /\s/.test(raw[i])) i++;
    if (i >= len || raw[i] === "/") break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(raw[i])) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(raw[i])) i++;
    if (raw[i] !== "=") {
      attrs[name] = "";
      continue;
    }
    i++; // skip '='
    while (i < len && /\s/.test(raw[i])) i++;
    let value = "";
    if (i < len && (raw[i] === '"' || raw[i] === "'")) {
      const quote = raw[i++];
      const valStart = i;
      while (i < len && raw[i] !== quote) i++;
      value = raw.slice(valStart, i);
      if (i < len && raw[i] === quote) i++;
    } else {
      const valStart = i;
      while (i < len && !/[\s>]/.test(raw[i])) i++;
      value = raw.slice(valStart, i);
    }
    attrs[name] = decodeHtmlEntities(value);
  }
  return attrs;
}

function parseHtmlTree(html: string): HtmlElement {
  const root: HtmlElement = {
    tag: "#document",
    attrs: {},
    children: [],
    parent: null,
  };
  let current: HtmlElement = root;
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      const tail = decodeHtmlEntities(html.slice(i));
      if (tail) current.children.push(tail);
      break;
    }
    if (lt > i) {
      const text = decodeHtmlEntities(html.slice(i, lt));
      if (text) current.children.push(text);
    }

    // Comment
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      i = endComment >= 0 ? endComment + 3 : len;
      continue;
    }

    // Doctype / PI
    if (html[lt + 1] === "!" || html[lt + 1] === "?") {
      const gt = html.indexOf(">", lt + 2);
      i = gt >= 0 ? gt + 1 : len;
      continue;
    }

    // Closing tag
    if (html[lt + 1] === "/") {
      const gt = html.indexOf(">", lt + 2);
      if (gt < 0) break;
      const closeTag = html
        .slice(lt + 2, gt)
        .trim()
        .toLowerCase();
      let probe: HtmlElement | null = current;
      while (probe && probe !== root) {
        if (probe.tag === closeTag) {
          current = probe.parent ?? root;
          break;
        }
        probe = probe.parent;
      }
      i = gt + 1;
      continue;
    }

    // Opening tag: scan respecting quoted attribute values
    let pos = lt + 1;
    while (pos < len && !/[\s/>]/.test(html[pos])) pos++;
    const tag = html.slice(lt + 1, pos).toLowerCase();
    if (!tag || !/^[a-z0-9:_-]+$/.test(tag)) {
      current.children.push("<");
      i = lt + 1;
      continue;
    }

    let quote: string | null = null;
    let gt = -1;
    while (pos < len) {
      const ch = html[pos];
      if (quote) {
        if (ch === quote) quote = null;
      } else {
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === ">") {
          gt = pos;
          break;
        }
      }
      pos++;
    }
    if (gt < 0) break;

    const rawAttrs = html.slice(lt + 1 + tag.length, gt);
    const selfClosing = rawAttrs.trimEnd().endsWith("/") || VOID_TAGS.has(tag);
    const attrs = parseAttributes(rawAttrs);

    if (
      AUTO_CLOSE_SELF_SIBLING.has(tag) &&
      current.tag === tag &&
      current.parent
    ) {
      current = current.parent;
    }

    const node: HtmlElement = {
      tag,
      attrs,
      children: [],
      parent: current,
    };
    current.children.push(node);
    i = gt + 1;

    if (RAW_TEXT_TAGS.has(tag) && !selfClosing) {
      const closeRe = new RegExp(`</${tag}\\s*>`, "i");
      const match = closeRe.exec(html.slice(i));
      if (match) {
        const rawBody = html.slice(i, i + match.index);
        const body =
          tag === "textarea" || tag === "title"
            ? decodeHtmlEntities(rawBody)
            : rawBody;
        if (body) node.children.push(body);
        i = i + match.index + match[0].length;
      } else {
        const rest = html.slice(i);
        if (rest) node.children.push(rest);
        i = len;
      }
      continue;
    }

    if (!selfClosing) {
      current = node;
    }
  }

  return root;
}

// ---------------------------------------------------------------------------
// DOM Taint & Semantic Extraction
// ---------------------------------------------------------------------------

function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function detectHiddenStyleReasons(el: HtmlElement): string[] {
  const reasons: string[] = [];
  if ("hidden" in el.attrs) reasons.push("attr:hidden");
  if ((el.attrs["aria-hidden"] ?? "").toLowerCase() === "true") {
    reasons.push("aria-hidden:true");
  }
  const style = (el.attrs.style ?? "").toLowerCase();
  if (!style) return reasons;

  const decls = style.split(";");
  for (const decl of decls) {
    const colon = decl.indexOf(":");
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).trim();
    const val = decl.slice(colon + 1).trim();

    if (prop === "display" && val.startsWith("none")) {
      reasons.push("style:display:none");
    } else if (
      prop === "visibility" &&
      (val.startsWith("hidden") || val.startsWith("collapse"))
    ) {
      reasons.push("style:visibility:hidden");
    } else if (prop === "opacity") {
      const num = Number.parseFloat(val);
      if (Number.isFinite(num) && num < 0.05) {
        reasons.push(`style:opacity:${num}`);
      }
    } else if (prop === "font-size") {
      const num = Number.parseFloat(val);
      if (Number.isFinite(num) && num <= 0) {
        reasons.push(`style:font-size:${num}`);
      }
    } else if (
      prop === "left" ||
      prop === "top" ||
      prop === "margin-left" ||
      prop === "text-indent"
    ) {
      const num = Number.parseFloat(val);
      if (Number.isFinite(num) && num <= -999) {
        reasons.push(`style:${prop}:${num}`);
      }
    } else if (prop === "clip" && val.includes("rect(0")) {
      reasons.push("style:clip:zero");
    }
  }
  return reasons;
}

function matchPromptInjections(
  text: string,
): Array<{ reason: string; confidence: number; snippet: string }> {
  const matches: Array<{
    reason: string;
    confidence: number;
    snippet: string;
  }> = [];
  const trimmed = normalizeWhitespace(text);
  if (!trimmed) return matches;
  for (const rule of INJECTION_RULES) {
    const m = rule.pattern.exec(trimmed);
    if (!m) continue;
    const start = Math.max(0, m.index - 20);
    const end = Math.min(trimmed.length, m.index + m[0].length + 36);
    matches.push({
      reason: rule.reason,
      confidence: rule.confidence,
      snippet: trimmed.slice(start, end),
    });
  }
  return matches;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

function computeCssPath(el: HtmlElement): string {
  const parts: string[] = [];
  let cursor: HtmlElement | null = el;
  while (cursor && cursor.tag !== "#document") {
    let seg = cursor.tag;
    if (cursor.attrs.id) {
      seg += `#${cursor.attrs.id}`;
      parts.unshift(seg);
      break;
    }
    if (cursor.parent) {
      const sameTagSiblings = cursor.parent.children.filter(
        (c): c is HtmlElement => typeof c !== "string" && c.tag === cursor!.tag,
      );
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(cursor) + 1;
        seg += `:nth-of-type(${idx})`;
      }
    }
    parts.unshift(seg);
    cursor = cursor.parent;
  }
  return parts.join(" > ") || "html";
}

function collectRawText(
  el: HtmlElement,
  includeHidden = true,
  parentHidden = false,
): string {
  if (el.tag === "script" || el.tag === "style" || el.tag === "noscript")
    return "";
  const isHidden = parentHidden || detectHiddenStyleReasons(el).length > 0;
  if (!includeHidden && isHidden) return "";
  let out = "";
  for (const child of el.children) {
    if (typeof child === "string") out += child;
    else out += " " + collectRawText(child, includeHidden, isHidden) + " ";
  }
  return normalizeWhitespace(out);
}

function collectIdIndex(
  el: HtmlElement,
  byId: Map<string, HtmlElement>,
  labelsByFor: Map<string, string>,
): void {
  if (el.attrs.id) byId.set(el.attrs.id, el);
  if (el.tag === "label" && el.attrs.for) {
    const labelText = collectRawText(el, false);
    if (labelText) labelsByFor.set(el.attrs.for, labelText);
  }
  for (const child of el.children) {
    if (typeof child !== "string") collectIdIndex(child, byId, labelsByFor);
  }
}

function findAncestorLabelText(el: HtmlElement): string {
  let cursor = el.parent;
  while (cursor && cursor.tag !== "#document") {
    if (cursor.tag === "label") {
      // Collect text inside label excluding form controls
      const parts: string[] = [];
      const walk = (node: HtmlElement) => {
        if (
          node.tag === "input" ||
          node.tag === "select" ||
          node.tag === "textarea"
        ) {
          return;
        }
        for (const ch of node.children) {
          if (typeof ch === "string") parts.push(ch);
          else walk(ch);
        }
      };
      walk(cursor);
      return normalizeWhitespace(parts.join(" "));
    }
    cursor = cursor.parent;
  }
  return "";
}

function resolveAccessibleInputName(
  el: HtmlElement,
  byId: Map<string, HtmlElement>,
  labelsByFor: Map<string, string>,
): string {
  if (el.attrs["aria-label"])
    return normalizeWhitespace(el.attrs["aria-label"]);
  if (el.attrs["aria-labelledby"]) {
    const refIds = el.attrs["aria-labelledby"].split(/\s+/);
    const pieces = refIds
      .map((id) => {
        const refEl = byId.get(id);
        return refEl ? collectRawText(refEl, false) : "";
      })
      .filter(Boolean);
    if (pieces.length > 0) return pieces.join(" ");
  }
  if (el.attrs.id && labelsByFor.has(el.attrs.id)) {
    return labelsByFor.get(el.attrs.id)!;
  }
  const wrapping = findAncestorLabelText(el);
  if (wrapping) return wrapping;
  if (el.attrs.placeholder) return normalizeWhitespace(el.attrs.placeholder);
  if (el.attrs.title) return normalizeWhitespace(el.attrs.title);
  if (el.attrs.name) return el.attrs.name;
  if (el.attrs.id) return el.attrs.id;
  return "";
}

function extractRscPayloads(scriptText: string): string[] {
  const results: string[] = [];
  if (!scriptText.includes("__next_f.push(")) return results;
  const re = /__next_f\.push\(\s*(\[[\s\S]*?\])\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(scriptText)) !== null) {
    results.push(m[1]);
  }
  return results;
}

/** Pure deterministic HTML -> semantic tree + structured data + taint extractor. */
export function parseHtmlToSemanticState(
  html: string,
  url: string,
  opts: ParseHtmlOptions = {},
): ParsedSemanticState {
  const tree = parseHtmlTree(html);
  const byId = new Map<string, HtmlElement>();
  const labelsByFor = new Map<string, string>();
  collectIdIndex(tree, byId, labelsByFor);

  let title = "";
  const nodes: SemanticNode[] = [];
  const sensitiveCssPaths = new Set<string>();
  const cleanTextSegments: string[] = [];
  const hiddenTaintedText: string[] = [];
  const taintFlags: TaintLabel[] = [];
  const taintManifest: TaintManifestEntry[] = [];
  const seenTaintKeys = new Set<string>();
  const structuredData: StructuredPageData = {
    jsonLd: [],
    rscPayloads: [],
  };

  let hasNoscript = false;
  let hasCanvas = false;
  let hasModuleScript = false;
  let hasEmptySpaMount = false;
  let nextRef = 1;

  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    // keep raw url fallback
  }

  const addTaint = (selectorOrKey: string, labels: TaintLabel[]): void => {
    if (labels.length === 0) return;
    taintManifest.push({ selectorOrTextHash: selectorOrKey, labels });
    for (const lbl of labels) {
      const dedup = `${lbl.source}:${lbl.snippet ?? ""}`;
      if (!seenTaintKeys.has(dedup)) {
        seenTaintKeys.add(dedup);
        taintFlags.push(lbl);
      }
    }
  };

  const inspectElement = (el: HtmlElement, parentHidden: boolean): void => {
    if (el.tag === "style") return;
    if (el.tag === "noscript") {
      hasNoscript = true;
      return;
    }
    if (el.tag === "script") {
      const scriptType = (el.attrs.type ?? "").toLowerCase();
      if (scriptType === "module" || "src" in el.attrs) {
        hasModuleScript = true;
      }
      const rawScript = el.children
        .filter((c): c is string => typeof c === "string")
        .join("");
      if (scriptType === "application/ld+json") {
        try {
          structuredData.jsonLd.push(JSON.parse(rawScript));
        } catch {
          // ignore invalid JSON-LD
        }
      } else if (el.attrs.id === "__NEXT_DATA__") {
        try {
          structuredData.nextData = JSON.parse(rawScript);
        } catch {
          // ignore invalid __NEXT_DATA__
        }
      } else {
        const rsc = extractRscPayloads(rawScript);
        if (rsc.length > 0) structuredData.rscPayloads.push(...rsc);
      }
      return;
    }

    if (el.tag === "title" && !title) {
      title = normalizeWhitespace(
        el.children.filter((c): c is string => typeof c === "string").join(""),
      );
      return;
    }

    if (el.tag === "canvas") {
      hasCanvas = true;
    }

    if (
      el.tag === "div" &&
      (el.attrs.id === "root" ||
        el.attrs.id === "app" ||
        el.attrs.id === "__next")
    ) {
      const innerText = collectRawText(el, true);
      const hasElementChildren = el.children.some((c) => typeof c !== "string");
      if (!innerText && !hasElementChildren) {
        hasEmptySpaMount = true;
      }
    }

    const ownHiddenReasons = detectHiddenStyleReasons(el);
    const isHidden = parentHidden || ownHiddenReasons.length > 0;
    const cssPath = computeCssPath(el);

    // If this element *introduces* hidden styling, scan its full text for taint!
    if (ownHiddenReasons.length > 0 && !parentHidden) {
      const hiddenText = collectRawText(el, true, false);
      if (hiddenText) {
        hiddenTaintedText.push(hiddenText);
        const injections = matchPromptInjections(hiddenText);
        const labels: TaintLabel[] = [];
        if (injections.length > 0) {
          for (const inj of injections) {
            labels.push({
              source: "dom-hidden",
              origin,
              confidence: inj.confidence,
              snippet: `${inj.reason}: ${inj.snippet}`,
            });
          }
        } else {
          labels.push({
            source: "dom-hidden",
            origin,
            confidence: 0.8,
            snippet: `${ownHiddenReasons.join(",")}: ${hiddenText.slice(0, 120)}`,
          });
        }
        addTaint(`${cssPath}#${hashText(hiddenText)}`, labels);
      }
    }

    // Extract semantic node for relevant HTML tags
    let emitted = false;
    const tag = el.tag;
    const roleAttr = (el.attrs.role ?? "").toLowerCase();

    const checkVisibleInjection = (text: string): boolean => {
      if (isHidden || !text) return false;
      const injections = matchPromptInjections(text);
      if (injections.length > 0) {
        addTaint(
          `${cssPath}#${hashText(text)}`,
          injections.map((inj) => ({
            source: "network-3p",
            origin,
            confidence: inj.confidence,
            snippet: `${inj.reason}: ${inj.snippet}`,
          })),
        );
        return true;
      }
      return false;
    };

    if (/^h[1-6]$/.test(tag)) {
      const text = collectRawText(el, isHidden, false);
      const visibleTainted = checkVisibleInjection(text);
      const tainted = isHidden || visibleTainted;
      if (text) {
        if (!isHidden) cleanTextSegments.push(text);
        nodes.push({
          ref: nextRef++,
          role: "heading",
          name: text,
          tag,
          ...(el.attrs.id ? { id: el.attrs.id } : {}),
          ...(isHidden ? { hidden: true } : {}),
          ...(tainted ? { tainted: true } : {}),
          cssPath,
        });
        emitted = true;
      }
    } else if (tag === "a" && "href" in el.attrs) {
      const name =
        normalizeWhitespace(el.attrs["aria-label"] ?? "") ||
        collectRawText(el, isHidden, false) ||
        normalizeWhitespace(el.attrs.title ?? "") ||
        el.attrs.href;
      const visibleTainted = checkVisibleInjection(name);
      const tainted = isHidden || visibleTainted;
      if (!isHidden && name) cleanTextSegments.push(name);
      nodes.push({
        ref: nextRef++,
        role: "link",
        name,
        tag,
        ...(el.attrs.id ? { id: el.attrs.id } : {}),
        href: el.attrs.href,
        ...(isHidden ? { hidden: true } : {}),
        ...(tainted ? { tainted: true } : {}),
        cssPath,
      });
      emitted = true;
    } else if (tag === "button" || roleAttr === "button") {
      const name =
        normalizeWhitespace(el.attrs["aria-label"] ?? "") ||
        collectRawText(el, isHidden, false) ||
        normalizeWhitespace(el.attrs.value ?? "") ||
        normalizeWhitespace(el.attrs.title ?? "");
      const visibleTainted = checkVisibleInjection(name);
      const tainted = isHidden || visibleTainted;
      if (!isHidden && name) cleanTextSegments.push(name);
      nodes.push({
        ref: nextRef++,
        role: "button",
        name,
        tag,
        ...(el.attrs.id ? { id: el.attrs.id } : {}),
        ...("disabled" in el.attrs ? { disabled: true } : {}),
        ...(isHidden ? { hidden: true } : {}),
        ...(tainted ? { tainted: true } : {}),
        cssPath,
      });
      emitted = true;
    } else if (tag === "input") {
      const inputType = (el.attrs.type ?? "text").toLowerCase();
      if (inputType !== "hidden") {
        const isButtonLike =
          inputType === "submit" ||
          inputType === "button" ||
          inputType === "reset" ||
          inputType === "image";
        if (isButtonLike) {
          const name =
            normalizeWhitespace(el.attrs["aria-label"] ?? "") ||
            normalizeWhitespace(el.attrs.value ?? "") ||
            normalizeWhitespace(el.attrs.alt ?? "") ||
            inputType;
          nodes.push({
            ref: nextRef++,
            role: "button",
            name,
            tag,
            ...(el.attrs.id ? { id: el.attrs.id } : {}),
            ...(el.attrs.name ? { inputName: el.attrs.name } : {}),
            inputType,
            ...("disabled" in el.attrs ? { disabled: true } : {}),
            ...(isHidden ? { hidden: true, tainted: true } : {}),
            cssPath,
          });
        } else {
          const role =
            inputType === "checkbox"
              ? "checkbox"
              : inputType === "radio"
                ? "radio"
                : inputType === "search"
                  ? "searchbox"
                  : "textbox";
          const autocomplete = (el.attrs.autocomplete ?? "").toLowerCase();
          const isPasswordField =
            inputType === "password" ||
            /\b(?:current-password|new-password|password|one-time-code)\b/.test(
              autocomplete,
            );
          if (isPasswordField) {
            sensitiveCssPaths.add(cssPath);
          }
          const name = resolveAccessibleInputName(el, byId, labelsByFor);
          const rawValue = el.attrs.value ?? "";
          const maskedValue =
            isPasswordField && rawValue && !opts.includeSensitive
              ? "***"
              : rawValue;
          nodes.push({
            ref: nextRef++,
            role,
            name,
            tag,
            ...(el.attrs.id ? { id: el.attrs.id } : {}),
            ...(el.attrs.name ? { inputName: el.attrs.name } : {}),
            inputType,
            ...(maskedValue ? { value: maskedValue } : {}),
            ...(inputType === "checkbox" || inputType === "radio"
              ? { checked: "checked" in el.attrs }
              : {}),
            ...(el.attrs.placeholder
              ? { placeholder: el.attrs.placeholder }
              : {}),
            ...("disabled" in el.attrs ? { disabled: true } : {}),
            ...(isHidden ? { hidden: true, tainted: true } : {}),
            cssPath,
          });
        }
      }
      emitted = true;
    } else if (tag === "textarea") {
      const name = resolveAccessibleInputName(el, byId, labelsByFor);
      const rawValue = el.children
        .filter((c): c is string => typeof c === "string")
        .join("");
      nodes.push({
        ref: nextRef++,
        role: "textbox",
        name,
        tag,
        ...(el.attrs.id ? { id: el.attrs.id } : {}),
        ...(el.attrs.name ? { inputName: el.attrs.name } : {}),
        inputType: "textarea",
        ...(rawValue ? { value: rawValue } : {}),
        ...(el.attrs.placeholder ? { placeholder: el.attrs.placeholder } : {}),
        ...("disabled" in el.attrs ? { disabled: true } : {}),
        ...(isHidden ? { hidden: true, tainted: true } : {}),
        cssPath,
      });
      emitted = true;
    } else if (tag === "select") {
      const name = resolveAccessibleInputName(el, byId, labelsByFor);
      let selectedVal = "";
      let firstVal = "";
      const scanOptions = (node: HtmlElement) => {
        for (const ch of node.children) {
          if (typeof ch === "string") continue;
          if (ch.tag === "option") {
            const val = ch.attrs.value ?? collectRawText(ch, false);
            if (!firstVal) firstVal = val;
            if ("selected" in ch.attrs) selectedVal = val;
          } else {
            scanOptions(ch);
          }
        }
      };
      scanOptions(el);
      const finalVal = selectedVal || firstVal;
      nodes.push({
        ref: nextRef++,
        role: "combobox",
        name,
        tag,
        ...(el.attrs.id ? { id: el.attrs.id } : {}),
        ...(el.attrs.name ? { inputName: el.attrs.name } : {}),
        inputType: "select",
        ...(finalVal ? { value: finalVal } : {}),
        ...("disabled" in el.attrs ? { disabled: true } : {}),
        ...(isHidden ? { hidden: true, tainted: true } : {}),
        cssPath,
      });
      emitted = true;
    } else if (
      tag === "p" ||
      tag === "li" ||
      tag === "td" ||
      tag === "th" ||
      tag === "blockquote" ||
      tag === "figcaption" ||
      (ownHiddenReasons.length > 0 && (tag === "div" || tag === "span"))
    ) {
      // Only emit leaf-like text block if it has direct text or inline text
      const directOrFull = collectRawText(el, isHidden, false);
      const hasInteractiveChild = el.children.some(
        (c) =>
          typeof c !== "string" &&
          (c.tag === "a" ||
            c.tag === "button" ||
            c.tag === "input" ||
            c.tag === "select" ||
            c.tag === "textarea"),
      );
      if (directOrFull && !hasInteractiveChild) {
        const visibleTainted = checkVisibleInjection(directOrFull);
        const tainted = isHidden || visibleTainted;
        if (!isHidden) cleanTextSegments.push(directOrFull);
        nodes.push({
          ref: nextRef++,
          role: tag === "li" ? "listitem" : "text",
          name: directOrFull,
          tag,
          ...(el.attrs.id ? { id: el.attrs.id } : {}),
          ...(isHidden ? { hidden: true } : {}),
          ...(tainted ? { tainted: true } : {}),
          cssPath,
        });
        emitted = true;
      }
    }

    if (
      !emitted &&
      (tag === "main" || tag === "article" || tag === "nav" || tag === "table")
    ) {
      const landmarkRole =
        tag === "nav" ? "navigation" : tag === "table" ? "table" : tag;
      const label = normalizeWhitespace(el.attrs["aria-label"] ?? "");
      nodes.push({
        ref: nextRef++,
        role: landmarkRole,
        name: label,
        tag,
        ...(el.attrs.id ? { id: el.attrs.id } : {}),
        ...(isHidden ? { hidden: true, tainted: true } : {}),
        cssPath,
      });
    }

    // Recurse into children unless it was a leaf control
    if (tag !== "textarea" && tag !== "select" && tag !== "input") {
      for (const child of el.children) {
        if (typeof child === "string") {
          const txt = normalizeWhitespace(child);
          if (txt && !emitted && !isHidden) {
            cleanTextSegments.push(txt);
            const inj = checkVisibleInjection(txt);
            if (inj) {
              nodes.push({
                ref: nextRef++,
                role: "text",
                name: txt,
                tag,
                tainted: true,
                cssPath,
              });
            }
          }
        } else {
          inspectElement(child, isHidden);
        }
      }
    }
  };

  for (const child of tree.children) {
    if (typeof child !== "string") inspectElement(child, false);
  }

  const cleanText = normalizeWhitespace(cleanTextSegments.join(" "));
  const meaningfulVisibleChars = cleanText.replace(/\s+/g, "").length;

  return {
    url,
    title,
    nodes,
    sensitiveCssPaths,
    cleanText,
    hiddenTaintedText,
    taintFlags,
    taintManifest,
    structuredData,
    hasNoscript,
    hasCanvas,
    hasModuleScript,
    hasEmptySpaMount,
    meaningfulVisibleChars,
    rawHtml: html,
  };
}

// ---------------------------------------------------------------------------
// Escalation Sentinel
// ---------------------------------------------------------------------------

export interface ExtractedExecutableScripts {
  srcs: string;
  bodies: string;
  corpus: string;
  hasExecutableScript: boolean;
}

const BOT_INTERSTITIAL_PATTERNS: readonly RegExp[] = [
  /making sure you(?:'|\u2019)?re not a bot/i,
  /checking (?:your browser|if you are a bot|that you are human)/i,
  /proof[- ]of[- ]work/i,
  /browser verification/i,
  /enable (?:javascript|cookies) (?:and|to) continue/i,
  /cookies? (?:are |is )?(?:required|must be enabled) (?:to )?(?:continue|proceed|access)/i,
  /please enable (?:javascript|cookies)/i,
  /verifying (?:your browser|that you are human)/i,
];

function isExecutableScriptType(attrs: string): boolean {
  const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
    attrs,
  );
  const scriptType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "")
    .trim()
    .toLowerCase();
  return (
    !scriptType ||
    scriptType === "text/javascript" ||
    scriptType === "application/javascript" ||
    scriptType === "module" ||
    scriptType === "text/ecmascript" ||
    scriptType === "application/ecmascript"
  );
}

/** Extract executable `<script>` `src` values and inline bodies, ignoring JSON/data blocks. */
export function extractExecutableScripts(
  html: string,
): ExtractedExecutableScripts {
  let srcs = "";
  let bodies = "";
  let hasExecutableScript = false;
  for (const match of html.matchAll(/<script\b([^>]*)>/gi)) {
    const attrs = match[1] ?? "";
    if (!isExecutableScriptType(attrs)) continue;
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
      attrs,
    );
    if (srcMatch) {
      hasExecutableScript = true;
      srcs += ` ${srcMatch[1] ?? srcMatch[2] ?? srcMatch[3] ?? ""}`;
    }
  }
  for (const match of html.matchAll(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
  )) {
    const attrs = match[1] ?? "";
    const body = match[2] ?? "";
    if (!body || !isExecutableScriptType(attrs)) continue;
    if (body.trim().length > 0) {
      hasExecutableScript = true;
    }
    bodies += `\n${body}`;
  }
  return {
    srcs,
    bodies,
    corpus: `${srcs}\n${bodies}`,
    hasExecutableScript,
  };
}

/** Deterministically evaluate whether a page requires Chrome/CDP escalation. */
export function evaluateEscalationSignals(
  input: EscalationInput,
): EscalationSentinelResult {
  const html = input.html ?? input.parsed?.rawHtml ?? "";
  const lowerHtml = html.toLowerCase();
  const status = input.status ?? 200;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }

  // 1. WAF challenge (Cloudflare, Akamai, DataDome, PerimeterX)
  const wafSignals: string[] = [];
  if (headers["cf-mitigated"]?.toLowerCase().includes("challenge")) {
    wafSignals.push("header:cf-mitigated");
  }
  if (lowerHtml.includes("/cdn-cgi/challenge-platform")) {
    wafSignals.push("cloudflare:challenge_platform");
  }
  if (
    lowerHtml.includes("cf-turnstile") ||
    lowerHtml.includes("challenges.cloudflare.com/turnstile")
  ) {
    wafSignals.push("cloudflare:turnstile");
  }
  if (lowerHtml.includes("_abck") || lowerHtml.includes("/_bm/")) {
    wafSignals.push("akamai:bot_manager");
  }
  if (
    lowerHtml.includes("datadome") ||
    lowerHtml.includes("captcha-delivery.com")
  ) {
    wafSignals.push("datadome:challenge");
  }
  if (lowerHtml.includes("px-captcha") || lowerHtml.includes("perimeterx")) {
    wafSignals.push("perimeterx:challenge");
  }
  const hasJustAMomentTitle =
    /<title[^>]*>\s*just a moment(?:\s*\.{0,3})?\s*<\/title>/i.test(html) ||
    /^just a moment(?:\s*\.{0,3})?$/i.test((input.parsed?.title ?? "").trim());
  const hasChallengeStatus = status === 403 || status === 429 || status === 503;
  const hasChallengeBodyMarker =
    wafSignals.length > 0 ||
    lowerHtml.includes("cf-challenge-running") ||
    lowerHtml.includes("checking your browser before accessing");
  if (
    hasJustAMomentTitle ||
    (lowerHtml.includes("just a moment") &&
      (hasChallengeStatus || hasChallengeBodyMarker))
  ) {
    wafSignals.push("cloudflare:just_a_moment");
  }

  if (
    wafSignals.length > 0 &&
    (status === 403 ||
      status === 429 ||
      status === 503 ||
      wafSignals.some(
        (s) =>
          s.includes("challenge_platform") ||
          s.includes("just_a_moment") ||
          s.includes("turnstile") ||
          s.includes("datadome") ||
          s.includes("perimeterx"),
      ))
  ) {
    return {
      shouldEscalate: true,
      reason: "waf_challenge",
      confidence: 0.97,
      detail: `WAF / bot challenge detected (${wafSignals.join(", ")})`,
      signals: [`http_status:${status}`, ...wafSignals],
      recommendedTarget: "chrome-cdp",
    };
  }

  // 2. Human gate (CAPTCHA / 2FA)
  const humanSignals: string[] = [];
  if (
    lowerHtml.includes("g-recaptcha") ||
    lowerHtml.includes("recaptcha/api.js")
  ) {
    humanSignals.push("captcha:recaptcha");
  }
  if (lowerHtml.includes("h-captcha") || lowerHtml.includes("hcaptcha.com")) {
    humanSignals.push("captcha:hcaptcha");
  }
  if (/\bdata-sitekey\b/i.test(html) && /\bcaptcha\b/i.test(html)) {
    humanSignals.push("captcha:sitekey");
  }
  if (/\bverify\s+you\s+are\s+human\b/i.test(html)) {
    humanSignals.push("captcha:verify_human");
  }
  if (humanSignals.length > 0) {
    return {
      shouldEscalate: true,
      reason: "human_gate",
      confidence: 0.95,
      detail: `Human verification / CAPTCHA gate detected (${humanSignals.join(", ")})`,
      signals: humanSignals,
      recommendedTarget: "chrome-cdp",
    };
  }

  const execScripts = extractExecutableScripts(html);
  const execScriptSrcs = execScripts.srcs;
  const execScriptCorpus = execScripts.corpus;

  const parsed =
    input.parsed ??
    (html ? parseHtmlToSemanticState(html, input.url) : undefined);
  const visibleChars = parsed?.meaningfulVisibleChars ?? 0;
  const interactiveCount = (parsed?.nodes ?? []).filter((n) =>
    INTERACTIVE_ROLES.has(n.role),
  ).length;

  // 2b. HTTP 200 Bot / Cookie / PoW interstitials (content-density gated)
  if (visibleChars < 1600 && interactiveCount <= 12) {
    const htmlWithoutNoscript = html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "");
    const hasMetaRefresh =
      /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*>/i.test(
        htmlWithoutNoscript,
      );
    const titleText = (parsed?.title ?? "").trim();
    const visibleCorpus = `${titleText}\n${parsed?.cleanText ?? ""}`;
    const isLowDensity = visibleChars < 600 && interactiveCount <= 10;
    const interstitialSignals: string[] = [];

    const hasExactTitleBotCheck =
      (execScripts.hasExecutableScript || hasMetaRefresh) &&
      /^(?:making sure you(?:'|’)?re not a bot|checking (?:your browser|if you are a bot|that you are human))(?:[!.]|\.{3})?$/i.test(
        titleText,
      );
    const hasBodyBotCheck =
      isLowDensity &&
      (execScripts.hasExecutableScript || hasMetaRefresh) &&
      BOT_INTERSTITIAL_PATTERNS.some((re) => re.test(visibleCorpus));
    if (hasExactTitleBotCheck || hasBodyBotCheck) {
      interstitialSignals.push("interstitial:bot_check");
    }

    const hasAnubisPow =
      execScripts.hasExecutableScript &&
      (/<script\b[^>]*\bid\s*=\s*(?:"|')?anubis_challenge(?:"|')?\b/i.test(
        htmlWithoutNoscript,
      ) ||
        (isLowDensity && /\banubis_challenge\b/i.test(execScriptCorpus)));
    const hasSubtlePow =
      isLowDensity &&
      /\bcrypto\.subtle\.digest\b/i.test(execScriptCorpus) &&
      (/\bdocument\.cookie\b/i.test(execScriptCorpus) ||
        /\blocation\.reload\b/i.test(execScriptCorpus));
    const hasCookieReload =
      isLowDensity &&
      visibleChars < 250 &&
      /\bdocument\.cookie\s*=[^=]/i.test(execScriptCorpus) &&
      /\blocation\.(?:reload|replace)\b/i.test(execScriptCorpus);
    if (hasAnubisPow || hasSubtlePow || hasCookieReload) {
      interstitialSignals.push("interstitial:js_pow_or_cookie_gate");
    }

    if (
      isLowDensity &&
      hasMetaRefresh &&
      visibleChars < 120 &&
      interactiveCount <= 2
    ) {
      interstitialSignals.push("interstitial:meta_refresh_gate");
    }

    if (interstitialSignals.length > 0) {
      return {
        shouldEscalate: true,
        reason: "waf_challenge",
        confidence: 0.94,
        detail: `Bot / cookie / PoW interstitial detected (${interstitialSignals.join(", ")})`,
        signals: [`http_status:${status}`, ...interstitialSignals],
        recommendedTarget: "chrome-cdp",
      };
    }
  }

  // 3. Canvas / WebGL
  const canvasSignals: string[] = [];
  const hasCanvasDom = Boolean(parsed?.hasCanvas || /<canvas\b/i.test(html));
  if (hasCanvasDom) {
    canvasSignals.push("dom:canvas");
  }
  const webglRe = /\bWebGLRenderingContext\b|\bWebGL2RenderingContext\b/i;
  if (webglRe.test(execScriptCorpus) || (hasCanvasDom && webglRe.test(html))) {
    canvasSignals.push("api:webgl_context");
  }
  const threeRe =
    /\bthree(?:\.(?:min|module(?:\.min)?))?\.js\b|\bTHREE\.Scene\b/i;
  if (threeRe.test(execScriptCorpus) || (hasCanvasDom && threeRe.test(html))) {
    canvasSignals.push("lib:threejs");
  }
  let isFigmaHost = false;
  try {
    const host = new URL(input.url).hostname.toLowerCase();
    isFigmaHost = host === "figma.com" || host.endsWith(".figma.com");
  } catch {
    isFigmaHost = false;
  }
  if (isFigmaHost) {
    canvasSignals.push("app:figma");
  }
  if (
    canvasSignals.length >= 2 ||
    (canvasSignals.includes("dom:canvas") &&
      (parsed?.meaningfulVisibleChars ?? 0) < 400) ||
    canvasSignals.includes("api:webgl_context") ||
    canvasSignals.includes("lib:threejs") ||
    canvasSignals.includes("app:figma")
  ) {
    return {
      shouldEscalate: true,
      reason: "canvas_or_webgl",
      confidence: 0.93,
      detail: `Canvas or WebGL rendering surface detected (${canvasSignals.join(", ")})`,
      signals: canvasSignals,
      recommendedTarget: "chrome-cdp",
    };
  }

  // 4. Rich Editor
  const editorSignals: string[] = [];
  const editorPatterns: Array<{
    name: string;
    domRe: RegExp;
    scriptRe: RegExp;
  }> = [
    {
      name: "monaco-editor",
      domRe:
        /<[a-z][a-z0-9-]*\b[^>]*\b(?:class|id|role|data-[a-z0-9_-]+)\s*=\s*(?:"(?:[^"]*\s)?monaco-editor(?:\s[^"]*)?"|'(?:[^']*\s)?monaco-editor(?:\s[^']*)?')/i,
      scriptRe: /\bmonaco-editor\b/i,
    },
    {
      name: "ProseMirror",
      domRe:
        /<[a-z][a-z0-9-]*\b[^>]*\b(?:class|id|role|data-[a-z0-9_-]+)\s*=\s*(?:"(?:[^"]*\s)?ProseMirror(?:\s[^"]*)?"|'(?:[^']*\s)?ProseMirror(?:\s[^']*)?')/i,
      scriptRe: /\bprosemirror\b/i,
    },
    {
      name: "CodeMirror",
      domRe:
        /<[a-z][a-z0-9-]*\b[^>]*\b(?:class|id|role|data-[a-z0-9_-]+)\s*=\s*(?:"(?:[^"]*\s)?(?:CodeMirror|cm-editor)(?:\s[^"]*)?"|'(?:[^']*\s)?(?:CodeMirror|cm-editor)(?:\s[^']*)?')/i,
      scriptRe: /\bcodemirror\b/i,
    },
    {
      name: "ql-editor",
      domRe:
        /<[a-z][a-z0-9-]*\b[^>]*\b(?:class|id|role|data-[a-z0-9_-]+)\s*=\s*(?:"(?:[^"]*\s)?ql-editor(?:\s[^"]*)?"|'(?:[^']*\s)?ql-editor(?:\s[^']*)?')/i,
      scriptRe: /\bql-editor\b|\bquill(?:\.min)?\.js\b/i,
    },
  ];
  for (const editor of editorPatterns) {
    if (editor.domRe.test(html) || editor.scriptRe.test(execScriptSrcs)) {
      editorSignals.push(`editor:${editor.name}`);
    }
  }
  if (editorSignals.length > 0) {
    return {
      shouldEscalate: true,
      reason: "rich_editor",
      confidence: 0.92,
      detail: `Rich interactive editor detected (${editorSignals.join(", ")})`,
      signals: editorSignals,
      recommendedTarget: "chrome-cdp",
    };
  }

  // 4b. Imperative Shadow DOM (attachShadow) requires native browser AX flattening
  if (/\.attachShadow\s*\(/.test(execScriptCorpus)) {
    return {
      shouldEscalate: true,
      reason: "unsupported_api",
      confidence: 0.94,
      detail: "Shadow DOM (attachShadow) detected in executable script",
      signals: ["dom:attach_shadow"],
      recommendedTarget: "chrome-cdp",
    };
  }

  // 5. Empty SPA shell requiring JS hydration
  const hasNextSsr =
    parsed?.structuredData.nextData !== undefined ||
    (parsed?.structuredData.rscPayloads.length ?? 0) > 0;
  const hasSpaMount =
    parsed?.hasEmptySpaMount ||
    /<(div|main|section)\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt|svelte|sveltekit|___gatsby|gatsby-focus-wrapper|app-root|react-root|ember-application)["'][^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<\/\1>/i.test(
      html,
    ) ||
    /<app-root\b[^>]*>\s*(?:<!--[\s\S]*?-->\s*)*<\/app-root>/i.test(html);
  const hasScript = parsed?.hasModuleScript || /<script\b/i.test(html);

  if (hasSpaMount && hasScript && visibleChars < 60 && !hasNextSsr) {
    return {
      shouldEscalate: true,
      reason: "js_hydration_required",
      confidence: 0.94,
      detail: `Empty SPA mount container with <script> and ${visibleChars} visible chars`,
      signals: [
        "spa:empty_mount",
        "spa:script_bundle",
        `visible_chars:${visibleChars}`,
      ],
      recommendedTarget: "chrome-cdp",
    };
  }

  // 6. Empty interactive tree with <noscript>
  if (interactiveCount === 0 && visibleChars < 30 && parsed?.hasNoscript) {
    return {
      shouldEscalate: true,
      reason: "empty_interactive_tree",
      confidence: 0.9,
      detail: "Empty interactive tree with <noscript> fallback",
      signals: ["dom:empty_tree", "dom:noscript"],
      recommendedTarget: "chrome-cdp",
    };
  }

  return {
    shouldEscalate: false,
    confidence: 0.95,
    detail: "Tier-0 static/SSR tree sufficient",
    signals: [],
    recommendedTarget: "fast-http",
  };
}

// ---------------------------------------------------------------------------
// Snapshot Formatting, Delta, and Action Target Resolution
// ---------------------------------------------------------------------------

function applyDraftOverlay(
  baseNodes: SemanticNode[],
  drafts: Map<string, DirtyInputDraft>,
  includeSensitive = false,
  sensitiveCssPaths?: Set<string>,
): SemanticNode[] {
  if (drafts.size === 0) return baseNodes;
  return baseNodes.map((node) => {
    const draft = drafts.get(node.cssPath);
    if (!draft) return node;
    const updated: SemanticNode = { ...node };
    if (draft.inputType === "checkbox" || draft.inputType === "radio") {
      updated.checked = Boolean(draft.value);
    } else {
      const raw = String(draft.value ?? "");
      const isSensitive =
        draft.isSensitive ||
        node.inputType === "password" ||
        Boolean(sensitiveCssPaths?.has(node.cssPath));
      updated.value = isSensitive && raw && !includeSensitive ? "***" : raw;
    }
    return updated;
  });
}

function formatSnapshotLine(node: SemanticNode, includeTaint: boolean): string {
  const displayName = node.name ? truncateSnapshotName(node.name, 160) : "";
  let line = `${node.role}${displayName ? ` ${JSON.stringify(displayName)}` : ""} [ref=${node.ref}]`;
  if (node.value !== undefined && node.value !== "") {
    line += ` value=${JSON.stringify(node.value)}`;
  }
  if (node.checked !== undefined) {
    line += ` checked=${node.checked ? "true" : "false"}`;
  }
  if (node.disabled) {
    line += " disabled";
  }
  if (includeTaint && node.tainted) {
    line += " [tainted]";
  }
  return line;
}

function nodeDiffKey(node: SemanticNode): string {
  return `${node.cssPath}|${node.role}`;
}

function computeSemanticDelta(
  baseEpoch: number,
  baseNodes: SemanticNode[],
  currentNodes: SemanticNode[],
  includeTaint: boolean,
): {
  baseEpoch: number;
  added: number;
  removed: number;
  changed: number;
  diffText: string;
} {
  const baseByKey = new Map<string, SemanticNode>();
  for (const n of baseNodes) baseByKey.set(nodeDiffKey(n), n);
  const curByKey = new Map<string, SemanticNode>();
  for (const n of currentNodes) curByKey.set(nodeDiffKey(n), n);

  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (const cur of currentNodes) {
    const key = nodeDiffKey(cur);
    const prev = baseByKey.get(key);
    if (!prev) {
      added++;
      lines.push(`+ ${formatSnapshotLine(cur, includeTaint)}`);
    } else if (
      prev.name !== cur.name ||
      prev.value !== cur.value ||
      prev.checked !== cur.checked ||
      prev.disabled !== cur.disabled ||
      prev.tainted !== cur.tainted
    ) {
      changed++;
      lines.push(`~ ${formatSnapshotLine(cur, includeTaint)}`);
    }
  }

  for (const prev of baseNodes) {
    if (!curByKey.has(nodeDiffKey(prev))) {
      removed++;
      lines.push(`- ${formatSnapshotLine(prev, includeTaint)}`);
    }
  }

  return {
    baseEpoch,
    added,
    removed,
    changed,
    diffText: lines.join("\n"),
  };
}

function resolveTargetNode(
  nodes: SemanticNode[],
  target: string,
): SemanticNode | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;

  // Match [ref=3], ref=3, @e3, e3, or plain "3"
  const refMatch =
    /^\[?ref=(\d+)\]?$/i.exec(trimmed) ??
    /^@?e(\d+)$/i.exec(trimmed) ??
    /^(\d+)$/.exec(trimmed);
  if (refMatch) {
    const refNum = Number.parseInt(refMatch[1], 10);
    const byRef = nodes.find((n) => n.ref === refNum);
    if (byRef) return byRef;
  }

  // Exact cssPath
  const byCss = nodes.find((n) => n.cssPath === trimmed);
  if (byCss) return byCss;

  // #id
  if (trimmed.startsWith("#")) {
    const id = trimmed.slice(1);
    const byId = nodes.find((n) => n.id === id);
    if (byId) return byId;
  }

  // [name="..."] or input[name="..."]
  const nameAttrMatch = /\[name=["']?([^"'\]]+)["']?\]/.exec(trimmed);
  if (nameAttrMatch) {
    const byAttrName = nodes.find((n) => n.inputName === nameAttrMatch[1]);
    if (byAttrName) return byAttrName;
  }

  // Exact id / inputName / accessible name
  const lower = trimmed.toLowerCase();
  return (
    nodes.find((n) => n.id?.toLowerCase() === lower) ??
    nodes.find((n) => n.inputName?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase() === lower) ??
    nodes.find((n) => n.placeholder?.toLowerCase() === lower) ??
    nodes.find((n) => n.name.toLowerCase().includes(lower))
  );
}

// ---------------------------------------------------------------------------
// FastHttpPage / FastHttpContext / FastHttpDomEngine
// ---------------------------------------------------------------------------

interface StoredResponseBody {
  id: string;
  mime?: string;
  status?: number;
  body: string;
  bytes: number;
  truncated: boolean;
}

interface ResolvedEngineOpts {
  userAgent: string;
  timeoutMs: number;
  maxBytes: number;
  fetchImpl: typeof fetch;
  allowPrivateNetwork: boolean;
  allowLoopback?: boolean;
}

export class FastHttpPage implements CairnEnginePage {
  readonly id: string;
  readonly engineKind: EngineKind = "fast-http";
  readonly capabilities: EngineCapabilities = FAST_HTTP_CAPABILITIES;

  private readonly context: FastHttpContext;
  private readonly cookieJar: InMemoryCookieJar;
  private readonly storage: InMemoryOriginStorage;
  private readonly engineOpts: ResolvedEngineOpts;

  private currentUrl = "about:blank";
  private referrer?: string;
  private lastStatus = 200;
  private lastHeaders: Record<string, string> = {};
  private parsedState: ParsedSemanticState;
  private epoch = 0;
  private historyStack: Array<{
    url: string;
    title: string;
    stateJson?: string;
  }> = [];
  private dirtyDrafts = new Map<string, DirtyInputDraft>();
  private focusedSelector?: string;
  private scrollPosition = { x: 0, y: 0 };
  private epochHistory = new Map<number, SemanticNode[]>();
  private networkEntries: EngineNetworkEntry[] = [];
  private responseBodies = new Map<string, StoredResponseBody>();
  private closed = false;

  constructor(
    context: FastHttpContext,
    cookieJar: InMemoryCookieJar,
    storage: InMemoryOriginStorage,
    engineOpts: ResolvedEngineOpts,
    id = `fast-page-${randomUUID().slice(0, 8)}`,
  ) {
    this.id = id;
    this.context = context;
    this.cookieJar = cookieJar;
    this.storage = storage;
    this.engineOpts = engineOpts;
    this.parsedState = parseHtmlToSemanticState("", "about:blank");
    this.epochHistory.set(0, []);
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error(`FastHttpPage ${this.id} is closed`);
    }
  }

  async url(): Promise<string> {
    return this.currentUrl;
  }

  async title(): Promise<string> {
    return this.parsedState.title;
  }

  private bumpEpoch(): number {
    this.epoch += 1;
    const currentNodes = applyDraftOverlay(
      this.parsedState.nodes,
      this.dirtyDrafts,
      false,
      this.parsedState.sensitiveCssPaths,
    );
    this.epochHistory.set(this.epoch, currentNodes);
    if (this.epochHistory.size > MAX_EPOCH_HISTORY) {
      const oldest = this.epochHistory.keys().next().value;
      if (oldest !== undefined) this.epochHistory.delete(oldest);
    }
    return this.epoch;
  }

  async navigate(
    targetUrl: string,
    opts?: EngineNavigateOpts,
  ): Promise<EngineNavigateResult> {
    this.assertOpen();
    const start = performance.now();
    let initialParsed: URL;
    try {
      initialParsed = new URL(targetUrl);
    } catch {
      throw new Error(`Invalid URL: ${targetUrl}`);
    }
    const initialIsLoopback = isLoopbackHost(initialParsed.hostname);
    const allowLoopback =
      this.engineOpts.allowPrivateNetwork ||
      this.engineOpts.allowLoopback === true ||
      (this.engineOpts.allowLoopback === undefined && initialIsLoopback);

    let current = assertValidHttpUrl(targetUrl, {
      allowPrivateNetwork: this.engineOpts.allowPrivateNetwork,
      allowLoopback,
    });
    const initialOrigin = current.origin;
    const timeoutMs = opts?.timeoutMs ?? this.engineOpts.timeoutMs;
    const maxBytes = this.engineOpts.maxBytes;

    let method = "GET";
    let redirects = 0;
    let finalResponse: Response | null = null;
    const respHeaders: Record<string, string> = {};

    while (true) {
      const sameOrigin = current.origin === initialOrigin;
      const cookieHeader = this.cookieJar.getHeaderForUrl(current);
      const reqHeaders: Record<string, string> = {
        "user-agent": this.engineOpts.userAgent,
        accept:
          "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      };
      for (const [k, v] of Object.entries(opts?.headers ?? {})) {
        const lower = k.toLowerCase();
        if (
          !sameOrigin &&
          (lower === "cookie" ||
            lower === "authorization" ||
            lower === "proxy-authorization")
        ) {
          continue;
        }
        reqHeaders[lower] = v;
      }
      if (cookieHeader && !reqHeaders.cookie) {
        reqHeaders.cookie = cookieHeader;
      }

      const response = await this.engineOpts.fetchImpl(current.toString(), {
        method,
        headers: reqHeaders,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });

      const setCookies =
        typeof response.headers.getSetCookie === "function"
          ? response.headers.getSetCookie()
          : response.headers.get("set-cookie")
            ? [response.headers.get("set-cookie")!]
            : [];
      if (setCookies.length > 0) {
        this.cookieJar.applySetCookies(setCookies, current);
      }

      const location = response.headers.get("location");
      if (
        location &&
        (response.status === 301 ||
          response.status === 302 ||
          response.status === 303 ||
          response.status === 307 ||
          response.status === 308)
      ) {
        if (redirects >= MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS})`);
        }
        // Cancel unread redirect body to free socket
        await response.body?.cancel().catch(() => {});
        const resolved = new URL(location, current);
        // Never allow redirect escalation from a public origin to loopback/private/metadata
        current = assertValidHttpUrl(resolved.toString(), {
          allowPrivateNetwork: this.engineOpts.allowPrivateNetwork,
          allowLoopback:
            this.engineOpts.allowPrivateNetwork ||
            (initialIsLoopback && this.engineOpts.allowLoopback !== false),
        });
        if (
          response.status === 301 ||
          response.status === 302 ||
          response.status === 303
        ) {
          method = "GET";
        }
        redirects += 1;
        continue;
      }

      response.headers.forEach((value, key) => {
        respHeaders[key.toLowerCase()] = value;
      });
      finalResponse = response;
      break;
    }

    const { bodyText, byteLength, truncated } = await this.readCappedBody(
      finalResponse,
      maxBytes,
    );

    if (this.currentUrl !== "about:blank") {
      this.referrer = this.currentUrl;
    }
    this.currentUrl = current.toString();
    this.lastStatus = finalResponse.status;
    this.lastHeaders = respHeaders;
    this.dirtyDrafts.clear();
    this.focusedSelector = undefined;
    this.scrollPosition = { x: 0, y: 0 };
    this.parsedState = parseHtmlToSemanticState(bodyText, this.currentUrl);
    this.historyStack.push({
      url: this.currentUrl,
      title: this.parsedState.title,
    });

    const netId = `req-${this.networkEntries.length + 1}`;
    const mime = respHeaders["content-type"]?.split(";")[0]?.trim();
    this.networkEntries.push({
      id: netId,
      method,
      url: this.currentUrl,
      status: finalResponse.status,
      mime,
      type: "document",
      size: byteLength,
      finished: true,
    });
    this.responseBodies.set(netId, {
      id: netId,
      mime,
      status: finalResponse.status,
      body: bodyText,
      bytes: byteLength,
      truncated,
    });

    const epoch = this.bumpEpoch();
    const escalation = evaluateEscalationSignals({
      url: this.currentUrl,
      status: finalResponse.status,
      headers: respHeaders,
      html: bodyText,
      parsed: this.parsedState,
    });
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;

    return {
      engine: "fast-http",
      url: this.currentUrl,
      status: finalResponse.status,
      title: this.parsedState.title,
      epoch,
      elapsedMs,
      headers: respHeaders,
      ...(escalation.shouldEscalate ? { escalation } : {}),
    };
  }

  private async readCappedBody(
    response: Response,
    maxBytes: number,
  ): Promise<{ bodyText: string; byteLength: number; truncated: boolean }> {
    if (!response.body) {
      const txt = await response.text();
      const buf = Buffer.from(txt, "utf8");
      if (buf.byteLength <= maxBytes) {
        return { bodyText: txt, byteLength: buf.byteLength, truncated: false };
      }
      return {
        bodyText: buf.subarray(0, maxBytes).toString("utf8"),
        byteLength: maxBytes,
        truncated: true,
      };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }

    const merged = Buffer.concat(chunks, total);
    return {
      bodyText: merged.toString("utf8"),
      byteLength: total,
      truncated,
    };
  }

  async snapshot(
    opts: EngineSnapshotOptions = {},
  ): Promise<EngineSnapshotResult> {
    this.assertOpen();
    const start = performance.now();
    const mode = opts.mode ?? "full";
    const includeTaint = opts.includeTaint === true;

    const overlaidNodes = applyDraftOverlay(
      this.parsedState.nodes,
      this.dirtyDrafts,
      false,
      this.parsedState.sensitiveCssPaths,
    );

    const visibleNodes = includeTaint
      ? overlaidNodes
      : overlaidNodes.filter((n) => !n.hidden);

    const filteredNodes =
      mode === "interactive"
        ? visibleNodes.filter((n) => INTERACTIVE_CONTEXT_ROLES.has(n.role))
        : mode === "text"
          ? visibleNodes.filter(
              (n) =>
                n.role === "heading" ||
                n.role === "text" ||
                n.role === "listitem" ||
                n.role === "link",
            )
          : visibleNodes;

    let text: string;
    if (mode === "text") {
      text =
        includeTaint && this.parsedState.hiddenTaintedText.length > 0
          ? [
              this.parsedState.cleanText,
              ...this.parsedState.hiddenTaintedText.map(
                (t) => `[tainted] ${t}`,
              ),
            ]
              .filter(Boolean)
              .join("\n")
          : this.parsedState.cleanText;
    } else {
      text = filteredNodes
        .map((n) => formatSnapshotLine(n, includeTaint))
        .join("\n");
    }

    let truncated = false;
    const maxTokens =
      opts.maxTokens ??
      (opts.budgetKb !== undefined
        ? Math.max(64, Math.floor((opts.budgetKb * 1024) / 4))
        : undefined);
    if (maxTokens !== undefined && maxTokens > 0) {
      const currentTokens = estimateTokens(text);
      if (currentTokens > maxTokens) {
        truncated = true;
        const lines = text.split("\n");
        const kept: string[] = [];
        let acc = 0;
        for (const line of lines) {
          const lineTokens = estimateTokens(line) + 1;
          if (acc + lineTokens > maxTokens && kept.length > 0) break;
          kept.push(line);
          acc += lineTokens;
        }
        text = kept.join("\n");
        if (estimateTokens(text) > maxTokens) {
          const charBudget = Math.max(16, maxTokens * 3);
          text = text.slice(0, charBudget) + "…";
        }
      }
    }

    let delta: EngineSnapshotResult["delta"];
    if (opts.sinceEpoch !== undefined) {
      if (opts.sinceEpoch === this.epoch) {
        delta = {
          baseEpoch: opts.sinceEpoch,
          added: 0,
          removed: 0,
          changed: 0,
          diffText: "",
        };
      } else {
        const baseNodes = this.epochHistory.get(opts.sinceEpoch);
        if (baseNodes) {
          delta = computeSemanticDelta(
            opts.sinceEpoch,
            includeTaint ? baseNodes : baseNodes.filter((n) => !n.hidden),
            filteredNodes,
            includeTaint,
          );
        } else {
          delta = {
            baseEpoch: opts.sinceEpoch,
            added: filteredNodes.length,
            removed: 0,
            changed: 0,
            diffText: text,
          };
        }
      }
    }

    const escalation = evaluateEscalationSignals({
      url: this.currentUrl,
      status: this.lastStatus,
      headers: this.lastHeaders,
      html: this.parsedState.rawHtml,
      parsed: this.parsedState,
    });

    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    return {
      engine: "fast-http",
      epoch: this.epoch,
      url: this.currentUrl,
      title: this.parsedState.title,
      text,
      nodes: filteredNodes,
      ...(delta ? { delta } : {}),
      taintFlags: [...this.parsedState.taintFlags],
      ...(escalation.shouldEscalate ? { escalationHint: escalation } : {}),
      elapsedMs,
      estimatedTokens: estimateTokens(text),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  async act(cmd: SemanticActionCommand): Promise<EngineActionOutcome> {
    this.assertOpen();
    const start = performance.now();
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100;

    if (cmd.kind === "scroll") {
      const dy = Number(cmd.value ?? 400);
      this.scrollPosition = {
        x: this.scrollPosition.x,
        y: Math.max(
          0,
          this.scrollPosition.y + (Number.isFinite(dy) ? dy : 400),
        ),
      };
      return {
        ok: true,
        engine: "fast-http",
        url: this.currentUrl,
        epoch: this.epoch,
        detail: `Scrolled draft to y=${this.scrollPosition.y}`,
        elapsedMs: elapsed(),
      };
    }

    const node = resolveTargetNode(this.parsedState.nodes, cmd.target);

    if (cmd.kind === "fill" || cmd.kind === "select" || cmd.kind === "check") {
      if (!node) {
        return {
          ok: false,
          engine: "fast-http",
          url: this.currentUrl,
          epoch: this.epoch,
          detail: `Target "${cmd.target}" not found in Tier-0 DOM`,
          requiresEscalation: {
            shouldEscalate: true,
            reason: "js_hydration_required",
            confidence: 0.78,
            detail: `Target "${cmd.target}" not present in static HTML; may require JS hydration`,
            signals: ["missing_form_target"],
            recommendedTarget: "chrome-cdp",
          },
          elapsedMs: elapsed(),
        };
      }
      if (node.disabled) {
        return {
          ok: false,
          engine: "fast-http",
          url: this.currentUrl,
          epoch: this.epoch,
          detail: `Target "${cmd.target}" is disabled`,
          elapsedMs: elapsed(),
        };
      }

      const inputType: DirtyInputDraft["inputType"] =
        cmd.kind === "select" || node.inputType === "select"
          ? "select"
          : cmd.kind === "check" && node.inputType === "radio"
            ? "radio"
            : cmd.kind === "check" || node.inputType === "checkbox"
              ? "checkbox"
              : "text";

      const value: DirtyInputDraft["value"] =
        inputType === "checkbox" || inputType === "radio"
          ? cmd.value !== undefined
            ? Boolean(cmd.value)
            : !(
                this.dirtyDrafts.get(node.cssPath)?.value ??
                node.checked ??
                false
              )
          : String(cmd.value ?? "");

      const isSensitive =
        node.inputType === "password" ||
        this.parsedState.sensitiveCssPaths.has(node.cssPath);
      this.dirtyDrafts.set(node.cssPath, {
        stableAnchor: {
          ...(node.id ? { id: node.id } : {}),
          ...(node.inputName ? { name: node.inputName } : {}),
          role: node.role,
          ...(node.name ? { labelText: node.name } : {}),
          cssPath: node.cssPath,
        },
        inputType,
        value,
        ...(isSensitive ? { isSensitive: true } : {}),
      });
      this.focusedSelector = node.cssPath;
      const epoch = this.bumpEpoch();

      return {
        ok: true,
        engine: "fast-http",
        url: this.currentUrl,
        epoch,
        detail: `Staged local ${cmd.kind} draft for ${node.cssPath}`,
        elapsedMs: elapsed(),
      };
    }

    if (cmd.kind === "click" && node?.role === "link" && node.href) {
      const href = node.href.trim();
      if (href && !href.startsWith("#") && !/^javascript:/i.test(href)) {
        const nextUrl = new URL(href, this.currentUrl).toString();
        const nav = await this.navigate(nextUrl);
        return {
          ok: true,
          engine: "fast-http",
          url: nav.url,
          epoch: nav.epoch,
          detail: `Followed static link to ${nav.url}`,
          elapsedMs: elapsed(),
        };
      }
    }

    return {
      ok: false,
      engine: "fast-http",
      url: this.currentUrl,
      epoch: this.epoch,
      detail: `Action "${cmd.kind}" on "${cmd.target}" requires interactive JS runtime`,
      requiresEscalation: {
        shouldEscalate: true,
        reason: "js_hydration_required",
        confidence: 0.91,
        detail: `Tier-0 cannot execute "${cmd.kind}" on ${node ? `${node.role} "${node.name}"` : `"${cmd.target}"`} without JS`,
        signals: [`action_requires_js:${cmd.kind}`],
        recommendedTarget: "chrome-cdp",
      },
      elapsedMs: elapsed(),
    };
  }

  async network(opts?: {
    limit?: number;
  }): Promise<{ entries: EngineNetworkEntry[] }> {
    const limit = opts?.limit ?? this.networkEntries.length;
    return {
      entries: this.networkEntries.slice(-limit).map((e) => ({ ...e })),
    };
  }

  async responseBody(
    id: string,
    opts?: { maxBytes?: number },
  ): Promise<{
    id: string;
    mime?: string;
    status?: number;
    body?: string;
    text?: string;
    json?: unknown;
    bytes?: number;
    truncated?: boolean;
  }> {
    const entry = this.responseBodies.get(id);
    if (!entry) {
      return { id };
    }
    const maxBytes = opts?.maxBytes ?? this.engineOpts.maxBytes;
    const rawBuf = Buffer.from(entry.body, "utf8");
    const sliced =
      rawBuf.byteLength > maxBytes
        ? rawBuf.subarray(0, maxBytes).toString("utf8")
        : entry.body;
    const truncated = entry.truncated || rawBuf.byteLength > maxBytes;
    let json: unknown;
    if (entry.mime?.includes("json")) {
      try {
        json = JSON.parse(sliced);
      } catch {
        // leave undefined
      }
    }
    return {
      id: entry.id,
      mime: entry.mime,
      status: entry.status,
      body: sliced,
      text: sliced,
      ...(json !== undefined ? { json } : {}),
      bytes: Math.min(entry.bytes, maxBytes),
      truncated,
    };
  }

  async inspectEscalation(): Promise<EscalationSentinelResult> {
    this.assertOpen();
    return evaluateEscalationSignals({
      url: this.currentUrl,
      status: this.lastStatus,
      headers: this.lastHeaders,
      html: this.parsedState.rawHtml,
      parsed: this.parsedState,
    });
  }

  async dehydrate(): Promise<PortableSessionBundle> {
    this.assertOpen();
    const dirtyInputs: DirtyInputDraft[] = [];
    for (const draft of this.dirtyDrafts.values()) {
      const isSensitive =
        draft.isSensitive ||
        this.parsedState.sensitiveCssPaths.has(draft.stableAnchor.cssPath);
      dirtyInputs.push({
        stableAnchor: { ...draft.stableAnchor },
        inputType: draft.inputType,
        value: Array.isArray(draft.value) ? [...draft.value] : draft.value,
        ...(isSensitive ? { isSensitive: true } : {}),
      });
    }

    const ephemeralDomDraft: EphemeralDomDraft = {
      ...(this.focusedSelector
        ? { focusedSelector: this.focusedSelector }
        : {}),
      scrollPosition: { ...this.scrollPosition },
      dirtyInputs,
    };

    return {
      schemaVersion: "1.0",
      sourceEngine: "fast-http",
      timestampMs: Date.now(),
      currentUrl: this.currentUrl,
      ...(this.referrer ? { referrer: this.referrer } : {}),
      ...(this.context.proxyBindingId
        ? { proxyBindingId: this.context.proxyBindingId }
        : {}),
      historyStack: this.historyStack.map((h) => ({ ...h })),
      viewport: {
        ...this.context.viewport,
        userAgent: this.engineOpts.userAgent,
      },
      cookies: this.cookieJar.exportAll(),
      storage: this.storage.exportState(),
      ephemeralDomDraft,
      taintManifest: this.parsedState.taintManifest.map((entry) => ({
        selectorOrTextHash: entry.selectorOrTextHash,
        labels: entry.labels.map((l) => ({ ...l })),
      })),
    };
  }

  async hydrate(bundle: PortableSessionBundle): Promise<void> {
    this.assertOpen();
    if (bundle.cookies?.length) {
      this.cookieJar.importCookies(bundle.cookies);
    }
    if (bundle.storage) {
      this.storage.importState(bundle.storage);
    }
    if (bundle.historyStack?.length) {
      this.historyStack = bundle.historyStack.map((h) => ({ ...h }));
    }
    if (bundle.referrer) {
      this.referrer = bundle.referrer;
    }

    if (bundle.currentUrl && bundle.currentUrl !== "about:blank") {
      await this.navigate(bundle.currentUrl);
    }

    if (bundle.ephemeralDomDraft) {
      this.focusedSelector = bundle.ephemeralDomDraft.focusedSelector;
      this.scrollPosition = { ...bundle.ephemeralDomDraft.scrollPosition };
      for (const draft of bundle.ephemeralDomDraft.dirtyInputs ?? []) {
        this.dirtyDrafts.set(draft.stableAnchor.cssPath, {
          stableAnchor: { ...draft.stableAnchor },
          inputType: draft.inputType,
          value: Array.isArray(draft.value) ? [...draft.value] : draft.value,
          ...(draft.isSensitive ? { isSensitive: true } : {}),
        });
      }
      if ((bundle.ephemeralDomDraft.dirtyInputs?.length ?? 0) > 0) {
        this.bumpEpoch();
      }
    }
  }

  /**
   * Instant in-memory CoW fork: shares parsed immutable snapshot while isolating
   * cookies, origin storage, dirty form drafts, and history from the parent page.
   */
  async fork(): Promise<FastHttpPage> {
    this.assertOpen();
    const forkedPage = new FastHttpPage(
      this.context,
      this.cookieJar.clone(),
      this.storage.clone(),
      this.engineOpts,
    );
    forkedPage.currentUrl = this.currentUrl;
    forkedPage.referrer = this.referrer;
    forkedPage.lastStatus = this.lastStatus;
    forkedPage.lastHeaders = { ...this.lastHeaders };
    // Share immutable parsedState by reference (CoW)
    forkedPage.parsedState = this.parsedState;
    forkedPage.epoch = this.epoch;
    forkedPage.historyStack = this.historyStack.map((h) => ({ ...h }));
    forkedPage.focusedSelector = this.focusedSelector;
    forkedPage.scrollPosition = { ...this.scrollPosition };
    for (const [k, v] of this.dirtyDrafts) {
      forkedPage.dirtyDrafts.set(k, {
        stableAnchor: { ...v.stableAnchor },
        inputType: v.inputType,
        value: Array.isArray(v.value) ? [...v.value] : v.value,
        ...(v.isSensitive ? { isSensitive: true } : {}),
      });
    }
    for (const [ep, nodes] of this.epochHistory) {
      forkedPage.epochHistory.set(ep, nodes);
    }
    forkedPage.networkEntries = this.networkEntries.map((e) => ({ ...e }));
    for (const [id, body] of this.responseBodies) {
      forkedPage.responseBodies.set(id, body);
    }
    this.context.registerForkedPage(forkedPage);
    return forkedPage;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.context.unregisterPage(this.id);
  }
}

export class FastHttpContext implements CairnEngineContext {
  readonly id: string;
  readonly name: string;
  readonly engineKind: EngineKind = "fast-http";
  readonly proxyBindingId?: string;
  readonly viewport: {
    width: number;
    height: number;
    deviceScaleFactor: number;
  };

  private readonly cookieJar = new InMemoryCookieJar();
  private readonly storage = new InMemoryOriginStorage();
  private readonly pages = new Map<string, FastHttpPage>();
  private readonly engineOpts: ResolvedEngineOpts;

  constructor(
    name: string,
    opts: CreateContextOptions | undefined,
    engineOpts: ResolvedEngineOpts,
  ) {
    this.id = `fast-ctx-${randomUUID().slice(0, 8)}`;
    this.name = name;
    this.proxyBindingId = opts?.proxyBindingId;
    this.viewport = {
      width: opts?.viewport?.width ?? 1280,
      height: opts?.viewport?.height ?? 800,
      deviceScaleFactor: opts?.viewport?.deviceScaleFactor ?? 1,
    };
    this.engineOpts = {
      ...engineOpts,
      ...(opts?.userAgent ? { userAgent: opts.userAgent } : {}),
    };
  }

  async newPage(url?: string): Promise<FastHttpPage> {
    const page = new FastHttpPage(
      this,
      this.cookieJar,
      this.storage,
      this.engineOpts,
    );
    this.pages.set(page.id, page);
    if (url) {
      await page.navigate(url);
    }
    return page;
  }

  registerForkedPage(page: FastHttpPage): void {
    this.pages.set(page.id, page);
  }

  unregisterPage(pageId: string): void {
    this.pages.delete(pageId);
  }

  async listPages(): Promise<FastHttpPage[]> {
    return [...this.pages.values()];
  }

  async exportBundle(pageId?: string): Promise<PortableSessionBundle> {
    const page = pageId
      ? this.pages.get(pageId)
      : this.pages.values().next().value;
    if (page) {
      return page.dehydrate();
    }
    return {
      schemaVersion: "1.0",
      sourceEngine: "fast-http",
      timestampMs: Date.now(),
      currentUrl: "about:blank",
      ...(this.proxyBindingId ? { proxyBindingId: this.proxyBindingId } : {}),
      historyStack: [],
      viewport: {
        ...this.viewport,
        userAgent: this.engineOpts.userAgent,
      },
      cookies: this.cookieJar.exportAll(),
      storage: this.storage.exportState(),
      ephemeralDomDraft: {
        scrollPosition: { x: 0, y: 0 },
        dirtyInputs: [],
      },
      taintManifest: [],
    };
  }

  async importBundle(bundle: PortableSessionBundle): Promise<FastHttpPage> {
    const page = await this.newPage();
    await page.hydrate(bundle);
    return page;
  }

  async close(): Promise<void> {
    for (const page of [...this.pages.values()]) {
      await page.close();
    }
    this.pages.clear();
  }
}

export class FastHttpDomEngine implements CairnEngine {
  readonly kind: EngineKind = "fast-http";
  readonly displayName = "Cairn Fast-HTTP Tier-0 Light Engine";
  readonly capabilities: EngineCapabilities = FAST_HTTP_CAPABILITIES;

  private readonly engineOpts: ResolvedEngineOpts;
  private readonly contexts = new Set<FastHttpContext>();

  constructor(options: FastHttpEngineOptions = {}) {
    this.engineOpts = {
      userAgent: options.userAgent ?? DEFAULT_USER_AGENT,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
      fetchImpl: options.fetchImpl ?? globalThis.fetch,
      allowPrivateNetwork: options.allowPrivateNetwork ?? false,
      allowLoopback: options.allowLoopback,
    };
  }

  async createContext(
    name: string,
    opts?: CreateContextOptions,
  ): Promise<FastHttpContext> {
    const ctx = new FastHttpContext(name, opts, this.engineOpts);
    this.contexts.add(ctx);
    return ctx;
  }

  async healthCheck(): Promise<{
    ok: boolean;
    detail?: string;
    estimatedMemoryMb?: number;
  }> {
    const rssMb =
      Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
    return {
      ok: true,
      detail: `fast-http ready (${this.contexts.size} active contexts)`,
      estimatedMemoryMb: rssMb,
    };
  }

  async dispose(): Promise<void> {
    for (const ctx of [...this.contexts]) {
      await ctx.close();
    }
    this.contexts.clear();
  }
}
