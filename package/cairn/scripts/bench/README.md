# Cairn Benchmark Suite & Token Metrics (`v1.4.0`)

<div align="center">

<img src="../../../../docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.4.0 Verified Benchmarks Infographic" width="100%" />

</div>

Phase 1-6 benchmarks of [`docs/roadmap-linux-agent-browser.md`](../../../../docs/roadmap-linux-agent-browser.md): reproducible fixture, Agent-OS, Tri-Tier kernel, CoW `fork()`, causal API replay, and live public-web routing harnesses.

## Suite Commands (Run from `package/cairn`)

```sh
npm run bench                     # build + fixture run, writes artifacts/latest.json
npm run bench:agent               # 6-scenario Agent-OS benchmark (legacy vs 0.3.0 vs 0.4.0)
npm run bench:engine              # Phase 6A Tier-0 FastHttp vs Chrome escalation benchmark
npm run bench:spa                 # Phase 6B Worker-SPA Quiescence, 500-node Layout2D, ExternalProc
npm run bench:corpus              # Phase 6C 100-case corpus, <5ms CoW fork, API replay & 300-ctx RSS
npm run bench:playbook-heal       # 100-run self-healing CausalPlaybookStoreV2 curve (R51 401 + schema_drift)
npm run bench:live                # Live public-web routing benchmark (32 sites, 6 categories, direct)
npm run bench:matrix              # Horizontal 3-group comparison: Cairn vs Playwright/Chromium/@playwright/mcp/Vision/Qwen
npm run bench:webarena            # WebArena-Verified multi-domain archetypes & live/Online-Mind2Web adapter
npm run bench -- --only tokens    # token measurement only
npm run bench -- --quick          # 5 samples, 1 warmup, for CI smoke
npm run bench:update              # full run, also rewrites baseline.json
npm run bench:check               # quick run + compare against baseline.json
node scripts/bench/compare.mjs current.json baseline.json
```

Related real-browser & engine E2E verification commands:

```sh
npm run e2e                       # real Chrome fixture E2E
npm run agent-os:e2e              # real Chrome 7-pillar Agent-OS E2E
npm run engine:e2e                # Phase 6A real Chrome stateful escalation E2E
npm run worker-spa:e2e            # Phase 6B 8-scenario Worker-SPA + Chrome + ExternalProc E2E
npm run firefox-bidi:e2e          # real Firefox 136 BiDi + FastHttp HttpOnly cookie migration E2E
npm run external-proc:check       # ExternalProc cairn-ext-v1 stdio & Unix socket self-check
npm run phase6c:e2e               # Phase 6C RemoteCDP WS + BiDi + Fork Write-Barrier + Causal API E2E
```

Options for `bench` (`run.mjs`): `--only startup|ops|tokens|workflows` (comma separated), `--fixtures list,form,...`, `--iterations N`, `--warmup N`, `--cold-runs N`, `--quick`, `--out PATH`, `--json`, `--update-baseline`. Environment: `EGO_BENCH_TOKENIZER="<cmd>"` (stdin gets the snapshot text, stdout an integer or `{"tokens":n}`, 10 s timeout, cached by sha256) and `EGO_BENCH_KEEP=1` to keep the temporary state directory.

## CPU-Load & Timing Sensitivity (`bench:corpus` / `bench:spa`)

> **Quiet-Host Requirement:** Both `bench:corpus` (`corpus-bench.mjs`) and `bench:spa` (`spa-bench.mjs`) enforce strict millisecond `p95` latency assertions (`WorkerSpaPage.fork()` `p50 < 5 ms` / `p95 < 5 ms`, and 500-node `computeLayout2d` `p95 <= 10 ms`) alongside 300-context concurrency RSS checks. Running them concurrently with heavy parallel builds, Chromium/Firefox E2E suites, or saturated CPU cores can cause OS scheduler jitter and transient `p95` assertion failures. Run `bench:corpus` and `bench:spa` on an uncontended host.

## Isolation (`run.mjs` & `agent-bench.mjs`)

