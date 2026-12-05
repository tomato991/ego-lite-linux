<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**Um navegador nativo Linux para agentes de IA e host Chrome/CDP multi-kernel, compatível com o harness `ego-browser`.**

O Cairn une kernels sem Chrome (`FastHttpDomEngine`) e ambientes SPA isolados (`WorkerSpaEngine`) com Chrome/CDP persistente, `RemoteCdp`, `FirefoxBiDi` e execução fora de processo `ExternalProc` — oferecendo `TaskSpace`, snapshots incrementais `diff`, `fork()` especulativo CoW com `HostWriteBarrier`, playbooks causais autorreparáveis (`CausalPlaybookStoreV2`) e um servidor MCP com 17 ferramentas.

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
  <b>Português</b> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Por que Cairn](#por-que-cdpdom-nativo--agent-os-supera-computer-use) · [Arquitetura em 4 Níveis](#arquitetura-híbrida-em-4-níveis-e-endurecimento-v130) · [Benchmarks](#benchmarks-verificados-v130) · [Instalação e Uso](#instalação-real-e-uso-no-linux) · [Segurança](#segurança-zero-telemetria-e-compatibilidade)

</div>

---

## Por que CDP/DOM nativo + Agent-OS supera "Computer Use"

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Agentes baseados em capturas de tela ("Computer Use") gastam **`2.000–8.000 ms`** por turno renderizando pixels, enviando imagens ao LLM e chutando coordenadas de clique. O Cairn atua diretamente sobre árvores estruturadas de **Acessibilidade / DOM / Rede** e compila fluxos repetitivos em playbooks HTTP determinísticos:

- **Velocidade em ordens de grandeza superior**: leitura Tier-0 em **`1,17–3,62 ms`** (`276–852 páginas/s`), estabilização SPA `Quiescence` em **`82,07 ms`** (`p50`) e replay de playbooks em **`1,34 ms`** (`p50`, ganho **`88,54x`** a quente; **`32,58x`** amortizado em 100 execuções).
- **Economia massiva de tokens e turnos**: **`87,96%`** menos tokens em 100 execuções (`59.196` tokens economizados, caindo de `673` para `68,96` tokens/execução). No benchmark Agent-OS de 6 cenários (`bench:agent`), reduz turnos em **`3,67x`** (`33 -> 9`) e `tokens_v1` em **`10,04x`** (`110.045 -> 10.965`), alcançando índice composto de **`36,85x`**.
- **Fork especulativo CoW `fork()` + `HostWriteBarrier`**: clona ramos isolados em VM em **`1,26 ms` `p50`** (`3,098 ms` `p95`) enquanto o `HostWriteBarrier` intercepta mutações não idempotentes (`POST`/`PUT`/`PATCH`/`DELETE`), garantindo **`0` disparos acidentais ao servidor de origem** no descarte (`fork_discard`) e replay com cookies `HttpOnly` no commit (`fork_commit`).
- **Playbooks causais autorreparáveis (`CausalPlaybookStoreV2`)**: detecta respostas `401`/`403`/`410` ou `schema_drift` e regrava automaticamente (`125,2 ms` no `401` da execução 51; `132,3 ms` em 3 violações de esquema), com persistência atômica `0o700`/`0o600` e zero segredos em texto claro.

---

## Arquitetura Híbrida em 4 Níveis e Endurecimento `v1.3.0`

O `HybridEngineRouter` encaminha cada navegação ao kernel mais leve capaz de processá-la e escala com estado via `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, rascunho DOM e manifesto `TaintBit`):

| Nível / Motor | ID | Mecanismo e Endurecimento `v1.3.0` | Quando é selecionado |
| :--- | :--- | :--- | :--- |
| **Nível 0** (`FastHttpDomEngine`) | `fast-http` | Parser HTTP/DOM sem Chrome (`1,17–3,62 ms`). Inclui detecção agnóstica de **intersticiais HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), classificando `codeberg-explore` e `kernel-git` como `waf_or_challenge` sem contorno. | Páginas estáticas, SSR, JSON-LD e documentação. |
| **Nível 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 ms`) + `Quiescence` (`p50=82,07 ms`) + CoW `fork()` e `HostWriteBarrier`. Detecta **DOM vazio pós-quiescência** e escala automaticamente para o Nível 2 (`0` falsos positivos `empty_dom`). | SPAs hidratadas, formulários, listas virtuais e ramificações especulativas. |
| **Nível 2 Nativo** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistente via `--remote-debugging-pipe` (sem porta TCP), cliente WebSocket RFC 6455 sem dependências (`remote-cdp`) e `FirefoxBiDiEngine` (Firefox `136+`) com particionamento `storageKey` (`userContext` + `sourceOrigin`). | WebGL, editores ricos, OOPIFs, capturas, fluxos de login ou escalonamento após `empty_dom` (ex.: `crates-serde`). |
| **Nível 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocolo NDJSON `cairn-ext-v1` fora de processo sobre `stdio` ou socket Unix com ambiente sanitizado e watchdog. | Isolamento de motores externos e firewall de licença. |

### Destaques da `v1.3.0`

- **Persistência de baselines de diff (`DiffBaselineStore`)**: grava referências incrementais em `diff-baselines.json` (escrita atômica `0o600`, LRU de `64` entradas, TTL de `24h`, limite de `2 MiB`) entre reinícios do host.
- **Isolamento por `frameId` em iframes e OOPIFs**: escopa chaves de diff e impressões digitais de autorreparo (`stale-ref`) por `frameId:backendNodeId`, eliminando colisões entre iframes no mesmo processo e OOPIFs.
- **CI automatizado de `.deb` e `cairn doctor` com 19 verificações**: geração de pacotes `.deb` e `SHA256SUMS` no GitHub Releases (`tomato991/cairn-browser`) e `cairn doctor` ampliado para **19 checagens**.

