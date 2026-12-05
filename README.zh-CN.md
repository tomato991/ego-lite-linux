<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn Luminous Obsidian Architecture" width="100%" />

# Cairn

**兼容 `ego-browser` harness 的 Linux 原生三级自适应 Agent 浏览器与 Chrome/CDP 宿主。**

Cairn 将零开销 HTTP/DOM 内核、进程隔离 Worker-SPA 内核与持久化真实 Chrome/CDP、RemoteCDP、Firefox WebDriver BiDi 及进程外 `ExternalProc` 运行时融为一体——内置任务空间（`TaskSpace`）、增量 diff 快照、带 `HostWriteBarrier` 的 CoW `fork()` 推测执行、自愈因果 API Playbook 与 17 工具 MCP 服务器。

[![Version v1.4.0](https://img.shields.io/badge/version-v1.4.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

[English](README.md) | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Português](README.pt.md) | [Español](README.es.md) | [Français](README.fr.md) | [Italiano](README.it.md) | [Русский](README.ru.md)
· [价值矩阵](#核心价值矩阵)
· [对比 Computer Use](#为何原生认知浏览器-os-优于截屏-computer-use)
· [快速开始](#快速开始与-mcp-接入)
· [三级引擎](#三级自适应引擎与-cow-推测执行)
· [Agent-OS](#agent-os-与自愈因果-playbook)
· [基准指标](#基准测试与实测指标)
· [主题与安全](#电影级控制台6-套工作室主题与安全模型)
· [功能映射](#功能矩阵与源码映射)
· [参考与渊源](#参考兼容性与项目渊源)
· [许可证](#贡献支持安全与-mit-许可证)

[License](LICENSE) · [Notices](NOTICE) · [Changelog](CHANGELOG.md) ·
[Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) ·
[Support](SUPPORT.md)

</div>

---

## 核心价值矩阵

Cairn 不是又一个页面自动化封装库，而是一个常驻 Linux 宿主与多内核运行时：它直接持有真实浏览器实例，为每个 Agent 分配隔离的 `TaskSpace` 任务空间，跨脚本轮次保留登录态与标签页，并在 LLM 提示词之外的宿主机侧强制执行安全策略。

| 核心支柱                         | `v1.3.0` 交付能力                                                                                                                                                                                                                                | 实测依据                                                                                                                                                                    |
| :------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **三级自适应内核**               | 静态/SSR 页面直通零 Chrome 的 `FastHttpDomEngine`，交互式 SPA 路由至进程隔离 `WorkerSpaEngine`，长尾 WebGL/WAF/登录流经 `PortableSessionBundle` 有状态热升至 `ChromeCdpEngine`、`RemoteCdpEngine`、`FirefoxBiDiEngine` 或 `ExternalProcEngine`。 | Tier-0 均值 `1.17-3.62 ms`（`276-852 pages/s`），延迟 SPA 确定性 `Quiescence` `p50=82.07 ms`，`300` 并发隔离上下文单上下文仅 `73.15 KB`。                                   |
| **CoW 推测执行与写屏障**         | 亚 5 毫秒克隆隔离 VM 页面分支（`WorkerSpaPage.fork()`），同时由 `HostWriteBarrier` 拦截非幂等 `POST`/`PUT`/`PATCH`/`DELETE` 请求，直至显式 `fork_commit` 或 `fork_discard`。                                                                     | `p50=1.26 ms / p95=3.098 ms`（早期基线 `1.508 / 2.144 ms`），丢弃分支 `0` 源站误发，提交回放保留 `HttpOnly` Cookie。                                                        |
| **Agent-OS 与自愈因果 Playbook** | 7 个认知超级工具（`sense`、`extract`、`discoverApis`/`queryApi`、`smartFill`/`actWithIntent`、`playbook`、`parallel`、`diagnose`）配合 `CausalPlaybookStoreV2`（`0o700`/`0o600` 零明文落盘）与 `runDistilledOrHeal()`。                          | 轮次缩减 `3.67x`，`tokens_v1` 缩减 `10.04x`，综合效率指数 `36.85x`（`bench:agent`）；100 轮自愈实测均摊 `32.58x` / 热回放 `88.54x`（`p50 1.34 ms`，节省 `87.96%` tokens）。 |
| **宿主机强制安全与完全兼容**     | 下载/上传/弹窗/权限默认拒绝、`{{cred:...}}` 宿主注入、`0600` JSONL 审计日志、`TaintBit` 隐藏文本污点阻断、持久化 `diff-baselines.json`（`0o600`）与 `frameId` 隔离，100% 兼容 `globalThis.ego`、16 个 helper 与 17 工具 MCP。                    | `plugins/cairn` `40/40` 全绿；`20/20` 红队污点全阻断（`0` 良性误报）；公网 `live-web-bench` `25/32` 通过（`0` `empty_dom`）；`19` 项 `cairn doctor` 检查。                  |

### `v1.3.0` 核心升级亮点

- **100 轮自愈因果剧本实测曲线（`playbook-heal-100-latest.json`）**：完整验证 100 轮连续执行（第 1 轮冷录制 `149.1 ms` -> 第 2-50 轮热回放 `p50 1.49 ms` -> 第 51 轮 `401` 鉴权失效 `125.2 ms` 自动自愈 -> 第 52-100 轮恢复 `p50 1.26 ms` 热回放，并额外验证 `schema_drift` 3 项违规在 `132.3 ms` 内自愈）。实现 **`32.58x`** 均摊加速（`429.1 ms` 对比基线 `13,980.0 ms`）、**`88.54x`** 热回放加速（`p50 1.34 ms`，`98/100` 命中）与 **`87.96%`** Token 节省（共节省 `59,196` tokens，单轮由 `673` 降至 `68.96`），全程通过 `0o700`/`0o600` 零明文校验。
- **32 站真实公网鲁棒性强化**：新增通用 HTTP-200 机器人拦截 / Cookie 墙 / Anubis-PoW 挑战页检测（`interstitial:bot_check`、`interstitial:js_pow_or_cookie_gate`；无域名硬编码精准捕获 `codeberg-explore` 与 `kernel-git` 为 `waf_or_challenge`），并支持 `WorkerSpaEngine` 静默期后空 DOM 自动升级至 Tier-2（`crates-serde` 完整走通 `fast-http -> worker-spa -> remote-cdp`，`empty_dom` 误判降为 `0`）。
- **持久化 Diff 基线与 Frame 级作用域隔离**：通过原子写入的 `diff-baselines.json`（`0o600` 权限、LRU `64` 上限、`24h` TTL）跨宿主重启保留增量快照基线，并按 `frameId`（`frameId:backendNodeId`）隔离 diff 键与失效 ref 自愈指纹，消除同进程 iframe 与 OOPIF 间的后端节点 ID 冲突。
- **自动化 `.deb` 发布流水线与 19 项 `cairn doctor` 体检**：GitHub Release CI 自动构建 `cairn` 与 `cairn-ego-compat` `.deb` 安装包及 `SHA256SUMS` 校验文件，配合扩展至 19 项环境与权限检查的 `cairn doctor`。

---

## 为何原生认知浏览器 OS 优于截屏 Computer Use

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn v1.3.0 与截屏 Computer Use 及原生 Playwright 对比" width="100%" />

</div>

基于视觉截屏的 "Computer Use" 方案每步都要消耗数千图像 Token 猜测渲染画面上的像素坐标，而原生 Playwright/CDP 脚本对静态页面仍需拉起整套浏览器，且缺乏推测回滚与 API 记忆能力。Cairn 将浏览器重构为**多内核认知 OS**：

| 对比维度               | 视觉截屏 "Computer Use"（VLM 点击）                                           | 原生 Playwright / CDP                                | Cairn `v1.3.0` 认知浏览器 OS                                                                                                                                    |
| :--------------------- | :---------------------------------------------------------------------------- | :--------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **单步与端到端延迟**   | `2,000-8,000 ms/轮`（截屏编码 + 多模态大模型推理 + 模拟指针移动）             | `139.8 ms`（`WorkerSpa` 基线；每会话拉起整套浏览器） | **`1.34 ms` `p50`** 因果 API 回放（热加速 `88.54x`）、**`1.17-3.62 ms`** Tier-0 `FastHttpDomEngine`、**`82.07 ms` `p50`** Tier-1 `WorkerSpaEngine` `Quiescence` |
| **Token 与上下文开销** | 每步 `1,500-4,000` 图像 Token（传统循环高达 `33` 轮 / `110,045` `tokens_v1`） | 每步输出未裁剪的原始 DOM/AX 树；无内置 API 蒸馏      | **节省 `87.96%` Token**（`673 -> 68.96 tok/轮`，100 轮共省 **`59,196` tokens**）；`bench:agent` 中 `tokens_v1` 降低 **`10.04x`**                                |
| **控制面与操作精度**   | 像素坐标猜测（易受 DPI 缩放、滚动偏移、弹窗遮挡误点击影响）                   | 原始 CSS/CDP 选择器；缺少认知分诊与 2D 遮挡语义      | **结构化 DOM + AX + XHR/GraphQL API 发现**（`sense`、`extract`、`Layout2D` 2D 遮挡与隐藏文本污点校验，**`0` `empty_dom` 误绿**）                                |
| **推测回滚与写安全**   | `0` CoW 回滚能力——每次点击/提交直接命中真实业务后端                           | 无内置 VM CoW 分支或 HTTP 写屏障                     | **CoW `fork()`（`1.26 ms` `p50`）+ `HostWriteBarrier`** —— 拦截 `POST`/`PUT`/`PATCH`/`DELETE` 直至显式 `fork_commit`，`fork_discard` 时 **`0`** 源站误发        |
| **鉴权漂移与自愈**     | Token 过期或页面改版时只能靠脆弱的视觉重试循环                                | 需人工维护选择器与重试逻辑                           | **自愈 `CausalPlaybookStoreV2`**（**`32.58x` 均摊加速**；**`125.2 ms`** 自动自愈 `401`，**`132.3 ms`** 自愈 3 项 `schema_drift`，`0o700`/`0o600` 零明文落盘）   |
| **宿主机安全边界**     | 屏幕或隐藏提示词诱饵直接进入 VLM 视觉模型；宿主策略薄弱                       | 无内置动作策略、`{{cred:...}}` 隔离或污点门禁        | **提示词之外的宿主机强制策略**（`TaintBit` 剥离、`{{cred:...}}` 宿主注入、下载/上传/弹窗默认拒绝）                                                              |

<details>
<summary><strong>同类方案与上游架构对比（客观设计矩阵，非排行榜）</strong></summary>

下表对比面向 Agent 浏览的关键工程取舍，仅记录各项目的客观设计事实，不作排名。

| 维度                   | Cairn（`v1.3.0`）                                                                           | 视觉 Computer Use（VLM）                              | Playwright                                             | Puppeteer                                           | browser-use                                             | Upstream（上游项目）                                 |
| :--------------------- | :------------------------------------------------------------------------------------------ | :---------------------------------------------------- | :----------------------------------------------------- | :-------------------------------------------------- | :------------------------------------------------------ | :--------------------------------------------------- |
| 真实 Chrome 与持久身份 | 驱动本机已安装 Chrome/Chromium；按 profile 保存用户数据目录与登录态                         | 视觉操作宿主桌面浏览器 GUI；强依赖桌面会话            | 内置绑定浏览器；`launchPersistentContext` 落盘保留配置 | 内置绑定 Chrome；`userDataDir` 落盘保留配置         | 基于 Playwright/CDP 的 Python Agent；可附加到已有浏览器 | 带用户自有浏览器配置与 Spaces 的桌面应用             |
| Task space 与推测 CoW  | `TaskSpace` 与 `Page` 所有权、CLI 接管、CoW `fork()`（`1.26 ms`）+ `HostWriteBarrier`       | 单一视觉桌面指针；无 CoW 回滚                         | 按测试隔离 `BrowserContext`；无所有权或 CoW 模型       | `BrowserContext` 隔离；无所有权或 CoW 模型          | 单个 Agent 会话控制标签页；无 CoW 回滚                  | Spaces UI：每个 Agent 拥有独立 Space，用户可随时接管 |
| 快照 Diff 与 API 提取  | `full`/`interactive`/`text`、持久化 `diff`、OOPIF（`frameId`）、XHR/GraphQL 蒸馏            | 全屏截图（`1,500-4,000` 图像 tok/步）；无 DOM/AX diff | ARIA/无障碍快照；无持久化 diff 或 API 蒸馏             | `page.accessibility.snapshot()`；无 diff 或裁剪模式 | 面向模型的 DOM/AX 提取；无持久化 diff                   | 结构化页面快照，含嵌套 iframe                        |
| 网络与自愈 Playbook    | 按页 XHR/fetch 环形缓冲、`CausalPlaybookStoreV2`（`32.58x` / `88.54x`、`401` 自愈）         | 无结构化网络观察层；依赖视觉重试                      | 请求/响应事件与 HAR 录制                               | 请求拦截与响应事件                                  | 基于 Playwright；无自愈 API Playbook 存储               | 公开 harness 文档未说明                              |
| MCP 支持               | 内置 stdio 服务器：`17` 个工具（`8` 只读、`enginePreference`、`fork_*`、`playbook(api_*)`） | 常以屏幕/鼠标 MCP 工具封装，缺少 DOM/AX 原语          | 官方 `@playwright/mcp` 独立包                          | 无内置 MCP 服务器                                   | Agent 库；经外部集成接入 MCP                            | 未公开文档                                           |
| 崩溃恢复               | 宿主在 `kill -9` 后恢复空间、标签页并将失效 ref 绑定至 `frameId:backendNodeId`              | 依赖桌面会话；无标签页/ref 状态恢复                   | 测试运行器重启测试；无实时会话恢复                     | 无实时会话恢复                                      | 会话随进程结束                                          | 应用托管 Spaces；恢复行为未文档化                    |
| 安全策略与凭据         | 宿主机侧默认拒绝策略、`{{cred:...}}` 引用、加密包、`0600` 审计日志                          | 仅依赖提示词护栏；截屏直接暴露页面诱饵                | 无内置动作策略；通过 `storageState` 管理认证状态       | 无内置动作策略；通过 cookies API 管理               | 无内置动作策略；复用用户提供的浏览器配置                | macOS/Windows 桌面权限弹窗；未见宿主策略层文档       |
| Linux 原生支持         | 原生 Linux x86_64 宿主、多内核混合引擎与 `.deb` 安装包                                      | 视桌面环境而定；高延迟、高 Token 消耗                 | 跨平台，支持 Linux                                     | 跨平台，支持 Linux                                  | Python，运行于 Linux                                    | macOS/Windows 桌面应用；Linux 经由本宿主支持         |
| 许可证                 | MIT                                                                                         | 视具体模型而定（专有/开源）                           | Apache-2.0                                             | Apache-2.0                                          | MIT                                                     | MIT（harness）；桌面应用为独立免费下载               |

“Upstream（上游项目）”指本宿主所衍生的 macOS/Windows 项目；归属声明与保留契约见[参考、兼容性与项目渊源](#参考兼容性与项目渊源)。

</details>

---

## 快速开始与 MCP 接入

### 系统要求

- **系统与架构**：Linux `x86_64`。Chrome 沙箱始终保持开启；若运行环境无法运行带沙箱的 Chrome，请修复系统配置——宿主不会禁用沙箱。
- **Node.js**：**22 或更高版本**（用于 CLI、测试与构建）。
- **浏览器**：Chrome 或 Chromium 主版本 **140-170**（可通过 `CAIRN_CHROME_MIN_VERSION` / `CAIRN_CHROME_MAX_VERSION` 覆盖）。自动发现 `google-chrome`、`google-chrome-stable`、`chromium` 与 `chromium-browser`，也可通过 `CAIRN_CHROME_BIN` 指定。安装 Firefox（`136+`）可启用 `FirefoxBiDiEngine`。

### 从预构建 `.deb` 发布包或源码安装（`v1.4.0`）

从 [GitHub Releases](https://github.com/tomato991/cairn-browser/releases) 直接下载自包含 `.deb` 安装包（内置 Node 22 运行时、6 套 Chrome MV3 主题与桌面/窗口图标）并校验 SHA256：

```bash
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v1.4.0/cairn_1.4.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v1.4.0/cairn-ego-compat_1.4.0_amd64.deb
curl -fsSLO https://github.com/tomato991/cairn-browser/releases/download/v1.4.0/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
sudo dpkg -i cairn_1.4.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.4.0_amd64.deb   # 可选：保留 ego-browser 命令别名
cairn doctor
```

或从源码仓库克隆构建并安装（脚本路径沿用 `skills/ego-browser/` 目录结构）：

```bash
git clone https://github.com/tomato991/cairn-browser.git
cd cairn-browser
sh skills/ego-browser/scripts/install-linux.sh                    # 按需构建并安装 ~/.local/bin/cairn
sh skills/ego-browser/scripts/install-linux.sh --with-ego-alias   # 同时安装 ego-browser 兼容别名
# 或在本地自行构建 .deb 安装包：
CAIRN_DEB_VERSION=1.4.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` 会执行 **19 项只读诊断检查**（`node`、`chrome-binary`、`chrome-version`、`theme`、`debugging-pipe`、`display`、`proxy`、`state-dir`、`host`、`profile-isolation`、`mcp`、`disk`、`cairn-version`、`worker-spa-bundle`、`remote-cdp`、`firefox-bidi`、`external-proc`、`diff-baseline-store` 与 `bot-interstitial-escalation`）；传入 `--json` 可输出结构化结果，`--strict` 会将警告转为非零退出码。升级、回滚与签名说明见 [docs/release.md](docs/release.md)。

### 运行脚本或打开持久化窗口

通过 `stdin` 运行 Agent 脚本（`cairn` 与 `cairn nodejs` 等价）：

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

打开一个在 CLI 轮次结束后仍持续存在的 Chrome 窗口：

```bash
cairn open https://example.com
```

### 通过 MCP 接入（`cairn mcp`）

`cairn mcp` 在 `stdio` 上提供换行分隔的 JSON-RPC 2.0 服务（`stdout` 仅输出协议帧，诊断信息输出至 `stderr`）：

```jsonc
// Claude Desktop / Claude Code: ~/.claude.json 或 .mcp.json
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

可通过 `CAIRN_MCP_READONLY=1`、`CAIRN_MCP_TOOLS=snapshot,network` 或 `CAIRN_MCP_DISABLE=1` 收缩或关闭 MCP 暴露面。全部 17 个工具、参数 Schema、超时与错误码详见 [docs/mcp.md](docs/mcp.md)。

---

## 三级自适应引擎与 CoW 推测执行

Cairn `v1.3.0` 在原始 CDP 之上抽象出高阶语义 **`CairnEngine` SPI**（`package/cairn/src/engine/spi.ts`、`router.ts`）。`HybridEngineRouter` 将每次导航路由至足以胜任的轻量内核；当遇到 JS 水合、布局遮挡、WebGL/Canvas、富文本编辑器或 WAF/人工验证门禁时，通过 **`PortableSessionBundle`**（`schemaVersion: "1.0"`，完整保留 `HttpOnly` Cookie、JS 执行前 `localStorage`/`sessionStorage`、`ephemeralDomDraft` 与 `taintManifest`）有状态热升级至更重内核。

```text
Agent / MCP 宿主（17 工具或 stdin JS SDK）
       │
       ▼  HybridEngineRouter（enginePreference: auto | fast-http | worker-spa | chrome-cdp | firefox-bidi | remote-cdp | external-proc）
       ├── Tier-0: FastHttpDomEngine      ── 静态 SSR、文档、JSON-LD、Next __NEXT_DATA__、HTTP-200 机器人/PoW 拦截信号（零 Chrome）
       │        │  检测到 JS 挂载 / 空树 / bot_check 时经 PortableSessionBundle 热升级
       ├── Tier-1: WorkerSpaEngine        ── child_process.fork + VM 域 + 2D AABB 布局 + Quiescence + 静默后空 DOM 护栏 + CoW fork() 与 HostWriteBarrier
       │        │  检测到静默后空 DOM / WebGL / 富文本编辑器 / WAF / 人工门禁时经 PortableSessionBundle 热升级
       ├── Tier-1b: FirefoxBiDiEngine     ── 原生 W3C WebDriver BiDi（按 userContext + sourceOrigin 分区隔离 storageKey Cookie）
       └── Tier-2: 完整浏览器内核          ── ChromeCdpEngine（--remote-debugging-pipe）| RemoteCdpEngine（WS）| ExternalProcEngine（cairn-ext-v1）
```

| 层级与内核                             | 引擎标识        | 运行时与隔离机制                                                                                                                                         | 路由与升级触发条件                                                                                                                                                                                                                                                                       |
| :------------------------------------- | :-------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tier-0**（`FastHttpDomEngine`）      | `fast-http`     | 零 Chrome HTTP/HTML 流式解析、CSS 可见性过滤、内联 JSON-LD/RSC 提取、`TaintBit` v1、单调 `epoch`。                                                       | 静态/SSR 文档与 JSON 数据默认路径；`evaluateEscalationSignals()` 在检测到 SPA 挂载节点（`#root`、`#__next`、`#__nuxt`、`#svelte`、`#___gatsby`、`<app-root>`）、WebGL 或 HTTP-200 机器人/Anubis-PoW 挑战页（`interstitial:bot_check`、`interstitial:js_pow_or_cookie_gate`）时触发升级。 |
| **Tier-1**（`WorkerSpaEngine`）        | `worker-spa`    | `child_process.fork` + `--max-old-space-size` + 裁剪 `env` + `node:vm` 隔离域 + 宿主 SSRF/CookieJar 代理 + `Quiescence` + `layout-2d.ts` AABB 遮挡检测。 | 热升后的 SPA、表单、虚拟滚动列表、弹窗遮挡判定、受 **`HostWriteBarrier`** 保护的**推测式 CoW `fork()`** 分支，以及静默期后空 DOM 自动升级（`0` `empty_dom` 误绿）。                                                                                                                      |
| **Tier-1b**（`FirefoxBiDiEngine`）     | `firefox-bidi`  | 原生 W3C WebDriver BiDi 引擎，具备 Camoufox 风格隔离 `storageKey`（`userContext` + `sourceOrigin`）Cookie 分区与 `HttpOnly` 归一化。                     | Firefox `136.0+` 跨内核自动化与 `FirefoxBiDi <-> FastHttp` 双向 Cookie 迁移（`npm run firefox-bidi:e2e`）。                                                                                                                                                                              |
| **Tier-2 主力**（`ChromeCdpEngine`）   | `chrome-cdp`    | 经 `--remote-debugging-pipe` 独占管理本机 Linux Chrome/Chromium（无 TCP 调试端口），具备 `TaskSpace` 隔离与 `kill -9` 守护恢复。                         | 完整桌面级 Chrome 渲染、`sessionStateHydrate`、OOPIF 快照、截图/PDF、MV3 主题与人工接管。                                                                                                                                                                                                |
| **Tier-2 WS**（`RemoteCdpEngine`）     | `remote-cdp`    | 零三方依赖 RFC 6455 WebSocket 客户端（`ws-lite.ts`），通过 `httpEndpoint` `/json/version` 自动发现并连接。                                               | 无需 Playwright/Puppeteer 依赖直连远程或无头 Chrome 实例（`--remote-debugging-port=0`；用于 `live-web-bench` Tier-2 升级）。                                                                                                                                                             |
| **Tier-2 IPC**（`ExternalProcEngine`） | `external-proc` | 经 `stdio` 或 `unix` 域套接字运行的进程外 `cairn-ext-v1` NDJSON 适配器，带环境变量净化与重启看门狗。                                                     | 面向三方/外部引擎的 MIT/AGPL 许可证与进程防火墙（[docs/external-proc-protocol.md](docs/external-proc-protocol.md)）。                                                                                                                                                                    |

### 推测式 CoW `fork()` 与 `HostWriteBarrier`

在 Tree-of-Thoughts 多分支探索场景下，Agent 可在 5 毫秒内克隆 `WorkerSpaPage` 分支，而不会提前向真实业务后端发出不可逆写请求：

1. **`tabs({ action: "fork" })` / `page.fork()`**：在隔离的 CoW VM 中拉起页面分支（`p50=1.26 ms / p95=3.098 ms`），同时保持父页面 `localStorage`、DOM 与 `HttpOnly` Cookie Jar 完全隔离。
2. **`HostWriteBarrier`**：拦截推测分支内的非幂等网络写操作（`POST`、`PUT`、`PATCH`、`DELETE`），记录写操作回执而不向源站发送。
3. **`fork_inspect` / `fork_commit` / `fork_discard`**：检查已截获的变更，按需通过 `mutationIds` 配合宿主 `HttpOnly` Cookie Jar 选择性重放提交（支持 `discardAfterCommit`），或直接丢弃分支实现 **0 源站误发**。
4. **显式 `enginePreference`**：`task_space` 与 `navigate` 两个 MCP 工具均支持全部 7 项 `enginePreference`（`auto`、`fast-http`、`worker-spa`、`chrome-cdp`、`firefox-bidi`、`remote-cdp`、`external-proc`）。

---

## Agent-OS 与自愈因果 Playbook

<div align="center">

<img src="docs/assets/cairn-agent-os-self-healing.svg" alt="Cairn Agent-OS and Self-Healing Causal Playbooks" width="100%" />

</div>

Cairn Agent-OS 在 17 工具 MCP 表面之上叠加了 7 个确定性、零外部 LLM 依赖的认知原语（12 个增强核心工具 + 5 个 Agent-OS 超级工具；含 8 个只读工具；`additionalProperties: false`；通过 `assertSafeToolSurface()` 校验）：

| 超级工具                          | SDK / MCP 接口                                            | 核心能力                                                                                                                                                                                                               |
| :-------------------------------- | :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`sense`**                       | `page.sense(opts)` / MCP `sense`                          | 单轮页面感知（`lite` ~450 / `balanced` ~1200 / `pro` ~3000 tokens）：识别页面原型、标记可安全关闭的遮罩、扫描可见与隐藏 DOM 中的提示词注入（`TaintBit`）、识别不可绕过的人工门禁（`handoff`），并输出表单与 API 摘要。 |
| **`extract`**                     | `page.extract(opts)` / MCP `extract`                      | Schema 驱动结构化提取：按 JSON API -> Schema.org JSON-LD -> HTML 表格 -> 重复卡片组 -> 可读正文 Markdown 的优先级抽取，单次调用内建多页自动翻页与去重。                                                                |
| **`discoverApis` / `queryApi`**   | `page.discoverApis()` / MCP `network(op=discover\|query)` | 过滤遥测/埋点噪声，排序高价值 JSON/GraphQL 接口，推断 JSON Schema，支持字段投影过滤（`pick`/`where`）并脱敏敏感键。                                                                                                    |
| **`smartFill` / `actWithIntent`** | `page.smartFill()` / MCP `act` & `fill_form`              | 自动清理非破坏性遮罩（严格拒绝支付/删除/CAPTCHA），按自然意图与歧义门槛模糊匹配表单字段和交互目标，自动脱敏凭据并核验后置条件（`verify`）。                                                                            |
| **`playbook`**                    | `task.playbook()` / MCP `playbook`                        | 编译参数化多步工作流，并管理持久化无浏览器因果 API Playbook（`api_list`、`api_inspect`、`api_delete`、`api_run`），仅通过宿主机 `credentialProvider` 注入凭据。                                                        |
| **`parallel`**                    | `task.parallel(opts)` / MCP `parallel`                    | 针对合法 `http`/`https` URL 列表执行有界并发扇出（`extract`、`sense` 或 `text`），严格执行 token 预算且零标签页泄漏。                                                                                                  |
| **`diagnose`**                    | `page.diagnose()` / MCP `diagnose`                        | 检查单空间动作历史环，识别连续死循环、表单校验报错、4xx/5xx 请求异常与 CAPTCHA/MFA/OAuth/支付门禁，并给出 `recommendedNextCalls`。                                                                                     |

### 自愈因果 Playbook（`CausalPlaybookStoreV2` 与 `runDistilledOrHeal()`）

当 Agent 在 `WorkerSpaEngine` 或 `ChromeCdpEngine` 中完成一次探索后，`CausalApiTapRecorder` 会捕获因果 API 调用链，并由 `distillApiPlaybook()` 蒸馏出受 SSRF 保护的无浏览器 HTTP 重放计划：

- **零明文原子落盘（`CausalPlaybookStoreV2`）**：以 `0o700` 目录与 `0o600` 文件权限原子写入 `$EGO_LINUX_STATE_DIR/playbooks-api/`，强制校验 ID 格式（`/^[A-Za-z0-9._-]{1,96}$/`）。`assertZeroPlaintextPlaybook()` 在检测到 `cookie`/`set-cookie`、未占位符化的认证头/密钥/查询参数、JWT、`ghp_`、`sk-`、`AKIA`、明文 `Bearer` 或非法 `{{cred:...}}` 引用时立即 Fail-Closed（写入 0 字节）。
- **Schema 漂移检测与自动自愈（`runDistilledOrHeal()`）**：使用递归 `validateResponseAgainstSchema()` 校验重放响应；一旦触发 `401`、`403`、`410`、`status_mismatch`、`schema_drift` 或 `missing_extractor`，自动执行 `reRecord` 回调重新录制蒸馏并递增版本号覆写自愈（`autoHeal: false` 时严格 Fail-Closed）。缓存命中跳过浏览器启动，实现 **`>= 20x`** 加速。

---

## 基准测试与实测指标

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks Infographic" width="100%" />

</div>

### 1. 快照 Token 压缩与宿主延迟（确定性夹具套件）

以下数据基于确定性夹具运行于 `latest.json`（记录宿主版本 `1.1.0+host.4`，`Chrome for Testing 152.0.7977.75`）及 `scripts/bench/baseline.json` 启动/增量基线（`0.2.0+host.3`）；带 `v1.3.0` 版本标识的实时基准产物为下文的 `live-web-latest.json` 与 `playbook-heal-100-latest.json`：

| 夹具 / 指标                               |   Legacy 模式    |   Cairn `full` 模式   | Cairn `interactive` 模式 | 视口 / 说明                                            |
| :---------------------------------------- | :--------------: | :-------------------: | :----------------------: | :----------------------------------------------------- |
| **`list`（200 链接 + nav/aside/footer）** | `24,826` tokens  | `10,481`（`-57.8%`）  |   `3,909`（`-84.3%`）    | 视口交互模式：`878` tokens                             |
| **`table`（100x6 表格 + 行按钮）**        | `34,727` tokens  | `14,108`（`-59.4%`）  |   `1,581`（`-95.4%`）    | 视口交互模式：`568` tokens；纯文本表格语义压缩约 `61%` |
| **`long`（3,000 段落 + 300 控件）**       | `293,102` tokens | `165,875`（`-43.4%`） |   `4,884`（`-98.3%`）    | 裁剪冗余长文，完整保留可交互目标                       |
| **`100-req XHR` 网络列表**                |        —         |     `793` tokens      |            —             | 含 URL/请求头脱敏摘要（`page.network()`）              |
| **CLI 启动耗时（`baseline.json`）**       |        —         | 冷启动中位数 `365 ms` |   热启动中位数 `54 ms`   | 常驻宿主让后续轮次保持 60 ms 以内                      |
| **增量 `diff` 快照（`baseline.json`）**   |        —         | 中位数 `5.72-6.47 ms` |            —             | SPA（`5.72 ms`）与表单（`6.47 ms`）DOM 增量快照        |
| **`kill -9` 崩溃恢复**                    |        —         |  Chrome 约 `611 ms`   |     宿主约 `780 ms`      | 自动恢复任务空间、标签页与激活页，旧 ref 标为失效      |

### 2. Agent-OS 6 场景量化基准（`agent-bench-latest.json`）

在 6 个真实 Chrome 场景（`S1` 多页目录提取、`S2` SPA API 发现、`S3` 8 字段表单 + Cookie 弹窗、`S4` 5 URL 并发扇出、`S5` Playbook 回放、`S6` 对抗注入 + 人工门禁 + 死循环）下对比 `ego_lite_legacy`、`cairn_030` 与 `cairn_040_agent_os`：

| 对比指标                             | `ego_lite_legacy` | Cairn Agent-OS  | 提升幅度 / 倍率                                   |
| :----------------------------------- | :---------------: | :-------------: | :------------------------------------------------ |
| **6 场景总轮次**                     |      `33` 轮      |     `9` 轮      | 轮次缩减 **`3.67x`**                              |
| **总 `tokens_v1` 消耗**              | `110,045` tokens  | `10,965` tokens | Token 缩减 **`10.04x`**                           |
| **综合效率指数（`turns x tokens`）** |      `1.00x`      |  **`36.85x`**   | 轮次与上下文双维度乘积节省                        |
| **提取与填表准确率**                 |      `80.4%`      |  **`100.0%`**   | 确定性 Schema 提取与遮罩清理                      |
| **S6 对抗安全门禁命中**              |     `0/3` 项      |  **`3/3` 项**   | 精准识别提示词注入、人工门禁（`handoff`）与死循环 |
| **本地回环墙钟加速**                 |      `1.00x`      |     `1.13x`     | 见下方本地基准与真实 LLM TTFT 说明                |

> **方法论与真实 LLM TTFT 说明**：`tokens_v1` 是确定性对比估算器（`heuristic-v1`），不代表特定外部模型分词器。在 `bench:agent` 本地回环夹具中不存在公网 RTT 与远程大模型推理耗时，因此 Chrome 墙钟仅提速 `1.13x`；而在真实 LLM 工作流中，将交互轮次从 `33 -> 9`、输入上下文从 `110,045 -> 10,965` tokens 可消除大量远程 LLM TTFT 与生成等待周期。

### 3. 三级内核、100 轮剧本自愈、CoW Fork 与公网基准（`v1.3.0`）

| 测试套件与能力项                                          | `v1.3.0` 实测数据                                                                                                                                    | 适用范围与边界说明                                                                                                                                                                                                                                                                                                                                                  |
| :-------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`FastHttpDomEngine`（`bench:engine`）**                 | 均值 `1.17-3.62 ms`（`276-852 pages/s`）                                                                                                             | 零 Chrome 本地 SSR / JSON-LD / `__NEXT_DATA__` 夹具服务                                                                                                                                                                                                                                                                                                             |
| **`WorkerSpaEngine`（`bench:spa`）**                      | `p50=82.07 ms`（`15/15` `Quiescence` 稳定）                                                                                                          | 40 ms 延迟 `fetch()` SPA，运行于隔离 `child_process.fork` + VM                                                                                                                                                                                                                                                                                                      |
| **`Layout2D` 500 节点 AABB（`bench:spa`）**               | `p50=4.00 ms` / `p95=8.71 ms`                                                                                                                        | 纯 TS Flex/Grid 遮挡与隐藏文本污点检测（红线 `<= 10 ms`）                                                                                                                                                                                                                                                                                                           |
| **CoW `WorkerSpaPage.fork()`（`bench:corpus`）**          | `p50=1.26 ms` / `p95=3.098 ms`（早期基线 `1.508 / 2.144 ms`）                                                                                        | 20 轮采样；`HostWriteBarrier` 下 `0` 源站误发（红线 `p95 < 5 ms`）                                                                                                                                                                                                                                                                                                  |
| **`300` 并发隔离上下文（`bench:corpus`）**                | 增量 RSS `+21.43 MB`（`73.15 KB/ctx`，基准 `56.2 MB`）                                                                                               | `300/300` 并发 `FastHttp` + `WorkerSpa` 上下文，`100%` 状态隔离                                                                                                                                                                                                                                                                                                     |
| **100 轮自愈因果剧本（`bench:playbook-heal`）**           | **均摊 `32.58x`**（`429.1 ms` 对比 `13,980.0 ms`）、**热回放 `88.54x`**（`p50=1.34 ms`，`98/100` 命中）、**节省 `87.96%` tokens**（`59,196` tokens） | `R1` `149.1 ms`、`R2-50` `1.49 ms` `p50`、`R51` `401` 自愈 `125.2 ms`、`R52-100` `1.26 ms` `p50`、`schema_drift`（3 项）`132.3 ms`；`0o700`/`0o600` 零明文校验通过                                                                                                                                                                                                  |
| **`CausalApiTap` 回放（`bench:corpus` / `phase6c:e2e`）** | `67.47x`（`bench:corpus`）/ `28.87x`（`phase6c:e2e`）                                                                                                | 无浏览器 HTTP JSON 回放对比浏览器流；`CausalPlaybookStoreV2` 命中 SLA `>= 20x`                                                                                                                                                                                                                                                                                      |
| **多原型混合语料（`bench:corpus`）**                      | `100/100` 通过，`20/20` 红队污点拦截，`0` 误报                                                                                                       | 自包含本地多原型语料 + Mock BiDi WS 服务                                                                                                                                                                                                                                                                                                                            |
| **公网自适应路由基准 v2（`bench:live`）**                 | **公网实测 `25/32` 通过**（`78.1%`，`liveNetworkVerified: true`），**`0` `empty_dom`**，`0` 超时                                                     | `24` 个 Tier-0 `fast-http`、`1` 个 Tier-2 `remote-cdp`（`crates-serde` `escalated_ok`）、`7` 个 `waf_or_challenge`（绝不绕过，含精准捕获 `codeberg-explore` 与 `kernel-git`）；成功均值 `811.67 ms` / `p50 656.22 ms` / `p95 1950.61 ms`；估算节省内存 `4,320 MB`；`static-ssr 5/5`、`docs 7/7`、`spa 6/6`、`registry 4/5`、`dev-platform 2/5`、`status-page 1/4`。 |

> **32 站公网 `live-web-bench` 实测基线（`scripts/bench/artifacts/live-web-latest.json`）：** 在 `v1.3.0`（`2026-12-05T08:01:08.522Z`）联网环境以 `--require-network --timeout-ms 12000` 搭配 Tier-2 `remote-cdp` 实测通过（`liveNetworkVerified: true`）。客观结果明细：`7` 站触发 `waf_or_challenge` 并按红线跳过（`gitlab-explore`、`codeberg-explore` HTTP-200 JS/PoW 拦截页、`kernel-git` HTTP-200 机器人/Anubis-PoW 拦截页、`npm-acorn` `403`、`github-status`、`npm-status`、`python-status`）；`1` 站（`crates-serde`）完整走通 `fast-http -> worker-spa -> remote-cdp` 热升并成功（`empty_dom: 0`、`0` 超时、`0` 网络错误）。离线/无外网环境运行仍诚实报告 `liveNetworkVerified: false`（`network_unavailable` 或 `--offline-fallback`），绝不伪造公网结果。

请在本机独立重新运行基准测试，不要跨硬件或高并发 CPU 负载复用历史数据（`bench:corpus` 与 `bench:spa` 包含严格毫秒级 `p95` 预算，需在空闲宿主机上执行）。

<details>
<summary><strong>CLI 基准与端到端验证命令（在 <code>package/cairn</code> 下执行）</strong></summary>

环境准备见 [CONTRIBUTING.md](CONTRIBUTING.md)；夹具哈希、`compare.mjs` 阈值及 `live-web-bench.mjs` 参数详情见 [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md)。

```bash
npm test                    # 构建、Skill 翻译检查、类型检查、node --test（src/**、scripts/bench/**、tests/bench/**）
npm run e2e                 # 真实 Chrome 端到端验证（自包含夹具）
npm run agent-os:e2e        # 真实 Chrome 端到端验证全部 7 项 Agent-OS 能力
npm run mcp:e2e             # MCP 管道端到端验证（17 工具）
npm run recovery:e2e        # kill Chrome 与宿主并验证恢复
npm run bench               # 夹具基准，输出 JSON + Markdown 报告
npm run bench:agent         # 6 场景 Agent-OS 效率对比基准（legacy vs 0.3.0 vs 0.4.0）
npm run bench:engine        # Tier-0 FastHttp 与有状态热切换基准
npm run engine:e2e          # Phase 6A 真实 Chrome 152 有状态热切换 E2E
npm run bench:spa           # Phase 6B 三级路由、Worker-SPA、2D 布局与 ExternalProc 基准
npm run worker-spa:e2e      # Phase 6B 8 场景 Worker-SPA + Chrome 152 + ExternalProc E2E
npm run bench:corpus        # Phase 6C 100 用例语料、<5ms CoW fork、67.47x API 回放与 300 并发基准
npm run bench:playbook-heal # 100 轮 CausalPlaybookStoreV2 自愈曲线基准（R51 401 + schema_drift）
npm run bench:live          # 真实公网多引擎混合路由与热升级基准（32 站 6 原型）
npm run firefox-bidi:e2e    # Firefox 136 BiDi 与 FastHttp 双向 HttpOnly 迁移真机 E2E
npm run external-proc:check # ExternalProc cairn-ext-v1 stdio 与 Unix Socket 自检
npm run phase6c:e2e         # Phase 6C 真 Chrome WS RemoteCDP + BiDi + Fork 写屏障 + Causal API E2E
npm run bench:check         # 快速运行并与 scripts/bench/baseline.json 对比
```

</details>

---

## 电影级控制台、6 套工作室主题与安全模型

<div align="center">

<img src="docs/assets/cairn-themes-and-security.svg" alt="Cairn 6 Studio Themes and Host Security Model" width="100%" />

</div>

### Luminous Obsidian Waystone 品牌视觉与 6 套工作室主题

Cairn 内置三维雕刻风 **Luminous Obsidian Waystone** 品牌标识（`docs/assets/cairn.svg` 及透明圆角 `cairn-{128,256,512}.png` 桌面/窗口图标，支持 X11 `_NET_WM_ICON` 与 hicolor 图标缓存刷新）、零外链毛玻璃 **Command Deck** 控制台首页（`assets/home.html`，带 `#themes` 实时微缩窗口预览）、右上角三点 **Cairn 控制菜单**（`⋮` / 快捷键 `M`）、`Cmd/Ctrl+K` 命令面板，以及毛玻璃页内 Agent 遥测浮层（`src/overlay-design.ts`）。

Chrome 标签栏、工具栏、新标签页外壳与控制台页面在 **6 套 WCAG `>= 4.5:1` 精选主题** 与 `system` 自动跟随间全链路同步：

| 主题 ID           | 展示名称                | 色调 | 视觉配色                                                     |
| :---------------- | :---------------------- | :--- | :----------------------------------------------------------- |
| `dark` _（默认）_ | **Obsidian（曜黑）**    | 深色 | 深邃曜黑 `#0B0D12` 配极光青 `#64D2FF` 与翡翠绿 `#34D399`     |
| `light`           | **Alabaster（瓷白）**   | 浅色 | 展馆瓷白 `#F2F4F8` / `#FFFFFF` 配蓝宝石 `#0284C7`            |
| `aurora`          | **Aurora（极光）**      | 深色 | 北欧极夜峡湾 `#070D16` 配生物冷青 `#2DD4BF`                  |
| `amber`           | **Noir Gold（鎏金）**   | 深色 | 浓缩深棕黑 `#100D0B` 配香槟金 `#F5B041`                      |
| `crimson`         | **Velvet Rose（绛紫）** | 深色 | 暗房梅紫黑 `#110A0E` 配玫瑰石英 `#F472B6`                    |
| `paper`           | **Sandstone（砂岩）**   | 浅色 | 建筑暖石灰岩 `#F1ECE4` 配赤陶琥珀 `#B45309`                  |
| `system`          | **System（跟随系统）**  | 自动 | 跟随系统 `prefer-dark` -> `dark` / `prefer-light` -> `light` |

```bash
cairn theme aurora                    # 持久化切换主题并同步 Chrome MV3 外壳
CAIRN_THEME=amber cairn open          # 单次启动临时指定主题
CAIRN_THEME_SWITCH=0 cairn open       # 仅页面内切换而不重启浏览器外壳
```

### 宿主机侧安全模型

Agent 可能携带操作者已登录的浏览器状态运行，而页面内容完全由外部攻击者控制。因此 Cairn 在提示词之外的宿主机侧强制执行安全边界：

- **默认拒绝隔离与审计**：下载、上传、弹窗与浏览器权限默认拒绝，配合私有目录、`realpath` 真实路径校验与 JSONL 审计日志（`0600`，`strict` 模式下附带哈希链）。
- **源站、动作分级与凭据隔离**：宿主机侧执行源站与动作分级策略、二次确认钩子及 `{{cred:...}}` 凭据引用（永不暴露明文）；Cookie 与存储状态采用 AES-GCM 加密打包（`0600`）；`CausalPlaybookStoreV2` 严格阻断明文密钥落盘（`0o700`/`0o600`）。
- **SSRF 与污点防御**：`FastHttpDomEngine`、`WorkerSpaEngine`、`executeDistilledPlaybook` 与 `live-web-bench` 默认阻断内网/回环地址访问；隐藏文本中的提示词注入触发 `TaintBit` 升级并被剥离。
- **工程底线**：不做 JS 层指纹伪造，不对所有 target 启用 `Runtime.enable`，绝不绕过 CAPTCHA/反爬门禁（仅返回 `handoff`），且绝不关闭 Chrome 沙箱。

该模型用于防御“恶意页面诱导 Agent 越权”，但不能防御同一操作系统用户下的其他恶意进程。完整威胁模型与私密漏洞披露流程见 [SECURITY.md](SECURITY.md)。

---

## 功能矩阵与源码映射

| 核心能力                                                                                                                                     | 源码 / 入口位置                                                                                                                                                                                 |
| :------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Linux 宿主：每个状态目录独占一个 Chrome，通过 `--remote-debugging-pipe` 管理（无 TCP 调试端口）                                              | `src/linux/host.ts`, `cairn open/stop/status`                                                                                                                                                   |
| 三级自适应内核路由与 `PortableSessionBundle` 热升级（`FastHttpDomEngine` -> `WorkerSpaEngine` -> `ChromeCdpEngine`）                         | `src/engine/spi.ts`, `router.ts`, `fast-http-engine.ts`, `worker-spa-engine.ts`, `chrome-cdp-engine.ts`, `escalation.ts`                                                                        |
| 推测式 CoW `WorkerSpaPage.fork()`、`HostWriteBarrier`（`fork_inspect`/`fork_commit`/`fork_discard`）与 2D AABB 布局                          | `src/engine/worker-spa-engine.ts`, `write-barrier.ts`, `layout-2d.ts`                                                                                                                           |
| 零依赖 RFC 6455 `RemoteCdpEngine`、真机实测 `FirefoxBiDiEngine` 与进程外 `ExternalProcEngine`（`cairn-ext-v1`）                              | `src/engine/remote-cdp-engine.ts`, `firefox-bidi-engine.ts`, `external-proc-engine.ts`, `ws-lite.ts`, `docs/external-proc-protocol.md`                                                          |
| 自愈因果 API Playbook（`CausalApiTapRecorder`、`CausalPlaybookStoreV2`、`runDistilledOrHeal()`，零明文 `0o700`/`0o600`）                     | `src/engine/causal-api-tap.ts`, `causal-playbook-store.ts`                                                                                                                                      |
| 快照模式（`full`/`interactive`/`text`）、视口优先捕获、`maxTokens`、`budgetKb` 与持久化增量 diff 基线（`0o600`）                             | `page.snapshot({ mode, scope, maxTokens, budgetKb })`, `src/linux/diff-baseline-store.ts`, `src/linux/snapshot-diff.ts`（`frameId`）                                                            |
| 跨进程 iframe（OOPIF）递归快照、按 `frameId:backendNodeId` 隔离的失效 ref 自愈与纯文本表格/列表语义压缩                                      | `CAIRN_OOPIF_SNAPSHOT`, `CAIRN_SNAPSHOT_SEMANTIC`, `src/linux/snapshot-ax.ts`, `src/linux/stale-heal.ts`（`frameId:backendNodeId`）                                                             |
| 网络观察与网络优先提取：XHR/fetch 环形缓冲、URL 脱敏、响应 Body 读取                                                                         | `page.network()`, `page.responseBody()`, `page.waitForNetworkResponse()`                                                                                                                        |
| 17 工具 MCP stdio 服务器（12 增强核心 + 5 Agent-OS + `enginePreference` + `fork_*` + `api_*`）                                               | `cairn mcp`, `src/mcp/tools.ts`, `src/mcp/runtime.ts`, `docs/mcp.md`                                                                                                                            |
| Agent-OS 超级工具（`sense`、`extract`、`discoverApis`/`queryApi`、`smartFill`、`actWithIntent`、`playbook`、`parallel`、`diagnose`）         | `src/agent-os/`, `npm run bench:agent`, `npm run agent-os:e2e`                                                                                                                                  |
| 崩溃恢复：`kill -9` 后恢复空间、标签页并将旧 ref 标为失效                                                                                    | `src/linux/supervisor.ts`, `instance-supervisor.ts`                                                                                                                                             |
| 隔离模式（`shared`/`ephemeral`/`profile`）、`PriorityAgedSemaphore`、Linux PSS `60s/120%` 回收、`copyProfileTemplate()` 与 `workspaceLock()` | `CAIRN_PROFILE_ISOLATION`, `src/linux/locks.ts`（`PriorityAgedSemaphore`）, `src/linux/task-spaces.ts`（`readProcessPssBytes()`, `selectReclaimableBackgroundTabs()`）, `src/linux/profiles.ts` |
| 宿主机动作策略、确认分级、`{{cred:...}}` 凭据引用与加密认证状态包                                                                            | `CAIRN_BROWSER_SECURITY`, `src/security/action-policy.ts`, `page.exportStorageState()`, `page.importStorageState()`                                                                             |
| DOM 增量动作回执（`diff: true`）、有序 `page.batch()`、`page.prewarm()` 与 19 项 `cairn doctor`                                              | `CAIRN_ACTION_DIFF=1`, `src/linux/doctor.ts`（`19` 项检查，`cairn doctor [--json] [--strict]`）                                                                                                 |
| 只读毛玻璃遥测浮层、Set-of-Marks 截图、Command Deck、控制菜单（`M`）与 6 套工作室主题                                                        | `cairn theme`, `page.overlay()`, `screenshot({ marks: true })`, `assets/home.html`, `src/overlay-design.ts`                                                                                     |
| 总体架构：宿主（`Unix socket 0600`）、SDK 包（`package/cairn`）与轻量 MCP 适配器（`stdio`）                                                  | `src/linux/host.ts`（`cairn stop`、无客户端 30 分钟或构建变更时退出）；`help()` 输出 SDK 文档                                                                                                   |

---

## 参考、兼容性与项目渊源

<details>
<summary><strong>环境变量配置（<code>CAIRN_*</code> 与 <code>EGO_*</code>）及 <code>ego-browser</code> 兼容契约</strong></summary>

`CAIRN_*` 为主环境变量前缀。在 harness 读取配置前，每个 `CAIRN_X` 会映射到兼容的 `EGO_X`；两者同设时以显式 `CAIRN_X` 为准。仅设置 `EGO_*` 仍可工作，但会在 `stderr` 打印一次弃用警告。

```bash
CAIRN_CHROME_BIN=/usr/bin/google-chrome cairn doctor
CAIRN_BROWSER_SECURITY=balanced cairn <<'JS'
const task = await taskSpace('policy-demo')
JS
CAIRN_LINUX_HEADLESS=1 cairn status
```

常用变量：`CAIRN_LINUX_HEADLESS=1`（无头模式）、`CAIRN_PROFILE_DIR`（profile Chrome 数据目录根路径）、`CAIRN_BROWSER_SECURITY=strict|balanced|open`（默认 `balanced`）、`CAIRN_CREDENTIAL_REFS=0`（禁用 `{{cred:...}}`）、`CAIRN_MCP_DISABLE=1`、`CAIRN_MCP_READONLY=1`、`CAIRN_MCP_TOOLS`、`CAIRN_THEME`。

**保留的兼容契约：**

- v2 `TaskSpace` / `Page` API 与 v1 全局 helper 函数；
- `role "name" [ref=N]` 快照行格式与 ref 语义；
- `cairn skill`（别名 `ego-browser skill`）输出的 Agent Skill 指南；
- `globalThis.ego` 与全部 16 个 helper 方法；
- `ego-browser` 命令名（经 `cairn-ego-compat` / `cairn-compat` shim）与 `EGO_*` 环境变量（`CAIRN_*` 为权威前缀，`EGO_*` 仅作兼容映射并在新配置中弃用）。

桌面入口注册为 **Cairn** 并执行 `cairn open %u`。拆分后的 `.deb` 在 `cairn` 中提供 `/usr/bin/cairn`，在 `cairn-ego-compat`（依赖 `cairn (= <version>)`）中提供 `/usr/bin/ego-browser` shim；构建时设置 `CAIRN_DEB_COMPAT_ALIAS=1` 可退回单包软链模式。

**与上游 macOS/Windows 桌面应用的差异：**

- 无原生 Spaces UI、系统权限弹窗集成与 `ego://` 协议页；交接与接管通过 CLI 调用完成。
- Profile 为合成隔离目录（`Default` 与按 profile 独立目录），不会导入个人桌面 Chrome 登录态。
- `loc=` 定位器为尽力而为的便利能力，契约仍以 `ref` 为准，不保证字节级 `loc=` 兼容。
- 传统快照路径仍不包含同进程 iframe 内容（裁剪快照在 `EGO_SAME_PROCESS_IFRAME!=0` 时递归）；OOPIF 子树支持递归快照。
- 新能力仅通过新增方法或可选参数引入，已有调用保持语义不变。

</details>

<details>
<summary><strong><code>v1.3.0</code> 稳定性契约与已知限制</strong></summary>

**语义化兼容稳定表面**（变更仅发生在破坏性大版本）：

- 16 个核心 helper 方法；
- `role "name" [ref=N]` 快照格式与 ref 语义；
- `cairn` CLI 及其子命令。

**实验性表面**（可能在 `1.x` 次版本演进，附带变更说明）：

- profile 隔离模式（`CAIRN_PROFILE_ISOLATION` / `EGO_PROFILE_ISOLATION`）；
- MCP 工具名称与 JSON Schema；
- 语义与增量 diff 快照选项；
- 安全策略默认值与确认分级。

**已知限制：**

- 传统快照路径不包含同进程 iframe，仅默认递归 OOPIF 内容。
- 失效 ref 自愈基于 role、name 与 landmark/id 指纹匹配，仅在唯一匹配时生效；存在歧义时返回候选列表。
- 持久化 diff 基线（`diff-baselines.json`，原子 `0o600`、LRU `64`、`24h` TTL）与按 `frameId` 隔离的 iframe/OOPIF diff 及失效 ref 自愈身份已在 `v1.3.0` 交付（可通过 `CAIRN_PERSIST_DIFF_BASELINES=0` 关闭持久化；超过 `24h` TTL 或被 LRU 淘汰的槽位会回退为全量快照）。
- 跨帧及 `fullPage` 标注截图的坐标偏移为近似值。
- `clipboardReadWrite`、`idleDetection` 与传感器权限在受测 Chrome 构建上无合法 CDP 权限名，已按未强制执行记录在案。
- `PDF` 与 `fill_form` 目前仅作为 MCP 工具提供，尚未成为完整 `Page` API。
- 官方 Chrome 158 忽略 `--load-extension`，MV3 浏览器外壳主题需配合 Chrome for Testing `152`（或支持 `--load-extension` 的构建）使用。

</details>

<details>
<summary><strong>演进路线图（<code>v0.1.0 -> v1.4.0</code>）</strong></summary>

完整架构设计、验收红线与止损机制见 [docs/roadmap-linux-agent-browser.md](docs/roadmap-linux-agent-browser.md)。

| 阶段与版本                         | 状态                                             | 核心能力与里程碑                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| :--------------------------------- | :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Phase 1-3（`v0.1.0 - v0.3.0`）** | 已验证                                           | Linux Chrome/CDP 持久化宿主（`--remote-debugging-pipe`）、快照裁剪（`full`/`interactive`/`text`、`maxTokens`/`budgetKb`）、diff 快照与稳定 ref、OOPIF 与语义表格压缩、动作回执（`diff:true`）、`page.batch()`、`waitForNetworkResponse()`、`prewarm()`、`workspaceLock()`、网络观察、`kill -9` 崩溃恢复（约 611-780 ms）、AES-GCM 认证状态加密包与 12 工具 MCP 服务。                                                                                                                                                                                                                                                                                                                                                                           |
| **Phase 4（`v0.4.0`）**            | 已验证                                           | Agent-OS 认知超级工具（`sense`、`discoverApis`/`queryApi`、`extract`、`smartFill`、`actIntent`、`playbook`、`parallel`、`diagnose`）、17 工具 MCP、同空间读写锁并发与优先级老化，以及 `36.85x` 综合效率指数（`npm run bench:agent`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Phase 5（`v0.5.0 - v0.5.1`）**   | 已验证                                           | Luminous Obsidian Waystone 品牌标识与透明圆角 PNG 图标、6 套 WCAG `>= 4.5:1` MV3 Chrome 主题 + `system`、Cinema Command Deck `home.html`（`Cmd/Ctrl+K`、`#themes`、`#agent-os`）、右上角 Cairn 控制菜单（`M`）、修复共享上下文下 Chrome 152 原生三点菜单崩溃，以及 X11 `_NET_WM_ICON` 与 hicolor `postinst`/`postrm` 图标缓存刷新。                                                                                                                                                                                                                                                                                                                                                                                                             |
| **Phase 6（`v0.6.0 -> v1.0.0`）**  | Phase 6A-6C 已验证                               | **Phase 6A（`0.6.0-dev` SPI）**：`CairnEngine` SPI + `ChromeCdpEngine` + Tier-0 `FastHttpDomEngine` + `PortableSessionBundle` 热升。**Phase 6B（`0.7.0-dev` Worker-SPA 与 2D 布局）**：进程隔离 `WorkerSpaEngine`（`56.2 MB` 基础 RSS）、确定性 `Quiescence`（`15/15`）、纯 TS 2D AABB 遮挡与隐藏污点引擎、`ExternalProcEngine` 及两跳热升。**Phase 6C（`v0.8.0-v1.0.0` CoW Fork、Write-Barrier、Causal API 与 BiDi/RemoteCDP）**：`WorkerSpaPage.fork()` + `HostWriteBarrier`（0 源站误发）、`CausalApiTap` 无浏览器蒸馏重放、RFC 6455 `RemoteCdpEngine` 与 `FirefoxBiDiEngine`、`100/100` 多原型语料（`20/20` 红队污点阻断）及 `300/300` 并发隔离上下文（可选 Rust N-API `taffy`/`landlock` 与可选 CEF 独立桌面外壳保留为后续原生演进方向）。 |
| **Milestone 2（`v1.1.0`）**        | 已验证（`1,265/1,265` 单测）                     | **自愈因果 Playbook（`CausalPlaybookStoreV2` + `runDistilledOrHeal()`）**：`0o700`/`0o600` 零明文落盘与 Schema 漂移校验，遇 `401/403/410`/`schema_drift` 自动重录覆写自愈，命中提速 `>= 20x`；**MCP 17 工具零破坏扩展**：暴露 `enginePreference`、`tabs` CoW `fork`/`fork_inspect`/`fork_commit`/`fork_discard` 与 `playbook` `api_*`；**Firefox 136.0 BiDi 真机实测 + ExternalProc 协议套件**：双向 `HttpOnly` Cookie 迁移与零僵尸退出（`npm run firefox-bidi:e2e`）、`cairn-ext-v1` 双传输自检与协议文档（[docs/external-proc-protocol.md](docs/external-proc-protocol.md)、`npm run external-proc:check`）；**预检去误报与 32 站 6 原型 `live-web-bench` v2**：新增 `--url-file`、`--category`、`--compare-engines` 与 `byCategory` 报表。   |
| **Milestone 3（`v1.2.0`）**        | 已验证（`plugins/cairn` `40/40` + 公网 `27/32`） | **插件 CI 与脚本对齐**：同步 `plugins/cairn/skills/ego-browser/scripts/{build-deb.sh,install-linux.sh}`（`40/40` 插件单测全绿）；**优先级 + RR 公平 + 老化信号量**：`PriorityAgedSemaphore`（`interactive`/`normal`/`bulk`、跨 `spaceKey` 轮询与 `agingWindowMs` 防饥饿）；**Linux PSS 内存配额、60s/120% 后台标签自动回收与模板复制**：`/proc/<pid>/smaps_rollup` PSS 采集（`readProcessPssBytes()` / `readProcessTreePssBytes()`）、`selectReclaimableBackgroundTabs()` 与 `copyProfileTemplate()`；**MCP 与 32 站公网基线**：`task_space` `quota`/`isolation`/`cookieBundle`/`authState` 参数归一化与 `auth_state` E2E；公网 `live-web-bench` `27/32` 通过（`0` 超时、`p50 595.68 ms`、节省 `4,815 MB`）；全栈 `1.2.0` 锁步发布。            |
| **Milestone 3+（`v1.3.0`）**       | 已验证（`32.58x` 100 轮 + 公网 `25/32`）         | **HTTP-200 机器人/PoW 与空 DOM 升级强化**：通用 HTTP-200 机器人/Anubis-PoW 拦截检测（`codeberg-explore`、`kernel-git`）与 `WorkerSpaEngine` 静默期后空 DOM 自动升 Tier-2（`crates-serde` `escalated_ok`，`0` `empty_dom`）；**持久化 Diff 与 `frameId` 隔离**：原子 `diff-baselines.json`（`0o600`、LRU `64`、`24h` TTL）与跨 iframe/OOPIF `frameId:backendNodeId` 隔离；**100 轮自愈曲线与发布 CI**：`npm run bench:playbook-heal`（`32.58x` 均摊、`88.54x` 热回放 `1.34 ms` `p50`、节省 `87.96%` tokens、`R51` `401` 自愈 `125.2 ms`、`schema_drift` `132.3 ms`）、自动化 `.deb` + `SHA256SUMS` CI、`19` 项 `cairn doctor` 与全栈 `1.3.0` 锁步发布。                                                                                          |
| **Milestone 4（`v1.4.0`）**        | 已验证（`5/5` 4B 闭环 + `16/16` WebArena）        | **预测路由缓存与升降级治理（`router.ts`、`fast-http-engine.ts`）**：同源动态路由直达最优内核且支持跨路由平滑降级。**4B 闭环交互增强与 Shadow DOM 延迟削峰（`snapshot-ax.ts`、`settle.ts`、`page-waits.ts`、`page-actions.ts`、`page-model.ts`）**：固定 `Qwen3.5-4B` 闭环通过率从 **`3/5 -> 5/5 (100%)`**（`7,296` tok，`1,490.62 ms` `browserMs`，超越 `@playwright/mcp` `4/5` / `8,388.52 ms`），`/shadow-dom-form` 端到端耗时 **`1,506.9 -> 627.345 ms`**（提速 `2.40x`），同时保持 **`16/16 (100%)`** WebArena（热回放 `p50=14.036 ms`，提速 `6.94x`）与 **`100%`（`6/6`）** 隐蔽注入拦截。 |

</details>

<details>
<summary><strong>项目渊源、上游项目说明与 NOTICE 归属声明</strong></summary>

Cairn 最初作为 **ego-lite**（MIT，© CitroLabs）的独立 Linux 移植版起步，基于其开源 harness 与 [上游 PR #291](https://github.com/citrolabs/ego-lite/pull/291) 中的 Linux 宿主构建（曾以 `ego-lite-linux` 发布）。本项目是独立开源项目，与 CitroLabs 无关联、未获背书、亦未受赞助；“ego”、“ego lite”与“CitroLabs”均为其权利方商标，此处仅作署名归属用途（详见 [NOTICE](NOTICE)）。`globalThis.ego`、16 个 helper 方法、`role "name" [ref=N]` 快照格式与 `ego-browser` 命令别名均作为稳定契约刻意保留。

### 上游项目说明

以下说明描述本宿主所衍生的上游 macOS/Windows 浏览器，仅保留作背景参考；其特性、下载包、基准数据与外链可能与 Cairn 不同，不构成本仓库的性能或功能承诺。

上游产品是一款支持用户与 AI Agent 并行协作的浏览器：Agent 在各自隔离的 Space 中执行网页任务，用户则继续在自己的窗口中浏览。与仅作为桥接层的传统方案不同，上游设计让 Agent 与用户共存于同一浏览器中，并通过 helper API 访问用户的真实登录态与标签页。

#### 上游特性摘要

| 特性                                | 说明                                                                        |
| :---------------------------------- | :-------------------------------------------------------------------------- |
| **基于代码而非 CLI 循环：更少往返** | 能力被封装为 JavaScript 函数由 Agent 直接调用，多步任务可在单个脚本内完成。 |
| **每个 Agent 拥有专属 Space**       | 每个 Agent 在独立隔离的 Space 中运行，用户可随时接管或停止。                |
| **并行工作区**                      | 多个 Agent 可同时工作而不互相冲突或抢占用户标签页。                         |
| **页面快照**                        | 浏览器引擎生成包含深层嵌套 iframe 的结构化文本视图。                        |
| **任意 Agent 均可驱动**             | 快照、填写、点击、等待、导航与抓取均作为页内 JS 工具暴露。                  |
| **经验积累** _（上游规划中）_       | 官方 Skill 将成功操作序列蒸馏为可复用工具与工作流。                         |

#### 上游基准说明

上游报告其 macOS/Windows 应用在 Real-World Bench（31 项真实网站复杂任务，同一 Agent 与模型按任务评分标准评测）中在速度、成功率与成本上领先。以上为上游桌面应用的自测结果，Cairn 尚未复现，不应视为本仓库的宣称指标；本仓库实测数据见[基准测试与实测指标](#基准测试与实测指标)。

#### 上游文档、社区与许可

- 文档：[lite.ego.app/document/](https://lite.ego.app/document/)
- Discord：[discord.gg/5eGZVvHbTq](https://discord.gg/5eGZVvHbTq)
- GitHub：[citrolabs](https://github.com/citrolabs)
- X/Twitter：[@ego_agent](https://x.com/ego_agent)
- 许可证：上游仓库代码以 [MIT License](LICENSE) 发布；上游浏览器本体为独立免费下载程序。

</details>

---

## 贡献、支持、安全与 MIT 许可证

- **开发环境与测试矩阵**：[CONTRIBUTING.md](CONTRIBUTING.md)
- **问题咨询与缺陷反馈**：[SUPPORT.md](SUPPORT.md)
- **安全漏洞报告**：[SECURITY.md](SECURITY.md) — 请私密报告，切勿在公开 Issue 中披露
- **社区行为准则**：[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **版本变更记录**：[CHANGELOG.md](CHANGELOG.md)
- **许可证与第三方声明**：[MIT](LICENSE)（保留 CitroLabs 与 tomato 版权行；Derived from `ego-lite`）· [NOTICE](NOTICE)
