# Changelog

Notable changes to Cairn, an independent Linux Chrome/CDP host derived from
ego lite (MIT, © CitroLabs). Cairn was formerly published as `ego-lite-linux`.

Cairn releases follow SemVer (`1.0.0+`; previously `0.N.M`). The harness API and the printed Skill guide keep
the upstream `2.2.1` version so they keep matching the ego-browser contract
Cairn implements; older `2.2.1-linux.N` packages came before the rename.

## 1.4.0 - 2026-12-06

- **Predictive Routing Cache & Escalation Demotion (`src/engine/router.ts`, `src/engine/fast-http-engine.ts`, `src/engine/hybrid-router.test.mjs`)**:
  - Added origin/path-aware `PredictiveRouteCache` in `HybridEngineRouter` so repeated dynamic routes jump directly to the learned optimal kernel without redundant Tier-0 probes, while supporting clean cross-route demotion back to lightweight kernels.
  - Hardened SPA/dynamic script escalation signals in `FastHttpDomEngine` with preserved fallback telemetry (`fast-http.test.mjs`).
- **4B Small-Model Closed-Loop Affordance & Shadow DOM Hydration Latency Peak Shaving (`src/linux/snapshot-ax.ts`, `src/driver/settle.ts`, `src/driver/page-waits.ts`, `src/driver/page-actions.ts`, `src/snapshot-result.ts`, `src/page-model.ts`)**:
  - Enriched accessible role/name affordance extraction (`snapshot-ax.ts`) and open `shadowRoot` interactive control detection in `settle.ts` (`armScript` + `armSettle` `ShadowRoot` test in `settle.test.mjs`), lifting local `Qwen3.5-4B` (`:11435`, `temp=0`, `9000` char cap, 5 tasks) closed-loop pass rate from **`3/5 (60%)` -> `5/5 (100%)`** (`7,296` total tokens, `1,490.62 ms` `browserMs` vs `@playwright/mcp` `4/5 (80%)` / `8,388.52 ms` `browserMs`).
  - Parallelized post-snapshot validation/backfill/document verification (`page-model.ts`, `snapshot-result.ts`), eliminated redundant post-snapshot and single-frame action `Target.getTargets` IPC round-trips (`#singleFrameTargets`), tuned progressive polling (`page-waits.ts`), and dispatched un-delayed click press/release concurrently (`page-actions.ts`), cutting `/shadow-dom-form` end-to-end latency from **`1,506.9 ms` -> `627.345 ms`** (`2.40x` speedup, beating `<= 650 ms` gate).
- **Verified `v1.4.0` Horizontal Benchmarks & Full-Stack Lockstep (`scripts/bench/artifacts/matrix-harness-latest.json`, `webarena-archetypes-latest.json`, `version.ts`, `assets/home.html`, `docs/assets/*.svg`)**:
  - Preserved **`16/16 (100%)`** on `webarena-archetypes` (`cairnCold` `48/48` `p50=97.405 ms`, `cairnWarm` `48/48` `p50=14.036 ms`, `6.94x` warm speedup), **`100%` (`6/6`)** covert prompt injection blocking (vs `50%` across competitors), and synchronized `1.4.0` across runtime, packages, `home.html`, SVG diagrams, docs, and benchmark harnesses.

## 1.3.0 - 2026-12-05

