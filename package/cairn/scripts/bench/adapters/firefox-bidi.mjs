import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import {
  FirefoxBiDiEngine,
  getTrackedBiDiProcessCount,
} from "../../../dist/src/engine/firefox-bidi-engine.js";
import { percentileNearestRank, round } from "../stats.mjs";
import { measureProcessTreeRssBytes, summarizeLatencies } from "./shared.mjs";

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate host Firefox binary without exposing user paths in reports.
 */
export function detectFirefoxBinary(env = process.env) {
  const override = env?.CAIRN_FIREFOX_PATH?.trim();
  if (override) {
    return isExecutable(override)
      ? { path: override, source: "CAIRN_FIREFOX_PATH" }
      : { path: null, source: "CAIRN_FIREFOX_PATH" };
  }
  for (const candidate of ["/usr/bin/firefox", "/usr/local/bin/firefox"]) {
    if (isExecutable(candidate)) {
      return { path: candidate, source: "system" };
    }
  }
  try {
    const resolved = execFileSync("which", ["firefox"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (resolved && isExecutable(resolved)) {
      return { path: resolved, source: "PATH" };
    }
  } catch {
    // Firefox absent from PATH.
  }
  return { path: null, source: "auto-detect" };
}

function readFirefoxVersionString(binaryPath) {
  try {
    return (
      execFileSync(binaryPath, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

function resolveTargetUrl(urlBuilder, index, phase) {
  if (typeof urlBuilder === "function") {
    return urlBuilder(index, phase);
  }
  if (typeof urlBuilder === "string" && urlBuilder.length > 0) {
    return urlBuilder;
  }
  throw new Error("runFirefoxBiDiBenchmark requires urlBuilder");
}

/**
 * Benchmark Cairn's real `FirefoxBiDiEngine` against `/usr/bin/firefox`
 * (cold start, warm navigation p50/p95, DOM extraction median, peak RSS, and
 * concurrent isolated contexts at C=4 / C=8).
 */
export async function runFirefoxBiDiBenchmark({
  urlBuilder,
  iterations = 5,
  concurrentLevels = [4, 8],
  timeoutMs = 25000,
  firefoxPath = undefined,
  engineFactory = undefined,
  rssReader = measureProcessTreeRssBytes,
  env = process.env,
} = {}) {
  const detected = firefoxPath
    ? { path: firefoxPath, source: "override" }
    : detectFirefoxBinary(env);

  if (!detected.path && !engineFactory) {
    return {
      engine: "firefoxBiDi",
      status: "skipped",
      reason: "firefox_binary_not_found",
      version: null,
    };
  }

  const version =
    detected.path && !engineFactory
      ? readFirefoxVersionString(detected.path)
      : (engineFactory?.version ?? "mock-firefox");

  const makeEngine = () => {
    if (typeof engineFactory === "function") {
      return engineFactory({
        binaryPath: detected.path,
        headless: true,
        allowLoopback: true,
        timeoutMs,
      });
    }
    return new FirefoxBiDiEngine({
      binaryPath: detected.path,
      headless: true,
      allowLoopback: true,
      timeoutMs,
    });
  };

  const coldCount = Math.max(
    1,
    Math.min(3, Math.floor(Number(iterations) || 3)),
  );
  const warmCount = Math.max(1, Math.floor(Number(iterations) || 5));

  const coldSamplesMs = [];
  let peakRssBytes = 0;

  try {
    for (let i = 0; i < coldCount; i += 1) {
      const engine = makeEngine();
      try {
        const t0 = performance.now();
        const ctx = await engine.createContext(`ff-cold-${i}`);
        const page = await ctx.newPage(resolveTargetUrl(urlBuilder, i, "cold"));
        await page.snapshot({ includeTaint: false });
        coldSamplesMs.push(round(performance.now() - t0, 3));
        const rss = await rssReader(engine.spawnedPid);
        if (typeof rss === "number" && rss > peakRssBytes) {
          peakRssBytes = rss;
        }
        await ctx.close();
      } finally {
        await engine.dispose().catch(() => {});
      }
    }

    const warmEngine = makeEngine();
    const warmSamplesMs = [];
    const domExtractSamplesMs = [];
    const concurrent = {};

    try {
      const warmCtx = await warmEngine.createContext("ff-warm");
      const warmPage = await warmCtx.newPage(
        resolveTargetUrl(urlBuilder, 0, "warm-init"),
      );

      for (let i = 0; i < warmCount; i += 1) {
        const tNav = performance.now();
        await warmPage.navigate(resolveTargetUrl(urlBuilder, i, "warm"));
        warmSamplesMs.push(round(performance.now() - tNav, 3));

        const tDom = performance.now();
        await warmPage.evaluate(() => ({
          title: document.title || "",
          h1: document.querySelector("h1")?.textContent || "",
          bodyLen: (document.body?.innerText || "").length,
        }));
        domExtractSamplesMs.push(round(performance.now() - tDom, 3));
      }

      const warmRss = await rssReader(warmEngine.spawnedPid);
      if (typeof warmRss === "number" && warmRss > peakRssBytes) {
        peakRssBytes = warmRss;
      }
      await warmCtx.close();

      for (const level of concurrentLevels) {
        const c = Math.max(1, Math.floor(Number(level) || 1));
        const openedContexts = [];
        const samples = [];
        let failedCount = 0;
        let failureReason = null;

        const results = await Promise.allSettled(
          Array.from({ length: c }, async (_, idx) => {
            const t0 = performance.now();
            const ctx = await warmEngine.createContext(`ff-c${c}-${idx}`);
            openedContexts.push(ctx);
            const pg = await ctx.newPage(
              resolveTargetUrl(urlBuilder, idx, `c${c}`),
            );
            await pg.snapshot({ includeTaint: false });
            return performance.now() - t0;
          }),
        );

        for (const r of results) {
          if (r.status === "fulfilled") {
            samples.push(r.value);
          } else {
            failedCount += 1;
            failureReason =
              failureReason ?? String(r.reason?.message ?? r.reason);
          }
        }

        const cRssBytes = await rssReader(warmEngine.spawnedPid);
        if (typeof cRssBytes === "number" && cRssBytes > peakRssBytes) {
          peakRssBytes = cRssBytes;
        }
        const totalRssMb =
          cRssBytes !== null ? round(cRssBytes / (1024 * 1024), 2) : null;

        for (const ctx of openedContexts) {
          await ctx.close().catch(() => {});
        }

        const { p50Ms, p95Ms } = summarizeLatencies(samples);
        concurrent[`C=${c}`] = {
          concurrency: c,
          successCount: samples.length,
          failedCount,
          successRate: round((samples.length / c) * 100, 1),
          p50Ms,
          p95Ms,
          totalRssMb,
          peakRssMb: totalRssMb,
          isolated: true,
          failureReason,
        };
      }
    } finally {
      await warmEngine.dispose().catch(() => {});
    }

    const coldSummary = summarizeLatencies(coldSamplesMs);
    const warmSummary = summarizeLatencies(warmSamplesMs);
    const domMedianMs = round(
      percentileNearestRank(domExtractSamplesMs, 50) ?? 0,
      3,
    );
    const domP95Ms = round(
      percentileNearestRank(domExtractSamplesMs, 95) ?? 0,
      3,
    );

    return {
      engine: "firefoxBiDi",
      status: "ok",
      version,
      coldStartMs: coldSummary.p50Ms,
      coldStartP95Ms: coldSummary.p95Ms,
      coldSamplesMs,
      warmNavigateP50Ms: warmSummary.p50Ms,
      warmNavigateP95Ms: warmSummary.p95Ms,
      warmSamplesMs,
      domExtractMedianMs: domMedianMs,
      domExtractP95Ms: domP95Ms,
      domExtractSamplesMs,
      peakRssMb:
        peakRssBytes > 0 ? round(peakRssBytes / (1024 * 1024), 2) : null,
      concurrent,
      trackedBiDiProcessesAfterDispose: engineFactory
        ? 0
        : getTrackedBiDiProcessCount(),
    };
  } catch (err) {
    return {
      engine: "firefoxBiDi",
      status: "skipped",
      version,
      reason: `firefox_bidi_error: ${String(err?.message ?? err).slice(0, 160)}`,
    };
  }
}
