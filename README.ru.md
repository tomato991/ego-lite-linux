<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**Нативный для Linux мульти-ядерный браузер для ИИ-агентов и Chrome/CDP-хост, совместимый с harness `ego-browser`.**

Cairn объединяет движки без Chrome (`FastHttpDomEngine`) и изолированные SPA-ядра (`WorkerSpaEngine`) с постоянным Chrome/CDP, `RemoteCdp`, `FirefoxBiDi` и внешними процессами `ExternalProc` — предоставляя пространства `TaskSpace`, инкрементальные `diff`-снимки, спекулятивный CoW `fork()` с `HostWriteBarrier`, самовосстанавливающиеся причинные плейбуки (`CausalPlaybookStoreV2`) и MCP-сервер с 17 инструментами.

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
  <a href="README.it.md">Italiano</a> |
  <b>Русский</b>
</p>

[Почему Cairn](#почему-нативный-cdpdom--agent-os-быстрее-computer-use) · [4-уровневая архитектура](#4-уровневая-гибридная-архитектура-и-усиление-v130) · [Бенчмарки](#подтверждённые-бенчмарки-v130) · [Установка и запуск](#реальная-установка-и-использование-в-linux) · [Безопасность](#безопасность-ноль-телеметрии-и-совместимость)

</div>

---

## Почему нативный CDP/DOM + Agent-OS быстрее «Computer Use»

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

Скриншотные агенты («Computer Use») тратят **`2 000–8 000 мс`** на каждый шаг на рендеринг пикселей, передачу изображений в LLM и угадывание координат клика. Cairn работает напрямую со структурированным деревом **Accessibility / DOM / Network** и компилирует повторяющиеся сценарии в детерминированные HTTP-плейбуки:

- **На порядки выше скорость**: парсинг Tier-0 за **`1,17–3,62 мс`** (`276–852 стр./с`), стабилизация SPA `Quiescence` за **`82,07 мс`** (`p50`) и воспроизведение плейбука за **`1,34 мс`** (`p50`, ускорение **`88,54x`** на горячем кэше и **`32,58x`** амортизированное на 100 запусках).
- **Кратная экономия токенов и шагов**: **`87,96%`** экономии токенов за 100 запусков (`59 196` сохранённых токенов, снижение с `673` до `68,96` токенов/запуск). В 6-сценарном бенчмарке Agent-OS (`bench:agent`) число ходов снижается в **`3,67x`** (`33 -> 9`), `tokens_v1` — в **`10,04x`** (`110 045 -> 10 965`), а композитный индекс эффективности достигает **`36,85x`**.
- **Спекулятивный CoW `fork()` + `HostWriteBarrier`**: клонирует изолированную VM-ветку за **`1,26 мс` `p50`** (`3,098 мс` `p95`), пока `HostWriteBarrier` перехватывает неидемпотентные запросы (`POST`/`PUT`/`PATCH`/`DELETE`), гарантируя **`0` случайных отправок на origin** при откате (`fork_discard`) и воспроизведение с `HttpOnly`-куки при фиксации (`fork_commit`).
- **Самовосстанавливающиеся причинные плейбуки (`CausalPlaybookStoreV2`)**: автоматически распознаёт `401`/`403`/`410` или дрейф схемы (`schema_drift`) и перезаписывает план (`125,2 мс` при `401` на 51-м запуске; `132,3 мс` при 3 нарушениях схемы), соблюдая хранение `0o700`/`0o600` без открытых секретов.

---

## 4-уровневая гибридная архитектура и усиление `v1.3.0`

`HybridEngineRouter` направляет каждый переход к самому лёгкому движку и при необходимости повышает уровень с сохранением состояния через `PortableSessionBundle` (`HttpOnly`-куки, `localStorage`/`sessionStorage`, DOM-черновик и манифест `TaintBit`):

| Уровень / Движок | ID | Механизм и усиление `v1.3.0` | Когда выбирается |
| :--- | :--- | :--- | :--- |
| **Уровень 0** (`FastHttpDomEngine`) | `fast-http` | HTTP/DOM-парсер без Chrome (`1,17–3,62 мс`). Агностическое обнаружение **HTTP-200 Bot / Cookie / Anubis-PoW заглушек** (`interstitial:bot_check`, `interstitial:js_pow_or_cookie_gate`), классифицирующее `codeberg-explore` и `kernel-git` как `waf_or_challenge` без обхода. | Статические страницы, SSR, JSON-LD, документация. |
| **Уровень 1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB (`p50=4,00 мс`) + `Quiescence` (`p50=82,07 мс`) + CoW `fork()` и `HostWriteBarrier`. Выявляет **пустой DOM после quiescence** и автоматически повышает до Уровня 2 (`0` ложных `empty_dom`). | Гидратируемые SPA, формы, виртуальные списки и спекулятивные ветки. |
| **Уровень 2 Нативный** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | Постоянный Linux Chrome через `--remote-debugging-pipe` (без TCP-порта), беззависимый RFC 6455 WebSocket (`remote-cdp`) и `FirefoxBiDiEngine` (Firefox `136+`) с изоляцией `storageKey` (`userContext` + `sourceOrigin`). | WebGL, сложные редакторы, OOPIF, скриншоты, авторизация или эскалация после `empty_dom` (напр. `crates-serde`). |
| **Уровень 2 IPC** (`ExternalProcEngine`) | `external-proc` | Внешний протокол NDJSON `cairn-ext-v1` через `stdio` или Unix-сокет с очищенным окружением и watchdog. | Изоляция сторонних движков и лицензионный барьер. |

### Ключевые улучшения `v1.3.0`

- **Персистентные базовые линии diff (`DiffBaselineStore`)**: сохраняет базу инкрементальных снимков в `diff-baselines.json` (атомарная запись `0o600`, LRU `64` записи, TTL `24h`, лимит `2 МиБ`) между перезапусками хоста.
- **Изоляция iframe и OOPIF по `frameId`**: привязывает diff-ключи и отпечатки восстановления (`stale-ref`) к `frameId:backendNodeId`, устраняя коллизии между однопроцессными iframe и OOPIF.
- **Автосборка `.deb` в CI и 19 проверок `cairn doctor`**: автоматическая публикация `.deb`-пакетов и `SHA256SUMS` на GitHub Releases (`tomato991/cairn-browser`) и расширение `cairn doctor` до **19 проверок**.

---

## Подтверждённые бенчмарки (`v1.3.0`)

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| Набор / Метрика | Измеренный результат (`v1.3.0`) | Условия и детали |
| :--- | :--- | :--- |
| **Кривая самовосстанавливающегося плейбука (100 запусков)** | **`32,58x` амортизированно** (`429,1 мс` против `13 980,0 мс`), **`88,54x` горячий кэш** (`1,34 мс` `p50`, `98/100` попаданий), **экономия токенов `87,96%`** | `R1` холодный `149,1 мс` -> `R2-50` `1,49 мс` `p50` -> `R51` самовосстановление `401` (`125,2 мс`) -> `R52-100` `1,26 мс` `p50`; лечение `schema_drift` за `132,3 мс`. |
| **Live Public-Web Bench (32 реальных сайта)** | **`25/32` PASS онлайн** (`78,1%`, `liveNetworkVerified: true`), **`0` `empty_dom`**, `0` таймаутов | `24` Tier-0 `fast-http`, `1` Tier-2 `remote-cdp` (`crates-serde`), `7` `waf_or_challenge` пропущены без обхода; среднее `811,67 мс` (`p50=656,22 мс`), оценка экономии памяти `4 320 МБ`. |
| **Agent-OS 6 сценариев (`bench:agent`)** | **В `3,67x` меньше ходов** (`33 -> 9`), **в `10,04x` меньше `tokens_v1`** (`110 045 -> 10 965`), **индекс `36,85x`** | `100,0%` точности извлечения/форм и `3/3` срабатывания защиты от атак. |
| **Сжатие токенов в снимках** | **`-84,3%`** (`list`), **`-95,4%`** (`table`), **`-98,3%`** (`long`) в режиме `interactive` | Сохраняет интерактивные элементы, отсекая лишний текст. |
| **CoW `fork()` и плотность контекстов** | `fork()` **`p50=1,26 мс / p95=3,098 мс`**; **`300` изолированных контекстов** по **`73,15 КБ/конт.`** | `+21,43 МБ` RSS сверх `56,2 МБ` базы; корпус `100/100` и `20/20` блокировок Red-Team. |

Методика и скрипты воспроизведения описаны в [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md).

---

## Реальная установка и использование в Linux

### Системные требования

- **ОС**: Linux `x86_64` (песочница Chrome всегда остаётся включённой).
- **Node.js**: **`>= 22`** для сборки из исходников и тестов (`.deb`-пакеты содержат встроенный runtime Node 22).
- **Браузер**: Chrome или Chromium **`140–170`** (опционально `CAIRN_CHROME_BIN`); опционально Firefox `136+` для `FirefoxBiDiEngine`.

### 1. Установка из `.deb`-релиза (`tomato991/cairn-browser`) или из исходников

Скачайте `cairn_1.3.0_amd64.deb` (и при желании `cairn-ego-compat_1.3.0_amd64.deb`) со страницы Releases репозитория `tomato991/cairn-browser`, проверьте `SHA256SUMS` и установите:

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # опциональный shim для ego-browser
cairn doctor
```

Или соберите и установите из локального клона репозитория:

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` выполняет **19 проверок** (Node, версия Chrome, headless-проба, дисплей, прокси, права каталога состояния, изоляция профилей, MCP, `DiffBaselineStore` и детектор заглушек).

### 2. Запуск JS-скриптов (`cairn nodejs`) и MCP-сервера (`cairn mcp`)

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

Откройте управляемое окно Chrome (`cairn open https://example.com`) или подключите MCP-клиент (Claude Code, Cursor, Codex) по `stdio` с **17 инструментами** (**8 только для чтения**; настраивается через `CAIRN_MCP_READONLY=1`, `CAIRN_MCP_TOOLS=snapshot,network`, `CAIRN_MCP_DISABLE=1`):

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

Полная схема MCP описана в [docs/mcp.md](docs/mcp.md), а 6 визуальных тем (`cairn theme <id>`) — в [README.md](README.md).

---

## Безопасность, ноль телеметрии и совместимость

- **Ноль телеметрии и изоляция синтетических профилей**: Cairn **не собирает никаких данных об использовании или телеметрии**, и **никогда не импортирует ваши личные входы или cookie из Chrome** при первом запуске; все профили создаются в изолированных синтетических каталогах (`0o700`/`0o600`).
- **Политика на стороне хоста (вне промпта)**: загрузки, выгрузки, диалоги и разрешения запрещены по умолчанию; подстановка учётных данных `{{cred:...}}` только на хосте; зашифрованные AES-GCM бандлы (`0600`); журнал аудита JSONL (`0600`); блокировка SSRF и метка `TaintBit` против промпт-инъекций в скрытом тексте.
- **Жёсткие границы**: без JS-подмены отпечатка браузера, без обхода CAPTCHA и антибот-систем (только `handoff` оператору) и без отключения песочницы Chrome.
- **Совместимость и происхождение**: основным префиксом переменных является `CAIRN_*` (с совместимым отображением `EGO_*`), сохраняются `globalThis.ego`, 16 helper-функций и формат `role "name" [ref=N]`. Cairn — независимый Linux-проект, производный от `ego-lite` (MIT, © CitroLabs), не аффилированный с CitroLabs и не спонсируемый ими.

[Changelog](CHANGELOG.md) · [Документация MCP](docs/mcp.md) · [Руководство по релизам](docs/release.md) · [Бенчмарки](package/cairn/scripts/bench/README.md) · [Безопасность](SECURITY.md) · [Участие](CONTRIBUTING.md) · [Поддержка](SUPPORT.md) · [Уведомления](NOTICE) · [Лицензия MIT](LICENSE)
