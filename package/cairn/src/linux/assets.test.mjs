import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { parse as parseJs } from "acorn";
import {
  assetsDirectory,
  homeUrl,
  themeArguments,
  themeDirectory,
} from "../../dist/src/linux/assets.js";
import { CAIRN_VERSION } from "../../dist/src/version.js";

const pkgRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const packageAssets = join(pkgRoot, "assets");
const bundledAssets = join(pkgRoot, "dist", "out", "assets");

const FROZEN_CHROME_THEMES = {
  "chrome-theme": {
    frame: [11, 13, 18],
    frame_inactive: [17, 20, 28],
    toolbar: [19, 22, 30],
    tab_text: [244, 246, 250],
    tab_background_text: [148, 163, 184],
    bookmark_text: [244, 246, 250],
    ntp_background: [11, 13, 18],
    ntp_text: [244, 246, 250],
    button_background: [100, 210, 255],
  },
  "chrome-theme-light": {
    frame: [242, 244, 248],
    frame_inactive: [230, 234, 241],
    toolbar: [255, 255, 255],
    tab_text: [15, 23, 42],
    tab_background_text: [71, 85, 105],
    bookmark_text: [15, 23, 42],
    ntp_background: [242, 244, 248],
    ntp_text: [15, 23, 42],
    button_background: [2, 132, 199],
  },
  "chrome-theme-aurora": {
    frame: [7, 13, 22],
    frame_inactive: [11, 20, 34],
    toolbar: [13, 24, 38],
    tab_text: [236, 254, 255],
    tab_background_text: [125, 173, 189],
    bookmark_text: [236, 254, 255],
    ntp_background: [7, 13, 22],
    ntp_text: [236, 254, 255],
    button_background: [45, 212, 191],
  },
  "chrome-theme-amber": {
    frame: [16, 13, 11],
    frame_inactive: [24, 20, 17],
    toolbar: [26, 22, 18],
    tab_text: [249, 244, 236],
    tab_background_text: [168, 154, 136],
    bookmark_text: [249, 244, 236],
    ntp_background: [16, 13, 11],
    ntp_text: [249, 244, 236],
    button_background: [245, 176, 65],
  },
  "chrome-theme-crimson": {
    frame: [17, 10, 14],
    frame_inactive: [26, 15, 21],
    toolbar: [29, 17, 24],
    tab_text: [253, 242, 248],
    tab_background_text: [186, 145, 165],
    bookmark_text: [253, 242, 248],
    ntp_background: [17, 10, 14],
    ntp_text: [253, 242, 248],
    button_background: [244, 114, 182],
  },
  "chrome-theme-paper": {
    frame: [241, 236, 228],
    frame_inactive: [229, 222, 211],
    toolbar: [252, 250, 246],
    tab_text: [28, 25, 23],
    tab_background_text: [87, 83, 78],
    bookmark_text: [28, 25, 23],
    ntp_background: [241, 236, 228],
    ntp_text: [28, 25, 23],
    button_background: [180, 83, 9],
  },
};

function assertValidThemeColorStructure(colors, label) {
  const requiredKeys = Object.keys(FROZEN_CHROME_THEMES["chrome-theme"]);
  assert.deepEqual(Object.keys(colors).sort(), [...requiredKeys].sort(), label);
  for (const key of requiredKeys) {
    const rgb = colors[key];
    assert.ok(Array.isArray(rgb) && rgb.length === 3, `${label}.${key}`);
    for (const channel of rgb) {
      assert.ok(
        Number.isInteger(channel) && channel >= 0 && channel <= 255,
        `${label}.${key}`,
      );
    }
  }
}

test("assets resolve next to the bundle and in the source tree", () => {
  assert.equal(assetsDirectory(), packageAssets);
  assert.equal(
    assetsDirectory(
      pathToFileURL(join(pkgRoot, "dist", "out", "index.js")).href,
    ),
    bundledAssets,
  );
  assert.equal(
    themeDirectory({ CAIRN_THEME: "dark" }, packageAssets),
    join(packageAssets, "chrome-theme"),
  );
  assert.equal(
    themeDirectory({ CAIRN_THEME: "light" }, packageAssets),
    join(packageAssets, "chrome-theme-light"),
  );
  assert.equal(
    homeUrl({}, packageAssets),
    pathToFileURL(join(packageAssets, "home.html")).href,
  );
  assert.equal(homeUrl({ CAIRN_HOME: "0" }, packageAssets), undefined);
  assert.equal(homeUrl({ EGO_HOME: "0" }, packageAssets), undefined);
  assert.deepEqual(
    themeArguments({ CAIRN_CHROME_THEME: "0" }, packageAssets),
    [],
  );
});

