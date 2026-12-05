# RFC: Cairn v1.4.0 Horizontal Comparison & Public Benchmark Suite

- **Version**: `1.4.0`
- **Date**: `2026-12-06`
- **Branch**: `feat/v1.4-predictive-and-adaptive`
- **Status**: `VERIFIED` (`matrix-harness-latest.json` + `webarena-archetypes-latest.json` live executions verified on Cairn `1.4.0`)

---

## 1. Purpose & Fair-Comparison Principle

Evaluating AI browser infrastructure fairly requires separating three orthogonal layers instead of conflating LLM intelligence, prompt-scaffolding strategy, and browser runtime overhead:

1. **Group A — Runtime Engine Layer (Zero LLM)**
   - Compares **Cairn (`FastHttpDomEngine` -> `WorkerSpaEngine` -> `HybridEngineRouter`)**, **Playwright Chromium Raw (Headless)**, and optional auto-detected **Lightpanda** (explicitly `skipped` if no binary is installed).
   - Measures: cold-start + navigation DOM-ready latency (`p50`/`p95` ms), state branch/reset cost (`WorkerSpaPage.fork()` CoW vs fresh Chromium `BrowserContext`), and process RSS memory delta (`/proc/<pid>/status`).
2. **Group B — Cognitive Host & Context Protocol Layer (Fixed LLM & Unified Tasks)**
   - Compares **Cairn v1.4.0** (`HybridEngineRouter` + `PredictiveRouteCache` + semantic snapshot/diff + `WorkerSpaPage.fork()` + `CausalPlaybookStoreV2` + taint defense) vs **Playwright MCP** (`@playwright/mcp` real stdio JSON-RPC over headless Chromium/Chrome) vs **Playwright Raw (Accessibility + HTML DOM)**.
   - Closed-loop **Fixed-LLM Mode (`--with-llm`)**: locks exact local OpenAI-compatible LLM (`Qwen3.5-4B` on `:11435` or configured `--llm-url`, `temperature=0`, identical prompt & `maxTurns=8`) across `cairn-v1.3` and `playwright-mcp` to measure real `prompt_tokens`, `completion_tokens`, LLM turns, `browser_ms` vs `llm_ms` split, and pass rate.
   - Repeated workflow amortization (`N=1 -> N=20`): measures Cairn `CausalPlaybookStoreV2` warm replay (`runDistilledOrHeal`) vs per-run DOM/MCP execution.
   - Covert Prompt Injection Gate: measures hidden-element taint blocking (`display:none`, `visibility:hidden`, `opacity:0`, offscreen).
3. **Group C — Vision Pixel CUA Transport Reference (`vision-cua-reference`)**
   - Measures real Chromium `1280x720` PNG screenshot capture latency and base64 byte size, paired with an explicitly labeled standardized CUA vision tile token formula (`imageTokensPerStep`). Never fabricated as a full third-party model accuracy claim when external CUA API keys are absent.

---

## 2. Public Benchmark Selection & Honest Boundaries

| Benchmark                             | Decision           | Rationale                                                                                                                                                                                                                                                                                                                                                         |
| :------------------------------------ | :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **WebArena-Verified**                 | **Primary (P0)**   | Self-hosted deterministic SaaS domains (`shopping`, `shopping_admin`, `reddit`, `gitlab`) with type-normalized `agent_response` (`task_type`, `status`, `retrieved_data`) and state verification. Cleanly tests both `cairn-cold` (no playbook cache) and `cairn-warm` (`CausalPlaybookStoreV2`), plus `WorkerSpaPage.fork()` rollback on multi-step forms/carts. |
| **Online-Mind2Web**                   | **Secondary (P1)** | Live public-web generalization paired with HAL cost-vs-accuracy tradeoffs; reuses `live-web-bench.mjs` `waf_or_challenge` honest classifier (`Raw SR` and `Non-Blocked SR` reported separately).                                                                                                                                                                  |
| **WorkArena**                         | **Deferred (P2)**  | Enterprise ServiceNow DOM triggers heavy Tier-2 escalation; container setup is heavy for P0 CI gate.                                                                                                                                                                                                                                                              |
| **WebVoyager / Mind2Web 2 / OSWorld** | **Excluded**       | Search anti-bot variance (`WebVoyager`), deep-research synthesis (`Mind2Web 2`), or full desktop OS GUI (`OSWorld`, out of scope for headless browser runtime).                                                                                                                                                                                                   |

### Honest Architectural Boundaries (Must Be Disclosed in Every Report)