- **Generic HTTP-200 Bot/PoW Interstitial & Empty-DOM Escalation Hardening (`src/engine/fast-http-engine.ts`, `worker-spa-engine.ts`, `worker-spa-runtime.ts`, `bot-interstitial-escalation.test.mjs`)**:
  - Added domain-agnostic HTTP-200 bot/cookie/Anubis-PoW interstitial detection (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`) in `evaluateEscalationSignals()`, cleanly classifying `codeberg-explore` and `kernel-git` as `waf_or_challenge` without domain-specific hardcoding or bypass.
  - Added post-quiescence empty-DOM detection in `WorkerSpaEngine` so blank hydrated shells escalate automatically to Tier-2 (`crates-serde` escalated `fast-http -> worker-spa -> remote-cdp`, achieving `0` `empty_dom` false-greens).
- **Persistent Diff Baselines & Frame-Scoped Iframe/OOPIF Isolation (`src/linux/diff-baseline-store.ts`, `snapshot-diff.ts`, `snapshot-ax.ts`, `stale-heal.ts`, `host.ts`)**:
  - Added durable `DiffBaselineStore` (`diff-baselines.json`, atomic `0o700`/`0o600` persistence, LRU `64` entries, `24h` TTL, `2 MiB` cap) so incremental diff baselines survive host restarts.
  - Scoped diff keys and stale-ref heal fingerprints by `frameId` (`frameId:backendNodeId`) to eliminate cross-frame backend-node-ID collisions across same-process iframes and OOPIFs.
- **100-Run Self-Healing Playbook Benchmark & Fresh `v1.3.0` Artifacts (`scripts/bench/playbook-heal-100-bench.mjs`, `tests/bench/playbook-heal-100.test.mjs`, `scripts/bench/artifacts/playbook-heal-100-latest.json`, `live-web-latest.json`)**:
  - Added `npm run bench:playbook-heal` and `tests/bench/*.test.mjs` discovery in `npm test`.
  - Verified 100-run closed-loop execution (`Run 1` cold record `149.1 ms` -> `Runs 2-50` warm replay `1.49 ms` `p50` -> `Run 51` `401` auto-heal `125.2 ms` -> `Runs 52-100` warm replay `1.26 ms` `p50`, plus `schema_drift` `3`-violation heal in `132.3 ms`): **`32.58x`** amortized speedup (`429.1 ms` vs `13,980.0 ms` baseline), **`88.54x`** warm speedup (`1.34 ms` `p50`, `98/100` hits), and **`87.96%`** token savings (`59,196` tokens saved; `673 -> 68.96` tokens/run) with `0o700`/`0o600` zero-plaintext enforcement.
  - Re-verified 32-site online `live-web-bench` (`liveNetworkVerified: true`, Tier-2 `remote-cdp`): **`25/32` succeeded** (`24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` `escalated_ok`), `7` `waf_or_challenge` (skipped without bypass), **`0` `empty_dom`**, `0` `network_error`, `0` `timeout`; succeeded latency `mean 811.67 ms` / `p50 656.22 ms` / `p95 1950.61 ms`; `4,320 MB` est memory saved.
- **Automated Linux `.deb` Release CI & 19-Check `cairn doctor` (`.github/workflows/ci.yml`, `src/linux/doctor.ts`, `src/linux/doctor.test.mjs`)**:
  - Added automated tag-triggered GitHub Release packaging for `cairn` and `cairn-ego-compat` `.deb` artifacts plus `SHA256SUMS` checksums.
  - Expanded `cairn doctor` to `19` checks with `diff-baseline-store` and `bot-interstitial-escalation` diagnostics.
- **Full-Stack `1.3.0` Lockstep & Luminous Obsidian SVG Refresh (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`, `docs/assets/*.svg`, `README.md`, `README.zh-CN.md`)**:
  - Synchronized `CAIRN_VERSION`, package manifests, `home.html`, `assets.test.mjs`, upgraded Luminous Obsidian SVGs, bilingual READMEs, benchmark docs, and roadmap to `1.3.0`.

## 1.2.0 - 2026-12-05

- **Plugin CI & Skill Script Sync (`plugins/cairn/skills/ego-browser/scripts/`, `plugins/cairn/tests/claude-plugin-mode-isolation.test.mjs`)**:
  - Synchronized `plugins/cairn/skills/ego-browser/scripts/build-deb.sh` and `install-linux.sh` with the canonical root packaging/install scripts and aligned guide assertions (`40/40` `plugins/cairn` tests passing).
- **Priority + Round-Robin + Aging Semaphore (`src/linux/locks.ts`, `src/linux/locks.test.mjs`)**:
  - Upgraded `Semaphore` (`PriorityAgedSemaphore`) with `interactive` / `normal` / `bulk` priority lanes, round-robin fairness across `spaceKey` tenants, configurable `agingWindowMs` anti-starvation promotion, and queue telemetry (`SemaphoreStats`).
- **Linux PSS Quotas, `60s/120%` Background Tab Auto-Reclaim & Profile Template Copy (`src/linux/task-spaces.ts`, `src/linux/profiles.ts`, `task-spaces-quota.test.mjs`, `profiles.test.mjs`)**:
  - Added `/proc/<pid>/smaps_rollup` PSS quota reading (`readProcessPssBytes()`, `readProcessTreePssBytes()`), `selectReclaimableBackgroundTabs()` for `60s` idle + `120%` threshold automatic background-tab reclaim, and `copyProfileTemplate()` for clean profile template cloning.
- **MCP `task_space` Quota/Bundle Normalization & `auth_state` Coverage (`src/mcp/runtime.ts`, `src/mcp/runtime.test.mjs`)**:
  - Normalized `task_space` creation `quota` (`maxTabs`, `maxMemoryMb`, `maxDownloads`), `isolation`, `cookieBundle`, and `authState` options inside `creationOptions()` / `McpRuntime`, with expanded `auth_state` import/export and strict-policy E2E coverage.
- **Verified 32-Site Online `live-web-bench` v2 Baseline (`scripts/bench/artifacts/live-web-latest.json`, `scripts/bench/README.md`)**:
  - Executed online 32-site public-web routing baseline across `6` categories (`liveNetworkVerified: true`, Tier-2 `remote-cdp`, `--require-network --timeout-ms 12000`): **`27/32` succeeded** (`84.4%` — `26` Tier-0 `fast-http`, `1` Tier-1 `worker-spa`), `5` `waf_or_challenge` (skipped without bypass), `0` `network_error`, `0` `timeout`; succeeded latency `mean 601.15 ms` / `p50 595.68 ms` / `p95 1200.22 ms`; `4,815 MB` est memory saved; `byCategory`: `static-ssr 5/5`, `docs 7/7`, `spa 6/6`, `dev-platform 4/5`, `registry 4/5`, `status-page 1/4` (honestly noting the 5 WAF sites and 2 HTTP-200 JS bot interstitials: `codeberg-explore` and `kernel-git`).
- **Full-Stack `1.2.0` Release Lockstep (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`, `docs/release.md`, `README.md`, `README.zh-CN.md`, `docs/assets/*.svg`)**:
  - Synchronized `CAIRN_VERSION`, package manifests (`cairn` & `cairn-compat` / `cairn-ego-compat`), `home.html`, Linux `.deb` release artifacts (`cairn_1.2.0_amd64.deb`, `cairn-ego-compat_1.2.0_amd64.deb`), bilingual READMEs, roadmap, and architecture/benchmark SVGs to `1.2.0`, enforced by `src/linux/assets.test.mjs`.

## 1.1.0 - 2026-12-05

- **Persistent Self-Healing Causal API Playbooks (`src/engine/causal-playbook-store.ts`, `causal-playbook-store.test.mjs`)**:
  - Added `CausalPlaybookStoreV2` with atomic `0o700` directory / `0o600` file persistence under `$EGO_LINUX_STATE_DIR/playbooks-api/`, strict ID validation (`/^[A-Za-z0-9._-]{1,96}$/`), Fail-Closed `assertZeroPlaintextPlaybook()` secret gate (blocking `cookie`/`set-cookie`, un-placeholdered headers/keys/queries, JWT/`ghp_`/`sk-`/`AKIA`/literal `Bearer`, and invalid `{{cred:...}}` refs with zero bytes written), and recursive `validateResponseAgainstSchema()`.
  - Added `runDistilledOrHeal()` orchestrating browserless cache-hit execution (`>= 20x` speedup vs recorded browser flow), automatic fallback `reRecord` + re-distillation + version-bumped overwrite healing on `401`/`403`/`410`/`status_mismatch`/`schema_drift`/`missing_extractor`, and strict `autoHeal: false` fail-closed semantics (`19/19` causal tests pass).
- **MCP 17-Tool Zero-Break Exposure (`src/mcp/tools.ts`, `src/mcp/runtime.ts`, `src/mcp/runtime.test.mjs`)**:
  - Preserved exact `17`-tool surface (`8` readonly tools, `additionalProperties: false`, `assertSafeToolSurface()` clean) while exposing `enginePreference` (7-value enum on `task_space` & `navigate`), speculative CoW `tabs` actions (`fork`, `fork_inspect`, `fork_commit`, `fork_discard` + `writeBarrier`, `speculativeBranchId`, `mutationIds`, `discardAfterCommit`), and `playbook` causal API actions (`api_list`, `api_inspect`, `api_delete`, `api_run`, `origin`) using host-only `credentialProvider` injection.
- **Firefox 136.0 BiDi Hardening & Live E2E (`src/engine/firefox-bidi-engine.ts`, `scripts/firefox-bidi-e2e.mjs`)**:
  - Fixed unset-SameSite HTTP/HttpOnly cookie dropping via safe normalization in `dehydrate()`, isolated `storageKey` (`userContext` + `sourceOrigin`) cookie partitioning, graceful fallback when Firefox 136 lacks `network.addDataCollector`, headless/debugging flags preservation with `-profile`, `1500ms` SIGTERM wait, and retried temp profile cleanup.
  - Added `npm run firefox-bidi:e2e`, verified live against `/usr/bin/firefox` (`Mozilla Firefox 136.0`: navigate, snapshot, act, evaluate, network, bidirectional `FirefoxBiDi <-> FastHttp` HttpOnly cookie migration, `0` tracked/zombie PIDs, `0` leftover temp dirs) with graceful `status: "skipped"` exit `0` when Firefox is absent (`--require-firefox` exits `2`).
- **Out-of-Process `ExternalProcEngine` Reference Kit (`scripts/external-proc-template.mjs`, `scripts/external-proc-selfcheck.mjs`, `docs/external-proc-protocol.md`)**:
  - Added zero-dependency `cairn-ext-v1` template over both stdio NDJSON and Unix sockets, protocol specification, and `npm run external-proc:check` self-check validating dual transports, sanitized env isolation, socket cleanup, and `0` zombie PIDs.
- **Generic Pre-Flight Signal Cleanup & 32-Site Live-Web Bench v2 (`src/engine/fast-http-engine.ts`, `scripts/bench/live-web-bench.mjs`)**:
  - Eliminated false-positive Tier-2 escalations in `evaluateEscalationSignals()` (title/status-gated `just_a_moment`, URL-hostname-only `figma.com`, `<script>`/`<canvas>`-gated WebGL/Three.js, structural rich-text editor detection) and expanded generic empty SPA mount selectors (`#__nuxt`, `#svelte`, `#sveltekit`, `#___gatsby`, `#gatsby-focus-wrapper`, `<app-root>`).
  - Scaled `live-web-bench.mjs` to `32` public no-auth targets across `6` archetypes (`static-ssr`, `docs`, `dev-platform`, `registry`, `spa`, `status-page`), adding SSRF-validated `--url-file`, `--category`, `--compare-engines`, and `byCategory` JSON reporting.
- **Milestone 2 Full-Stack `1.1.0` Release Lockstep (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`)**:
  - Synchronized `CAIRN_VERSION`, package manifests (`cairn` & `cairn-ego-compat`), `home.html`, engine `User-Agent` headers, and Linux `.deb` artifacts (`cairn_1.1.0_amd64.deb`, `cairn-ego-compat_1.1.0_amd64.deb`) to `1.1.0` with automated lockstep regression checks in `src/linux/assets.test.mjs`.

## 1.0.0 - 2026-12-04

- **Phase 6A — Pluggable `CairnEngine` SPI, Tier-0 `FastHttpDomEngine`, and Stateful Chrome Escalation (`src/engine/spi.ts`, `fast-http-engine.ts`, `chrome-cdp-engine.ts`, `escalation.ts`, `router.ts`)**:
  - Added the high-level `CairnEngine` SPI (`navigate`, `snapshot`, `act`, `network`, `dehydrate`, `hydrate`, `fork`, `inspectEscalation`) alongside `ChromeCdpEngine` (`sessionStateHydrate`) and Tier-0 zero-Chrome `FastHttpDomEngine` (streaming HTML/DOM, CSS visibility, inline JSON/RSC extraction, native `TaintBit` v1, monotonic `epoch` DOM-delta).
  - Implemented Pre-Flight routing, escalation sentinels, and the `PortableSessionBundle` hydration pipeline (`HttpOnly` cookies, pre-JS `localStorage`/`sessionStorage`, and native input draft replay) verified by `npm run bench:engine` and `npm run engine:e2e`.
- **Phase 6B — Process-Isolated `WorkerSpaEngine`, 2D Layout/Occlusion, and Out-of-Process `ExternalProcEngine` (`src/engine/worker-spa-engine.ts`, `worker-spa-runtime.ts`, `worker-spa-dom.ts`, `layout-2d.ts`, `external-proc-engine.ts`)**:
  - Built Tier-1 process-isolated `WorkerSpaEngine` (`child_process.fork` + `--max-old-space-size` + stripped env + `node:vm` realm + host SSRF/CookieJar proxy + deterministic `Quiescence`).
  - Added pure-TS 2D box/Stacking-Context AABB layout (`layout-2d.ts`: Flex/Grid/`getBoundingClientRect`, Latin/CJK char-width table, modal occlusion, hidden-text taint) and out-of-process NDJSON `ExternalProcEngine` (`cairn-ext-v1` over `stdio` & `unix` socket), verified by `npm run bench:spa` and `npm run worker-spa:e2e`.
- **Phase 6C — Speculative CoW `fork()`, `HostWriteBarrier`, `CausalApiTap`, and `RemoteCdpEngine` / `FirefoxBiDiEngine` (`src/engine/write-barrier.ts`, `causal-api-tap.ts`, `remote-cdp-engine.ts`, `firefox-bidi-engine.ts`, `ws-lite.ts`)**:
  - Added sub-5 ms pooled VM `WorkerSpaPage.fork()` paired with non-idempotent network `HostWriteBarrier` (`POST`/`PUT`/`PATCH`/`DELETE` capture, `discardFork` isolation, and `HttpOnly`-aware `commitWriteBarrierMutations` replay).
  - Added kernel-side `CausalApiTapRecorder` and SSRF-guarded browserless `distillApiPlaybook` / `executeDistilledPlaybook`, zero-dependency RFC 6455 `RemoteCdpEngine` (`/json/version` WS), W3C WebDriver BiDi `FirefoxBiDiEngine`, and `createQuadEngineRouter`, verified by `npm run bench:corpus` and `npm run phase6c:e2e`.
- **Milestone 1 Full-Stack `1.0.0` Release Lockstep (`src/version.ts`, `package.json`, `package-lock.json`, `cairn-compat/package.json`, `assets/home.html`, `skills/ego-browser/scripts/build-deb.sh`)**:
  - Synchronized `CAIRN_VERSION`, package manifests (`cairn` & `cairn-ego-compat`), `home.html`, and engine `User-Agent` strings (`FastHttp`, `WorkerSpa`, `ExternalProc`) to `1.0.0` with automated lockstep assertions in `src/linux/assets.test.mjs`.
  - Added `npm run bench:live` script in `package/cairn/package.json` and hardened `skills/ego-browser/scripts/build-deb.sh` with `dist/out/host.js` and `dist/out/worker-spa-runtime.js` build assertions.

## 0.5.1 - 2026-12-04

- **Fix Chrome 152 Native Three-Dot (`⋮`) Menu Crash (`src/linux/index.ts`, `src/linux/open.test.mjs`)**:
  - Root cause: `openLinuxWindow()` previously opened the primary `"Cairn"` window in an `ephemeral` off-the-record CDP `BrowserContext` under `--no-startup-window`, which triggered a deterministic `SIGSEGV` (`cr2=0x58`) in Chrome for Testing 152 when opening the native AppMenu, causing Cairn's crash supervisor to restart Chrome immediately.
  - `openLinuxWindow()` now opens `"Cairn"` in Chrome's default persistent `{ isolation: "shared" }` context (automatically migrating empty/home-only legacy ephemeral `"Cairn"` spaces and falling back cleanly when `EGO_POLICY_DENIED` disables shared isolation in `strict` mode), and propagates all 6 resolved themes (`isResolvedTheme`) instead of only `dark`/`light`.
- **Redesigned Cinema Top-Right Cairn Control Menu (`package/cairn/assets/home.html`, `src/linux/assets.test.mjs`)**:
  - Added a persistent top-right three-dot control trigger (`#app-menu-btn`, shortcut `M`) and glassmorphic popover (`#app-menu-popover`, `role="menu"`) across all 5 Command Deck views, housing the 7-mode Studio Theme orb strip, 3-tier Cognitive Budget switcher (`Lite 450` / `Balanced 1200` / `Pro 3000`), Workspace View switcher (`1`–`5`), Power Actions (`Command Palette`, copy MCP JSON, `cairn doctor`, active theme CLI), full keyboard roving focus (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Escape`), and WCAG `>= 4.5:1` contrast across all 6 themes.
- **Desktop & Runtime Window Icon Refresh (`skills/ego-browser/scripts/install-linux.sh`, `skills/ego-browser/scripts/build-deb.sh`, `package/cairn/assets/set-window-icon.py`)**:
  - `install-linux.sh` now installs all hicolor sizes (`scalable/apps/cairn.svg` + `128x128`, `256x256`, `512x512` PNGs) and refreshes `gtk-update-icon-cache` + `update-desktop-database` so user-level icons never shadow system icons with stale releases.
  - `build-deb.sh` now ships `DEBIAN/postinst` and `DEBIAN/postrm` maintainer scripts to refresh system hicolor icon and desktop caches automatically on install/upgrade/remove.
  - `set-window-icon.py` clamps `_NET_WM_ICON` payloads within X11's 16-bit 65,535-word (`262,140`-byte) request length cap (`cairn-128.png`) so runtime X11 window icons never fail silently.

## 0.5.0 - 2026-12-04

- **Flagship Brand Logo ("Luminous Obsidian Waystone")**:
  - Redesigned `package/cairn/assets/cairn.svg` and `docs/assets/cairn.svg` (byte-identical) as a sculpted 3-tier faceted obsidian-titanium monolith with optical rangefinder aura, luminous cyan-emerald plasma bridge, and zenith beacon diamond (`viewBox="0 0 512 512"`, zero external assets).
  - Generated 2x Lanczos supersampled transparent-corner RGBA icons (`cairn-128.png`, `cairn-256.png`, `cairn-512.png`) and updated `skills/ego-browser/scripts/build-deb.sh` to install full hicolor PNG + scalable SVG desktop/window icons.
- **6 Curated Studio Themes + Chrome MV3 Shell Sync (`src/linux/theme.ts`, `assets/chrome-theme*`, `src/run.ts`)**:
  - Expanded theme support from 2 basic modes to **6 curated WCAG >= 4.5:1 themes** (`dark` Obsidian, `light` Alabaster, `aurora` Aurora, `amber` Noir Gold, `crimson` Velvet Rose, `paper` Sandstone) plus `system` auto-follow.
  - Added 4 new bundled Chrome MV3 theme extensions (`chrome-theme-aurora`, `chrome-theme-amber`, `chrome-theme-crimson`, `chrome-theme-paper`) and upgraded `chrome-theme` + `chrome-theme-light` (`manifest version 2.0.0`) so tab strips, toolbars, and new-tab chrome stay synchronized with page themes via `cairn theme <mode>` or `#theme=<mode>`.
- **Cinema Command Deck Home UI/UX (`package/cairn/assets/home.html`)**:
  - Full visual and UX redesign guided by `ui-ux-pro-max`: volumetric atmospheric canvas, sculpted left navigation rail (`>=44px` hit targets, uniform `1.6px` stroke SVGs), Bento overview hero with live telemetry HUD and copyable CLI snippets, interactive 7-tool `#agent-os` Studio with animated `Lite / Balanced / Pro` cognitive budget gauge, dedicated `#themes` Studio featuring 7 live miniature Chrome-window preview cards, Zero-CDN SVG `#architecture` pipeline, `#security` policy matrix, `Cmd/Ctrl+K` Command Palette (`<dialog>` focus trap + `Escape` focus restore), and complete `prefers-reduced-motion` + WCAG `>= 4.5:1` (`>= 4.78:1` minimum across all 6 themes) compliance.
- **Glassmorphic Agent Telemetry HUD (`src/overlay-design.ts`)**:
  - Upgraded the in-page read-only telemetry pill and DOM highlight with frosted obsidian glass (`backdrop-filter: blur(14px) saturate(140%)`), semantic 4-state luminous indicators (`#64D2FF` planning, `#34D399` acting, `#F5B041` blocked), light-mode porcelain glass inversion, and reduced-motion support without polluting host `:root` variables.

## 0.4.0 - 2026-12-04

- **Agent-OS Cognitive Super-Browser (`package/cairn/src/agent-os/`)**:
  - `page.sense({ profile: "lite" | "balanced" | "pro", autoDismiss })`: deterministic sub-50ms page archetype classification, obstacle detection, form schema extraction, live API discovery, hidden prompt-injection scanning with boundary escaping, human-gate detection (clean handoff, never bypasses), and tier-adaptive compact digests (`<= 450` tokens in `lite` profile).
  - `page.discoverApis()` / `page.queryApi()`: automatic XHR/fetch/GraphQL JSON schema inference, analytics noise filtering, field projection, and defensive secret stripping.
  - `page.extract({ mode, fields, paginate, maxItems, maxTokens })`: deterministic API-first -> JSON-LD -> Table -> Repeating-Card -> Clean Article Markdown extractor with built-in multi-page auto-pagination and deduplication in one call.
  - `page.actIntent()`, `page.smartFill()`, and `page.dismissObstacles()`: natural intent target scoring with ambiguity safety gate, safe non-destructive obstacle shield (strictly refusing payment/delete/auth/CAPTCHA dialogs), semantic form auto-mapping with credential redaction and validation error reporting, and transactional post-condition verification.
  - `task.playbook()` / `page.runPlaybook()`: parameterized zero-turn deterministic Playbook compiler, `0o600` atomic store, built-in playbooks, and self-healing runner preserving `{{cred:...}}` host-side secret resolution.
  - `task.parallel({ urls, mode, maxConcurrency, maxTokens })`: single-call multi-page parallel fan-out with strict `http`/`https` scheme validation, bounded concurrency, and guaranteed tab cleanup.
  - `page.diagnose()`: per-space action history ring buffer, stuck-loop detection, human-gate handoff recommendations, and concrete next-call recovery plans.
- **MCP Super-Surface (17 tools)**: adds `sense`, `extract`, `playbook`, `parallel`, and `diagnose`, plus backward-compatible enhancements to `act`, `fill_form`, and `network`, maintaining `assertSafeToolSurface` and `CAIRN_MCP_READONLY=1` read-only enforcement.
- **Same-Space RWLock Priority Scheduler (`src/linux/host.ts`)**: concurrent read-only operations inside one task space (`EGO_SPACE_READ_CONCURRENCY`, default 6), exclusive write serialization, and `interactive > normal > bulk` priority with aging.
- **CLI E2E Parity & Benchmarks**: `cairn nodejs --sdk-path <bundle>` and `-e`/`--eval` support in `src/run.ts`; upgraded Agent-OS telemetry view in `assets/home.html`; deterministic 6-scenario `npm run bench:agent` and `npm run agent-os:e2e` suites.

## 0.3.0 - 2026-12-04

- Action receipts carry DOM-delta diffs: `diff:true` (or `CAIRN_ACTION_DIFF=1`)
  attaches `{diff,diffText}` to high-level action receipts, so an agent can see
  what an action changed (for example a captured `alert`) without a second
  snapshot.
- `page.batch(steps)` runs an ordered action pipeline in one call and returns
  `{total,completed,results}`; a failing step stops the pipeline at that step.
- `page.snapshot({budgetKb})` accepts a budget in kilobytes and maps it to a
  token budget (KB × 250, clamped to 200–32000); an explicit `maxTokens` still
  wins.
- `page.waitForNetworkResponse(pattern, options?)` waits for a matching
  XHR/fetch response and returns its metadata and body, for network-first
  extraction of JSON APIs.
- Parallel reads across task spaces: independent `Page` reads can run
  concurrently; the Skill guide documents the pattern.
- `page.prewarm()` warms a page before acting — a viewport snapshot plus a short
  settle — and resolves `{warmed, ms, contentLength}` instead of throwing.
- Cross-process workspace locks: `workspaceLock()`, `workspaceRenew()`,
  `workspaceUnlock()` and `workspaceLocks()` provide name-keyed locks with TTL,
  `waitMs` polling, stale-holder reclaim and a `fence` counter. A waiting
  acquire runs on its own queue lane, so a peer's release or renew is not
  blocked behind the wait. SDK-only, so the MCP surface stays at 12 tools.
- This release line also ships the 0.2.6 layered graphite theme (dark
  `#18181A/#222224/#2C2C2E`) with semantic borders, info color `#64D2FF` and
  state chips.
- Documentation: README, Skill guide, `docs/mcp.md` and `AGENTS.md` describe the
  new APIs.

## 0.2.6 - 2026-12-04

- Persist the page theme across shell restarts: the bundled home page now
  prefers `?theme=light|dark` over localStorage and system, rewrites the query
  to the resolved value 200 ms after a click, and seeds localStorage from a
  valid query. A fast Chrome restart therefore no longer falls back to the
  system palette when the `file://` localStorage write has not reached disk.
- `cairn open` adds `theme=<resolved>` to the home URL alongside the telemetry
  parameters, the host stages that URL into every home tab before a theme
  restart, and the crash-recovery store accepts the bundled `home.html` file
  URL (with its query) while still rejecting other `file:` URLs.
- Layered graphite theme: dark `#18181A/#222224/#2C2C2E` with semantic borders, info color `#64D2FF`, and card hover `rgba(255,255,255,.15)` to avoid rainbow.
- Semantic borders: cards use `--border` only; nav active tint `15% accent`; buttons `.btn-primary/.btn-secondary/.btn-danger/.btn-success`.
- State chips: `.chip-success/.chip-warn/.chip-danger/.chip-info` for `Host ready` and similar.
- Light muted `#6E6E73` (contrast 4.65:1 vs `#F5F5F7`).
- Chrome shell follows page light/dark (both themes synced).

## 0.2.4 - 2026-12-04

- Fix theme switching when the host process environment carries a one-launch
  override: a restart now loads the shell the host just resolved instead of
  re-parsing `CAIRN_THEME`/`EGO_THEME` from the process env, so clicking Light
  no longer relaunches the dark extension. The restart child env drops both
  variables, and `currentShell` only advances after a successful restart.
- Bump to 0.2.4.

## 0.2.3 - 2026-12-04

- Fix shell theme switching: the preference order is now explicit (`CAIRN_THEME`
  > `theme.json` > system), only the exact local `home.html#theme=...` fragment
  > can request a restart, and a request that resolves to the running shell does
  > not restart Chrome. Requests made during recovery are replayed instead of
  > being dropped, and the home page clears the fragment after the host sees it
  > so reloads and later navigations cannot replay the switch. `CAIRN_THEME`
  > launches also seed the home page, so a forced dark/light screenshot shows a
  > matching cockpit instead of the system choice. `system` now falls back to the
  > GTK theme name when GNOME has no `color-scheme` key, so the shell matches the
  > light/dark value Chrome reports to the page.
- Enlarge the cockpit typography: 15 px body text at 1.55 line-height, 34 px
  titles, 16 px card titles, 20 px section titles, 13 px telemetry, 12 px
  labels and 44 px command input, with 36 px theme buttons for easier clicking.
- Bump to 0.2.3.

## 0.2.2 - 2026-12-04

- Sync the Chrome tab strip and toolbar with the page theme: a bundled light
  MV3 theme (`chrome-theme-light`) joins the dark one, and the host picks the
  directory from `theme.json` (`system` follows the GNOME color-scheme and
  defaults to dark).
- Clicking System/Light/Dark on the home page writes the preference and
  restarts Chrome into the matching shell through the recovery path, so the
  host and spaces stay alive without touching the crash counter or the
  restart circuit breaker. `CAIRN_THEME_SWITCH=0` keeps the switch page-only.
- Add `cairn theme [system|light|dark]`; `CAIRN_THEME` overrides the stored
  mode for one launch so screenshots can capture both shells.

## 0.2.1 - 2026-12-04

- Add a System/Light/Dark theme switch to the cockpit home page. The choice is
  stored in `localStorage`, the first frame follows `prefers-color-scheme` with
  no flash, System mode tracks OS changes live, and the rail segmented control
  supports arrow keys and a 300 ms crossfade that respects reduced motion.
- Restyle both palettes on the Neon token set (dark `#0A0A0C`, light
  `#F5F5F7`), with glass blur, a 40 px grid, accent focus rings and monospace
  telemetry; the bundled Chrome theme matches the new dark frame colours.
- Drop the `?theme=` query override: the host no longer appends `theme=dark`
  and the Runtime panel reports the resolved theme instead.

## 0.2.0 - 2026-12-04

- Expand the MCP server to 12 browser tools, including the `auth_state` tool and
  `isolation`, `quota` and `profile` parameters.
- Observe page network traffic (`Page.network()` / `Page.responseBody()`), recurse
  into OOPIF and same-process iframes during snapshots, compress text-heavy lists,
  tables and definition lists into semantic lines, and add diff snapshots.
- Recover crash state; add per-space isolation, quotas and per-account locks;
  enforce the action policy, encrypted credentials and taint tracking; export and
  import authenticated state.
- Make Cairn an independent project: `CAIRN_*` is the primary environment prefix
  (`EGO_*` keeps working through an alias layer), and `ego-browser` moves to the
  separate `cairn-ego-compat` compatibility package.
- Ship a full-width cockpit home page with four-view navigation, a Chrome theme
  extension, the Neon icon and `_NET_WM_ICON` window icons.
- Add `cairn --version` (`-v` and `version` also work) and print `cairn 0.2.0`.
- Document the default security policy, credentials, isolation and audit in
  SECURITY.md; add the MCP reference in `docs/mcp.md`, the install, upgrade,
  rollback and signing guide in `docs/release.md`, and a Chinese README
  (`README.zh-CN.md`).

## 0.1.0 — 2026-12-03

- Rename the project to **Cairn**; the GitHub repository is now
  `tomato991/cairn-browser` (formerly `tomato991/ego-lite-linux`, URLs
  redirect).
- Add the `cairn` command as the primary CLI; `ego-browser` remains a
  compatible alias for every subcommand.
- Ship a new stacked-stone Cairn icon (`docs/assets/cairn.svg`) and a `Cairn`
  desktop entry that runs `cairn open %u`.
- The `.deb` is now `cairn` `0.1.0` and installs `/usr/bin/cairn`; set
  `CAIRN_DEB_COMPAT_ALIAS=1` to add `/usr/bin/ego-browser`.
- MCP `serverInfo.name` is `cairn`; README examples use `cairn mcp`.
- Kept unchanged: `globalThis.ego`, the 16 helper methods, the
  `role "name" [ref=N]` snapshot format, the `EGO_*` environment variables and
  the upstream CitroLabs attribution.

## 2.2.1-linux.3 — 2026-12-03

- Add structured locator fingerprints (`role`, name, landmark path, id/testid)
  with unique-only stale-ref self-healing; ambiguous matches return candidates
  instead of guessing.
- Recurse into out-of-process iframes (OOPIF) during snapshots, including nested
  frames; child refs carry their `frameId`.
- Compress text-only table rows, list items and definition lists into semantic
  lines; full table snapshots drop about 61% of tokens with refs preserved and
  legacy output unchanged.
- Add Chrome version policy (supported majors 140–170) and `ego-browser doctor`
  with `--json` and `--strict`.
- Add encrypted auth-state export/import (cookies, localStorage,
  sessionStorage, AES-GCM, `0600`).
- Add a minimal read-only agent overlay (`page.overlay()` / `page.clearOverlay()`).
- Add set-of-marks screenshot annotations (`screenshot({ marks: true })`).
- Fix per-profile cleanup and per-instance recovery after the host restarts.

## 2.2.1-linux.2

- Add snapshot modes (`full`, `interactive`, `text`), viewport-first capture and
  `maxTokens` with an explicit truncation notice.
- Add diff snapshots and stable page refs; navigation falls back to a full
  snapshot.
- Add settle detection, actionability checks and structured stale-ref reasons.
- Add network observation (`page.network()`, `page.responseBody()`) with query
  and header redaction.
- Add a dependency-free MCP stdio server with 11 browser tools.
- Add a crash supervisor: `kill -9` recovery for Chrome and the host restores
  spaces, tabs and active tab, and reports old refs as stale.
- Add isolation modes (shared, ephemeral, process-per-profile) with per-space
  queues, quotas, account locks and encrypted cookie bundles.
- Add the host-side policy engine: origin and action classes, confirm flow,
  credential references and taint tracking.
- Add the fixture benchmark harness with token and latency baselines.
- Security: default-deny for downloads, uploads, dialogs and permissions; JSONL
  audit log; private download directories.

## 2.2.1-linux.1

- First packaged Linux release: a persistent host that owns Chrome over
  `--remote-debugging-pipe`, task spaces, disabled-by-default headless mode,
  proxy detection, AX-tree snapshots and the `ego-browser` CLI
  (`nodejs`, `open`, `stop`, `skill`, `status`).
- Add `install-linux.sh`, the `.deb` builder and the desktop entry.
