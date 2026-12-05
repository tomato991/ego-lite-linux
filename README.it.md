<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**Un browser per agenti IA nativo per Linux e host Chrome/CDP multi-kernel, compatibile con l'harness `ego-browser`.**

Cairn unisce motori senza Chrome (`FastHttpDomEngine`) e kernel SPA isolati (`WorkerSpaEngine`) con Chrome/CDP persistente, `RemoteCdp`, `FirefoxBiDi` ed esecuzione out-of-process `ExternalProc` — integrando `TaskSpace`, snapshot incrementali `diff`, fork speculativi CoW `fork()` protetti da `HostWriteBarrier`, playbook causali auto-riparanti (`CausalPlaybookStoreV2`) e un server MCP da 17 strumenti.

[![Version v1.3.0](https://img.shields.io/badge/version-v1.3.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.pt.md">Português</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <b>Italiano</b> |
  <a href="README.ru.md">Русский</a>
</p>

[Perché Cairn](#perché-cdpdom-nativo--agent-os-supera-computer-use) · [Architettura a 4 Livelli](#architettura-ibrida-a-4-livelli-e-hardening-v130) · [Benchmark](#benchmark-verificati-v130) · [Installazione e Uso](#installazione-reale-e-utilizzo-su-linux) · [Sicurezza](#sicurezza-zero-telemetria-e-compatibilità)

</div>

---

## Perché CDP/DOM nativo + Agent-OS supera "Computer Use"

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Gli agenti basati su screenshot ("Computer Use") impiegano **`2.000–8.000 ms`** per turno tra cattura pixel, invio immagini all'LLM e stima delle coordinate. Cairn opera direttamente su alberi strutturati **Accessibilità / DOM / Rete** e compila i flussi ripetitivi in playbook HTTP deterministici:

- **Latenza inferiore di ordini di grandezza**: parsing Tier-0 in **`1,17–3,62 ms`** (`276–852 pagine/s`), quiescenza SPA deterministica in **`82,07 ms`** (`p50`) e replay di playbook in **`1,34 ms`** (`p50`, **`88,54x`** a caldo; **`32,58x`** ammortizzato su 100 esecuzioni).
- **Risparmio drastico di token e turni**: **`87,96%`** di token risparmiati su 100 esecuzioni (`59.196` token risparmiati, da `673` a `68,96` token/esecuzione). Nei 6 scenari `bench:agent`, riduce i turni di **`3,67x`** (`33 -> 9`) e i `tokens_v1` di **`10,04x`** (`110.045 -> 10.965`), con un indice composito di **`36,85x`**.
- **Fork speculativi CoW `fork()` + `HostWriteBarrier`**: clona rami VM isolati in **`1,26 ms` `p50`** (`3,098 ms` `p95`) mentre `HostWriteBarrier` blocca mutazioni non idempotenti (`POST`/`PUT`/`PATCH`/`DELETE`), garantendo **`0` invii accidentali all'origine** su `fork_discard` e replay con cookie `HttpOnly` su `fork_commit`.
- **Playbook causali auto-riparanti (`CausalPlaybookStoreV2`)**: rileva `401`/`403`/`410` o `schema_drift` e riesegue la registrazione automatica (`125,2 ms` su `401` all'esecuzione 51; `132,3 ms` su 3 violazioni di schema), con persistenza atomica `0o700`/`0o600` e zero segreti in chiaro.

---

## Architettura Ibrida a 4 Livelli e Hardening `v1.3.0`

`HybridEngineRouter` instrada ogni navigazione verso il motore più leggero ed esegue upgrade con stato tramite `PortableSessionBundle` (cookie `HttpOnly`, `localStorage`/`sessionStorage`, bozza DOM e manifest `TaintBit`):

| Livello / Motore | ID | Meccanismo e Hardening `v1.3.0` | Quando viene selezionato |
| :--- | :--- | :--- | :--- |
| **Livello 0** (`FastHttpDomEngine`) | `fast-http` | Parser HTTP/DOM senza Chrome (`1,17–3,62 ms`). Include rilevamento agnostico di **interstiziali HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), classificando `codeberg-explore` e `kernel-git` come `waf_or_challenge` senza aggiramento. | Pagine statiche, SSR, JSON-LD e documentazione. |
| **Livello 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 ms`) + `Quiescence` (`p50=82,07 ms`) + CoW `fork()` e `HostWriteBarrier`. Rileva **DOM vuoto post-quiescenza** ed esegue escalation automatica al Livello 2 (`0` falsi positivi `empty_dom`). | SPA idratate, form, liste virtuali ed esplorazione speculativa. |
| **Livello 2 Nativo** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistente via `--remote-debugging-pipe` (nessuna porta TCP), client WebSocket RFC 6455 zero-dipendenze (`remote-cdp`) e `FirefoxBiDiEngine` (Firefox `136+`) con isolamento `storageKey` (`userContext` + `sourceOrigin`). | WebGL, editor ricchi, OOPIF, screenshot, flussi auth o escalation dopo `empty_dom` (es. `crates-serde`). |
| **Livello 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocollo NDJSON `cairn-ext-v1` out-of-process su `stdio` o socket Unix con `env` sanificato e watchdog. | Isolamento di motori esterni e firewall di licenza. |

### Novità principali di `v1.3.0`

- **Persistenza delle baseline diff (`DiffBaselineStore`)**: salva le baseline degli snapshot incrementali in `diff-baselines.json` (scrittura atomica `0o600`, LRU `64` voci, TTL `24h`, limite `2 MiB`) attraverso i riavvii dell'host.
- **Isolamento per `frameId` per iframe e OOPIF**: isola chiavi diff e fingerprint di auto-riparazione (`stale-ref`) con `frameId:backendNodeId`, eliminando collisioni tra iframe dello stesso processo e OOPIF.
- **CI di rilascio `.deb` e `cairn doctor` a 19 controlli**: packaging automatizzato su GitHub Releases (`tomato991/cairn-browser`) con `SHA256SUMS` e `cairn doctor` esteso a **19 verifiche**.

---

## Benchmark Verificati (`v1.3.0`)

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suite / Capacità | Risultato Misurato (`v1.3.0`) | Ambito e Dettagli |
| :--- | :--- | :--- |
| **Curva Playbook Auto-Riparante (100 esecuzioni)** | **`32,58x` ammortizzato** (`429,1 ms` vs `13.980,0 ms`), **`88,54x` a caldo** (`1,34 ms` `p50`, `98/100` hit), **`87,96%` token risparmiati** | `R1` a freddo `149,1 ms` -> `R2-50` `1,49 ms` `p50` -> `R51` auto-heal `401` (`125,2 ms`) -> `R52-100` `1,26 ms` `p50`; riparazione `schema_drift` in `132,3 ms`. |
| **Live Public-Web Bench (32 siti reali)** | **`25/32` PASS online** (`78,1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeout | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` saltati senza bypass; latenza media `811,67 ms` (`p50=656,22 ms`), `4.320 MB` RAM stimata risparmiata. |
| **Agent-OS 6 Scenari (`bench:agent`)** | **`3,67x` meno turni** (`33 -> 9`), **`10,04x` meno `tokens_v1`** (`110.045 -> 10.965`), **`36,85x` indice composito** | `100,0%` accuratezza estrazione/form e `3/3` blocchi di sicurezza avversariale. |
| **Riduzione token negli Snapshot** | **`-84,3%`** (`list`), **`-95,4%`** (`table`), **`-98,3%`** (`long`) in modalità `interactive` | Mantiene i controlli interattivi potando il testo ridondante. |
| **CoW `fork()` e Densità di Contesti** | `fork()` **`p50=1,26 ms / p95=3,098 ms`**; **`300` contesti isolati** a **`73,15 KB/ctx`** | `+21,43 MB` RSS delta su `56,2 MB` base; corpus `100/100` e `20/20` blocchi Red-Team. |

Metodologia completa e script riproducibili in [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Installazione Reale e Utilizzo su Linux

### Requisiti

- **Sistema**: Linux `x86_64` (la sandbox di Chrome resta sempre abilitata).
- **Node.js**: **`>= 22`** per compilazione da sorgente e test (i pacchetti `.deb` includono un runtime Node 22 autonomo).
- **Browser**: Chrome o Chromium **`140–170`** (`CAIRN_CHROME_BIN` opzionale); Firefox `136+` opzionale per `FirefoxBiDiEngine`.

### 1. Installare da Release `.deb` (`tomato991/cairn-browser`) o da sorgente

Scarica `cairn_1.3.0_amd64.deb` (e opzionalmente `cairn-ego-compat_1.3.0_amd64.deb`) dalle Release di `tomato991/cairn-browser`, verifica `SHA256SUMS` e installa:

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # shim opzionale ego-browser
cairn doctor
```

Oppure compila e installa da un checkout locale:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` esegue **19 controlli** (Node, versione Chrome, probe headless, display, proxy, permessi state-dir, isolamento profili, MCP, `DiffBaselineStore` e rilevamento interstiziali).

### 2. Eseguire script JS (`cairn nodejs`) e server MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Apri una finestra gestita (`cairn open https://example.com`) o collega un client MCP (Claude Code, Cursor, Codex) su `stdio` con **17 strumenti** (**8 in sola lettura**; limitabile via `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network` o `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Tutti gli schemi MCP sono in [docs/mcp.md](docs/mcp.md) e i 6 temi (`cairn theme <id>`) in [README.md](README.md).

---

## Sicurezza, Zero Telemetria e Compatibilità

- **Zero telemetria e profili sintetici isolati**: Cairn **non raccoglie alcuna telemetria d'uso**, e **non importa mai login o cookie del tuo Chrome personale** al primo avvio; ogni profilo nasce in directory sintetiche isolate (`0o700`/`0o600`).
- **Policy applicata sull'host (fuori dal prompt)**: download, upload, dialoghi e permessi negati di default; iniezione credenziali `{{cred:...}}` solo lato host; bundle cifrati AES-GCM (`0600`); log di audit JSONL (`0600`); blocco SSRF e marcatura `TaintBit` contro prompt injection in testo nascosto.
- **Confini rigorosi**: nessun spoofing JS di fingerprint, nessun aggiramento di CAPTCHA o sistemi anti-bot (solo `handoff` all'operatore) e nessuna disattivazione della sandbox Chrome.
- **Compatibilità e provenienza**: `CAIRN_*` è il prefisso primario (con mappatura compatibile `EGO_*`), mantenendo `globalThis.ego`, i 16 helper e il formato `role "name" [ref=N]`. Cairn è un progetto Linux indipendente derivato da `ego-lite` (MIT, © CitroLabs), non affiliato né sponsorizzato da CitroLabs.

[Changelog](CHANGELOG.md) · [Documentazione MCP](docs/mcp.md) · [Guida Release](docs/release.md) · [Benchmark](package/cairn/scripts/bench/README.md) · [Sicurezza](SECURITY.md) · [Contribuire](CONTRIBUTING.md) · [Supporto](SUPPORT.md) · [Avvisi](NOTICE) · [Licenza MIT](LICENSE)
