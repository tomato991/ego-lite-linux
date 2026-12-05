# Cairn (`v1.4.0` Cognitive Runtime & Node Helper SDK)

Cairn is a Linux-native, multi-kernel cognitive browser OS and persistent
Chrome/CDP host compatible with the `ego-browser` harness. It pairs zero-Chrome
and process-isolated execution kernels with real Chrome/Chromium, RemoteCDP,
Firefox WebDriver BiDi, and out-of-process `ExternalProc` adapters — exposing
Agent-OS super-tools, self-healing causal API playbooks, `TaskSpace` isolation,
a 17-tool MCP server, and `globalThis.ego` helper compatibility. The primary
command is `cairn`; `ego-browser` remains a compatible alias via
`cairn-compat` (`cairn-ego-compat`).

```text
cairn CLI / 17-tool MCP / stdin JS SDK (TaskSpace, Page, Agent-OS, globalThis.ego)
       |
       v  HybridEngineRouter (enginePreference: auto | fast-http | worker-spa | chrome-cdp | firefox-bidi | remote-cdp | external-proc)
       |-- Tier-0:  FastHttpDomEngine    -- streaming HTML/DOM, JSON-LD/RSC, HTTP-200 bot/PoW signals (0 Chrome)
       |-- Tier-1:  WorkerSpaEngine      -- child_process.fork + VM realm + 2D AABB Layout + empty-DOM escalation + CoW fork() & HostWriteBarrier
       |-- Tier-1b: FirefoxBiDiEngine    -- W3C WebDriver BiDi (isolated storageKey userContext + sourceOrigin cookie partitioning)
       '-- Tier-2:  Full Browser Kernels -- ChromeCdpEngine (--remote-debugging-pipe) | RemoteCdpEngine (WS) | ExternalProcEngine (cairn-ext-v1)
       |
       v  Agent-OS (sense, extract, discoverApis/queryApi, smartFill/actIntent, playbook, parallel, diagnose) + CausalPlaybookStoreV2 (0o700/0o600)
```

## Build and run

```bash
npm ci
npm run build     # bundle dist/out/{index,host,worker-spa-runtime}.js + assets + skills
npm test          # build + skill-translation check + tsc --noEmit + node --test (src, scripts/bench, tests/bench)
```

The build emits:

- `dist/out/index.js`: bundled ESM CLI and SDK entrypoint (`cairn` binary; `cairn nodejs <<'EOF'` and `ego-browser nodejs` dispatch here)
- `dist/out/host.js`: persistent Linux host daemon (`Unix` socket `0600`)
- `dist/out/worker-spa-runtime.js`: isolated Tier-1 `WorkerSpaEngine` child runtime
- `dist/out/assets/`: Command Deck `home.html`, SVG/PNG icons, and 6 Chrome MV3 themes
- `dist/out/ego-browser/SKILL.md`: rendered versioned usage guide printed by `cairn skill`
- `dist/out/agent-skills/ego-browser`: bundled entry Skill and site learnings