The fixture runner always forces headless mode and `EGO_CHROME_PROXY=http://127.0.0.1:9` with `EGO_CHROME_PROXY_BYPASS=127.0.0.1,localhost`, so fixture traffic stays direct while every other host fails through a dead proxy. Before measuring, it fetches `http://bench-canary.invalid/` from the page; if that succeeds the run exits `2`. Each run uses temporary `EGO_LINUX_STATE_DIR`, `EGO_BROWSER_STATE_DIR`, and workspace directories, and stops the host and the fixture servers on exit (including `SIGINT`/`SIGTERM`).

## Metrics

- `cold_start`: spawn the CLI until the first task space returns, fresh state directory per run (default 5; `baseline.json` median `365 ms`).
- `warm_cli_start`: an empty CLI round while the host is already running (20; `baseline.json` median `54 ms`).
- Ops, each summarised with `n/min/median/p95/max/noise/samples`: `task_space.create`, `page.new`, `rpc_noop`, and per fixture `goto`, `snapshot.first`, `snapshot.next`, `click`, `snapshot.after_action`, `screenshot`, plus `snapshot.mode.full|interactive|text.<fixture>`. `noise` is the relative range `(max-min)/median`; above `0.5` the sample is flagged `unstable`.
- Tokens: `full_page` and `only_within_viewport` per fixture and per snapshot mode (`legacy`, `full`, `interactive`, `text`), with `chars/bytes/lines/refs`, `tokens_v1` (heuristic-v1), and `tokens_b4` (UTF-8 bytes / 4). `tokens_external` is present only when a tokenizer command is configured; different tokenizers are never compared with each other. Ops also record `snapshot.mode.<mode>.<fixture>` first-snapshot timings and `snapshot.diff.<fixture>` (`5.72-6.47 ms` median on SPA/form in `baseline.json`); the report carries the resulting full/diff token counts and savings. A quality phase records settle waits/timeouts, blocked clicks, and heal attempt/success/ambiguous/miss/wrongClick on the settle, actionability, and stale fixtures.
- Workflows: form fill, SPA route changes, and a table row action. `naive_total` is the sum of a full snapshot after every action; `ideal_total` is the first snapshot plus the token count of lines that are new in later snapshots; `diff_potential = 1 - ideal/naive`.

`heuristic-v1`: English words `ceil(length/5)`, digit runs `ceil(length/3)`, whitespace runs `1`, ASCII punctuation `1`, CJK `1.3`, other non-ASCII `2`, total rounded up. It is an estimator for comparison, not a tokenizer claim.

## Baseline and comparison

`--update-baseline` writes `baseline.json` with fixture hashes, token stats, and, per machine id, latency medians and p95. A baseline is never written by a normal run. `compare.mjs` exits `3` on a fixture hash mismatch, `1` when a token grows more than `5%` or a snapshot p95 grows more than `20%` and `25 ms`, and prints warnings (not failures) when another metric grows more than `30%` and `50 ms`. Latency is skipped when the machine id differs or the current sample count is below `10`.

## Fixtures

`list` (200 links plus repeated nav/aside/footer), `form` (12 fields), `table` (100x6 with row buttons), `spa` (pushState routes from `/api/items`, fixed 50 ms render), `iframe` (same-origin plus a cross-site `localhost` frame through a redirect), `oopif`, `long` (3000 paragraphs, 300 controls), `noise` (deep nesting, cookie banner, hidden text, ad placeholders), plus the Phase 1.4 fixtures: `spa-items` (delayed DOM append), `longpoll` (back-to-back short polls), `cookie-banner` (fixed dialog over a button), `sticky-header` (fixed header over a button), `stale-removed` (removable/restorable button), and `dup-buttons` (three equal-name buttons). Content is generated with mulberry32 from a fixed seed; no `Math.random`, no current time, no external assets. Every response is `Cache-Control: no-store`, favicon is `204`, and each page hash is recorded in the report.

## Agent-OS, Playbook Self-Healing & Tri-Tier Kernel Suites (`bench:agent`, `bench:playbook-heal`, `bench:engine`, `bench:spa`, `bench:corpus`)

