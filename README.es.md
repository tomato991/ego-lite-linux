<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**Un navegador para agentes nativo de Linux y host Chrome/CDP multi-motor, compatible con el harness `ego-browser`.**

Cairn combina motores sin Chrome (`FastHttpDomEngine`) y kernels SPA aislados (`WorkerSpaEngine`) con Chrome/CDP persistente, `RemoteCdp`, `FirefoxBiDi` y ejecución fuera de proceso `ExternalProc` — incorporando espacios `TaskSpace`, snapshots incrementales `diff`, bifurcación especulativa CoW `fork()` con `HostWriteBarrier`, playbooks causales auto-reparables (`CausalPlaybookStoreV2`) y un servidor MCP de 17 herramientas.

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
  <b>Español</b> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Por qué Cairn](#por-qué-cdpdom-nativo--agent-os-supera-a-computer-use) · [Arquitectura de 4 Niveles](#arquitectura-híbrida-de-4-niveles-y-endurecimiento-v130) · [Benchmarks](#benchmarks-verificados-v130) · [Instalación y Uso](#instalación-real-y-uso-en-linux) · [Seguridad](#seguridad-cero-telemetría-y-compatibilidad)

</div>

---

## Por qué CDP/DOM nativo + Agent-OS supera a "Computer Use"

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Los agentes basados en capturas de pantalla ("Computer Use") dedican **`2,000–8,000 ms`** por turno a renderizar píxeles, enviar imágenes al LLM y adivinar coordenadas de clic. Cairn opera directamente sobre árboles estructurados de **Accesibilidad / DOM / Red** y compila rutas repetitivas en playbooks HTTP deterministas:

- **Velocidad de ejecución en órdenes de magnitud superior**: lectura Tier-0 en **`1.17–3.62 ms`** (`276–852 páginas/s`), estabilización SPA `Quiescence` en **`82.07 ms`** (`p50`) y reproducción de playbooks en **`1.34 ms`** (`p50`, **`88.54x`** más rápido en caliente; **`32.58x`** amortizado en 100 ejecuciones).
- **Ahorro masivo de tokens y turnos**: **`87.96%`** menos tokens en 100 ejecuciones (`59,196` tokens ahorrados, bajando de `673` a `68.96` tokens/ejecución). En el benchmark Agent-OS de 6 escenarios (`bench:agent`), reduce los turnos **`3.67x`** (`33 -> 9`), los `tokens_v1` **`10.04x`** (`110,045 -> 10,965`) y logra un índice compuesto de **`36.85x`**.
- **Bifurcación especulativa CoW `fork()` + `HostWriteBarrier`**: clona ramas aisladas en VM en **`1.26 ms` `p50`** (`3.098 ms` `p95`) mientras `HostWriteBarrier` intercepta mutaciones no idempotentes (`POST`/`PUT`/`PATCH`/`DELETE`), garantizando **`0` disparos accidentales al servidor de origen** al descartar (`fork_discard`) y reproducción con cookies `HttpOnly` al confirmar (`fork_commit`).
- **Playbooks causales auto-reparables (`CausalPlaybookStoreV2`)**: detecta respuestas `401`/`403`/`410` o `schema_drift` en tiempo de ejecución y re-graba automáticamente (`125.2 ms` ante `401` en la ejecución 51; `132.3 ms` ante 3 violaciones de esquema), manteniendo persistencia atómica `0o700`/`0o600` con cero secretos en texto plano.

---

## Arquitectura Híbrida de 4 Niveles y Endurecimiento `v1.3.0`

`HybridEngineRouter` enruta cada navegación al motor más ligero capaz de resolverla y escala con estado mediante `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, borrador DOM y manifiesto `TaintBit`):

| Nivel / Motor | ID | Mecanismo y Endurecimiento `v1.3.0` | Cuándo se selecciona |
| :--- | :--- | :--- | :--- |
| **Nivel 0** (`FastHttpDomEngine`) | `fast-http` | Parser HTTP/DOM sin Chrome (`1.17–3.62 ms`). Incluye detección agnóstica de **intersticiales HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), clasificando `codeberg-explore` y `kernel-git` como `waf_or_challenge` sin elusión. | Páginas estáticas, SSR, JSON-LD y documentación. |
| **Nivel 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4.00 ms`) + `Quiescence` (`p50=82.07 ms`) + CoW `fork()` y `HostWriteBarrier`. Detecta **DOM vacío tras quiescencia** y escala automáticamente al Nivel 2 (`0` falsos positivos `empty_dom`). | SPAs hidratadas, formularios, listas virtuales y exploración especulativa. |
| **Nivel 2 Nativo** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistente vía `--remote-debugging-pipe` (sin puerto TCP), cliente WebSocket RFC 6455 sin dependencias (`remote-cdp`) y `FirefoxBiDiEngine` (Firefox `136+`) con particionamiento `storageKey` (`userContext` + `sourceOrigin`). | WebGL, editores complejos, OOPIFs, capturas, flujos de autenticación o escalado tras `empty_dom` (ej. `crates-serde`). |
| **Nivel 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocolo NDJSON `cairn-ext-v1` fuera de proceso por `stdio` o socket Unix con entorno saneado y watchdog. | Aislamiento de motores externos y cortafuegos de licencias. |

### Novedades clave de `v1.3.0`

- **Persistencia de líneas base de diff (`DiffBaselineStore`)**: guarda los estados base de snapshots incrementales en `diff-baselines.json` (escritura atómica `0o600`, LRU de `64` entradas, TTL de `24h`, tope de `2 MiB`) para sobrevivir reinicios del host.
- **Aislamiento por `frameId` en iframes y OOPIFs**: indexa claves diff y huellas de auto-reparación (`stale-ref`) como `frameId:backendNodeId`, eliminando colisiones entre iframes del mismo proceso y OOPIFs.
- **Diagnóstico ampliado y empaquetado CI**: `cairn doctor` ejecuta **19 comprobaciones** integrales y GitHub Releases (`tomato991/cairn-browser`) publica artefactos `.deb` con `SHA256SUMS`.