The v2 `TaskSpace`, `Page`, and Agent-OS APIs are preloaded in heredoc scripts;
the v1 global helpers remain available for existing scripts.

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
EOF
```

`page.screenshot({ marks: true })` draws `@ref` number labels (max 200) on the
image and removes them before returning; `{ marks: { refs: ["@12"] } }`
annotates only selected refs.

`page.overlay({ text?, state?, detail?, actions?, progress?, expanded?, ref?, ttlMs? })`
shows the read-only glassmorphic telemetry pill (`state` is
`idle`/`planning`/`acting`/`blocked`, with legacy `working`/`done`/`error`
aliases; `progress` is `{current,total}` or a short string; `actions` keeps the
last three expansion lines) and a 2px DOM highlight; it never accepts clicks;
`page.clearOverlay()` removes it. The stylesheet is injected once per
document/frame.

## Diagnostics

`cairn doctor` runs **19 read-only checks**:

1. `node` (Node.js `22+`)
2. `chrome-binary` (Chrome/Chromium discovery or `CAIRN_CHROME_BIN`)
3. `chrome-version` (default major range `140-170`, override with `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION`)
4. `theme` (bundled MV3 theme availability and `--load-extension` support)
5. `debugging-pipe` (`--remote-debugging-pipe` headless probe)
6. `display` (`CAIRN_LINUX_HEADLESS=1`, Wayland, or X11)
7. `proxy` (local proxy TCP reachability or `CAIRN_CHROME_PROXY`)
8. `state-dir` (`0700` permissions and ownership)
9. `host` (persistent Linux host daemon status)
10. `profile-isolation` (`CAIRN_PROFILE_ISOLATION`)
11. `mcp` (stdio MCP bundle availability)
12. `disk` (free disk space thresholds)
13. `cairn-version` (Cairn CLI version `1.4.0` and host protocol alignment)
14. `worker-spa-bundle` (`dist/out/worker-spa-runtime.js` readability and non-zero size)
15. `remote-cdp` (`CAIRN_REMOTE_CDP_URL` / `CAIRN_REMOTE_CDP_ENDPOINT`)
16. `firefox-bidi` (`CAIRN_BIDI_ENDPOINT` / `CAIRN_FIREFOX_BIN` or passive `PATH` version probe)
17. `external-proc` (`CAIRN_EXTERNAL_PROC_CMD` / `CAIRN_EXTERNAL_PROC_SOCKET`)
18. `diff-baseline-store` (`diff-baselines.json` persistence, permissions, or `CAIRN_PERSIST_DIFF_BASELINES=0`)
19. `bot-interstitial-escalation` (`evaluateEscalationSignals()` + `FastHttpDomEngine` HTTP-200 bot/PoW guard readiness)

Unconfigured optional remote engines report `ok` so `cairn doctor --strict`
passes out of the box. `--json` prints a structured `DoctorReport` (`version`,
`hostProtocol`, `status`, `strict`, `summary`, `checks`) on `stdout` and
diagnostics on `stderr`; any `fail` exits `1`, and `--strict` turns warnings
into failures. `node scripts/doctor-linux.mjs [--strict]` prints the full JSON
diagnostics summary including `cairnVersion`, `hostProtocol`, `workerSpaBundle`,
`engines`, and all 19 checks.

## MCP server

`cairn mcp` serves the browser helpers over MCP stdio (alias: `ego-browser mcp`;
newline-delimited JSON-RPC 2.0). `stdout` carries protocol frames only;
diagnostics go to `stderr`.

The server exposes **17 tools** (`8` readonly tools; `additionalProperties: false`;
validated by `assertSafeToolSurface()`):

- **12 enhanced core tools**: `browser`, `task_space` (accepts `enginePreference`, `isolation`, `quota`, `cookieBundleId`, `profileId`), `tabs` (supports CoW `fork`, `fork_inspect`, `fork_commit`, `fork_discard` + `writeBarrier`), `navigate` (accepts `enginePreference`), `snapshot` (`diff`, `maxTokens`, `budgetKb`), `act` (supports `intent`, `autoDismiss`, `verify`), `fill_form` (`smartData`, `autoDismiss`, `verify`), `wait`, `network` (`list`, `body`, `discover`, `query`), `auth_state` (`export`, `import`), `screenshot`, and `pdf`.
- **5 Agent-OS super-tools**: `sense`, `extract`, `playbook` (includes causal API actions `api_list`, `api_inspect`, `api_delete`, `api_run` with host-only `credentialProvider`), `parallel`, and `diagnose`.

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "cairn": { "command": "cairn", "args": ["mcp"] }
  }
}
```

Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "cairn": { "command": "cairn", "args": ["mcp"] }
  }
}
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.cairn]
command = "cairn"
args = ["mcp"]
```

Rollback and narrowing use `CAIRN_*` as the primary prefix (`EGO_*` aliases
remain supported with a one-time deprecation warning on `stderr`):
`CAIRN_MCP_DISABLE=1` disables the server, `CAIRN_MCP_TOOLS=snapshot,network`
exposes only the named tools, and `CAIRN_MCP_READONLY=1` keeps only the 8
read-only tools. See `../../docs/mcp.md` for full schemas and error codes.

Local invocation without the browser (for debugging the helper bundle itself)
reads `stdin`:

```bash
node dist/out/index.js <<'JS'
help()
JS
```

Use `-h` or `--help` to print the local CLI usage.

## Linux host, TaskSpace isolation & environment variables

On Linux, `src/linux/` launches a private Chrome/Chromium over
`--remote-debugging-pipe` (no TCP debugging port) and installs a compatible
`globalThis.ego` alongside the multi-kernel `HybridEngineRouter`. Build and
install with:

```bash
sh ../../skills/ego-browser/scripts/install-linux.sh
cairn status
```

The installer requires Node.js 22+ and a Chrome/Chromium binary (or
`CAIRN_CHROME_BIN`), writes `~/.local/bin/cairn` (plus the `ego-browser` alias
with `--with-ego-alias`), and supports `cairn -e CODE`,
`cairn nodejs <<'EOF' ... EOF`, `skill`, `status`, `stop`, `theme`, `doctor`,
`mcp`, and `open [URL]`. It also installs a `Cairn` desktop entry and multi-size
hicolor icons. See `../../skills/ego-browser/references/install-linux.md` for
details.

### Configuration (`CAIRN_*` primary, `EGO_*` deprecated alias)

`CAIRN_*` is the authoritative environment prefix (`src/env-compat.ts`). Before
reading config, `applyCairnEnvAliases()` maps each `CAIRN_X` to `EGO_X` (explicit
`CAIRN_X` overrides `EGO_X`; `EGO_*`-only config works with a one-time `stderr`
deprecation warning).

### Task-space isolation & Linux PSS memory quotas

- **Default `"Cairn"` window vs isolated agent spaces**: `openLinuxWindow()` opens the primary `"Cairn"` window in Chrome's default persistent `shared` `BrowserContext` (avoiding the Chrome 152 SIGSEGV on off-the-record AppMenu launches). Agent task spaces can use `shared`, `ephemeral` (off-the-record `BrowserContext`), or `profile` isolation (`CAIRN_PROFILE_ISOLATION=1` / `CAIRN_PROFILE_DIR`), and `copyProfileTemplate()` clones clean profile templates while skipping Chrome lock and cache files.
- **PSS memory quotas & auto-reclaim**: `src/linux/task-spaces.ts` reads `/proc/<pid>/smaps_rollup` (`readProcessPssBytes()`, `readProcessTreePssBytes()`) and `selectReclaimableBackgroundTabs()` automatically reclaims idle background tabs (`60s` idle at `>= 120%` of the space memory quota).
- **Persistent diff baselines & frame-scoped stale-ref healing**: `DiffBaselineStore` (`src/linux/diff-baseline-store.ts`) persists snapshot diff baselines to `diff-baselines.json` (`0o700`/`0o600`, LRU `64` entries, `24h` TTL, `2 MiB` cap; disable with `CAIRN_PERSIST_DIFF_BASELINES=0`). Diff keys (`src/linux/snapshot-diff.ts`) and stale-ref heal fingerprints (`src/linux/stale-heal.ts`) are scoped by `frameId:backendNodeId` across same-process iframes and OOPIFs, matching uniquely by locator/fingerprint (`matchHealCandidates`) rather than falling back to ambiguous guesses.

Known Linux host boundaries:

- Pruned snapshots recurse through same-process and out-of-process iframes (disable either with `CAIRN_SAME_PROCESS_IFRAME=0` or `CAIRN_OOPIF_SNAPSHOT=0`); the legacy snapshot keeps returning only the main document tree.
- There is no native Spaces UI or OS permission-prompt integration; handoff and takeover use CLI calls.
- Synthetic `Default` and per-profile directories never import personal desktop Chrome profiles automatically.
- Clipboard paste needs `wl-clipboard` (Wayland) or `xclip` (X11).

## Skill workspace

The usage guide lives in `skill-body/SKILL.md`; the build renders it to
`dist/out/ego-browser/SKILL.md`, where `cairn skill` prints it. Site learnings
live in the entry Skill at `../../skills/ego-browser/learnings/`; the build
copies the entry Skill to `dist/out/agent-skills/ego-browser`. Override the
runtime skill workspace with `CAIRN_BROWSER_AGENT_WORKSPACE`:

```bash
CAIRN_BROWSER_AGENT_WORKSPACE=/path/to/skill cairn nodejs <<'EOF'
cliLog(await siteSkills())
EOF
```

Site learnings under `agentWorkspace()/learnings/<site>/` are active and read on
every helper call. Validate them with:

```bash
npm run validate:site-skills
```

## Network-first extraction

Many pages render data that they already fetched as JSON. Reading that response
is cheaper and more stable than parsing the DOM, and it does not depend on
markup or timing. Arm the wait before the action that triggers the request (or
use `page.discoverApis()` / `page.queryApi()` / `CausalPlaybookStoreV2`):

```js
const pending = page.waitForNetworkResponse("/api/items");
await page.click("button[type=submit]");
const { entry, text, json } = await pending;
console.log(entry.status, json.items.length);
```

`waitForNetworkResponse(pattern, {timeout = 15000, since = 0, method?, extract = true, maxBytes = 262144})`
polls `page.network()` every 100ms for the first request whose URL contains
`pattern` and whose response has finished. It reads the body with
`page.responseBody()`, parses JSON when `extract` is true and the MIME type is
JSON (with token keys redacted), skips already-consumed requests, and throws
`EGO_NETWORK_TIMEOUT` on timeout.

## Page prewarm

Enter a Page before acting: `prewarm()` takes a viewport snapshot (building the
accessibility tree and the diff baseline) and then lets the page settle. It
never throws — a failure resolves `{warmed:false, reason}`:

```js
const warm = await page.prewarm(); // {warmed:true, ms, contentLength}
```

Options are `{timeout = 5000, mode = "interactive", maxTokens = 200}`.

## Workspace locks

`workspaceLock(name, {ttlMs = 120000, waitMs = 0})` takes a cross-process lock
under the Linux host state directory, keyed by an arbitrary name (a file set, a
profile, a build directory) rather than an origin. A second process gets
`EGO_WORKSPACE_LOCKED` with `{holder, retryAfter}`; pass `waitMs` to poll
instead. An expired TTL or dead holder PID is reclaimed, and `fence` increases
on every acquisition.

```js
const lock = await workspaceLock("dataset-build", { ttlMs: 60000 });
try {
  await workspaceRenew(lock.lockId, 60000);
  console.log(await workspaceLocks());
} finally {
  await workspaceUnlock(lock.lockId); // {released:true}
}
```

The locks are SDK-only: the MCP server keeps its 17-tool surface, so scripts
that need them run through `cairn nodejs` (or the embedded SDK). Non-Linux
runtimes return `EGO_UNSUPPORTED`.

## Parallel reads & priority scheduling

- **Same-space RWLock & `PriorityAgedSemaphore`**: `src/linux/host.ts` and `src/linux/locks.ts` allow concurrent read-only operations within a single task space (`CAIRN_SPACE_READ_CONCURRENCY`, default `6`, mapped to `EGO_SPACE_READ_CONCURRENCY`), while writes drain readers and serialize exclusively. `PriorityAgedSemaphore` enforces `interactive > normal > bulk` priority lanes, round-robin fairness across `spaceKey` tenants, and `agingWindowMs` anti-starvation promotion.
- **Cross-space & multi-URL fan-out**: Different task spaces have independent lanes for `Promise.all` reads, and `task.parallel({ urls, mode, maxConcurrency, maxTokens })` fans out safely across validated `http`/`https` URLs with bounded concurrency and guaranteed tab cleanup.

```js
const [first, second] = await Promise.all([
  firstPage.evaluate("document.title"),
  secondPage.evaluate("document.title"),
]);
```

Keep writes (navigation, clicks, form fills) serialized per space even across
different spaces so failures and receipts stay unambiguous.

## Source layout

```text
src/
  index.ts                 CLI entry & command router (cairn, mcp, doctor, theme, open, status, stop, skill)
  version.ts               CAIRN_VERSION (1.4.0)
  env-compat.ts            CAIRN_* -> EGO_* prefix alias & deprecation warning layer
  run.ts                   stdin/eval runner; injects SDK helpers and executes agent scripts
  helpers.ts               public v1/v2 helper surface (re-exports + glue)
  page-model.ts            TaskSpace/Page lifecycle and operations
  public-api-schema.ts     v2 validation, help(), and reference source
  browser-runtime.ts       bridge to globalThis.ego (CDP, sessions, events)
  element-resolver.ts      resolves @N / CSS / XPath / ARIA / frame targets
  http.ts                  serverFetch, browserFetch
  cdp-eval.ts              cdp() and js() raw eval
  overlay-design.ts        glassmorphic read-only Agent Telemetry HUD
  driver/
    pointer.ts             click, hover, drag, scroll, scrollBy
    observe.ts             snapshot, captureScreenshot, elementCenter
    keyboard.ts            typeText, pressKey, fillInput, dispatchKey
    nav.ts                 tabs, gotoUrl, openOrReuseTab, closeTab
    load.ts                waitForLoad and load orchestration
    waits.ts               waitForElement, waitForNetworkIdle, wait
    files.ts               uploadFile
  engine/
    spi.ts, router.ts      CairnEngine SPI, HybridEngineRouter, PortableSessionBundle escalation
    fast-http-engine.ts    Tier-0 FastHttpDomEngine + HTTP-200 bot/PoW interstitial signals
    worker-spa-engine.ts   Tier-1 WorkerSpaEngine, empty-DOM escalation, CoW fork(), worker-spa-runtime.ts
    layout-2d.ts           pure-TS 2D box/Stacking-Context AABB occlusion & hidden-text taint
    write-barrier.ts       HostWriteBarrier for speculative CoW forks
    causal-api-tap.ts      CausalApiTapRecorder & browserless playbook distiller
    causal-playbook-store.ts  CausalPlaybookStoreV2 (0o700/0o600 zero-plaintext, runDistilledOrHeal)
    chrome-cdp-engine.ts   Tier-2 persistent Chrome CDP engine
    remote-cdp-engine.ts   Tier-2 RFC 6455 WebSocket CDP engine (ws-lite.ts)
    firefox-bidi-engine.ts Tier-1b W3C WebDriver BiDi engine (isolated storageKey partitioning)
    external-proc-engine.ts  Tier-2 out-of-process cairn-ext-v1 stdio/unix engine
  agent-os/
    sense.ts, extract.ts, api-discover.ts, intent-act.ts, playbooks.ts, parallel.ts, diagnose.ts
  mcp/
    tools.ts, runtime.ts, server.ts, protocol.ts   17-tool stdio MCP server
  security/
    action-policy.ts, policy.ts, credential-store.ts, storage-state.ts, audit.ts
  linux/
    host.ts                Linux CDP host daemon, RWLock scheduler, PSS reclaim loop
    doctor.ts              19-check read-only diagnostics
    diff-baseline-store.ts durable diff-baselines.json (0o600, LRU 64, 24h TTL)
    snapshot-diff.ts, snapshot-ax.ts, stale-heal.ts, ref-fingerprint.ts  frameId-scoped diff & heal
    locks.ts               PriorityAgedSemaphore & AccountLocks
    task-spaces.ts         TaskSpace isolation, smaps_rollup PSS reading & 60s/120% tab reclaim
    profiles.ts            per-profile management & copyProfileTemplate()
    theme.ts               6 studio themes + system follow + MV3 Chrome shell sync
    supervisor.ts          crash recovery & restart circuit breaker
    workspace-lock.ts      name-keyed cross-process workspace locks (SDK-only)
  learning/                site-learnings discovery and manifest validation