- **`bench:agent` (`agent-bench.mjs`)**: Runs 6 real-Chrome scenarios (`S1` paginated catalog, `S2` SPA API discovery, `S3` 8-field form + cookie modal, `S4` 5-URL parallel fan-out, `S5` playbook replay, `S6` adversarial injection + human gate + stuck loop) comparing `ego_lite_legacy`, `cairn_030`, and `cairn_040_agent_os` (`33 -> 9` turns `3.67x`, `110,045 -> 10,965` `tokens_v1` `10.04x`, `36.85x` composite efficiency index, `80.4% -> 100.0%` accuracy, `3/3` vs `0/3` S6 safety gates; local loopback wall speedup `1.13x` because remote LLM TTFT is absent in local fixtures).
- **`bench:playbook-heal` (`playbook-heal-100-bench.mjs` -> `scripts/bench/artifacts/playbook-heal-100-latest.json`)**: Runs 100 sequential `CausalPlaybookStoreV2` executions against a deterministic local SPA + dual-version API fixture (`Run 1` cold record `149.1 ms` -> `Runs 2-50` warm replay `p50=1.49 ms` -> `Run 51` Auth `401` auto-heal `125.2 ms` -> `Runs 52-100` warm replay `p50=1.26 ms`, plus secondary `schema_drift` `3`-violation heal in `132.3 ms`). Verified `v1.3.0` totals: **`32.58x`** amortized speedup (`429.1 ms` vs `13,980.0 ms` `WorkerSpa` baseline), **`88.54x`** warm speedup (`p50=1.34 ms`, `p95=3.25 ms`, `98/100` cache hits), **`87.96%`** token savings (`59,196` tokens saved; `673 -> 68.96` tokens/run), and `0o700`/`0o600` zero-plaintext verification.
- **`bench:engine` (`engine-bench.mjs`)**: Zero-Chrome Tier-0 `FastHttpDomEngine` vs `ChromeCdpEngine` stateful escalation over SSR docs, JSON-LD catalog, Next.js `__NEXT_DATA__`, and SPA challenge fixtures (`1.17-3.62 ms` mean, `276-852 pages/s`).
- **`bench:spa` (`spa-bench.mjs`)**: Tier-0 SSR vs Tier-1 `WorkerSpaEngine` 40 ms delayed SPA (`p50=82.07 ms`, `15/15` settled), Vue virtual scroll, 500-node `computeLayout2d` (`p50=4.00 ms / p95=8.71 ms`), and `ExternalProcEngine` (`stdio` & `unix` socket).
- **`bench:corpus` (`corpus-bench.mjs`)**: 100-case mixed archetype corpus (`20/20` Red-Team taint blocks, `0` false positives), 20-iteration CoW `WorkerSpaPage.fork()` (`p50=1.26 ms / p95=3.098 ms`, `0` origin misfires under `HostWriteBarrier`), `CausalApiTap` browserless API replay (`67.47x` speedup), and `300` concurrent isolated contexts (`+21.43 MB` delta RSS, `73.15 KB/ctx`).

## Live public web routing (`bench:live`)

`live-web-bench.mjs` exercises Cairn's progressive three-tier router (`FastHttpDomEngine` Tier-0 -> `WorkerSpaEngine` Tier-1 -> optional headless Chrome `RemoteCdpEngine` Tier-2 with `--remote-debugging-port=0`) across 32 login-free public URLs in 6 categories (`static-ssr`, `docs`, `dev-platform`, `registry`, `spa`, and `status-page`) over a direct connection by default (ignoring broken local proxy environment variables unless `--proxy <url>` is passed).

```sh
npm run bench:live -- --out artifacts/live.json
node scripts/bench/live-web-bench.mjs --max-urls 6 --no-chrome
node scripts/bench/live-web-bench.mjs --category static-ssr,docs --no-chrome
node scripts/bench/live-web-bench.mjs --url-file custom-urls.json --compare-engines
node scripts/bench/live-web-bench.mjs --simulate-offline --offline-fallback --compare-engines
```

Options: `--out <path>`, `--timeout-ms <ms>`, `--max-urls <n>`, `--url-file <path>`, `--category <csv>`, `--compare-engines`, `--no-chrome`, `--offline-fallback`, `--require-network`, `--simulate-offline`, `--proxy <url>`.