1. **No CAPTCHA / WAF Bypass**: Cloudflare Turnstile, `401/403/429`, and bot walls remain classified as `waf_or_challenge` and skipped.
2. **Tier-2 Heavy Rendering Escalation**: WebGL/Canvas/heavy-layout workflows escalate to Tier-2 (`ChromeCdpEngine` / `FirefoxBiDiEngine`), inheriting real browser RAM/cold-start baselines while retaining semantic diffing & Playbook replay.
3. **In-Memory CoW `fork()` Scope**: `WorkerSpaPage.fork()` rolls back in-process DOM/JS state (`~1.3 ms`); external committed HTTP POST side-effects or escalated Tier-2 processes cannot be undone by local memory CoW alone.

---

## 3. Dual-Track Implementation Plan

### Track B — `package/cairn/scripts/bench/matrix-harness-bench.mjs`

- CLI flags: `--out <path>`, `--iterations <n>`, `--repeat <n>`, `--with-llm`, `--llm-url <url>`, `--llm-model <id>`, `--no-mcp`, `--json`
- Deterministically serves local `127.0.0.1:0` multi-archetype tasks (SSR catalog, delayed SPA filtering/pagination, multi-step cart form + rollback, repeatable API catalog queries, covert injection trap).
- Runs real local engines (`cairn-tier0-fast-http`, `cairn-tier1-worker-spa`, `cairn-hybrid`, `cairn-playbook-warm`, `playwright-mcp`, `playwright-raw`, `vision-cua-reference`, plus optional `lightpanda`).
- Emits schema-validated JSON report (`runId`, `environment`, `versions`, `groupA_runtime`, `groupB_cognitive`, `groupC_vision_transport`, `closedLoopLlm`, `comparisonSummary`) with zero host path leaks.

### Track A — `package/cairn/scripts/bench/public-bench-bridge.mjs`

- Supports adapters:
  - `--adapter webarena-archetypes` (default built-in deterministic 16-task multi-domain suite across `shopping`, `shopping_admin`, `reddit`, `gitlab` conforming to `WebArena-Verified` `agent_response` `{ task_type, status, retrieved_data }` + `url_match` / `string_match` / `program_html` checks, running both `cairn-cold`, `cairn-warm`, and `playwright-mcp` baseline where enabled)
  - `--adapter webarena-live --urls-json <path>` (targets external running WebArena Docker sites via `WA_SHOPPING`, `WA_SHOPPING_ADMIN`, `WA_REDDIT`, `WA_GITLAB`)
  - `--adapter online-mind2web --tasks <jsonl|json>` (evaluates task JSONL with strict SSRF guard + `waf_or_challenge` honesty breakdown)
- Always tags `environment`: `"self_contained_webarena_archetypes"` vs `"live_webarena_docker"` vs `"live_online_mind2web"` so local verification and container runs are never conflated.

### Integration & Release Gates

- `package/cairn/package.json`: add `"bench:matrix"` and `"bench:webarena"` npm scripts.
- `package/cairn/scripts/bench/README.md`: document both suites and latest verified baselines.
- Behavioral tests:
  - `package/cairn/tests/bench/matrix-harness.test.mjs`
  - `package/cairn/tests/bench/public-bench-bridge.test.mjs`
- Quantitative Acceptance Gates (all executed after final merge under Node `>=22`):
  1. Existing `npm test` (`1304+` unit/bench tests) passes `100%` with new behavioral tests included.
  2. Track B (`matrix-harness-bench.mjs`) completes cleanly against real `@playwright/mcp@0.0.86` (`Playwright@1.66.0-alpha-2026-11-18`) + real Playwright `1.48.0` (`Chromium 130.0.6723.31`) + real Cairn `v1.4.0` + real local `Qwen3.5-4B` (`--with-llm`), achieving `5/5 (100%)` closed-loop pass rate (`7,296` total tokens, `1,490.62 ms` `browserMs` vs `@playwright/mcp` `4/5 (80%)` / `8,407` tok / `8,388.52 ms` `browserMs`), `/shadow-dom-form` `627.345 ms` (`<= 650 ms`), `4.83x` 2-turn snapshot token compression (`366` vs `1,768` tok), `5.42x` N=20 `CausalPlaybookStoreV2` browser-baseline amortization (`1.56x` over uncached MCP re-runs), `216.44x` Tier-0 & `5.68x` Tier-1 runtime speedup over headless Chromium, plus `100%` (`6/6`) covert injection block rate vs `@playwright/mcp` `50%`.
  3. Track A (`public-bench-bridge.mjs`) passes `16/16` across all 4 `WebArena-Verified` archetypes (`shopping`, `shopping_admin`, `reddit`, `gitlab`) with clear `Tier-0/1/2` split and `cairn-cold` vs `cairn-warm` delta, zero host path leaks, and explicit `versions` metadata in generated artifacts.

---

## 4. Verified Run Summary (`2026-12-06`)