scripts/
  build.mjs                esbuild + Rollup bundling
  bench/                   fixture, Agent-OS, engine, SPA, corpus, playbook-heal & live-web harnesses
```

See `skill-body/SKILL.md` for the agent-facing workflow and `help()` for the v2
API reference. The old global helpers remain available as a v1 compatibility
surface for existing scripts.

## Design constraints

- The browser runtime owns tabs, task spaces, CDP transport, snapshots, and event delivery. This package keeps only agent-facing ergonomics.
- Snapshot helpers use the browser runtime contract: `ego.snapshot({ scope, root, includeActionMarks, includeStableLocator })`; the Page API resolves a subtree `root` from a Page-scoped snapshot ref before invoking it.
- V2 Page refs are SDK-assigned ids bound to a frame (`frameId`), document, and `backendNodeId`. Input actions preserve refs to unchanged nodes, allowing consecutive ref actions. Partial snapshots retain omitted refs; full-page snapshots replace the active set. The Page ledger persists mappings and invalidation across Agent rounds. Stale-ref healing (`matchHealCandidates`) is scoped by `frameId:backendNodeId` and requires a unique locator/fingerprint match; ambiguous or missing refs require a fresh snapshot.
- Page selectors search the top document first. Input actions search frames when the top document has no match usable for that action, then require one usable frame match.
- The selector parser supports the documented Ego forms plus a narrow Playwright-compatible subset: `css=`, terminal `:has-text()`, `:text-is()`, `>> nth=N` after CSS/text/href selectors (`N >= 0` or `-1`), and role `name*=` matching.
- Clicks require an enabled element and a real hit target. Hover and drag keep the hit-target requirement but may address disabled elements. DOM-backed actions such as `selectOption()` require a rendered, enabled control but may operate on an opacity-zero native control used by a custom widget. Like Playwright, `selectOption()` can programmatically choose a disabled option.
- Network-idle waits use continuous per-Page and OOPIF request state; they do not consume the CDP events returned by `page.events()` or include other Pages.
- `fill()` verifies that editing took effect, not that application formatting preserved the requested string byte-for-byte. Business postconditions remain explicit Page reads or waits.
- New public APIs must be added to `public-api-schema.ts`; runtime validation, default `help()`, and the usage guide must remain aligned.
- Embedded hosts should await the exported `disposeEgoSdk()` hook before discarding a Node context, then drop that context.
- Site-specific reusable experience belongs under `../../skills/ego-browser/learnings/`, not in this package.

## License

MIT