---

## Benchmarks Verificados (`v1.3.0`)

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suite / Capacidad | Resultado Medido (`v1.3.0`) | Detalles y Alcance |
| :--- | :--- | :--- |
| **Curva de Playbook Auto-Reparable (100 ejecuciones)** | **`32.58x` amortizado** (`429.1 ms` vs `13,980.0 ms`), **`88.54x` en caliente** (`1.34 ms` `p50`, `98/100` aciertos), **`87.96%` ahorro de tokens** | `R1` fría `149.1 ms` -> `R2-50` `1.49 ms` `p50` -> `R51` auto-reparación `401` (`125.2 ms`) -> `R52-100` `1.26 ms` `p50`; reparación de `schema_drift` en `132.3 ms`. |
| **Live Public-Web Bench (32 sitios reales)** | **`25/32` PASS en línea** (`78.1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeouts | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` omitidos sin elusión; latencia media `811.67 ms` (`p50=656.22 ms`), `4,320 MB` de memoria estimada ahorrada. |
| **Agent-OS 6 Escenarios (`bench:agent`)** | **`3.67x` menos turnos** (`33 -> 9`), **`10.04x` menos `tokens_v1`** (`110,045 -> 10,965`), **`36.85x` índice compuesto** | `100.0%` de precisión en extracción/formularios y `3/3` bloqueos de seguridad adversarial. |
| **Reducción de tokens en Snapshots** | **`-84.3%`** (`list`), **`-95.4%`** (`table`), **`-98.3%`** (`long`) en modo `interactive` | Mantiene todos los controles accionables podando texto redundante. |
| **CoW `fork()` y Densidad de Contextos** | `fork()` **`p50=1.26 ms / p95=3.098 ms`**; **`300` contextos aislados** a **`73.15 KB/ctx`** | `+21.43 MB` RSS delta sobre `56.2 MB` base; `100/100` corpus multi-arquetipo y `20/20` bloqueos Red-Team. |

Consulta la metodología y los scripts reproducibles en [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Instalación Real y Uso en Linux

### Requisitos

- **Sistema**: Linux `x86_64` (el sandbox de Chrome permanece siempre activado).
- **Node.js**: **`>= 22`** para instalación desde código fuente y pruebas (los paquetes `.deb` incluyen su propio runtime de Node 22).
- **Navegador**: Chrome o Chromium versiones **`140–170`** (`CAIRN_CHROME_BIN` opcional); Firefox `136+` opcional para `FirefoxBiDiEngine`.

### 1. Instalar desde Release `.deb` (`tomato991/cairn-browser`) o código fuente

Descarga `cairn_1.3.0_amd64.deb` (y opcionalmente `cairn-ego-compat_1.3.0_amd64.deb`) desde las Releases de `tomato991/cairn-browser`, verifica `SHA256SUMS` e instala:

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # shim opcional para comando ego-browser
cairn doctor
```

O compila e instala desde un checkout del repositorio:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` ejecuta **19 comprobaciones** (Node, rango de Chrome, sonda headless, display, proxy, permisos de estado, aislamiento de perfiles, disponibilidad MCP, `DiffBaselineStore` y detección de intersticiales).

### 2. Ejecutar scripts JS (`cairn nodejs`) y servidor MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Inicia una ventana gestionada o conecta tu cliente MCP (Claude Code, Cursor, Codex) por `stdio` con **17 herramientas** (**8 de solo lectura**; restringible con `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network` o `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Consulta todos los esquemas MCP en [docs/mcp.md](docs/mcp.md) y los 6 temas visuales (`obsidian`, `alabaster`, `aurora`, `amber`, `crimson`, `paper` vía `cairn theme <id>`) en [README.md](README.md).

---

## Seguridad, Cero Telemetría y Compatibilidad

- **Cero telemetría y perfiles sintéticos aislados**: Cairn **no recopila datos de uso ni telemetría**, y **nunca importa sesiones, contraseñas ni cookies de tu Chrome personal** en el primer arranque; cada perfil nace en directorios sintéticos privados (`0o700`/`0o600`).
- **Política aplicada en el host (fuera del prompt)**: descargas, cargas, diálogos y permisos denegados por defecto; inyección de credenciales `{{cred:...}}` únicamente en el host; paquetes de estado cifrados con AES-GCM (`0600`); registro de auditoría JSONL (`0600`); bloqueo SSRF y etiquetado `TaintBit` contra inyección de prompts en texto oculto.
- **Límites estrictos**: sin suplantación de huella digital JS, sin elusión de CAPTCHA ni sistemas anti-bot (solo `handoff` al operador) y sin desactivar el sandbox de Chrome.
- **Compatibilidad y procedencia**: `CAIRN_*` es el prefijo principal de entorno (con mapeo compatible para `EGO_*`), conservando `globalThis.ego`, los 16 helpers y el formato de snapshot `role "name" [ref=N]`. Cairn es un proyecto Linux independiente derivado de `ego-lite` (MIT, © CitroLabs), sin afiliación ni patrocinio de CitroLabs.

[Changelog](CHANGELOG.md) · [Documentación MCP](docs/mcp.md) · [Guía de Releases](docs/release.md) · [Benchmarks](package/cairn/scripts/bench/README.md) · [Seguridad](SECURITY.md) · [Contribuir](CONTRIBUTING.md) · [Soporte](SUPPORT.md) · [Avisos](NOTICE) · [Licencia MIT](LICENSE)