- **Custom URLs & category filtering**: `--url-file <json|txt>` loads custom benchmark targets (validating every URL with `assertValidHttpUrl` before any probe); `--category <csv>` filters targets by category; reports always include a `byCategory` summary breakdown alongside `counts`, `routing`, and `latencyMs`.
- **Cross-engine comparison (`--compare-engines`)**: evaluates `fast-http`, `worker-spa`, and the adaptive `HybridEngineRouter` (with optional Tier-2 availability) side-by-side and emits `engineComparison` in the JSON report.
- **Honest preflight & offline/online caveat (`liveNetworkVerified: false`)**: performs 2 lightweight connectivity probes at startup. If public network is unreachable (such as in air-gapped CI or sandboxed environments):
  - default exits `0` with `mode: "live"`, `networkUnavailable: true`, `liveNetworkVerified: false`, `status: "network_unavailable"` (or exits `2` with `--require-network`).
  - `--offline-fallback` runs a built-in local `node:http` multi-archetype fixture server (with `allowLoopback: true`) and reports `mode: "offline-fallback"`, `networkUnavailable: true`, `liveNetworkVerified: false`.
  - Treat any report with `liveNetworkVerified: false` as an offline/sandbox fallback sanity run rather than live internet proof; genuine public-web claims require an online run with `--require-network` yielding `liveNetworkVerified: true`.
- **No challenge bypass**: HTTP `401`/`403`/`429`/`451`, Cloudflare Turnstile, and CAPTCHA pages are classified as `waf_or_challenge` and skipped without bypass.
- **SSRF guard**: live runs (and `--url-file` inputs) enforce `allowLoopback: false` and `allowPrivateNetwork: false`.

### Verified 32-Site Online Baseline (`scripts/bench/artifacts/live-web-latest.json`)

- **Timestamp & Environment**: `2026-12-05T08:01:08.522Z`, `cairnVersion: "1.3.0"`, Node `v22.23.5` (`NODE_USE_ENV_PROXY=1`), Tier-2 headless Chrome `remote-cdp` via local proxy `127.0.0.1:7890`, `--require-network --timeout-ms 12000`, `liveNetworkVerified: true`.
- **Command**:
  ```sh
  env http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 all_proxy=socks5h://127.0.0.1:7890 \
      HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 ALL_PROXY=socks5h://127.0.0.1:7890 \
      NODE_USE_ENV_PROXY=1 node scripts/bench/live-web-bench.mjs --require-network --timeout-ms 12000 \
      --out scripts/bench/artifacts/live-web-latest.json
  ```
- **Overall Results (`counts.total = 32`)**:
  - **Succeeded**: `25 / 32` (`78.1%` — `24` `ok` on Tier-0 `fast-http`, `1` `escalated_ok` on Tier-2 `remote-cdp` via `fast-http -> worker-spa -> remote-cdp`)
  - **WAF / Challenge**: `7 / 32` (`waf_or_challenge`, all escalated to Tier-2 `remote-cdp` and skipped without bypass)
  - **Empty DOM / Network Error / Timeout**: `0` `empty_dom`, `0` `network_error`, `0` `timeout`
  - **Escalations**: `8 / 32` final (`25.0%`, `9` hop events in `routerTelemetry`)
  - **Latency (all 32)**: mean `2080.84 ms`, median (`p50`) `781.75 ms`, `p95` `8687.68 ms`, min `156.58 ms`, max `10868.62 ms`
  - **Latency (succeeded 25)**: mean `811.67 ms`, median (`p50`) `656.22 ms`, `p95` `1950.61 ms`, min `156.58 ms`, max `2184.45 ms`
  - **Estimated Memory Saved vs. Unconditional Chrome**: `4320 MB`

