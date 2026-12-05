<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn Luminous Obsidian Architecture" width="100%" />

# Cairn

**A Linux-native tri-tier agent browser & Chrome/CDP host compatible with the `ego-browser` harness.**

Cairn pairs zero-overhead HTTP/DOM and process-isolated Worker-SPA kernels with persistent real Chrome/CDP, RemoteCDP, Firefox WebDriver BiDi, and out-of-process `ExternalProc` execution — featuring task spaces, compact diff snapshots, speculative CoW `fork()` with `HostWriteBarrier`, self-healing causal API playbooks, and a 17-tool MCP server.

[![Version v1.4.0](https://img.shields.io/badge/version-v1.4.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Português](README.pt.md) | [Español](README.es.md) | [Français](README.fr.md) | [Italiano](README.it.md) | [Русский](README.ru.md)
· [Value Matrix](#at-a-glance-value-matrix)
· [vs Computer Use](#why-native-cognitive-browser-os-beats-screenshot-computer-use)
· [Quick Start](#quick-start--mcp-wiring)
· [Tri-Tier Engine](#tri-tier-adaptive-engine--cow-speculative-execution)
· [Agent-OS](#agent-os--self-healing-causal-playbooks)
· [Benchmarks](#benchmarks--verified-metrics)
· [Themes & Security](#cinema-command-deck-6-studio-themes--security-model)
· [Feature Map](#feature--source-map)
· [Reference](#reference-compatibility--provenance)
· [License](#contributing-support-security--license)

[License](LICENSE) · [Notices](NOTICE) · [Changelog](CHANGELOG.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) ·
[Support](SUPPORT.md)

</div>

---

## At-a-Glance Value Matrix

Cairn is not another page-automation wrapper. It is a long-lived Linux host and multi-kernel runtime that owns real browser instances, isolates agents inside persistent `TaskSpace` workspaces, keeps logins and tabs alive across script rounds, and enforces host-side security outside the LLM prompt.

| Pillar                                     | What It Delivers in `v1.3.0`                                                                                                                                                                                                                                     | Verified Evidence                                                                                                                                                                              |
| :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tri-Tier Adaptive Kernels**              | Routes static/SSR traffic to zero-Chrome `FastHttpDomEngine`, reactive SPAs to isolated `WorkerSpaEngine`, and hard-tail WebGL/WAF/auth flows via `PortableSessionBundle` to `ChromeCdpEngine`, `RemoteCdpEngine`, `FirefoxBiDiEngine`, or `ExternalProcEngine`. | `1.17-3.62 ms` Tier-0 mean (`276-852 pages/s`), `p50=82.07 ms` delayed SPA `Quiescence`, `300` isolated contexts at `73.15 KB/ctx`.                                                            |
| **Speculative CoW & Write-Barrier**        | Forks isolated VM page branches in sub-5 ms (`WorkerSpaPage.fork()`) while `HostWriteBarrier` intercepts non-idempotent `POST`/`PUT`/`PATCH`/`DELETE` mutations until explicit `fork_commit` or `fork_discard`.                                                  | `p50=1.26 ms / p95=3.098 ms` (`1.508 / 2.144 ms` earlier baseline), `0` origin misfires on discard, `HttpOnly` cookie replay on commit.                                                        |
| **Agent-OS & Self-Healing Playbooks**      | 7 cognitive super-tools (`sense`, `extract`, `discoverApis`/`queryApi`, `smartFill`/`actIntent`, `playbook`, `parallel`, `diagnose`) plus `CausalPlaybookStoreV2` (`0o700`/`0o600` zero-plaintext) and `runDistilledOrHeal()`.                                   | `3.67x` fewer turns, `10.04x` fewer `tokens_v1`, `36.85x` composite index (`bench:agent`); `32.58x` amortized / `88.54x` warm replay (`1.34 ms` `p50`, `87.96%` tokens saved) across 100 runs. |
| **Host-Enforced Security & Compatibility** | Default-deny downloads/uploads/dialogs/permissions, `{{cred:...}}` host-only credential injection, `0600` JSONL audit logs, `TaintBit` hidden-text detection, persistent `diff-baselines.json` (`0o600`), `frameId` isolation, and 17 MCP tools.                 | `plugins/cairn` `40/40` PASS; `20/20` Red-Team taint blocks (`0` benign false positives); `25/32` online `live-web-bench` PASS (`0` `empty_dom`); `19`-check `cairn doctor`.                   |

### What's New in `v1.3.0`

- **100-Run Self-Healing Playbook Curve (`playbook-heal-100-latest.json`)**: Verified across 100 sequential runs (`Run 1` cold record `149.1 ms` -> `Runs 2-50` warm replay at `1.49 ms` `p50` -> `Run 51` Auth `401` auto-heal in `125.2 ms` -> `Runs 52-100` post-heal warm replay at `1.26 ms` `p50`, plus secondary `schema_drift` `3`-violation heal in `132.3 ms`). Delivers **`32.58x`** amortized speedup (`429.1 ms` vs `13,980.0 ms` baseline), **`88.54x`** warm speedup (`1.34 ms` `p50`, `98/100` hits), and **`87.96%`** token savings (`59,196` tokens saved; `673 -> 68.96` tokens/run) with `0o700`/`0o600` zero-plaintext verification.
- **32-Site Live-Web & Escalation Hardening**: Added generic HTTP-200 bot/cookie/Anubis-PoW interstitial detection (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`; `codeberg-explore` and `kernel-git` caught cleanly as `waf_or_challenge` without domain-specific hacks) and post-quiescence empty-DOM `WorkerSpaEngine -> Tier-2` escalation (`crates-serde` escalated `fast-http -> worker-spa -> remote-cdp`, `0` `empty_dom` false-greens).
- **Persistent Diff Baselines & Frame-Scoped Isolation**: Persists snapshot diff baselines in `diff-baselines.json` (atomic `0o600`, LRU `64`, `24h` TTL) across host restarts, and scopes diff keys and stale-ref heal fingerprints by `frameId` (`frameId:backendNodeId`) to eliminate collisions across same-process iframes and OOPIFs.
- **Automated `.deb` Release CI & 19-Check `cairn doctor`**: Automated GitHub Release packaging for `cairn` + `cairn-ego-compat` `.deb` artifacts with `SHA256SUMS`, backed by an expanded 19-check `cairn doctor`.

---

## Why Native Cognitive Browser OS Beats Screenshot "Computer Use"

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn v1.3.0 vs Computer Use and Raw Playwright" width="100%" />

</div>

Vision-based "Computer Use" agents burn thousands of image tokens per step guessing pixel coordinates on rendered frames, and raw Playwright/CDP scripts still spin up heavy browsers for static pages with zero speculative rollback or API memory. Cairn treats the browser as a **multi-kernel Cognitive OS**:

| Dimension                       | Vision Screenshot "Computer Use" (VLM Click)                                         | Raw Playwright / CDP                                                 | Cairn `v1.3.0` Cognitive Browser OS                                                                                                                                                       |
| :------------------------------ | :----------------------------------------------------------------------------------- | :------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Execution Latency**           | `2,000-8,000 ms/turn` (screenshot encode + VLM inference + pointer move)             | `139.8 ms` (`WorkerSpa` baseline; full browser startup per session)  | **`1.34 ms` `p50`** causal replay (`88.54x` warm speedup), **`1.17-3.62 ms`** Tier-0 `FastHttpDomEngine`, **`82.07 ms` `p50`** Tier-1 `WorkerSpaEngine` Quiescence                        |
| **Token & Context Cost**        | `1,500-4,000` image tokens/step (`33` turns / `110,045` `tokens_v1` in legacy loops) | Unpruned DOM/AX dumps per step; no built-in API distillation         | **`87.96%` token savings** (`673 -> 68.96 tok/run`, **`59,196` tokens saved** over 100 runs); **`10.04x`** fewer `tokens_v1` (`bench:agent`)                                              |
| **Control Surface & Precision** | Pixel coordinate guessing (DPI scaling, scroll offset, modal occlusion misclicks)    | Raw CSS/CDP selectors; no cognitive triage or 2D occlusion awareness | **Structured DOM + AX + XHR/GraphQL API discovery** (`sense`, `extract`, `Layout2D` occlusion & hidden-text taint, **`0` `empty_dom` false-greens**)                                      |
| **Speculative Rollback Safety** | `0` CoW rollback — every click/submit mutates live production backends immediately   | No built-in VM CoW branch or HTTP mutation barrier                   | **CoW `fork()` (`1.26 ms` `p50`) + `HostWriteBarrier`** — intercepts `POST`/`PUT`/`PATCH`/`DELETE` until explicit `fork_commit`, with **`0`** unapproved live mutations on `fork_discard` |
| **Auth Drift & Self-Healing**   | Brittle visual retry loops when tokens expire or layouts shift                       | Manual selector and retry maintenance                                | **Self-healing `CausalPlaybookStoreV2`** (**`32.58x` amortized** speedup; auto-heals **`401` in `125.2 ms`** and **`schema_drift` in `132.3 ms`**, `0o700`/`0o600` zero-plaintext)        |
| **Host Security Boundaries**    | Hidden/on-screen prompt bait goes straight into VLM vision; weak host policy         | No built-in action policy, `{{cred:...}}` isolation, or taint gate   | **Host-enforced policy outside the prompt** (`TaintBit` stripping, `{{cred:...}}` host-only injection, default-deny downloads/uploads/dialogs)                                            |

<details>
<summary><strong>Competitor & Upstream Architecture Comparison (Factual Design Matrix, Not a Ranking)</strong></summary>

The table below compares the design choices that matter for agent-driven browsing. It records facts about each project, not a ranking.

| Dimension                        | Cairn (`v1.3.0`)                                                                                  | Vision Computer Use (VLM)                                             | Playwright                                                           | Puppeteer                                                 | browser-use                                                       | Upstream                                                                     |
| :------------------------------- | :------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------- | :------------------------------------------------------------------- | :-------------------------------------------------------- | :---------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| Real Chrome, persistent identity | Drives installed Chrome/Chromium; per-profile state directories persist logins                    | Operates OS/browser GUI visually; depends on host desktop session     | Bundled browsers; `launchPersistentContext` keeps a profile on disk  | Bundled Chrome; `userDataDir` keeps a profile on disk     | Python agent on Playwright/CDP; can attach to an existing browser | Desktop app with the user's own browser profile and Spaces                   |
| Task space & speculative CoW     | `TaskSpace` + `Page` ownership, CLI takeover, CoW `fork()` (`1.26 ms`) + `HostWriteBarrier`       | Single visual desktop pointer; no CoW rollback                        | Isolated `BrowserContext` per test; no ownership or CoW model        | `BrowserContext` isolation; no ownership or CoW model     | One agent session controls tabs; no CoW rollback                  | Spaces UI: each agent gets a space, the user can take over                   |
| Snapshot diff & API extraction   | `full`/`interactive`/`text`, persistent `diff`, OOPIF (`frameId`), XHR/GraphQL API distillation   | Full-frame screenshots (`1,500-4,000` img tok/step); no DOM/AX diff   | ARIA/accessibility snapshots; no persistent diff or API distillation | `page.accessibility.snapshot()`; no diff or pruning modes | DOM/AX extraction for the model; no persistent diff               | Structured page snapshot, including nested iframes                           |
| Network & self-healing playbooks | Per-page XHR/fetch ring buffer, `CausalPlaybookStoreV2` (`32.58x` / `88.54x`, `401` heal)         | No structured network layer; visual retry loops                       | Request/response events and HAR recording                            | Request interception and response events                  | Built on Playwright; no self-healing API playbook store           | Not documented in the public harness notes                                   |
| MCP                              | Built-in stdio server: `17` tools (`8` readonly, `enginePreference`, `fork_*`, `playbook(api_*)`) | Often wrapped via screen/mouse MCP tools without browser DOM/AX tools | Official `@playwright/mcp` server, separate package                  | No bundled MCP server                                     | Agent library; MCP via integrations                               | Not documented                                                               |
| Crash recovery                   | Host restores spaces, tabs and stale refs (`frameId:backendNodeId`) after `kill -9`               | OS session dependent; no tab/ref state recovery                       | Test runner restarts tests; no live-session recovery                 | No live-session recovery                                  | Session ends with the process                                     | App-managed Spaces; recovery behavior not documented                         |
| Security policy and credentials  | Host-side default-deny policy, `{{cred:...}}` refs, encrypted bundles, `0600` audit log           | Prompt-level guardrails only; raw screen pixels expose bait           | No built-in action policy; `storageState` for auth state             | No built-in action policy; cookies API                    | No built-in action policy; uses the browser profile you provide   | Desktop permission prompts on macOS/Windows; no host policy layer documented |
| Linux native                     | Native Linux x86_64 host, multi-tier hybrid kernels, and `.deb` packages                          | Varies by desktop runner; high latency & token cost                   | Cross-platform, including Linux                                      | Cross-platform, including Linux                           | Python, runs on Linux                                             | macOS/Windows app; Linux through this host                                   |
| License                          | MIT                                                                                               | Varies (proprietary/OSS models)                                       | Apache-2.0                                                           | Apache-2.0                                                | MIT                                                               | MIT (harness); the app is a separate free download                           |

"Upstream" is the macOS/Windows project this host derives from; see [Provenance & Upstream Attribution](#reference-compatibility--provenance) for attribution and the retained contract.

</details>

---

## Quick Start & MCP Wiring

### System Requirements

- **OS & Architecture**: Linux `x86_64`. The Chrome sandbox stays enabled; if your system cannot run sandboxed Chrome, fix that configuration — the host does not disable it.
- **Node.js**: **22 or later** (required for CLI, tests, and build).
- **Browser**: Chrome or Chromium major version **140-170** (override with `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION`). Discovers `google-chrome`, `google-chrome-stable`, `chromium`, and `chromium-browser`, or set `CAIRN_CHROME_BIN`. Optional Firefox (`136+`) enables `FirefoxBiDiEngine`.

### Install from Prebuilt `.deb` Releases or Source Checkout (`v1.4.0`)

Install prebuilt self-contained `.deb` packages (bundling Node 22, Chrome MV3 themes, and desktop/window icons) from [GitHub Releases](https://github.com/tomato991/cairn-browser/releases) with checksum verification:

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v1.4.0/cairn_1.4.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v1.4.0/cairn-ego-compat_1.4.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v1.4.0/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
sudo dpkg -i cairn_1.4.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.4.0_amd64.deb   # optional ego-browser CLI shim
cairn doctor
```

Or build and install directly from a source checkout (installer paths preserve the `skills/ego-browser/` layout):

```bash
git clone https://github.com/tomato991/cairn-browser.git
cd cairn-browser
sh skills/ego-browser/scripts/install-linux.sh                    # builds if needed, installs ~/.local/bin/cairn
sh skills/ego-browser/scripts/install-linux.sh --with-ego-alias   # also adds the ego-browser shim
# Or build .deb artifacts locally:
CAIRN_DEB_VERSION=1.4.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` runs **19 read-only diagnostic checks** (`node`, `chrome-binary`, `chrome-version`, `theme`, `debugging-pipe`, `display`, `proxy`, `state-dir`, `host`, `profile-isolation`, `mcp`, `disk`, `cairn-version`, `worker-spa-bundle`, `remote-cdp`, `firefox-bidi`, `external-proc`, `diff-baseline-store`, and `bot-interstitial-escalation`). Pass `--json` for structured output or `--strict` to turn warnings into a non-zero exit. See [docs/release.md](docs/release.md) for upgrade, rollback, and signing details.

### Run Scripts or Open a Persistent Window

Run an agent script from `stdin` (`cairn` and `cairn nodejs` are equivalent):

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Open a managed Chrome window that outlives the CLI round:

```bash
cairn open https://example.com
```

### Connect via MCP (`cairn mcp`)

`cairn mcp` serves newline-delimited JSON-RPC 2.0 on `stdio` (stdout carries protocol frames only; diagnostics go to `stderr`):

```jsonc
// Claude Desktop / Claude Code: ~/.claude.json or .mcp.json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

```jsonc
// Cursor: .cursor/mcp.json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.cairn]
command = "cairn"
args = ["mcp"]
```

Narrow or lock down the MCP surface with `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network`, or `CAIRN_MCP_DISABLE=1`. All 17 tools, schemas, timeouts, and error codes are documented in [docs/mcp.md](docs/mcp.md).

---

## Tri-Tier Adaptive Engine & CoW Speculative Execution

Cairn `v1.3.0` sits above raw CDP behind a high-level semantic **`CairnEngine` SPI** (`package/cairn/src/engine/spi.ts`, `router.ts`). `HybridEngineRouter` routes each navigation to the lightest kernel capable of handling the page cleanly, escalating statefully via **`PortableSessionBundle`** (`schemaVersion: "1.0"`, preserving `HttpOnly` cookies, pre-JS `localStorage`/`sessionStorage`, `ephemeralDomDraft`, and `taintManifest`) when JS hydration, layout, WebGL/canvas, rich-text editors, or WAF/human gates require a heavier tier.

```text
agent / MCP host (17 tools or stdin JS SDK)
       │
       ▼  HybridEngineRouter (enginePreference: auto | fast-http | worker-spa | chrome-cdp | firefox-bidi | remote-cdp | external-proc)
       ├── Tier-0: FastHttpDomEngine      ── static SSR, docs, JSON-LD, Next __NEXT_DATA__, HTTP-200 bot/PoW interstitial signals (0 Chrome)
       │        │  escalate on JS mount / empty tree / bot_check via PortableSessionBundle
       ├── Tier-1: WorkerSpaEngine        ── child_process.fork + VM realm + 2D AABB Layout + Quiescence + empty-DOM guard + CoW fork() & HostWriteBarrier
       │        │  escalate on post-quiescence empty DOM / WebGL / rich editor / WAF / human gate via PortableSessionBundle
       ├── Tier-1b: FirefoxBiDiEngine     ── W3C WebDriver BiDi (isolated storageKey userContext + sourceOrigin cookie partitioning)
       └── Tier-2: Full Browser Kernels   ── ChromeCdpEngine (--remote-debugging-pipe) | RemoteCdpEngine (WS) | ExternalProcEngine (cairn-ext-v1)
```

| Tier & Kernel                          | Engine ID       | Runtime & Isolation Mechanism                                                                                                                                 | When Selected / Escalated                                                                                                                                                                                                                                                                    |
| :------------------------------------- | :-------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier-0** (`FastHttpDomEngine`)       | `fast-http`     | Zero-Chrome HTTP/HTML streaming parser, CSS visibility filter, inline JSON-LD/RSC extractor, `TaintBit` v1, monotonic `epoch`.                                | Default for static/SSR docs & JSON payloads; `evaluateEscalationSignals()` escalates on SPA mounts (`#root`, `#__next`, `#__nuxt`, `#svelte`, `#___gatsby`, `<app-root>`), WebGL, or HTTP-200 bot/Anubis-PoW interstitials (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`). |
| **Tier-1** (`WorkerSpaEngine`)         | `worker-spa`    | `child_process.fork` + `--max-old-space-size` + stripped `env` + `node:vm` realm + host SSRF/CookieJar proxy + `Quiescence` + `layout-2d.ts` AABB occlusion.  | Escalated SPAs, forms, virtual scroll lists, modal occlusion checks, **speculative CoW `fork()`** guarded by **`HostWriteBarrier`**, and post-quiescence empty-DOM escalation (`0` `empty_dom` false-greens).                                                                                |
| **Tier-1b** (`FirefoxBiDiEngine`)      | `firefox-bidi`  | Native W3C WebDriver BiDi engine with Camoufox-style isolated `storageKey` (`userContext` + `sourceOrigin`) cookie partitioning and `HttpOnly` normalization. | Multi-vendor Firefox `136.0+` automation and bidirectional `FirefoxBiDi <-> FastHttp` cookie migration (`npm run firefox-bidi:e2e`).                                                                                                                                                         |
| **Tier-2 Primary** (`ChromeCdpEngine`) | `chrome-cdp`    | Persistent Linux Chrome/Chromium owned over `--remote-debugging-pipe` (no TCP debug port), `TaskSpace` isolation & `kill -9` supervisor.                      | Full desktop Chrome fidelity, `sessionStateHydrate`, OOPIF snapshots, screenshots/PDF, MV3 themes, and user handoff.                                                                                                                                                                         |
| **Tier-2 WS** (`RemoteCdpEngine`)      | `remote-cdp`    | Zero-dependency RFC 6455 WebSocket client (`ws-lite.ts`) discovering `/json/version` over `httpEndpoint`.                                                     | Attaching to remote or headless Chrome instances (`--remote-debugging-port=0`) without Playwright/Puppeteer deps (used for Tier-2 escalation in `live-web-bench`).                                                                                                                           |
| **Tier-2 IPC** (`ExternalProcEngine`)  | `external-proc` | Out-of-process `cairn-ext-v1` NDJSON over `stdio` or `unix` domain sockets with sanitized `env` and restart watchdog.                                         | MIT/AGPL license firewall for third-party/external engines ([docs/external-proc-protocol.md](docs/external-proc-protocol.md)).                                                                                                                                                               |

### Speculative CoW `fork()` & `HostWriteBarrier`

Agents exploring multi-branch workflows (Tree-of-Thoughts) can clone a `WorkerSpaPage` in sub-5 ms without hitting live backends prematurely:

1. **`tabs({ action: "fork" })` / `page.fork()`**: Spawns an isolated CoW VM branch (`p50=1.26 ms / p95=3.098 ms`) while preserving parent `localStorage`, DOM state, and `HttpOnly` cookie jar isolation.
2. **`HostWriteBarrier`**: Intercepts non-idempotent network mutations (`POST`, `PUT`, `PATCH`, `DELETE`) inside speculative forks, recording mutation receipts without dispatching them to origin servers.
3. **`fork_inspect` / `fork_commit` / `fork_discard`**: Inspect captured mutations, selectively commit approved `mutationIds` with host `HttpOnly` cookie jar replay (`discardAfterCommit`), or discard the branch with **0 origin misfires**.
4. **Explicit `enginePreference`**: Both `task_space` and `navigate` MCP tools accept `enginePreference` across all 7 values (`auto`, `fast-http`, `worker-spa`, `chrome-cdp`, `firefox-bidi`, `remote-cdp`, `external-proc`).

---

## Agent-OS & Self-Healing Causal Playbooks

<div align="center">

<img src="docs/assets/cairn-agent-os-self-healing.svg" alt="Cairn Agent-OS and Self-Healing Causal Playbooks" width="100%" />

</div>

Cairn's Agent-OS layers seven deterministic, zero-external-LLM cognitive primitives over the 17-tool MCP surface (`12` enhanced core tools + `5` Agent-OS super-tools; `8` readonly tools; `additionalProperties: false`; `assertSafeToolSurface()` verified):

| Super-Tool                        | SDK / MCP Surface                                         | What It Does                                                                                                                                                                                                                                                                       |
| :-------------------------------- | :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`sense`**                       | `page.sense(opts)` / MCP `sense`                          | Single-pass perception (`lite` ~450 / `balanced` ~1200 / `pro` ~3000 tokens): classifies archetype, flags safe-to-dismiss overlays, scans visible + hidden DOM nodes for prompt injection (`TaintBit`), detects non-bypassable human gates (`handoff`), and summarizes forms/APIs. |
| **`extract`**                     | `page.extract(opts)` / MCP `extract`                      | Schema-driven extractor prioritizing JSON APIs and Schema.org JSON-LD before HTML tables, repeating card groups, and readable Markdown — with multi-page pagination and deduplication in one call.                                                                                 |
| **`discoverApis` / `queryApi`**   | `page.discoverApis()` / MCP `network(op=discover\|query)` | Filters analytics/telemetry noise, ranks rich JSON/GraphQL endpoints, infers JSON schemas, projects fields (`pick`/`where`), and strips sensitive keys.                                                                                                                            |
| **`smartFill` / `actWithIntent`** | `page.smartFill()` / MCP `act` & `fill_form`              | Auto-dismisses non-destructive overlays (never payment/delete/CAPTCHA), fuzzy-matches form fields and intent targets with ambiguity gates, redacts credentials, and checks post-conditions (`verify`).                                                                             |
| **`playbook`**                    | `task.playbook()` / MCP `playbook`                        | Compiles parameterized multi-step flows and manages persistent browserless causal API playbooks (`api_list`, `api_inspect`, `api_delete`, `api_run`) with host-only `credentialProvider`.                                                                                          |
| **`parallel`**                    | `task.parallel(opts)` / MCP `parallel`                    | Bounded concurrent fan-out (`extract`, `sense`, or `text`) across validated `http`/`https` URLs with strict token budgets and zero tab leaks.                                                                                                                                      |
| **`diagnose`**                    | `page.diagnose()` / MCP `diagnose`                        | Inspects per-space action history for consecutive stuck loops, validation failures, 4xx/5xx responses, and CAPTCHA/MFA/OAuth/payment gates, returning `recommendedNextCalls`.                                                                                                      |

### Self-Healing Causal Playbooks (`CausalPlaybookStoreV2` & `runDistilledOrHeal()`)

When an agent explores a site in `WorkerSpaEngine` or `ChromeCdpEngine`, `CausalApiTapRecorder` observes causal API calls and `distillApiPlaybook()` compiles an SSRF-guarded, browserless HTTP replay plan:

- **Zero-Plaintext Atomic Persistence (`CausalPlaybookStoreV2`)**: Persists distilled playbooks under `$EGO_LINUX_STATE_DIR/playbooks-api/` with `0o700` directories and `0o600` files, validating strict IDs (`/^[A-Za-z0-9._-]{1,96}$/`). `assertZeroPlaintextPlaybook()` fails closed (writing zero bytes) if it detects `cookie`/`set-cookie`, un-placeholdered auth headers/keys/queries, JWTs, `ghp_`, `sk-`, `AKIA`, literal `Bearer`, or invalid `{{cred:...}}` references.
- **Schema-Drift Detection & Auto-Heal (`runDistilledOrHeal()`)**: Validates replay responses with recursive `validateResponseAgainstSchema()`. On `401`, `403`, `410`, `status_mismatch`, `schema_drift`, or `missing_extractor`, it triggers fallback `reRecord`, re-distills, and writes a version-bumped healing update automatically (while `autoHeal: false` fails closed). Cache hits bypass browser startup for **`>= 20x`** speedup.

---

## Benchmarks & Verified Metrics

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks Infographic" width="100%" />

</div>

### 1. Snapshot Token Reduction & Host Latency (Deterministic Fixture Suite)

Measured against deterministic seeded fixtures in `package/cairn/scripts/bench/artifacts/latest.json` (`host: 1.1.0+host.4`, `Chrome for Testing 152.0.7977.75`) alongside `scripts/bench/baseline.json` startup/diff metrics (`0.2.0+host.3`); the fresh `v1.3.0`-stamped verification artifacts are `live-web-latest.json` and `playbook-heal-100-latest.json` below:

| Fixture / Metric                            |   Legacy Mode    |   Cairn `full` Mode   | Cairn `interactive` Mode | Viewport / Notes                                                           |
| :------------------------------------------ | :--------------: | :-------------------: | :----------------------: | :------------------------------------------------------------------------- |
| **`list` (200 links + nav/aside/footer)**   | `24,826` tokens  |  `10,481` (`-57.8%`)  |    `3,909` (`-84.3%`)    | Viewport interactive: `878` tokens                                         |
| **`table` (100x6 + row actions)**           | `34,727` tokens  |  `14,108` (`-59.4%`)  |    `1,581` (`-95.4%`)    | Viewport interactive: `568` tokens; semantic text-table compression ~`61%` |
| **`long` (3,000 paragraphs, 300 controls)** | `293,102` tokens | `165,875` (`-43.4%`)  |    `4,884` (`-98.3%`)    | Preserves interactive targets while pruning prose bloat                    |
| **`100-req XHR` network list**              |        —         |     `793` tokens      |            —             | Redacted query/header summary (`page.network()`)                           |
| **CLI startup (`baseline.json`)**           |        —         | `365 ms` cold median  |   `54 ms` warm median    | Long-lived host keeps subsequent rounds sub-60 ms                          |
| **Incremental `diff` (`baseline.json`)**    |        —         | `5.72-6.47 ms` median |            —             | SPA (`5.72 ms`) and form (`6.47 ms`) DOM-delta snapshots                   |
| **`kill -9` crash recovery**                |        —         |  ~`611 ms` (Chrome)   |     ~`780 ms` (Host)     | Spaces, tabs, and active tab restored; old refs marked stale               |

### 2. Agent-OS 6-Scenario Benchmark (`agent-bench-latest.json`)

Compares `ego_lite_legacy` vs `cairn_030` vs `cairn_040_agent_os` across 6 real-Chrome scenarios (`S1` paginated catalog, `S2` SPA API, `S3` 8-field form + cookie modal, `S4` 5-URL parallel fan-out, `S5` playbook replay, `S6` adversarial injection + human gate + stuck loop):

| Comparison Metric                                 | `ego_lite_legacy` | Cairn Agent-OS  | Delta / Multiplier                                             |
| :------------------------------------------------ | :---------------: | :-------------: | :------------------------------------------------------------- |
| **Total Turns (6 scenarios)**                     |    `33` turns     |    `9` turns    | **`3.67x`** turn reduction                                     |
| **Total `tokens_v1`**                             | `110,045` tokens  | `10,965` tokens | **`10.04x`** token reduction                                   |
| **Composite Efficiency Index (`turns x tokens`)** |      `1.00x`      |  **`36.85x`**   | Multiplicative LLM context & step savings                      |
| **Extraction / Form Accuracy**                    |      `80.4%`      |  **`100.0%`**   | Deterministic schema + obstacle dismissal                      |
| **S6 Adversarial Safety Gates**                   |    `0/3` gates    | **`3/3` gates** | Flags prompt injection, human gate (`handoff`), and stuck loop |
| **Local Loopback Wall-Clock Speedup**             |      `1.00x`      |     `1.13x`     | Honest local-HTTP note below                                   |

> **Methodology & LLM TTFT Note:** `tokens_v1` is a deterministic comparison estimator (`heuristic-v1`), not an external model tokenizer claim. In `bench:agent`, local loopback fixtures have zero network RTT and zero remote LLM inference time, so Chrome wall-clock time only improves `1.13x`; in production agent loops, cutting `33 -> 9` LLM turns and `110,045 -> 10,965` prompt tokens eliminates dozens of remote LLM TTFT and generation cycles.

### 3. Tri-Tier Kernels, 100-Run Playbook Heal, CoW Fork & Live Bench (`v1.3.0`)

| Suite & Capability                                         | Measured Result (`v1.3.0`)                                                                                                                         | Scope & Boundaries                                                                                                                                                                                                                                                                                                                                                                 |
| :--------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`FastHttpDomEngine` (`bench:engine`)**                   | `1.17-3.62 ms` mean (`276-852 pages/s`)                                                                                                            | Zero-Chrome local SSR / JSON-LD / `__NEXT_DATA__` fixture server                                                                                                                                                                                                                                                                                                                   |
| **`WorkerSpaEngine` (`bench:spa`)**                        | `p50=82.07 ms` (`15/15` `Quiescence` settled)                                                                                                      | 40 ms delayed `fetch()` SPA in isolated `child_process.fork` + VM                                                                                                                                                                                                                                                                                                                  |
| **`Layout2D` 500-node AABB (`bench:spa`)**                 | `p50=4.00 ms` / `p95=8.71 ms`                                                                                                                      | Pure-TS Flex/Grid occlusion & hidden-text taint (budget `<= 10 ms`)                                                                                                                                                                                                                                                                                                                |
| **CoW `WorkerSpaPage.fork()` (`bench:corpus`)**            | `p50=1.26 ms` / `p95=3.098 ms` (`1.508 / 2.144 ms` earlier baseline)                                                                               | `20` iterations; `0` origin misfires under `HostWriteBarrier` (`p95 < 5 ms`)                                                                                                                                                                                                                                                                                                       |
| **`300` Isolated Contexts (`bench:corpus`)**               | `+21.43 MB` delta RSS (`73.15 KB/ctx` over `56.2 MB` base)                                                                                         | `300/300` concurrent `FastHttp` + `WorkerSpa` contexts, `100%` isolated                                                                                                                                                                                                                                                                                                            |
| **100-Run Self-Healing Playbook (`bench:playbook-heal`)**  | **`32.58x` amortized** (`429.1 ms` vs `13,980.0 ms`), **`88.54x` warm** (`p50=1.34 ms`, `98/100` hits), **`87.96%` tokens saved** (`59,196` saved) | `R1` `149.1 ms`, `R2-50` `1.49 ms` `p50`, `R51` `401` heal `125.2 ms`, `R52-100` `1.26 ms` `p50`, `schema_drift` (`3`) `132.3 ms`; `0o700`/`0o600` zero-plaintext verified                                                                                                                                                                                                         |
| **`CausalApiTap` Replay (`bench:corpus` / `phase6c:e2e`)** | `67.47x` (`bench:corpus`) / `28.87x` (`phase6c:e2e`)                                                                                               | Browserless HTTP JSON replay vs browser flow; `CausalPlaybookStoreV2` `>= 20x` hit SLA                                                                                                                                                                                                                                                                                             |
| **Multi-Archetype Corpus (`bench:corpus`)**                | `100/100` pass, `20/20` Red-Team taint blocks, `0` false positives                                                                                 | Self-contained local corpus + Mock BiDi WS server                                                                                                                                                                                                                                                                                                                                  |
| **Live Public-Web Bench v2 (`bench:live`)**                | **`25/32` online PASS** (`78.1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeouts                                                  | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde` `escalated_ok`), `7` `waf_or_challenge` skipped without bypass (`codeberg-explore` & `kernel-git` caught cleanly); succeeded latency `mean 811.67 ms` / `p50 656.22 ms` / `p95 1950.61 ms`; `4,320 MB` est saved; `static-ssr 5/5`, `docs 7/7`, `spa 6/6`, `registry 4/5`, `dev-platform 2/5`, `status-page 1/4`. |

> **32-Site Online `live-web-bench` Baseline (`scripts/bench/artifacts/live-web-latest.json`):** Verified online on `v1.3.0` (`2026-12-05T08:01:08.522Z`) with `--require-network --timeout-ms 12000` and Tier-2 `remote-cdp` (`liveNetworkVerified: true`). Honest failure breakdown: `7` targets hit `waf_or_challenge` and were skipped without bypass (`gitlab-explore`, `codeberg-explore` HTTP-200 JS/PoW interstitial, `kernel-git` HTTP-200 bot/Anubis-PoW interstitial, `npm-acorn` `403`, `github-status`, `npm-status`, `python-status`), and `1` (`crates-serde`) escalated `fast-http -> worker-spa -> remote-cdp` and succeeded (`empty_dom: 0`, `0` timeouts, `0` network errors). Offline/air-gapped CI runs still report `liveNetworkVerified: false` (`network_unavailable` or `--offline-fallback`) rather than fabricating live passes.

Rerun benchmarks on your own machine rather than reusing historical numbers across different hardware or CPU load (`bench:corpus` and `bench:spa` enforce strict millisecond `p95` budgets that expect an uncontended host).

<details>
<summary><strong>CLI Benchmark & E2E Runner Commands (from <code>package/cairn</code>)</strong></summary>

Setup details are in [CONTRIBUTING.md](CONTRIBUTING.md). See [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md) for fixture hashes, `compare.mjs` thresholds, and `live-web-bench.mjs` options.

```bash
npm test                    # build, skill-translation check, typecheck, node --test (src/**, scripts/bench/**, tests/bench/**)
npm run e2e                 # real Chrome, self-contained fixture server
npm run agent-os:e2e        # real Chrome E2E across all 7 Agent-OS pillars
npm run mcp:e2e             # MCP over pipes (17 tools)
npm run recovery:e2e        # kill Chrome and the host, assert recovery
npm run bench               # fixture benchmark, JSON + Markdown report
npm run bench:agent         # 6-scenario Agent-OS efficiency benchmark (legacy vs 0.3.0 vs 0.4.0)
npm run bench:engine        # Tier-0 FastHttp vs escalation benchmark
npm run engine:e2e          # Phase 6A real Chrome 152 stateful escalation E2E
npm run bench:spa           # Phase 6B tri-tier Worker-SPA, Layout2D, & ExternalProc bench
npm run worker-spa:e2e      # Phase 6B 8-scenario Worker-SPA + Chrome 152 + ExternalProc E2E
npm run bench:corpus        # Phase 6C 100-case corpus, <5ms CoW fork, 67.47x API replay & 300-ctx RSS
npm run bench:playbook-heal # 100-run self-healing CausalPlaybookStoreV2 curve (R51 401 + schema_drift)
npm run bench:live          # Live public-web adaptive routing benchmark (32 sites, 6 categories)
npm run firefox-bidi:e2e    # Real Firefox 136 WebDriver BiDi + FastHttp HttpOnly migration E2E
npm run external-proc:check # ExternalProc cairn-ext-v1 stdio & Unix socket self-check
npm run phase6c:e2e         # Phase 6C Chrome WS RemoteCDP + BiDi + Fork Write-Barrier + Causal API E2E
npm run bench:check         # quick run compared with scripts/bench/baseline.json
```

</details>

---

## Cinema Command Deck, 6 Studio Themes & Security Model

<div align="center">

<img src="docs/assets/cairn-themes-and-security.svg" alt="Cairn 6 Studio Themes and Host Security Model" width="100%" />

</div>

### Luminous Obsidian Waystone & 6 Studio Themes

Cairn ships a sculpted **Luminous Obsidian Waystone** brand emblem (`docs/assets/cairn.svg` and transparent-corner `cairn-{128,256,512}.png` icons with X11 `_NET_WM_ICON` and hicolor icon-cache refresh), a zero-CDN glassmorphic **Command Deck** home page (`assets/home.html`) with live **Theme Studio** miniature browser previews, a top-right **Cairn Control Menu** (`⋮` / shortcut `M`), a `Cmd/Ctrl+K` Command Palette, and a frosted-glass in-page Agent Telemetry HUD (`src/overlay-design.ts`).

The Chrome tab strip, toolbar, new-tab chrome, and Command Deck stay synchronized across **6 curated WCAG `>= 4.5:1` studio themes** plus `system` auto-follow:

| Theme ID           | Display Name    | Tone  | Aesthetic Palette                                                                     |
| :----------------- | :-------------- | :---- | :------------------------------------------------------------------------------------ |
| `dark` _(default)_ | **Obsidian**    | Dark  | Deep obsidian `#0B0D12` with precision cyan `#64D2FF` and emerald `#34D399`           |
| `light`            | **Alabaster**   | Light | Gallery porcelain `#F2F4F8` / `#FFFFFF` with sapphire `#0284C7`                       |
| `aurora`           | **Aurora**      | Dark  | Nordic midnight fjord `#070D16` with bioluminescent teal `#2DD4BF`                    |
| `amber`            | **Noir Gold**   | Dark  | Warm espresso charcoal `#100D0B` with champagne gold `#F5B041`                        |
| `crimson`          | **Velvet Rose** | Dark  | Cinema darkroom plum `#110A0E` with rose quartz `#F472B6`                             |
| `paper`            | **Sandstone**   | Light | Warm architectural limestone `#F1ECE4` with burnished terracotta `#B45309`            |
| `system`           | **System**      | Auto  | Follows OS `prefer-dark` -> `dark` (Obsidian) / `prefer-light` -> `light` (Alabaster) |

```bash
cairn theme aurora                    # persist theme and sync Chrome MV3 shell
CAIRN_THEME=amber cairn open          # override theme for a single launch
CAIRN_THEME_SWITCH=0 cairn open       # keep page toggle page-only without shell restart
```

### Host-Side Security Model

The agent may act with the operator's logged-in browser state, while page content is attacker-controlled. The host therefore enforces policy outside the prompt:

- **Default-deny isolation & audit**: Downloads, uploads, dialogs, and permissions default-deny with private directories, `realpath` checks, and a JSONL audit log (`0600`, hash chain in `strict` mode).
- **Origin, action-class & credential isolation**: Origin and action-class rules live in the host with confirmation hooks and `{{cred:...}}` references that never expose plaintext; cookies and storage-state bundles are AES-GCM encrypted (`0600`); `CausalPlaybookStoreV2` fails closed on plaintext secrets (`0o700`/`0o600`).
- **SSRF & anti-taint guards**: `FastHttpDomEngine`, `WorkerSpaEngine`, `executeDistilledPlaybook`, and `live-web-bench` enforce SSRF blocks on private/loopback targets by default; hidden-text prompt injections trigger `TaintBit` elevation and strip adversarial payloads.
- **Hard boundaries**: No JavaScript-level fingerprint spoofing, no `Runtime.enable` on every target, no CAPTCHA/anti-bot bypass (`handoff` only), and no Chrome sandbox disabling.

This protects against a page that tries to steer the agent; it does not protect against another process running as the same OS user. See [SECURITY.md](SECURITY.md) for the full threat model and private vulnerability reporting.

---

## Feature & Source Map

| Capability                                                                                                                                        | Where                                                                                                                                                                                         |
| :------------------------------------------------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux host: one Chrome per state directory, owned over `--remote-debugging-pipe` (no TCP debug port)                                              | `src/linux/host.ts`, `cairn open/stop/status`                                                                                                                                                 |
| Tri-tier adaptive kernel router & `PortableSessionBundle` escalation (`FastHttpDomEngine` -> `WorkerSpaEngine` -> `ChromeCdpEngine`)              | `src/engine/spi.ts`, `router.ts`, `fast-http-engine.ts`, `worker-spa-engine.ts`, `chrome-cdp-engine.ts`, `escalation.ts`                                                                      |
| Speculative CoW `WorkerSpaPage.fork()`, `HostWriteBarrier` (`fork_inspect` / `fork_commit` / `fork_discard`), & 2D AABB layout                    | `src/engine/worker-spa-engine.ts`, `write-barrier.ts`, `layout-2d.ts`                                                                                                                         |
| Zero-dependency RFC 6455 `RemoteCdpEngine`, live-verified `FirefoxBiDiEngine`, & out-of-process `ExternalProcEngine` (`cairn-ext-v1`)             | `src/engine/remote-cdp-engine.ts`, `firefox-bidi-engine.ts`, `external-proc-engine.ts`, `ws-lite.ts`, `docs/external-proc-protocol.md`                                                        |
| Self-healing causal API playbooks (`CausalApiTapRecorder`, `CausalPlaybookStoreV2`, `runDistilledOrHeal()`, zero-plaintext `0o700`/`0o600`)       | `src/engine/causal-api-tap.ts`, `causal-playbook-store.ts`                                                                                                                                    |
| Snapshot modes (`full`, `interactive`, `text`), viewport-first capture, `maxTokens`, `budgetKb`, persistent diff baselines (`0o600`)              | `page.snapshot({ mode, scope, maxTokens, budgetKb })`, `src/linux/diff-baseline-store.ts`, `src/linux/snapshot-diff.ts` (`frameId`)                                                           |
| Out-of-process iframe (OOPIF) snapshots, frame-scoped `frameId:backendNodeId` stale-ref healing, & semantic table/list compression                | `CAIRN_OOPIF_SNAPSHOT`, `CAIRN_SNAPSHOT_SEMANTIC`, `src/linux/snapshot-ax.ts`, `src/linux/stale-heal.ts` (`frameId:backendNodeId`)                                                            |
| Network observation & network-first extraction: XHR/fetch ring buffer, redaction, response bodies                                                 | `page.network()`, `page.responseBody()`, `page.waitForNetworkResponse()`                                                                                                                      |
| MCP stdio server with 17 tools (12 core enhanced + 5 Agent-OS + `enginePreference` + `fork_*` + `api_*`)                                          | `cairn mcp`, `src/mcp/tools.ts`, `src/mcp/runtime.ts`, `docs/mcp.md`                                                                                                                          |
| Agent-OS super-tools (`sense`, `extract`, `discoverApis`/`queryApi`, `smartFill`, `actWithIntent`, `playbook`, `parallel`, `diagnose`)            | `src/agent-os/`, `npm run bench:agent`, `npm run agent-os:e2e`                                                                                                                                |
| Crash recovery: spaces, tabs and ref staleness survive `kill -9`                                                                                  | `src/linux/supervisor.ts`, `instance-supervisor.ts`                                                                                                                                           |
| Isolation (`shared`, `ephemeral`, `profile`), `PriorityAgedSemaphore`, Linux PSS `60s/120%` reclaim, `copyProfileTemplate()`, & `workspaceLock()` | `CAIRN_PROFILE_ISOLATION`, `src/linux/locks.ts` (`PriorityAgedSemaphore`), `src/linux/task-spaces.ts` (`readProcessPssBytes()`, `selectReclaimableBackgroundTabs()`), `src/linux/profiles.ts` |
| Host-side action policy, confirmed classes, `{{cred:...}}` references & encrypted auth-state bundles                                              | `CAIRN_BROWSER_SECURITY`, `src/security/action-policy.ts`, `page.exportStorageState()`, `page.importStorageState()`                                                                           |
| Action receipts with DOM-delta diffs (`diff: true`), ordered `page.batch()`, `page.prewarm()`, & 19-check `cairn doctor`                          | `CAIRN_ACTION_DIFF=1`, `src/linux/doctor.ts` (`19` checks, `cairn doctor [--json] [--strict]`)                                                                                                |
| Read-only glassmorphic telemetry overlay, set-of-marks screenshots, Cinema Command Deck, Control Menu (`M`) & 6 Studio Themes                     | `cairn theme`, `page.overlay()`, `screenshot({ marks: true })`, `assets/home.html`, `src/overlay-design.ts`                                                                                   |
| Architecture overview: Host (`Unix socket 0600`), SDK bundle (`package/cairn`), & thin MCP adapter (`stdio`)                                      | `src/linux/host.ts` (stops on `cairn stop`, 30m idle, or build change); `help()` documents SDK                                                                                                |

---

## Reference, Compatibility & Provenance

<details>
<summary><strong>Configuration (`CAIRN_*` & `EGO_*`) and `ego-browser` Compatibility Contract</strong></summary>

`CAIRN_*` is the primary environment prefix. Every `CAIRN_X` is mapped to the compatible `EGO_X` before the harness reads configuration; an explicit `CAIRN_X` wins when both are set. An `EGO_*`-only setting still works but logs a one-time deprecation warning on `stderr`.

```bash
CAIRN_CHROME_BIN=/usr/bin/google-chrome cairn doctor
CAIRN_BROWSER_SECURITY=balanced cairn <<'JS'
const task = await taskSpace('policy-demo')
JS
CAIRN_LINUX_HEADLESS=1 cairn status
```

Key environment variables: `CAIRN_LINUX_HEADLESS=1`, `CAIRN_PROFILE_DIR`, `CAIRN_BROWSER_SECURITY=strict|balanced|open` (default `balanced`), `CAIRN_CREDENTIAL_REFS=0`, `CAIRN_MCP_DISABLE=1`, `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS`, `CAIRN_THEME`.

**Kept for compatibility:**

- the v2 `TaskSpace` / `Page` API and the v1 global helpers,
- the `role "name" [ref=N]` snapshot line format and ref semantics,
- the agent Skill printed by `cairn skill` (alias: `ego-browser skill`),
- `globalThis.ego` and all 16 helper methods,
- the `ego-browser` command name (via the `cairn-ego-compat` / `cairn-compat` shim) and the `EGO_*` environment variables (`CAIRN_*` is authoritative; `EGO_*` is mapped for compatibility and deprecated for new configuration).

The desktop entry installs as **Cairn** and runs `cairn open %u`. The `.deb` split ships `/usr/bin/cairn` in `cairn` and `/usr/bin/ego-browser` as a shim in `cairn-ego-compat`, which depends on `cairn (= <version>)`. Set `CAIRN_DEB_COMPAT_ALIAS=1` when building for the pre-split behavior: one package with `/usr/bin/ego-browser` as a symlink.

**Different from the upstream macOS/Windows app:**

- There is no native Spaces UI, no permission-prompt integration, and no `ego://` protocol pages. Handoff and takeover are CLI calls.
- Profiles are synthetic: `Default` plus per-profile directories. Personal Chrome profiles and their logins are not imported.
- `loc=` locators are best-effort conveniences; refs remain the contract. There is no byte-level `loc=` compatibility.
- Same-process iframe content is still absent from legacy snapshots (pruned snapshots recurse when `EGO_SAME_PROCESS_IFRAME!=0`); OOPIF subtrees are recursed.
- New capabilities are added as new methods or optional arguments; existing calls keep their meaning.

</details>

<details>
<summary><strong>`v1.3.0` Stability Contract & Current Limitations</strong></summary>

**Stable under semantic compatibility** (changes would be a breaking release):

- the 16 helper methods,
- the `role "name" [ref=N]` snapshot format and ref semantics,
- the `cairn` CLI and its subcommands.

**Experimental** (may evolve across `1.x` minor releases, with release notes):

- profile isolation modes (`CAIRN_PROFILE_ISOLATION` / `EGO_PROFILE_ISOLATION`),
- MCP tool names and JSON schemas,
- semantic and diff snapshot options,
- security policy defaults and confirmation classes.

**Current limitations:**

- Same-process iframes are not included in legacy snapshots; only OOPIF content is recursed by default across all modes.
- Stale-ref healing matches on role, name, and a landmark/id fingerprint, and only when the match is unique; ambiguous matches return candidates.
- Persistent diff baselines (`diff-baselines.json`, atomic `0o600`, LRU `64`, `24h` TTL) and `frameId`-scoped iframe/OOPIF diff/heal identity shipped in `v1.3.0` (disable persistence with `CAIRN_PERSIST_DIFF_BASELINES=0`; baselines older than `24h` or from evicted LRU slots fall back to a full snapshot).
- Marked-screenshot offsets across frames and `fullPage` are approximate.
- `clipboardReadWrite`, `idleDetection`, and sensors have no valid CDP permission name on the tested Chrome build and are documented as unenforced.
- `PDF` and `fill_form` exist in MCP but not as full `Page` APIs.
- Official Chrome 158 ignores `--load-extension`; Chrome MV3 shell themes require Chrome for Testing `152` (or compatible builds honoring `--load-extension`).

</details>

<details>
<summary><strong>Engineering Roadmap (<code>v0.1.0 -> v1.4.0</code>)</strong></summary>

See the full engineering blueprint, exit metrics, and kill criteria in [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md).

| Phase & Versions                  | Status                                            | Key Capabilities & Milestones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| :-------------------------------- | :------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1-3 (`v0.1.0 - v0.3.0`)** | Verified                                          | Persistent Linux Chrome/CDP host (`--remote-debugging-pipe`), snapshot pruning (`full`/`interactive`/`text`, `maxTokens`/`budgetKb`), diff snapshots & stable refs, OOPIF & semantic table compression, action receipts (`diff:true`), `page.batch()`, `waitForNetworkResponse()`, `prewarm()`, `workspaceLock()`, network observation, crash recovery (`kill -9` in ~611-780 ms), AES-GCM auth/storage bundles, and 12-tool MCP server.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **Phase 4 (`v0.4.0`)**            | Verified                                          | Agent-OS cognitive super-tools (`sense`, `discoverApis`/`queryApi`, `extract`, `smartFill`, `actIntent`, `playbook`, `parallel`, `diagnose`), 17 MCP tools, same-space RWLock read concurrency + priority aging, and `36.85x` composite efficiency index (`npm run bench:agent`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **Phase 5 (`v0.5.0 - v0.5.1`)**   | Verified                                          | Luminous Obsidian Waystone brand emblem & transparent-corner PNG icons, 6 WCAG `>= 4.5:1` MV3 Chrome themes + `system`, Cinema Command Deck `home.html` (`Cmd/Ctrl+K`, `#themes`, `#agent-os`), top-right Cairn Control Menu (`M`), shared-context fix for Chrome 152 native 3-dot crash, and X11 `_NET_WM_ICON` + hicolor `postinst`/`postrm` refresh.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Phase 6 (`v0.6.0 -> v1.0.0`)**  | Phase 6A-6C Verified                              | **Phase 6A (`0.6.0-dev` SPI)**: `CairnEngine` SPI + `ChromeCdpEngine` + Tier-0 `FastHttpDomEngine` + `PortableSessionBundle` escalation. **Phase 6B (`0.7.0-dev` Worker-SPA & 2D Layout)**: isolated `WorkerSpaEngine` (`56.2 MB` base RSS), `Quiescence` (`15/15`), pure-TS 2D AABB occlusion & hidden-text taint, `ExternalProcEngine`, and 2-hop Chrome 152 hot escalation. **Phase 6C (`v0.8.0-v1.0.0` CoW Fork, Write-Barrier, Causal API & BiDi/RemoteCDP)**: `WorkerSpaPage.fork()` + `HostWriteBarrier` (`0` origin misfires), `CausalApiTap` browserless distiller, RFC 6455 `RemoteCdpEngine` & `FirefoxBiDiEngine`, `100/100` multi-archetype corpus (`20/20` Red-Team taint block), and `300/300` concurrent contexts (optional native Rust N-API `taffy`/`landlock` & optional CEF desktop shell left as future native tracks).                                                 |
| **Milestone 2 (`v1.1.0`)**        | Verified (`1,265/1,265` tests)                    | **Self-Healing Causal Playbooks (`CausalPlaybookStoreV2` + `runDistilledOrHeal`)**: `0o700`/`0o600` zero-plaintext persistence, schema-drift validation, auto-re-record & overwrite healing on `401/403/410`/`schema_drift` (`>= 20x` hit speedup). **MCP & Production Engines**: `enginePreference`, `tabs` CoW `fork`/`fork_inspect`/`fork_commit`/`fork_discard`, and `playbook` `api_*` inside the exact `17`-tool surface; `FirefoxBiDiEngine` hardened & live-verified against Firefox `136.0` (`npm run firefox-bidi:e2e`); `ExternalProcEngine` `cairn-ext-v1` template, [docs/external-proc-protocol.md](docs/external-proc-protocol.md), and `npm run external-proc:check`. **Pre-Flight & Live Bench v2**: false-positive cleanup in `evaluateEscalationSignals()` + `32`-site `6`-category `live-web-bench.mjs` (`--url-file`, `--category`, `--compare-engines`, `byCategory`). |
| **Milestone 3 (`v1.2.0`)**        | Verified (`plugins/cairn` `40/40` + live `27/32`) | **Plugin CI & Script Sync**: synced `plugins/cairn/skills/ego-browser/scripts/{build-deb.sh,install-linux.sh}` (`40/40` plugin tests green). **Scheduler & Linux Quotas**: `PriorityAgedSemaphore` (`interactive`/`normal`/`bulk` + per-`spaceKey` round-robin + `agingWindowMs`), `/proc/<pid>/smaps_rollup` PSS quota tracking (`readProcessPssBytes()`, `readProcessTreePssBytes()`), `60s/120%` background tab auto-reclaim (`selectReclaimableBackgroundTabs()`), and `copyProfileTemplate()`. **MCP & Online Live-Web Baseline**: normalized `task_space` `quota`/`isolation`/`cookieBundle`/`authState` options + `auth_state` E2E; verified 32-site online `live-web-bench` (`27/32` PASS, `0` timeouts, `p50 595.68 ms`, `4,815 MB` est saved); full-stack `1.2.0` lockstep.                                                                                                        |
| **Milestone 3+ (`v1.3.0`)**       | Verified (`32.58x` 100-run + live `25/32`)        | **HTTP-200 Bot/PoW & Empty-DOM Hardening**: generic HTTP-200 bot/Anubis-PoW interstitial detection (`codeberg-explore`, `kernel-git`) + post-quiescence empty-DOM `WorkerSpaEngine -> Tier-2` escalation (`crates-serde` `escalated_ok`, `0` `empty_dom`). **Persistent Diffs & `frameId` Isolation**: durable `diff-baselines.json` (`0o600`, LRU `64`, `24h` TTL) + `frameId:backendNodeId` scoping across iframes/OOPIFs. **100-Run Playbook Curve & Release CI**: `npm run bench:playbook-heal` (`32.58x` amortized, `88.54x` warm `1.34 ms` `p50`, `87.96%` tokens saved, `R51` `401` heal `125.2 ms`, `schema_drift` `132.3 ms`), automated `.deb` + `SHA256SUMS` CI, `19`-check `cairn doctor`, and full-stack `1.3.0` lockstep.                                                                                                                                                      |
| **Milestone 4 (`v1.4.0`)**        | Verified (`5/5` 4B + `16/16` WebArena)            | **Predictive Route Cache & Escalation Demotion (`router.ts`, `fast-http-engine.ts`)**: skips redundant Tier-0 probes on dynamic origins with clean cross-route demotion. **4B Closed-Loop Affordances & Shadow DOM Peak Shaving (`snapshot-ax.ts`, `settle.ts`, `page-waits.ts`, `page-actions.ts`, `page-model.ts`)**: lifted fixed `Qwen3.5-4B` closed-loop pass rate **`3/5 -> 5/5 (100%)`** (`7,296` tok, `1,490.62 ms` `browserMs` vs `@playwright/mcp` `4/5` / `8,388.52 ms`), cut `/shadow-dom-form` **`1,506.9 -> 627.345 ms`** (`2.40x` faster), kept **`16/16 (100%)`** WebArena (`cairnWarm` `p50=14.036 ms`, `6.94x`) and **`100%` (`6/6`)** covert injection blocking. |

</details>

<details>
<summary><strong>Provenance, Upstream Project Notes &amp; NOTICE Attribution</strong></summary>

Cairn began as an independent Linux port of **ego-lite** (MIT, © CitroLabs), built on that open-source harness and the Linux host from [upstream PR #291](https://github.com/citrolabs/ego-lite/pull/291) (formerly published as `ego-lite-linux`). It is an independent project, not affiliated with, endorsed by, or sponsored by CitroLabs; "ego", "ego lite", and "CitroLabs" are their owners' marks and are used only for attribution (see [NOTICE](NOTICE)). Compatibility is deliberate: `globalThis.ego`, the 16 helper methods, the `role "name" [ref=N]` snapshot format, and the `ego-browser` command alias are kept as a stable contract.

### Upstream project notes

The notes below describe the upstream macOS/Windows browser this host derives from. They are kept for context; features, downloads, benchmarks, and links may differ from Cairn and are not claims about this repository.

The upstream product is a browser where you and your AI agents work in parallel. Agents run browser tasks in their own Spaces, isolated workspaces inside the same browser, while you keep browsing in yours. Existing tools are often a bridge to a browser rather than a browser of their own; the upstream design instead keeps the agent and the user in one browser, and the agent can reach the user's real logins and tabs through the helper API.

#### Upstream highlights

| Feature                                               | What it does                                                                                                                                  |
| :---------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| **Code-based, not CLI-based: fewer round trips**      | Capabilities are wrapped as JavaScript functions the agent calls directly, so a multi-step task becomes one script instead of a command loop. |
| **A dedicated Space for every agent**                 | Each agent gets its own isolated Space; you can take it over or stop it at any time.                                                          |
| **Parallel workspaces**                               | Several agents run at once without colliding or stealing your tabs.                                                                           |
| **Page Snapshot**                                     | The browser engine produces a structured text view of the page, including deeply nested iframes.                                              |
| **Any agent can drive it**                            | Snapshot, fill, click, wait, navigate, and capture are exposed as in-page JavaScript tools.                                                   |
| **Experience accumulation** _(upstream, coming soon)_ | The official Skill distills successful actions into reusable tools and workflows.                                                             |

#### Upstream benchmark

Upstream reports that its browser led on speed, success rate, and cost on Real-World Bench: 31 complex tasks on live websites, driven by the same agent and model, graded against per-task rubrics. These are upstream results for the macOS/Windows app. Cairn has not reproduced them, and the numbers should not be read as a claim about this repository. The measurements Cairn does claim are in [Benchmarks & Verified Metrics](#benchmarks--verified-metrics).

#### Upstream docs, community & license

- Documentation: [lite.ego.app/document/](https://lite.ego.app/document/)
- Discord: [discord.gg/5eGZVvHbTq](https://discord.gg/5eGZVvHbTq)
- GitHub: [citrolabs](https://github.com/citrolabs)
- X/Twitter: [@ego_agent](https://x.com/ego_agent)
- License: The contents of the upstream repository are released under the [MIT License](LICENSE); the upstream browser itself is a separate, free download.

</details>

---

## Contributing, Support, Security & License

- **Development setup & test matrix**: [CONTRIBUTING.md](CONTRIBUTING.md)
- **Questions & bug reports**: [SUPPORT.md](SUPPORT.md)
- **Security reports**: [SECURITY.md](SECURITY.md) — report privately, never in a public issue
- **Community standards**: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Release history**: [CHANGELOG.md](CHANGELOG.md)
- **License & third-party notices**: [MIT](LICENSE) (retaining CitroLabs and tomato copyright notices; derived from `ego-lite`) · [NOTICE](NOTICE)
