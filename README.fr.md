<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**Un navigateur natif Linux pour agents IA et hôte Chrome/CDP multi-noyaux, compatible avec le harnais `ego-browser`.**

Cairn associe des noyaux sans Chrome (`FastHttpDomEngine`) et des environnements SPA isolés (`WorkerSpaEngine`) à Chrome/CDP persistant, `RemoteCdp`, `FirefoxBiDi` et l'exécution hors processus `ExternalProc` — avec espaces de tâches (`TaskSpace`), snapshots différentiels, fork spéculatif CoW (`fork()`) protégé par `HostWriteBarrier`, playbooks causaux auto-réparants (`CausalPlaybookStoreV2`) et serveur MCP à 17 outils.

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
  <b>Français</b> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[Pourquoi Cairn](#pourquoi-cdpdom-natif--agent-os-surpasse-computer-use) · [Architecture 4 Niveaux](#architecture-hybride-à-4-niveaux-et-durcissement-v130) · [Benchmarks](#benchmarks-vérifiés-v130) · [Installation et Usage](#installation-réelle-et-utilisation-sous-linux) · [Sécurité](#sécurité-zéro-télémétrie-et-compatibilité)

</div>

---

## Pourquoi CDP/DOM natif + Agent-OS surpasse « Computer Use »

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Les agents basés sur la capture d'écran (« Computer Use ») consacrent **`2 000 à 8 000 ms`** par tour à capturer des pixels, transmettre des images au LLM et deviner des coordonnées. Cairn travaille directement sur l'arbre **Accessibilité / DOM / Réseau** structuré et distille les flux récurrents en playbooks HTTP déterministes :

- **Réactivité d'un autre ordre de grandeur** : extraction Tier-0 en **`1,17–3,62 ms`** (`276–852 pages/s`), stabilisation SPA `Quiescence` en **`82,07 ms`** (`p50`) et rejeu de playbook en **`1,34 ms`** (`p50`, accélération **`88,54x`** à chaud et **`32,58x`** amortie sur 100 exécutions).
- **Réduction drastique des tokens et des tours** : **`87,96%`** de tokens économisés sur 100 exécutions (`59 196` tokens épargnés, passant de `673` à `68,96` tokens/exécution). Sur les 6 scénarios `bench:agent`, Cairn réduit les tours de **`3,67x`** (`33 -> 9`) et les `tokens_v1` de **`10,04x`** (`110 045 -> 10 965`), pour un indice composite de **`36,85x`**.
- **Fork spéculatif CoW `fork()` + `HostWriteBarrier`** : clone une branche VM isolée en **`1,26 ms` `p50`** (`3,098 ms` `p95`) tandis que `HostWriteBarrier` intercepte les mutations non idempotentes (`POST`/`PUT`/`PATCH`/`DELETE`), garantissant **`0` requête parasite vers l'origine** lors d'un abandon (`fork_discard`) et un rejeu avec cookies `HttpOnly` lors de la validation (`fork_commit`).
- **Playbooks causaux auto-réparants (`CausalPlaybookStoreV2`)** : détecte automatiquement les erreurs `401`/`403`/`410` ou une dérive de schéma (`schema_drift`) et ré-enregistre le flux (`125,2 ms` sur `401` au tour 51 ; `132,3 ms` sur 3 violations de schéma), avec stockage atomique `0o700`/`0o600` sans aucun secret en clair.

---

## Architecture Hybride à 4 Niveaux et Durcissement `v1.3.0`

`HybridEngineRouter` achemine chaque navigation vers le noyau le plus léger et bascule avec état via `PortableSessionBundle` (cookies `HttpOnly`, `localStorage`/`sessionStorage`, brouillon DOM et manifeste `TaintBit`) dès qu'une page l'exige :

| Niveau / Moteur | ID | Mécanisme et Durcissement `v1.3.0` | Cas d'usage |
| :--- | :--- | :--- | :--- |
| **Niveau 0** (`FastHttpDomEngine`) | `fast-http` | Parseur HTTP/DOM sans Chrome (`1,17–3,62 ms`). Détection générique des **interstitiels HTTP-200 Bot / Cookie / Anubis-PoW** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), classant `codeberg-explore` et `kernel-git` en `waf_or_challenge` sans contournement. | Pages statiques, SSR, JSON-LD et documentation. |
| **Niveau 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 ms`) + `Quiescence` (`p50=82,07 ms`) + CoW `fork()` et `HostWriteBarrier`. Détecte le **DOM vide après quiescence** et escalade automatiquement vers le Niveau 2 (`0` faux positifs `empty_dom`). | SPAs hydratées, formulaires, listes virtuelles et branches spéculatives. |
| **Niveau 2 Natif** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Chrome Linux persistant via `--remote-debugging-pipe` (sans port TCP), client WebSocket RFC 6455 sans dépendance (`remote-cdp`) et `FirefoxBiDiEngine` (Firefox `136+`) avec isolation `storageKey` (`userContext` + `sourceOrigin`). | WebGL, éditeurs riches, OOPIFs, captures, authentification ou escalade après `empty_dom` (ex. `crates-serde`). |
| **Niveau 2 IPC** (`ExternalProcEngine`) | `external-proc` | Protocole NDJSON `cairn-ext-v1` hors processus sur `stdio` ou socket Unix avec environnement assaini et watchdog. | Isolation de moteurs tiers et pare-feu de licence. |

### Apports majeurs de la `v1.3.0`

- **Persistance des bases de diff (`DiffBaselineStore`)** : stocke les références différentielles dans `diff-baselines.json` (écriture atomique `0o600`, LRU `64` entrées, TTL `24h`, plafond `2 Mio`) pour survivre aux redémarrages de l'hôte.
- **Isolation par `frameId` pour iframes et OOPIFs** : indexe les clés diff et empreintes d'auto-réparation par `frameId:backendNodeId`, supprimant les collisions entre iframes du même processus et OOPIFs.
- **CI de publication `.deb` et `cairn doctor` à 19 contrôles** : génération automatisée des paquets `.deb` et `SHA256SUMS` sur GitHub Releases (`tomato991/cairn-browser`) et extension de `cairn doctor` à **19 vérifications**.

---

## Benchmarks Vérifiés (`v1.3.0`)

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Suite / Capacité | Résultat Mesuré (`v1.3.0`) | Périmètre et Détails |
| :--- | :--- | :--- |
| **Courbe Playbook Auto-Réparant (100 exécutions)** | **`32,58x` amorti** (`429,1 ms` vs `13 980,0 ms`), **`88,54x` à chaud** (`1,34 ms` `p50`, `98/100` hits), **`87,96%` de tokens économisés** | `R1` à froid `149,1 ms` -> `R2-50` `1,49 ms` `p50` -> `R51` auto-réparation `401` (`125,2 ms`) -> `R52-100` `1,26 ms` `p50` ; réparation `schema_drift` en `132,3 ms`. |
| **Live Public-Web Bench (32 sites publics)** | **`25/32` PASS en ligne** (`78,1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` timeout | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` ignorés sans contournement ; latence moyenne `811,67 ms` (`p50=656,22 ms`), `4 320 Mo` de RAM estimée économisée. |
| **Agent-OS 6 Scénarios (`bench:agent`)** | **`3,67x` moins de tours** (`33 -> 9`), **`10,04x` moins de `tokens_v1`** (`110 045 -> 10 965`), **`36,85x` indice composite** | `100,0%` d'exactitude d'extraction/formulaire et `3/3` blocages de sécurité adversariaux. |
| **Réduction de tokens des Snapshots** | **`-84,3%`** (`list`), **`-95,4%`** (`table`), **`-98,3%`** (`long`) en mode `interactive` | Conserve les cibles interactives tout en élaguant le texte superflu. |
| **CoW `fork()` et Densité de Contextes** | `fork()` **`p50=1,26 ms / p95=3,098 ms`** ; **`300` contextes isolés** à **`73,15 Ko/ctx`** | `+21,43 Mo` RSS au-delà des `56,2 Mo` de base ; corpus `100/100` et `20/20` blocages Red-Team. |