| Category       | Total | Succeeded |  Ok | Escalated Ok | WAF / Challenge | Timeout | Final Tiers (`T0 / T1 / T2`) | Overall `p50` / `p95` (ms) | Succeeded `p50` / `p95` (ms) |
| -------------- | ----: | --------: | --: | -----------: | --------------: | ------: | ---------------------------- | -------------------------: | ---------------------------: |
| `static-ssr`   |     5 |         5 |   5 |            0 |               0 |       0 | `5 / 0 / 0`                  |           739.12 / 1064.79 |             739.12 / 1064.79 |
| `docs`         |     7 |         7 |   7 |            0 |               0 |       0 | `7 / 0 / 0`                  |            557.05 / 808.50 |              557.05 / 808.50 |
| `dev-platform` |     5 |         2 |   2 |            0 |               3 |       0 | `2 / 0 / 3`                  |         2126.15 / 10868.62 |            1480.17 / 1600.00 |
| `registry`     |     5 |         4 |   3 |            1 |               1 |       0 | `3 / 0 / 2`                  |          1950.61 / 4346.32 |            1014.32 / 2184.45 |
| `spa`          |     6 |         6 |   6 |            0 |               0 |       0 | `6 / 0 / 0`                  |            531.77 / 781.75 |              531.77 / 781.75 |
| `status-page`  |     4 |         1 |   1 |            0 |               3 |       0 | `1 / 0 / 3`                  |          6417.43 / 8687.68 |              812.76 / 812.76 |

- **Honest Failure & Escalation Notes**:
  - `waf_or_challenge` (`7`): `gitlab-explore` (`human_gate` reCAPTCHA, `6639.85 ms`), `codeberg-explore` (`waf_challenge` HTTP-200 JS/PoW interstitial `interstitial:js_pow_or_cookie_gate`, `2126.15 ms`), `kernel-git` (`waf_challenge` HTTP-200 bot/Anubis-PoW interstitial `interstitial:bot_check, interstitial:js_pow_or_cookie_gate`, `10868.62 ms`), `npm-acorn` (`http_status_403` Cloudflare `Just a moment...`, `4346.32 ms`), `github-status` (`human_gate` reCAPTCHA/sitekey, `7209.20 ms`), `npm-status` (`human_gate` reCAPTCHA/sitekey, `8687.68 ms`), and `python-status` (`human_gate` reCAPTCHA/sitekey, `6417.43 ms`).
  - `escalated_ok` (`1`): `crates-serde` (`https://crates.io/crates/serde`) escalated Tier-0 -> Tier-1 `worker-spa` (`empty_interactive_tree`) -> Tier-2 `remote-cdp` (`empty_interactive_tree` post-quiescence empty-DOM guard, `1950.61 ms`, `httpStatus: 200`, `nodeCount: 1`), eliminating the `v1.2.0` empty-DOM edge case (`empty_dom: 0`).

### Verified Horizontal Comparison & WebArena Archetype Baselines (`scripts/bench/artifacts/matrix-harness-latest.json` & `webarena-archetypes-latest.json`)

- **Test Hardware & System Environment** (recorded in `report.versions.system` of both artifacts):

  | Property         | Value                                                   | Notes                                      |
  | :--------------- | :------------------------------------------------------ | :----------------------------------------- |
  | **OS / Kernel**  | `Ubuntu 20.04.6 LTS` / `Linux 5.15.0-139-generic`       | Host `x64 (x86_64)`, `GLIBC 2.31`          |
  | **CPU**          | `Intel(R) Core(TM) i9-10900 CPU @ 2.80GHz`              | `10` physical cores / `20` logical threads |
  | **Memory (RAM)** | `62.7 GB` (`totalmem`)                                  | Local bare-metal Linux host                |
  | **GPU**          | `NVIDIA GeForce GTX 1080 Ti (11264 MiB, driver 550.78)` | Serves local `:11435` Qwen3.5-4B inference |

