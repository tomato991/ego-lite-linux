<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**`ego-browser` 하네스와 호환되는 Linux 네이티브 멀티-커널 AI 에이전트 브라우저 & Chrome/CDP 호스트.**

Cairn은 Chrome 없는 HTTP/DOM 커널(`FastHttpDomEngine`)과 프로세스 격리형 Worker-SPA 커널(`WorkerSpaEngine`)을 영속 Chrome/CDP, `RemoteCdp`, `FirefoxBiDi`, 외부 프로세스 `ExternalProc` 런타임과 결합합니다. `TaskSpace` 격리, 증분 `diff` 스냅샷, `HostWriteBarrier` 기반 CoW `fork()` 투기적 실행, 자가 치유 인과 API 플레이북(`CausalPlaybookStoreV2`), 17개 도구 MCP 서버를 제공합니다.

[![Version v1.3.0](https://img.shields.io/badge/version-v1.3.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.ja.md">日本語</a> |
  <b>한국어</b> |
  <a href="README.pt.md">Português</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[왜 Cairn인가](#왜-네이티브-cdpdom--agent-os가-스크린샷-기반-computer-use를-압도하는가) · [4계층 하이브리드 아키텍처](#4계층-하이브리드-아키텍처-및-v130-하드닝) · [벤치마크](#검증된-벤치마크-v130) · [설치 및 사용법](#linux-설치-및-사용법) · [보안](#보안-제로-텔레메트리-및-호환성)

</div>

---

## 왜 네이티브 CDP/DOM + Agent-OS가 스크린샷 기반 "Computer Use"를 압도하는가

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

스크린샷 기반 "Computer Use" 에이전트는 매 턴 픽셀 렌더링, 이미지 전송, 좌표 추론에 **`2,000–8,000 ms`**를 소모합니다. Cairn은 구조화된 **Accessibility / DOM / Network** 트리 위에서 직접 동작하며 반복 작업을 결정론적 HTTP 플레이북으로 증류합니다:

- **자릿수가 다른 실행 속도**: Tier-0 파싱 **`1.17–3.62 ms`**(`276–852 pages/s`), SPA `Quiescence` 안정화 **`82.07 ms`**(`p50`), 플레이북 재생 **`1.34 ms`**(`p50`, 웜 캐시 **`88.54x`** 가속, 100회 분할 상환 **`32.58x`** 가속).
- **압도적인 토큰 및 턴 절감**: 100회 실행 기준 토큰 **`87.96%`** 절감(`59,196` 토큰 절약, 회당 `673 -> 68.96` 토큰). 6개 시나리오 Agent-OS 벤치마크(`bench:agent`)에서 턴 수 **`3.67x`**(`33 -> 9`), `tokens_v1` **`10.04x`**(`110,045 -> 10,965`)를 줄여 종합 효율 지수 **`36.85x`**를 기록했습니다.
- **CoW `fork()` + `HostWriteBarrier`**: 격리된 VM 분기를 **`1.26 ms` `p50`**(`3.098 ms` `p95`)에 복제하고 `HostWriteBarrier`가 비멱등 요청(`POST`/`PUT`/`PATCH`/`DELETE`)을 가로챕니다. `fork_discard` 시 원본 서버 오발송 **`0`건**을 보장하며 `fork_commit` 시 `HttpOnly` 쿠키를 유지해 재생합니다.
- **자가 치유 인과 플레이북(`CausalPlaybookStoreV2`)**: 실행 중 `401`/`403`/`410` 또는 `schema_drift`를 자동 감지해 재녹화/복구하며(`401` 51회차 `125.2 ms` 자동 치유, `schema_drift` 3건 위반 `132.3 ms` 치유), `0o700`/`0o600` 제로 평문 저장을 강제합니다.

---

## 4계층 하이브리드 아키텍처 및 `v1.3.0` 하드닝

`HybridEngineRouter`는 각 탐색에 가장 가벼운 커널을 배정하고, 필요 시 `PortableSessionBundle`(`HttpOnly` 쿠키, `localStorage`/`sessionStorage`, DOM 초안, `TaintBit` 매니페스트)을 통해 상태를 유지한 채 상위 엔진으로 에스컬레이션합니다:

| 계층 / 엔진 | ID | 런타임 메커니즘 및 `v1.3.0` 강화 | 선택 기준 |
| :--- | :--- | :--- | :--- |
| **Tier-0** (`FastHttpDomEngine`) | `fast-http` | Chrome 없는 HTTP/DOM 파서(`1.17–3.62 ms`). 범용 **HTTP-200 봇 / 쿠키 / Anubis-PoW 인터스티셜 탐지**(`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`)로 `codeberg-explore`와 `kernel-git`을 우회 없이 `waf_or_challenge`로 정확히 분류. | 정적 페이지, SSR, JSON-LD, 기술 문서. |
| **Tier-1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB(`p50=4.00 ms`) + `Quiescence`(`p50=82.07 ms`) + CoW `fork()` & `HostWriteBarrier`. **안정화 후 빈 DOM 탐지**로 Tier-2 자동 승격(`empty_dom` 오탐 **`0`**). | 하이드레이션 SPA, 폼, 가상 스크롤 목록, 투기적 분기 탐색. |
| **Tier-2 네이티브** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | `--remote-debugging-pipe` 기반 영속 Linux Chrome(TCP 포트 미사용), 무의존성 RFC 6455 WebSocket(`remote-cdp`), `storageKey`(`userContext` + `sourceOrigin`) 격리를 갖춘 `FirefoxBiDiEngine`(Firefox `136+`). | WebGL, 리치 에디터, OOPIF, 스크린샷, 인증 흐름, 빈 DOM 에스컬레이션(예: `crates-serde`). |
| **Tier-2 IPC** (`ExternalProcEngine`) | `external-proc` | `stdio` 또는 Unix 소켓 기반 외부 프로세스 `cairn-ext-v1` NDJSON 프로토콜(환경 변수 정제 및 watchdog 포함). | 외부 엔진 격리 및 라이선스 방화벽. |

### `v1.3.0` 핵심 개선 사항

- **영속 Diff 베이스라인(`DiffBaselineStore`)**: 증분 스냅샷 기준선을 `diff-baselines.json`(원자적 `0o600`, LRU `64`개, TTL `24h`, `2 MiB` 상한)에 저장해 호스트 재시작 후에도 유지합니다.
- **`frameId` 스코프 기반 iframe / OOPIF 격리**: diff 키와 stale-ref 치유 지문을 `frameId:backendNodeId`로 격리해 동일 프로세스 iframe과 OOPIF 간 노드 ID 충돌을 제거했습니다.
- **자동 `.deb` 릴리스 CI 및 19항목 `cairn doctor`**: `tomato991/cairn-browser` GitHub Releases에서 `.deb` 패키지 및 `SHA256SUMS`를 자동 빌드하고, `cairn doctor`를 **19개 검사**로 확장했습니다.

---

## 검증된 벤치마크 (`v1.3.0`)

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| 스위트 / 역량 | 실측 결과 (`v1.3.0`) | 범위 및 세부 수치 |
| :--- | :--- | :--- |
| **100회 자가 치유 플레이북 곡선** | **분할 상환 `32.58x` 가속**(`429.1 ms` vs `13,980.0 ms`), **웜 `88.54x`**(`1.34 ms` `p50`, `98/100` 적중), **토큰 `87.96%` 절감** | `R1` 콜드 `149.1 ms` -> `R2-50` `1.49 ms` `p50` -> `R51` `401` 자가 치유 `125.2 ms` -> `R52-100` `1.26 ms` `p50`; `schema_drift` 치유 `132.3 ms`. |
| **Live Public-Web Bench (실제 웹 32개 사이트)** | **온라인 `25/32` PASS**(`78.1%`, `liveNetworkVerified: true`), **`empty_dom` `0`건**, 타임아웃 `0` | Tier-0 `fast-http` `24`개, Tier-2 `remote-cdp` `1`개(`crates-serde`), 우회 없는 `waf_or_challenge` `7`개; 평균 `811.67 ms`(`p50=656.22 ms`), 추정 메모리 `4,320 MB` 절약. |
| **Agent-OS 6개 시나리오 (`bench:agent`)** | **턴 수 `3.67x` 감소**(`33 -> 9`), **`tokens_v1` `10.04x` 감소**(`110,045 -> 10,965`), **종합 효율 지수 `36.85x`** | 추출/폼 정확도 `100.0%`, 적대적 프롬프트 주입 등 `3/3` 안전 게이트 탐지. |
| **스냅샷 토큰 절감** | `interactive` 모드 기준 `list` **`-84.3%`**, `table` **`-95.4%`**, `long` **`-98.3%`** | 상호작용 대상을 보존하면서 불필요한 텍스트를 제거. |
| **CoW `fork()` 및 컨텍스트 밀도** | `fork()` **`p50=1.26 ms / p95=3.098 ms`**; **`300`개 격리 컨텍스트** **`73.15 KB/ctx`** | 기본 `56.2 MB` 대비 `+21.43 MB` RSS 증가; 코퍼스 `100/100`, Red-Team 오염 차단 `20/20`. |

전체 방법론 및 실행 스크립트는 [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md)를 참고하세요.

---

## Linux 설치 및 사용법

### 요구 사양

- **OS**: Linux `x86_64` (Chrome 샌드박스는 항상 활성 상태를 유지합니다).
- **Node.js**: **`>= 22`** (소스 빌드/테스트 시 필요; `.deb` 패키지에는 Node 22 런타임이 내장됨).
- **브라우저**: Chrome 또는 Chromium **`140–170`** (`CAIRN_CHROME_BIN` 지정 가능), 선택적 Firefox `136+` (`FirefoxBiDiEngine`).

### 1. `.deb` 릴리스(`tomato991/cairn-browser`) 또는 소스 체크아웃 설치

`tomato991/cairn-browser` Releases에서 `cairn_1.3.0_amd64.deb`(선택 사항: `cairn-ego-compat_1.3.0_amd64.deb`)를 내려받아 `SHA256SUMS` 확인 후 설치합니다:

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # 선택적 ego-browser 별칭 심(shim)
cairn doctor
```

저장소 체크아웃에서 직접 설치/빌드하는 경우:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor`는 **19개 항목**(Node, Chrome 버전 범위, 헤드리스 프로브, 디스플레이, 프록시, 상태 디렉터리 권한, 프로필 격리, MCP 가용성, `DiffBaselineStore`, 인터스티셜 탐지)을 점검합니다.

### 2. JS 스크립트 실행(`cairn nodejs`) 및 MCP 연결(`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

관리형 Chrome 창을 열거나(`cairn open https://example.com`) Claude Code, Cursor, Codex를 `stdio` 기반 **17개 도구**(**8개 읽기 전용**; `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network`, `CAIRN_MCP_DISABLE=1`로 제한 가능) MCP 서버에 연결합니다:

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

전체 MCP 스키마는 [docs/mcp.md](docs/mcp.md), 6종 스튜디오 테마(`cairn theme <id>`)는 [README.md](README.md)에서 확인할 수 있습니다.

---

## 보안, 제로 텔레메트리 및 호환성

- **제로 텔레메트리 및 합성 프로필 격리**: Cairn은 **어떠한 사용 통계나 텔레메트리도 수집하지 않으며**, 첫 실행 시 **개인 Chrome 로그인 정보나 쿠키를 절대 가져오지 않습니다**. 모든 프로필은 격리된 합성 디렉터리(`0o700`/`0o600`)에서 동작합니다.
- **호스트 측 강제 보안 정책(프롬프트 외부 제어)**: 다운로드/업로드/대화상자/권한 기본 거부, 호스트 전용 `{{cred:...}}` 자격 증명 주입, AES-GCM 암호화 번들(`0600`), JSONL 감사 로그(`0600`), SSRF 차단 및 숨김 텍스트 프롬프트 주입을 막는 `TaintBit`을 제공합니다.
- **엄격한 경계**: JS 지문 스푸핑 금지, CAPTCHA/안티봇 우회 금지(`handoff`만 지원), Chrome 샌드박스 비활성화 금지.
- **호환성 및 출처**: `CAIRN_*`이 기본 환경 변수 접두사이며(`EGO_*` 호환 매핑 유지), `globalThis.ego`, 16개 헬퍼, `role "name" [ref=N]` 스냅샷 계약을 유지합니다. Cairn은 `ego-lite`(MIT, © CitroLabs)에서 파생된 독립 Linux 프로젝트로, CitroLabs와 제휴 또는 후원 관계가 없습니다.

[Changelog](CHANGELOG.md) · [MCP 문서](docs/mcp.md) · [릴리스 가이드](docs/release.md) · [벤치마크](package/cairn/scripts/bench/README.md) · [보안](SECURITY.md) · [기여 가이드](CONTRIBUTING.md) · [지원](SUPPORT.md) · [고지 사항](NOTICE) · [MIT 라이선스](LICENSE)