test("the loaded theme directory follows the resolved preference", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cairn-assets-"));
  try {
    await writeFile(
      join(directory, "theme.json"),
      JSON.stringify({ mode: "light" }),
      "utf8",
    );
    const env = { EGO_LINUX_STATE_DIR: directory };
    assert.equal(
      themeDirectory(env, packageAssets),
      join(packageAssets, "chrome-theme-light"),
    );
    assert.equal(
      themeDirectory({ ...env, CAIRN_THEME: "dark" }, packageAssets),
      join(packageAssets, "chrome-theme"),
    );
    await writeFile(
      join(directory, "theme.json"),
      JSON.stringify({ mode: "dark" }),
      "utf8",
    );
    assert.equal(
      themeDirectory(env, packageAssets),
      join(packageAssets, "chrome-theme"),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the build copies the icon, home page and theme manifest", async () => {
  for (const file of [
    "home.html",
    "cairn.svg",
    join("chrome-theme", "manifest.json"),
    join("chrome-theme-light", "manifest.json"),
  ]) {
    assert.ok((await stat(join(bundledAssets, file))).isFile(), file);
  }

  for (const [dir, expectedColors] of Object.entries(FROZEN_CHROME_THEMES)) {
    const manifestPath = join(bundledAssets, dir, "manifest.json");
    if (!existsSync(manifestPath)) {
      // Pre-merge isolated branch only ships chrome-theme and chrome-theme-light.
      assert.ok(
        dir !== "chrome-theme" && dir !== "chrome-theme-light",
        `missing core theme ${dir}`,
      );
      continue;
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.manifest_version, 3, dir);
    assertValidThemeColorStructure(manifest.theme.colors, dir);
    if (manifest.version === "2.0.0") {
      assert.deepEqual(manifest.theme.colors, expectedColors, dir);
    }
  }

  const home = await readFile(join(bundledAssets, "home.html"), "utf8");
  assert.match(home, /src="\.\/cairn\.svg"/);
  for (const choice of [
    "system",
    "light",
    "dark",
    "aurora",
    "amber",
    "crimson",
    "paper",
  ]) {
    assert.match(home, new RegExp(`data-theme-choice="${choice}"`), choice);
  }
  assert.match(home, /role="radiogroup"/);
  assert.match(home, /localStorage\.getItem\("cairn-theme"\)/);
  assert.match(home, /prefers-color-scheme: light/);
  assert.match(home, /location\.hash = "theme=" \+ choice/);
  assert.match(home, /history\.replaceState/);
  assert.match(home, /new URLSearchParams\(location\.search\)\.get\("theme"\)/);
  assert.match(home, /"theme=" \+ resolved/);
  assert.match(home, /persistThemeInUrl\(resolved\);\s*\}, 200\);/);
  const escapedVersion = CAIRN_VERSION.replaceAll(".", "\\.");
  assert.match(home, new RegExp(`Agent-OS ${escapedVersion}`));
  assert.match(home, new RegExp(`Cairn ${escapedVersion}`));

  // The bundled icon must be the real Cairn mark, not a placeholder.
  const bundledIcon = await readFile(join(bundledAssets, "cairn.svg"), "utf8");
  const sourceIcon = await readFile(
    join(pkgRoot, "..", "..", "docs", "assets", "cairn.svg"),
    "utf8",
  );
  assert.equal(bundledIcon, sourceIcon);
  assert.match(bundledIcon, /viewBox="0 0 512 512"/);
});