---

## Benchmarks Verificados (`v1.3.0`)

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suíte / Capacidade | Resultado Medido (`v1.3.0`) | Escopo e Detalhes |
| :--- | :--- | :--- |
| **Curva Playbook Autorreparável (100 execuções)** | **`32,58x` amortizado** (`429,1 ms` vs `13.980,0 ms`), **`88,54x` a quente** (`1,34 ms` `p50`, `98/100` acertos), **`87,96%` tokens economizados** | `R1` fria `149,1 ms` -> `R2-50` `1,49 ms` `p50` -> `R51` autorreparo `401` (`125,2 ms`) -> `R52-100` `1,26 ms` `p50`; reparo de `schema_drift` em `132,3 ms`. |
| **Live Public-Web Bench (32 sites reais)** | **`25/32` PASS online** (`78,1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeouts | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` ignorados sem contorno; latência média `811,67 ms` (`p50=656,22 ms`), `4.320 MB` de RAM estimada economizada. |
| **Agent-OS 6 Cenários (`bench:agent`)** | **`3,67x` menos turnos** (`33 -> 9`), **`10,04x` menos `tokens_v1`** (`110.045 -> 10.965`), **`36,85x` índice composto** | `100,0%` de precisão de extração/formulário e `3/3` bloqueios de segurança adversarial. |
| **Redução de tokens em Snapshots** | **`-84,3%`** (`list`), **`-95,4%`** (`table`), **`-98,3%`** (`long`) no modo `interactive` | Mantém elementos interativos podando texto redundante. |
| **CoW `fork()` e Densidade de Contextos** | `fork()` **`p50=1,26 ms / p95=3,098 ms`**; **`300` contextos isolados** a **`73,15 KB/ctx`** | `+21,43 MB` RSS delta sobre `56,2 MB` base; corpus `100/100` e `20/20` bloqueios Red-Team. |

Metodologia completa e scripts reproduzíveis em [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Instalação Real e Uso no Linux

### Requisitos

- **Sistema**: Linux `x86_64` (a sandbox do Chrome permanece sempre ativa).
- **Node.js**: **`>= 22`** para compilação via código-fonte e testes (os pacotes `.deb` trazem runtime Node 22 embutido).
- **Navegador**: Chrome ou Chromium **`140–170`** (`CAIRN_CHROME_BIN` opcional); Firefox `136+` opcional para `FirefoxBiDiEngine`.

### 1. Instalar via Release `.deb` (`tomato991/cairn-browser`) ou checkout do repositório

Baixe `cairn_1.3.0_amd64.deb` (e opcionalmente `cairn-ego-compat_1.3.0_amd64.deb`) nas Releases de `tomato991/cairn-browser`, confira `SHA256SUMS` e instale:

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # shim opcional para ego-browser
cairn doctor
```

Ou compile e instale a partir de um checkout local:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` executa **19 verificações** (Node, faixa de versão do Chrome, sonda headless, display, proxy, permissões de estado, isolamento de perfis, MCP, `DiffBaselineStore` e detecção de intersticiais).

### 2. Executar scripts JS (`cairn nodejs`) e servidor MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Abra uma janela gerenciada (`cairn open https://example.com`) ou conecte seu cliente MCP (Claude Code, Cursor, Codex) por `stdio` com **17 ferramentas** (**8 somente leitura**; restringível com `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network` ou `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Veja todos os schemas MCP em [docs/mcp.md](docs/mcp.md) e os 6 temas visuais (`cairn theme <id>`) em [README.md](README.md).

---

## Segurança, Zero Telemetria e Compatibilidade

- **Zero telemetria e perfis sintéticos isolados**: o Cairn **não coleta telemetria nem métricas de uso**, e **nunca importa logins ou cookies do seu Chrome pessoal** na primeira inicialização; cada perfil utiliza diretórios sintéticos privados (`0o700`/`0o600`).
- **Política imposta no host (fora do prompt)**: downloads, uploads, diálogos e permissões negados por padrão; injeção de credenciais `{{cred:...}}` apenas no host; pacotes cifrados com AES-GCM (`0600`); logs de auditoria JSONL (`0600`); bloqueio SSRF e marcação `TaintBit` contra prompt injection em texto oculto.
- **Limites rígidos**: sem spoofing JS de fingerprint, sem contorno de CAPTCHA ou anti-bot (apenas `handoff` para o operador) e sem desativar a sandbox do Chrome.
- **Compatibilidade e procedência**: `CAIRN_*` é o prefixo principal (com mapeamento compatível `EGO_*`), preservando `globalThis.ego`, os 16 helpers e o formato `role "name" [ref=N]`. O Cairn é um projeto Linux independente derivado de `ego-lite` (MIT, © CitroLabs), sem afiliação ou patrocínio da CitroLabs.

[Changelog](CHANGELOG.md) · [Documentação MCP](docs/mcp.md) · [Guia de Releases](docs/release.md) · [Benchmarks](package/cairn/scripts/bench/README.md) · [Segurança](SECURITY.md) · [Contribuir](CONTRIBUTING.md) · [Suporte](SUPPORT.md) · [Avisos](NOTICE) · [Licença MIT](LICENSE)
