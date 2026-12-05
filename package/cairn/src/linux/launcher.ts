// Vendored from citrolabs/ego-lite PR #291 (MIT). See NOTICE.
// Modified for the Linux port in this fork; see NOTICE.
import { spawn, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import { accessSync, constants, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readlink, rm, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { LinuxBridge } from "./bridge.js";
import { themeArguments } from "./assets.js";
import type { ResolvedTheme } from "./theme.js";

export type ChromeChannel = "cft" | "chromium" | "system" | "none";

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathDirectories(env: NodeJS.ProcessEnv): string[] {
  return (env.PATH ?? "").split(":").filter(Boolean);
}

function resolveExecutable(
  value: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (isAbsolute(value)) return isExecutable(value) ? value : undefined;
  for (const directory of pathDirectories(env)) {
    const file = join(directory, value);
    if (isExecutable(file)) return file;
  }
  return undefined;
}

/** CAIRN_CHROME_BIN / EGO_CHROME_BIN always win over auto-discovery. */
export function explicitChromeBinary(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.CAIRN_CHROME_BIN?.trim() || env.EGO_CHROME_BIN?.trim();
}

/** Chrome for Testing discovery is on by default; CAIRN_PREFER_CFT=0 disables. */
export function preferCft(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.CAIRN_PREFER_CFT ?? env.EGO_PREFER_CFT ?? "1") !== "0";
}

function versionSegments(name: string): number[] {
  const match = /(\d+(?:\.\d+)*)$/.exec(name);
  if (!match) return [];
  return match[1].split(".").map(Number);
}

function compareVersionDescending(a: string, b: string): number {
  const left = versionSegments(a);
  const right = versionSegments(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (right[index] ?? 0) - (left[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return a.localeCompare(b);
}

/**
 * Chrome for Testing installs, newest first. Puppeteer caches full Chrome
 * versions, so they come before Playwright's Chromium builds.
 */
export function cftChromeCandidates(home: string = homedir()): string[] {
  const sources = [
    {
      root: join(home, ".cache", "puppeteer", "chrome"),
      prefix: "linux-",
      binary: join("chrome-linux64", "chrome"),
    },
    {
      root: join(home, ".cache", "ms-playwright"),
      prefix: "chromium-",
      binary: join("chrome-linux", "chrome"),
    },
  ];
  const candidates: string[] = [];
  for (const source of sources) {
    let entries: string[];
    try {
      entries = readdirSync(source.root).filter((name) =>
        name.startsWith(source.prefix),
      );
    } catch {
      continue;
    }
    entries.sort(compareVersionDescending);
    for (const entry of entries)
      candidates.push(join(source.root, entry, source.binary));
  }
  return candidates;
}

/**
 * Locate a browser: explicit env first, then the newest Chrome for Testing
 * cache (default), then PATH names. Elements of the candidate list that are
 * missing or not executable are skipped.
 */
export function findChrome(
  env = process.env,
  options: { home?: string } = {},
): string | undefined {
  const explicit = explicitChromeBinary(env);
  if (explicit) return resolveExecutable(explicit, env);
  if (preferCft(env)) {
    for (const candidate of cftChromeCandidates(options.home))
      if (isExecutable(candidate)) return candidate;
  }
  const names = [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "/snap/bin/chromium",
  ];
  for (const name of names) {
    const file = resolveExecutable(name, env);
    if (file) return file;
  }
}

/** Classify the binary so doctor can explain whether extension flags work. */
export function classifyChromeBinary(
  binary: string | undefined,
  versionText?: string | null,
): ChromeChannel {
  if (!binary) return "none";
  const version = versionText ?? "";
  if (/Chrome for Testing/i.test(version)) return "cft";
  if (/Chromium/i.test(version)) return "chromium";
  if (/(puppeteer|ms-playwright)/.test(binary)) return "cft";
  if (/chromium/i.test(binary)) return "chromium";
  return "system";
}

export interface ChromeInstance {
  process: ChildProcess;
  bridge: LinuxBridge;
  headless: boolean;
  /** Absolute path of the executable that was actually launched. */
  binary: string;
  close(): Promise<void>;
}

// `<-loopback>` must come first: Chrome 158 drops the implicit loopback
// bypass when it appears last, even if loopback hosts are listed explicitly.
const defaultBypass = [
  "<-loopback>",
  "localhost",
  "127.0.0.1",
  "::1",
  "192.168.0.0/16",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "*.local",
];
const defaultCandidates = [
  "127.0.0.1:7890",
  "127.0.0.1:7899",
  "192.168.0.245:7890",
];
const probeTimeoutMs = 200;

/** Proxy candidates for automatic detection, in priority order. */
export function proxyCandidates(env = process.env): string[] {
  const configured = env.EGO_CHROME_PROXY_CANDIDATES;
  if (configured === undefined) return defaultCandidates;
  return configured
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function environmentProxy(env: NodeJS.ProcessEnv): string | undefined {
  return (
    env.https_proxy?.trim() ||
    env.HTTPS_PROXY?.trim() ||
    env.http_proxy?.trim() ||
    env.HTTP_PROXY?.trim() ||
    env.all_proxy?.trim() ||
    env.ALL_PROXY?.trim()
  );
}

/**
 * True when no explicit proxy mode and no proxy variable is configured, so the
 * launcher should probe the local candidates instead of trusting system PAC.
 */
export function needsProxyDetection(env = process.env): boolean {
  const explicit = env.EGO_CHROME_PROXY?.trim();
  if (explicit === "off" || explicit === "system") return false;
  if (explicit && explicit !== "auto") return false;
  return !environmentProxy(env);
}

function parseCandidate(
  candidate: string,
): { host: string; port: number } | null {
  const value = candidate
    .replace(/^[a-z0-9+.-]+:\/\//i, "")
    .replace(/\/+$/, "");
  const split = value.lastIndexOf(":");
  if (split <= 0) return null;
  const port = Number(value.slice(split + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: value.slice(0, split).replace(/^\[|\]$/g, ""), port };
}

function canConnect(
  host: string,
  port: number,
  timeout = probeTimeoutMs,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const socket = createConnection({ host, port });
    const timer = setTimeout(() => finish(false), timeout);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

let detection: { key: string; value: Promise<string | null> } | undefined;

/**
 * First reachable local proxy as an HTTP endpoint, or null. Probed once per
 * process and candidate list; a mixed HTTP/SOCKS port accepts HTTP CONNECT.
 */
export function detectLocalProxy(env = process.env): Promise<string | null> {
  const candidates = proxyCandidates(env);
  const key = candidates.join(",");
  if (detection?.key === key) return detection.value;
  const value = (async () => {
    for (const candidate of candidates) {
      const target = parseCandidate(candidate);
      if (target && (await canConnect(target.host, target.port)))
        return `http://${target.host}:${target.port}`;
    }
    return null;
  })();
  detection = { key, value };
  return value;
}

/**
 * Proxy flags for Chrome. `EGO_CHROME_PROXY` is the explicit switch (`off`,
 * `system`, `auto`, a proxy URL, or `pac+<url>`). Otherwise proxy variables are
 * honored, then a reachable local candidate is used, and only when nothing is
 * found do the platform settings stay in charge.
 */
export function resolveProxyArgs(
  env = process.env,
  detected?: string | null,
): string[] {
  const explicit = env.EGO_CHROME_PROXY?.trim();
  if (explicit === "off") return ["--no-proxy-server"];
  if (explicit === "system") return [];
  const value =
    (explicit && explicit !== "auto" ? explicit : undefined) ||
    environmentProxy(env) ||
    detected ||
    undefined;
  if (!value) return [];
  if (value.startsWith("pac+"))
    return [`--proxy-pac-url=${value.slice("pac+".length)}`];
  const server = value.startsWith("socks5h://")
    ? `socks5://${value.slice("socks5h://".length)}`
    : value;
  const extra = (env.EGO_CHROME_PROXY_BYPASS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const bypass = [...new Set([...defaultBypass, ...extra])];
  return [
    `--proxy-server=${server}`,
    `--proxy-bypass-list=${bypass.join(";")}`,
  ];
}

/** Headless when forced, or when no display is available and not forced off. */
export function resolveHeadless(env = process.env): boolean {
  return (
    env.EGO_LINUX_HEADLESS === "1" ||
    (env.EGO_LINUX_HEADLESS !== "0" && !env.DISPLAY && !env.WAYLAND_DISPLAY)
  );
}

export function chromeArguments(
  profile: string,
  headless: boolean,
  env = process.env,
  detected?: string | null,
  options: { theme?: boolean; themeMode?: ResolvedTheme } = {},
): string[] {
  const antiDetect = env.EGO_CHROME_ANTI_DETECT !== "0";
  const theme =
    options.theme === false
      ? []
      : themeArguments(env, undefined, options.themeMode);
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--class=Cairn",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-component-update",
    "--disable-domain-reliability",
    ...(headless
      ? [
          "--headless=new",
          ...(env.EGO_CHROME_DISABLE_GPU === "1"
            ? ["--disable-gpu"]
            : ["--enable-gpu"]),
          ...(env.EGO_CHROME_LOW_MEM === "1"
            ? ["--disable-dev-shm-usage", "--renderer-process-limit=2"]
            : []),
          ...(antiDetect ? ["--ozone-override-screen-size=1920,1080"] : []),
        ]
      : ["--ozone-platform-hint=auto", "--no-startup-window"]),
    ...(env.EGO_BROWSER_LOCALE?.trim()
      ? [`--lang=${env.EGO_BROWSER_LOCALE.trim()}`]
      : []),
    ...(antiDetect
      ? [
          "--disable-blink-features=AutomationControlled",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
          "--window-size=1920,1080",
        ]
      : []),
    ...resolveProxyArgs(env, detected),
    ...theme,
    "about:blank",
  ];
}

/**
 * Remove a SingletonLock left behind by a dead Chrome. The lock is a symlink to
 * `<hostname>-<pid>`; a live pid means another Chrome still owns the profile.
 */
export async function clearStaleSingleton(profile: string): Promise<boolean> {
  const lock = join(profile, "SingletonLock");
  let target: string;
  try {
    target = await readlink(lock);
  } catch {
    return false;
  }
  const pid = Number(target.slice(target.lastIndexOf("-") + 1));
  if (Number.isInteger(pid) && pid > 0) {
    if (pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EPERM") return false;
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
  }
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"])
    await unlink(join(profile, name)).catch(() => {});
  return true;
}

export async function launchChrome(
  directory: string,
  env = process.env,
  options: {
    id?: string;
    profileDir?: string;
    themeMode?: ResolvedTheme;
  } = {},
): Promise<ChromeInstance> {
  const executable = findChrome(env);
  if (!executable)
    throw new Error(
      "Chrome/Chromium not found; set EGO_CHROME_BIN to an executable path",
    );
  const headless = resolveHeadless(env);
  const detected = needsProxyDetection(env)
    ? await detectLocalProxy(env)
    : undefined;
  const ephemeral = !options.profileDir && env.EGO_CHROME_EPHEMERAL === "1";
  let profile: string;
  if (options.profileDir) {
    profile = options.profileDir;
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await clearStaleSingleton(profile);
  } else if (ephemeral) {
    profile = await mkdtemp(join(directory, "profile-"));
  } else {
    profile = join(directory, headless ? "profile-headless" : "profile-headed");
    await mkdir(profile, { recursive: true, mode: 0o700 });
    await clearStaleSingleton(profile);
  }
  const child = spawn(
    executable,
    chromeArguments(profile, headless, env, detected, {
      themeMode: options.themeMode,
    }),
    {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2000);
  });
  const bridge = new LinuxBridge(
    child.stdio[3] as Writable,
    child.stdio[4] as Readable,
  );
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      bridge.close();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          child.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
          const timer = setTimeout(() => child.kill("SIGKILL"), 3000);
          child.kill("SIGTERM");
        });
      }
      if (ephemeral)
        await rm(profile, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
    })());
  child.once("error", (error) => bridge.close(error));
  child.once("exit", () => bridge.close(new Error(`Chrome exited. ${stderr}`)));
  try {
    await bridge.call("Browser.getVersion");
  } catch (error) {
    await close();
    throw new Error(
      `Could not start sandboxed Chrome: ${error.message}. ${stderr}`,
    );
  }
  return { process: child, bridge, headless, binary: executable, close };
}