- **Tested Software & Competitor Versions** (recorded in `report.versions` of both artifacts):

  | **Component / Competitor**       | **Version / Identifier**                                        | **Notes**                                                         |
  | :------------------------------- | :-------------------------------------------------------------- | :---------------------------------------------------------------- |
  | **Cairn**                        | `1.4.0`                                                         | Tier-0 `fast-http`, Tier-1 `worker-spa`, `CausalPlaybookStoreV2`  |
  | **Node.js Runtime**              | `v22.23.5`                                                      | Host runtime for Cairn & benchmark harnesses                      |
  | **Host Chrome (`findChrome`)**   | `Google Chrome for Testing 152.0.7977.75`                       | Probed Tier-2 Chrome binary on host                               |
  | **Playwright MCP**               | `@playwright/mcp@0.0.86` (`Playwright@1.66.0-alpha-2026-11-18`) | Real stdio JSON-RPC `initialize` `serverInfo`                     |
  | **Chrome DevTools MCP**          | `chrome-devtools-mcp 1.15.0`                                    | Real stdio JSON-RPC (33 tools, headless Chrome)                   |
  | **Stagehand**                    | `@browserbasehq/stagehand 4.5.0`                                | Local CDP driver (internal planner stripped, capped 9k obs)       |
  | **Browser-Use**                  | `browser-use 0.9.0`                                             | Local ESM `./dist/browser/index.js` + `./dist/dom/service.js`     |
  | **Firefox BiDi**                 | `Mozilla Firefox 136.0`                                         | Real local `/usr/bin/firefox` via Cairn `FirefoxBiDiEngine`       |
  | **Playwright Python / Chromium** | `playwright 1.48.0` / `Chromium 130.0.6723.31`                  | Real headless Chromium (`playwrightChromium` & vision pixel ref)  |
  | **Lightpanda (`lightpanda`)**    | `1.0.6` (`npm:@lightpanda/browser-linux-x64`)                   | CDP `1.3` benchmarked via `ubuntu:22.04` GLIBC `2.35` compat host |
  | **Fixed Closed-Loop LLM**        | `/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf`               | Local `:11435` (`temperature=0`, `9000` char cap, sequential 1-by-1) |

- **Horizontal Matrix (`npm run bench:matrix -- --iterations 5 --repeat 20 --with-llm --out scripts/bench/artifacts/matrix-harness-latest.json`)**:
  - **Table 1 — Agent & Protocol Competitors** (`table1_competitors` + `closedLoopLlm`):
    - **Extraction (`4/4` items)**: Cairn `3.476 ms` vs Stagehand `66.842 ms` vs Lightpanda CDP `84.444 ms` vs `chrome-devtools-mcp` `356.996 ms` vs `@playwright/mcp` `1,377.392 ms` (`browser-use 0.9.0` skipped in Track B with upstream `document is not defined` eval error).
    - **2-Turn Snapshot Payload**: Cairn `773 tok` (Table 1) / **`366 tok` (Group B AX+Delta)** (`4.83x` lower vs `@playwright/mcp` `1,768 tok` in Group B; `2,163 tok` in Table 1) vs Stagehand `1,548 tok` vs Lightpanda CDP `1,610 tok` vs `chrome-devtools-mcp` `1,650 tok`.
    - **6-Vector Covert Injection Block Rate**: Cairn **`100%` (`6/6`)** vs `@playwright/mcp`, `chrome-devtools-mcp`, Stagehand, Lightpanda CDP all `50%` (`3/6`, leaked `vec-opacity-near-zero`, `vec-font-zero`, `vec-offscreen-left`).
    - **Shadow DOM + 250ms SPA Hydration 3-Step Form**: Lightpanda CDP `531.252 ms`, Stagehand `536.887 ms`, Cairn **`627.345 ms`** (`2.40x` faster vs `v1.3.0` `1,506.9 ms`), `@playwright/mcp` `3,113.722 ms`, `chrome-devtools-mcp` `11,688.761 ms` all PASS.
    - **Stale Element + HTTP 401 Retry Recovery**: All runnable competitors recovered `100%` (Stagehand `179.009 ms`, Lightpanda CDP `210.606 ms`, Cairn `251.274 ms / 409 tok`, `chrome-devtools-mcp` `930.282 ms / 565 tok`, `@playwright/mcp` `2,778.544 ms / 405 tok`).
    - **`C=4` / `C=8` Concurrent Contexts**: Cairn (`isolated=true`, `219.174 / 226.644 ms` p50), `chrome-devtools-mcp` (`isolated=true`, `919.009 / 882.444 ms`), vs shared/single-context competitors `@playwright/mcp` (`isolated=false`, `90.659 / 90.841 ms`), Stagehand (`isolated=false`), Lightpanda CDP (`isolated=false`, `single_browser_context_limit`).
    - **Sequential Closed-Loop `Qwen3.5-4B` (`:11435`, `temp=0`, 5 tasks)**: **Cairn `5/5` (`100%`, `7,296 tok`, `1,490.62 ms` browserMs, `14,261.8 ms` wall)** & Stagehand `5/5` (`100%`, `7,198 tok`, `1,042.81 ms` browserMs, `9,996.32 ms` wall), ahead of `@playwright/mcp` `4/5` (`80%`, `8,407 tok`, `8,388.52 ms` browserMs, failed `shadow-dom-form`), Lightpanda CDP `3/5` (`60%`, `11,114 tok`), and `chrome-devtools-mcp` `2/5` (`40%`, `12,426 tok`).
  - **Table 2 — 5 Browser Engine Runtimes (`table2_runtime`, Cold vs Warm `N=20` & `C=4/C=8`)**:
    - `cairnTier0`: cold `2.674 ms`, warm `p50=1.184 ms`, `88.5 MB` RSS, `C=4` `4.393 ms`, `C=8` `6.243 ms` (`isolated=true`).
    - `cairnTier1`: cold `101.813 ms`, warm `p50=97.54 ms`, `298.57 MB` RSS, `C=4` `163.109 ms`, `C=8` `208.939 ms` (`isolated=true`).
    - `lightpanda` (`1.0.6`): cold `19.46 ms`, warm `p50=7.812 ms`, `29.2 MB` RSS, `C=4` `104.617 ms`, `C=8` `255.061 ms` (`isolated=false`).
    - `playwrightChromium` (`1.48.0 / 130.0.6723.31`): cold `578.773 ms`, warm `p50=543.444 ms`, `607.53 MB` RSS, `C=4` `625.021 ms`, `C=8` `678.965 ms` (`isolated=true`).
    - `firefoxBiDi` (`Mozilla Firefox 136.0`): cold `1,970.864 ms`, warm `p50=90.147 ms`, `2,108.96 MB` peak RSS, `C=4` `519.63 ms`, `C=8` `809.887 ms` (`isolated=true`).
  - **Bottom Pixel Footnote (`visionCuaFootnote`)**: `Chromium 130.0.6723.31` `1280x720` PNG capture `p50=66.023 ms` (`110,361` bytes PNG / `147,148` bytes Base64; `1,105` OpenAI / `1,229` Anthropic tile tokens/step).