Détails méthodologiques et scripts dans [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Installation Réelle et Utilisation sous Linux

### Prérequis

- **Système** : Linux `x86_64` (le sandbox Chrome reste toujours actif).
- **Node.js** : **`>= 22`** pour l'installation depuis les sources et les tests (les paquets `.deb` embarquent leur propre runtime Node 22).
- **Navigateur** : Chrome ou Chromium **`140–170`** (`CAIRN_CHROME_BIN` optionnel) ; Firefox `136+` optionnel pour `FirefoxBiDiEngine`.

### 1. Installer via Release `.deb` (`tomato991/cairn-browser`) ou depuis le dépôt

Téléchargez `cairn_1.3.0_amd64.deb` (et en option `cairn-ego-compat_1.3.0_amd64.deb`) depuis les Releases de `tomato991/cairn-browser`, vérifiez `SHA256SUMS` et installez :

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # shim optionnel ego-browser
cairn doctor
```

Ou compilez et installez depuis un clone local :

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` exécute **19 vérifications** (Node, plage de version Chrome, sonde headless, affichage, proxy, permissions du répertoire d'état, isolation des profils, MCP, `DiffBaselineStore` et détection d'interstitiels).

### 2. Exécuter des scripts JS (`cairn nodejs`) et le serveur MCP (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Ouvrez une fenêtre gérée (`cairn open https://example.com`) ou connectez votre client MCP (Claude Code, Cursor, Codex) via `stdio` avec **17 outils** (**8 en lecture seule** ; filtrable via `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network` ou `CAIRN_MCP_DISABLE=1`) :

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Voir tous les schémas MCP dans [docs/mcp.md](docs/mcp.md) et les 6 thèmes visuels (`cairn theme <id>`) dans [README.md](README.md).

---

## Sécurité, Zéro Télémétrie et Compatibilité

- **Zéro télémétrie et profils synthétiques isolés** : Cairn **ne collecte aucune donnée d'utilisation ni télémétrie**, et **n'importe jamais vos connexions ou cookies Chrome personnels** au premier lancement ; chaque profil utilise un répertoire synthétique isolé (`0o700`/`0o600`).
- **Politique appliquée par l'hôte (hors du prompt)** : refus par défaut des téléchargements, uploads, boîtes de dialogue et permissions ; injection de secrets `{{cred:...}}` côté hôte uniquement ; stockage chiffré AES-GCM (`0600`) ; journal d'audit JSONL (`0600`) ; protection SSRF et marquage `TaintBit` contre les injections de prompt cachées.
- **Limites strictes** : aucune falsification d'empreinte JS, aucun contournement de CAPTCHA ou protection anti-bot (`handoff` uniquement) et aucune désactivation du sandbox Chrome.
- **Compatibilité et origine** : `CAIRN_*` est le préfixe principal (avec compatibilité `EGO_*`), préservant `globalThis.ego`, les 16 helpers et le format `role "name" [ref=N]`. Cairn est un projet Linux indépendant dérivé de `ego-lite` (MIT, © CitroLabs), sans affiliation ni parrainage de CitroLabs.

[Changelog](CHANGELOG.md) · [Documentation MCP](docs/mcp.md) · [Guide des Releases](docs/release.md) · [Benchmarks](package/cairn/scripts/bench/README.md) · [Sécurité](SECURITY.md) · [Contribuer](CONTRIBUTING.md) · [Support](SUPPORT.md) · [Mentions](NOTICE) · [Licence MIT](LICENSE)