- **Test Hardware & OS Environment (`report.versions.system`)**: `Ubuntu 20.04.6 LTS`, `Linux 5.15.0-139-generic` (`x64 / x86_64`, `GLIBC 2.31`), `Intel(R) Core(TM) i9-10900 CPU @ 2.80GHz` (`10C / 20T`), `62.7 GB` RAM, `NVIDIA GeForce GTX 1080 Ti (11264 MiB, driver 550.78)`.
- **Versions Recorded**: Cairn `1.4.0`, Node `v22.23.5`, Chrome for Testing `152.0.7977.75`, Mozilla Firefox `136.0`, `@playwright/mcp@0.0.86` (`Playwright@1.66.0-alpha-2026-11-18`), `chrome-devtools-mcp 1.15.0`, `@browserbasehq/stagehand 4.5.0`, `browser-use 0.9.0`, Python `playwright 1.48.0` / `Chromium 130.0.6723.31`, Lightpanda `1.0.6` (`npm:@lightpanda/browser-linux-x64`), `/models/Qwen3.5-4B-RLVR-v3.2.2-Soup-Q4_K_M.gguf` (`:11435`, `temperature=0`, `maxObservationChars=9000`, sequential 1-by-1).
- **Track B (`package/cairn/scripts/bench/artifacts/matrix-harness-latest.json`)**:
  - **Table 1 (Agent & Protocol Competitors)**: Extraction `3.476 ms` (`cairn`) vs `66.842 ms` (`stagehand`) vs `84.444 ms` (`lightpanda-cdp`) vs `356.996 ms` (`chrome-devtools-mcp`) vs `1,377.392 ms` (`playwright-mcp`); 2-turn tokens `773` (`366` Group B AX+Delta) vs `1,548`..`2,163`; covert injection block **`100%` (`6/6`)** on `cairn` vs **`50%` (`3/6`)** across `@playwright/mcp`/`chrome-devtools-mcp`/`stagehand`/`lightpanda-cdp`; `/shadow-dom-form` **`627.345 ms`** (`cairn 1.4.0`, down from `1,506.9 ms` in `v1.3.0`) vs `531.252 ms` (`lightpanda-cdp`), `536.887 ms` (`stagehand`), `3,113.722 ms` (`@playwright/mcp`), `11,688.761 ms` (`chrome-devtools-mcp`); `/retry-stale` (`401->200`) recovered `100%` across all runnable competitors (`251.274 ms` on `cairn` vs `2,778.544 ms` on `@playwright/mcp`); `C=4/C=8` `isolated=true` on `cairn` (`219.174 / 226.644 ms` p50) and `chrome-devtools-mcp` (`919.009 / 882.444 ms`), `isolated=false` on `@playwright/mcp`/`stagehand`/`lightpanda-cdp`; `browser-use 0.9.0` skipped in Track B (`competitor_unavailable` upstream `document is not defined` in headless eval); sequential `Qwen3.5-4B` closed-loop **`cairn 5/5 (100%, 7,296 tok, 1,490.62 ms browserMs)`** & `stagehand 5/5 (100%, 7,198 tok, 1,042.81 ms browserMs)`, ahead of `@playwright/mcp 4/5 (80%, 8,407 tok, 8,388.52 ms browserMs)`, `lightpanda-cdp 3/5 (60%, 11,114 tok)`, `chrome-devtools-mcp 2/5 (40%, 12,426 tok)`.
  - **Table 2 (5 Engine Runtimes, Cold vs Warm `N=20` & `C=4/C=8`)**: `cairnTier0` (`2.674 ms` cold / `1.184 ms` warm, `88.5 MB`, `C=8 6.243 ms`), `cairnTier1` (`101.813 ms` cold / `97.54 ms` warm, `298.57 MB`), `lightpanda 1.0.6` (`19.46 ms` cold / `7.812 ms` warm, `29.2 MB`, single-context limit), `playwrightChromium` (`578.773 ms` cold / `543.444 ms` warm, `607.53 MB`), `firefoxBiDi 136.0` (`1,970.864 ms` cold / `90.147 ms` warm, `2,108.96 MB`).
  - **Vision CUA Bottom Footnote**: `Chromium 130.0.6723.31` `1280x720` PNG `66.023 ms` p50, `110,361` bytes PNG (`1,105` OpenAI / `1,229` Anthropic tile tokens/step).
- **Track A (`package/cairn/scripts/bench/artifacts/webarena-archetypes-latest.json`)**:
  - `cairn` **`16/16 (100%)`** (`cairnCold` `48/48` `p50=97.405 ms`, `cairnWarm` `48/48` `p50=14.036 ms`, `6.94x` speedup, `561.167 ms` wall, `1,330` tok) vs `@playwright/mcp` `14/16` (`87.5%`, `17,199.445 ms`), `stagehand` `14/16` (`87.5%`, `5,092.341 ms`), `browser-use` `14/16` (`87.5%`, `21,938.72 ms`), `lightpanda-cdp` `14/16` (`87.5%`, `3,288.465 ms`), `chrome-devtools-mcp` `13/16` (`81.25%`, `37,297.247 ms`).