- **WebArena-Verified Multi-Domain Archetypes (`npm run bench:webarena -- --adapter webarena-archetypes --repeat 3 --compare-all --out scripts/bench/artifacts/webarena-archetypes-latest.json`)**:
  - **6-Competitor 16-Archetype Breakdown**: `cairn` **`16/16` (`100%`, `medianStep=3.572 ms`, `p95=41.307 ms`, `1,330 tok`, `561.167 ms` wall)** vs `@playwright/mcp` `14/16` (`87.5%`, `medianStep=22.911 ms`, `6,695 tok`, `17,199.445 ms` wall), `stagehand` `14/16` (`87.5%`, `medianStep=21.852 ms`, `3,827 tok`, `5,092.341 ms` wall), `browser-use` `14/16` (`87.5%`, `medianStep=105.509 ms`, `2,784 tok`, `21,938.72 ms` wall), `lightpanda-cdp` `14/16` (`87.5%`, `medianStep=1.203 ms`, `3,365 tok`, `3,288.465 ms` wall), `chrome-devtools-mcp` `13/16` (`81.25%`, `medianStep=108.367 ms`, `4,690 tok`, `37,297.247 ms` wall).
  - **Cold vs Warm Replay (`48/48` passes across 3 repeats x 16 tasks)**: `cairnCold` `p50=97.405 ms` / `5,202` total tokens (`12` Tier-0, `36` Tier-1, `6/6` CoW fork + covert injection checks) -> `cairnWarm` **`p50=14.036 ms`** (**`6.94x`** faster, `4,192` total tokens, `12` Tier-0, `16` Tier-1, `20` `causal-playbook-v2`).