test("cinema command deck includes 6-theme studio, command palette, Agent-OS, and zero CDNs/emojis", async () => {
  const home = await readFile(join(bundledAssets, "home.html"), "utf8");

  // All 5 v0.5.0 views + legacy hash aliases.
  for (const view of [
    "overview",
    "agent-os",
    "themes",
    "architecture",
    "security",
  ]) {
    assert.match(home, new RegExp(`id="view-${view}"`), view);
    assert.match(home, new RegExp(`data-view="${view}"`), view);
  }
  for (const alias of ["home", "tasks", "session", "network", "guide"]) {
    assert.match(home, new RegExp(`${alias}:\\s*"`), alias);
  }

  // All 6 curated themes have dedicated CSS tokens and miniature window previews.
  for (const theme of [
    "dark",
    "light",
    "aurora",
    "amber",
    "crimson",
    "paper",
  ]) {
    assert.match(home, new RegExp(`html\\[data-theme="${theme}"\\]`), theme);
  }
  assert.equal((home.match(/class="mini-chrome"/g) || []).length, 7);

  // Command palette dialog with focus trap and Escape handling.
  assert.match(home, /id="cmdk-dialog"/);
  assert.match(home, /role="dialog"/);
  assert.match(home, /aria-modal="true"/);
  assert.match(home, /event\.key === "Escape"/);
  assert.match(home, /event\.key === "Tab"/);
  assert.match(home, /prefers-reduced-motion:\s*reduce/);
  assert.match(home, /:focus-visible/);

  // Top-right three-dot Cairn Control Menu with keyboard navigation and sections.
  assert.match(home, /id="app-menu-wrap"/);
  assert.match(home, /id="app-menu-btn"/);
  assert.match(home, /id="app-menu-popover"/);
  assert.match(home, /aria-haspopup="menu"/);
  assert.match(home, /aria-controls="app-menu-popover"/);
  assert.match(home, /role="menu"/);
  assert.match(home, /role="menuitem"/);
  assert.equal((home.match(/class="app-menu-orb"/g) || []).length, 7);
  assert.equal((home.match(/class="app-menu-tier-btn"/g) || []).length, 3);
  for (const view of [
    "overview",
    "agent-os",
    "themes",
    "architecture",
    "security",
  ]) {
    assert.match(home, new RegExp(`data-menu-view="${view}"`), view);
  }
  for (const action of ["cmdk", "copy-mcp", "copy-doctor", "copy-theme"]) {
    assert.match(home, new RegExp(`data-menu-action="${action}"`), action);
  }
  assert.match(home, /event\.key === "ArrowDown"/);
  assert.match(home, /event\.key === "ArrowUp"/);
  assert.match(home, /event\.key === "Home"/);
  assert.match(home, /event\.key === "End"/);
  assert.match(home, /event\.key\.toLowerCase\(\) === "m"/);
  const escapedVersion = CAIRN_VERSION.replaceAll(".", "\\.");
  assert.match(
    home,
    new RegExp(
      `Cairn ${escapedVersion} &middot; Shared Context &middot; Local-only`,
    ),
  );

  // All 7 Agent-OS super-tools and tier profiles.
  assert.match(home, /Agent-OS Super-Tools/);
  for (const tool of [
    "sense",
    "extract",
    "smart_fill",
    "playbook",
    "parallel",
    "diagnose",
    "api_discover",
  ]) {
    assert.match(home, new RegExp(`data-tool="${tool}"`), tool);
  }
  for (const profile of ["lite", "balanced", "pro"]) {
    assert.match(home, new RegExp(`data-profile-choice="${profile}"`), profile);
  }

  // Architecture pipeline & Zero-Trust security contracts.
  assert.match(home, /data-arch-stage="agents"/);
  assert.match(home, /\{\{cred:service\.field\}\}/);
  assert.match(home, /&lt;untrusted_page_content&gt;/);

  // URL hydration & telemetry badges.
  assert.match(home, /params\.get\("profile"\)/);
  assert.match(home, /params\.get\("policy"\)/);
  assert.match(home, /params\.get\("host"\)/);
  assert.match(home, /id="badge-host"/);
  assert.match(home, /id="badge-agentos"/);
  assert.match(home, /id="badge-profile"/);
  assert.match(home, /id="badge-policy"/);

  // Zero external CDNs (script/link/img/url) and zero Unicode emojis.
  assert.doesNotMatch(
    home,
    /<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i,
  );
  assert.doesNotMatch(home, /url\(\s*["']?https?:\/\//i);
  assert.doesNotMatch(home, /\p{Extended_Pictographic}/u);

  // Inline scripts parse cleanly and define PROFILE_META once (no duplicated block).
  const scripts = [...home.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1],
  );
  assert.equal(scripts.length, 2);
  for (const code of scripts) {
    parseJs(code, { ecmaVersion: "latest", sourceType: "script" });
  }
  assert.equal((home.match(/var PROFILE_META =/g) || []).length, 1);
});

test("version lockstep across manifests, CAIRN_VERSION, and bundled home.html", async () => {
  const cairnPkg = JSON.parse(
    await readFile(join(pkgRoot, "package.json"), "utf8"),
  );
  const cairnLock = JSON.parse(
    await readFile(join(pkgRoot, "package-lock.json"), "utf8"),
  );
  const compatPkg = JSON.parse(
    await readFile(join(pkgRoot, "..", "cairn-compat", "package.json"), "utf8"),
  );

  assert.equal(cairnPkg.version, CAIRN_VERSION);
  assert.equal(cairnLock.version, CAIRN_VERSION);
  assert.equal(cairnLock.packages?.[""]?.version, CAIRN_VERSION);
  assert.equal(compatPkg.version, CAIRN_VERSION);

  const home = await readFile(join(bundledAssets, "home.html"), "utf8");
  assert.doesNotMatch(home, /0\.5\.1/);
  assert.doesNotMatch(home, /1\.0\.0/);
  assert.doesNotMatch(home, /1\.1\.0/);
  assert.doesNotMatch(home, /1\.2\.0/);
  const escaped = CAIRN_VERSION.replaceAll(".", "\\.");
  assert.match(home, new RegExp(`Agent-OS ${escaped}`));
  assert.match(home, new RegExp(`v${escaped}`));
  assert.match(home, new RegExp(`for Cairn ${escaped}`));
  assert.match(home, new RegExp(`Cairn ${escaped} &middot; Linux`));
  assert.match(
    home,
    new RegExp(`Cairn ${escaped} &middot; Shared Context &middot; Local-only`),
  );
});

test("docs/assets SVGs stay version-locked with zero stale telemetry, CDNs, or emojis", async () => {
  const docsAssets = join(pkgRoot, "..", "..", "docs", "assets");
  const escaped = CAIRN_VERSION.replaceAll(".", "\\.");
  const diagramContracts = {
    "cairn-hero-architecture.svg": [
      /runDistilledOrHeal\(\)/,
      /DiffBaselineStore/,
      /frameId:backendNodeId/,
      /25\/32/,
      /32\.58x/,
      /87\.96%/,
    ],
    "cairn-agent-os-self-healing.svg": [
      /24h TTL/,
      /25\/32 PASS/,
      /Zero-Plaintext Atomic Store Gate/,
    ],
    "cairn-benchmarks-infographic.svg": [
      /1\.26 ms \/ 73 KB/,
      />R51</,
      /\+schema_drift probe: 132\.3ms/,
    ],
    "cairn-themes-and-security.svg": [
      /Control Menu/,
      /HostWriteBarrier/,
      /Linux PSS Quota/,
      /diff-baselines\.json/,
      /_NET_WM_ICON/,
    ],
    "cairn-vs-computer-use.svg": [
      /Computer Use/,
      /Raw Playwright/,
      /1\.34 ms p50/,
      /HostWriteBarrier/,
    ],
  };

  for (const [file, requiredPatterns] of Object.entries(diagramContracts)) {
    const svg = await readFile(join(docsAssets, file), "utf8");
    assert.match(svg, /^<svg\b[^>]*>[\s\S]*<\/svg>\s*$/, file);
    assert.match(svg, new RegExp(`v${escaped}`), `${file} version`);
    assert.doesNotMatch(svg, /v1\.2\.0/, `${file} stale v1.2.0`);
    assert.doesNotMatch(svg, /27\/32/, `${file} stale 27/32`);
    assert.doesNotMatch(
      svg,
      /<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i,
      `${file} external CDN tag`,
    );
    assert.doesNotMatch(
      svg,
      /\bhref=["']https?:\/\//i,
      `${file} external href`,
    );
    assert.doesNotMatch(
      svg,
      /url\(\s*["']?https?:\/\//i,
      `${file} external css url`,
    );
    assert.doesNotMatch(
      svg,
      /\p{Extended_Pictographic}/u,
      `${file} unicode emoji`,
    );
    for (const pattern of requiredPatterns) {
      assert.match(svg, pattern, `${file} missing ${pattern}`);
    }
  }
});
