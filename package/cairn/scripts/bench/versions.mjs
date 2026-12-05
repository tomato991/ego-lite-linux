import { execFileSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import {
  arch as osArch,
  cpus,
  machine,
  release,
  totalmem,
  type as osType,
} from "node:os";
import { join } from "node:path";
import { findChrome } from "../../dist/src/linux/launcher.js";
import { resolveCompetitorPackageDir } from "./adapters/shared.mjs";

/**
 * Probe OS distro string without exposing host paths.
 */
function probeOsDistro() {
  try {
    const raw = readFileSync("/etc/os-release", "utf8");
    const match = raw.match(/^PRETTY_NAME=(?:"([^"]+)"|([^\n]+))/m);
    if (match) {
      return (match[1] ?? match[2]).trim();
    }
  } catch {
    // Non-Linux or restricted hosts fall back to os.type() + os.release().
  }
  return `${osType()} ${release()}`;
}

/**
 * Probe host GNU libc version when available (Linux hosts).
 */
function probeGlibcVersion() {
  if (process.platform !== "linux") {
    return null;
  }
  try {
    const out = execFileSync("ldd", ["--version"], {
      encoding: "utf8",
      timeout: 3000,
    });
    const firstLine = out.split(/\r?\n/, 1)[0] ?? "";
    const match = firstLine.match(/(\d+\.\d+)(?:\s*)$/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * Probe physical CPU core count when `lscpu` is available.
 */
function probePhysicalCores() {
  try {
    const out = execFileSync("lscpu", [], {
      encoding: "utf8",
      timeout: 3000,
    });
    const coresPerSocket = Number(
      out.match(/Core\(s\) per socket:\s*(\d+)/i)?.[1] ?? 0,
    );
    const sockets = Number(out.match(/Socket\(s\):\s*(\d+)/i)?.[1] ?? 1);
    if (coresPerSocket > 0 && sockets > 0) {
      return coresPerSocket * sockets;
    }
  } catch {
    // Hosts without lscpu still report logical thread count via os.cpus().
  }
  return null;
}

/**
 * Probe GPU model, VRAM, and driver via `nvidia-smi` when present.
 */
function probeGpuSummary() {
  try {
    const out = execFileSync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"],
      {
        encoding: "utf8",
        timeout: 3000,
      },
    ).trim();
    if (!out) {
      return null;
    }
    const firstGpu = out.split(/\r?\n/, 1)[0] ?? "";
    const parts = firstGpu.split(",").map((p) => p.trim());
    if (parts.length >= 3 && parts[0]) {
      return `${parts[0]} (${parts[1]}, driver ${parts[2]})`;
    }
    return firstGpu || null;
  } catch {
    return null;
  }
}

/**
 * Collect sanitized host hardware and operating system metadata for benchmarks.
 */
export function probeHardwareAndSystemEnv() {
  const cpuList = cpus();
  const cpuModel = cpuList?.[0]?.model?.replace(/\s+/g, " ").trim() || null;
  const cpuThreads =
    Array.isArray(cpuList) && cpuList.length > 0 ? cpuList.length : null;
  const ramGb = Math.round((totalmem() / 1024 ** 3) * 10) / 10;

  return {
    osDistro: probeOsDistro(),
    kernel: `${osType()} ${release()}`,
    arch: `${osArch()} (${typeof machine === "function" ? machine() : osArch()})`,
    glibc: probeGlibcVersion(),
    cpuModel,
    cpuCores: probePhysicalCores(),
    cpuThreads,
    ramGb,
    gpu: probeGpuSummary(),
  };
}

/**
 * Probe short git commit SHA for a repository directory.
 * Returns null if git is unavailable or the path is outside a repository.
 */
export function probeGitCommit(repoDir) {
  try {
    const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 3000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Probe host Google Chrome / Chromium version string without exposing executable paths.
 */
export function probeChromeVersion(env = process.env) {
  try {
    const executable = findChrome(env);
    if (!executable) {
      return null;
    }
    const out = execFileSync(executable, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export const detectChromeVersion = probeChromeVersion;

/**
 * Probe host Firefox version string without exposing executable paths.
 */
export function probeFirefoxVersion(env = process.env) {
  const isExec = (filePath) => {
    try {
      accessSync(filePath, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const candidates = [];
  const override = env?.CAIRN_FIREFOX_PATH?.trim();
  if (override) {
    candidates.push(override);
  }
  candidates.push("/usr/bin/firefox", "/usr/local/bin/firefox");
  try {
    const whichPath = execFileSync("which", ["firefox"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (whichPath) {
      candidates.push(whichPath);
    }
  } catch {
    // Firefox absent from PATH.
  }

  for (const candidate of candidates) {
    if (!candidate || !isExec(candidate)) continue;
    try {
      const out = execFileSync(candidate, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out) {
        return out;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

/**
 * Probe an installed competitor npm package version from the local competitors directory.
 */
export function probeCompetitorPackageVersion(
  packageName,
  competitorDir = resolveCompetitorPackageDir(),
) {
  if (!packageName || !competitorDir) {
    return null;
  }
  try {
    const pkgPath = join(
      competitorDir,
      "node_modules",
      ...packageName.split("/"),
      "package.json",
    );
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
    return typeof parsed?.version === "string" && parsed.version.length > 0
      ? parsed.version
      : null;
  } catch {
    return null;
  }
}

/**
 * Format an MCP `initialize` `serverInfo` payload as `name@version`.
 */
export function formatMcpServerVersion(serverInfo) {
  const name =
    typeof serverInfo?.name === "string" && serverInfo.name.length > 0
      ? serverInfo.name
      : null;
  const version =
    typeof serverInfo?.version === "string" && serverInfo.version.length > 0
      ? serverInfo.version
      : null;
  if (name && version) {
    return `${name}@${version}`;
  }
  return version ?? name ?? null;
}

/**
 * Assemble normalized software and competitor version metadata for benchmark reports.
 */
export function collectBenchEnvironmentVersions({
  pkgDir = null,
  cairnVersion = null,
  playwrightMcpPackage = null,
  mcpServerInfo = null,
  pythonPlaywrightVersion = null,
  chromiumVersion = null,
  lightpandaVersion = null,
  chromeDevtoolsMcpVersion = undefined,
  stagehandVersion = undefined,
  browserUseVersion = undefined,
  firefoxVersion = undefined,
  llmModel = null,
  env = process.env,
} = {}) {
  const competitorDir = resolveCompetitorPackageDir(env);
  return {
    cairn: cairnVersion,
    cairnCommit: pkgDir ? probeGitCommit(pkgDir) : null,
    node: process.version,
    chrome: probeChromeVersion(env),
    firefox:
      firefoxVersion !== undefined ? firefoxVersion : probeFirefoxVersion(env),
    playwrightMcp: playwrightMcpPackage,
    playwrightMcpServer: formatMcpServerVersion(mcpServerInfo),
    chromeDevtoolsMcp:
      chromeDevtoolsMcpVersion !== undefined
        ? chromeDevtoolsMcpVersion
        : probeCompetitorPackageVersion("chrome-devtools-mcp", competitorDir),
    stagehand:
      stagehandVersion !== undefined
        ? stagehandVersion
        : probeCompetitorPackageVersion(
            "@browserbasehq/stagehand",
            competitorDir,
          ),
    browserUse:
      browserUseVersion !== undefined
        ? browserUseVersion
        : probeCompetitorPackageVersion("browser-use", competitorDir),
    pythonPlaywright: pythonPlaywrightVersion ?? null,
    chromium: chromiumVersion ?? null,
    lightpanda: lightpandaVersion ?? null,
    llmModel: llmModel ?? null,
    system: probeHardwareAndSystemEnv(),
  };
}

export const collectVersions = collectBenchEnvironmentVersions;
