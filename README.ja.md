<div align="center">

<img src="docs/assets/cairn-hero-architecture.svg" alt="Cairn v1.3.0 Architecture" width="100%" />

# Cairn

**`ego-browser` ハーネス互換の Linux ネイティブ多層エージェントブラウザ ＆ Chrome/CDP ホスト。**

Cairn は、Chrome 不要の HTTP/DOM カーネル（`FastHttpDomEngine`）とプロセス分離型 Worker-SPA カーネル（`WorkerSpaEngine`）を、永続 Chrome/CDP、`RemoteCdp`、`FirefoxBiDi`、外部プロセス `ExternalProc` 実行環境と統合します。`TaskSpace` による分離、増分 `diff` スナップショット、`HostWriteBarrier` 付き CoW `fork()` 投機実行、自己修復型因果 API プレイブック（`CausalPlaybookStoreV2`）、および 17 ツールの MCP サーバーを備えています。

[![Version v1.3.0](https://img.shields.io/badge/version-v1.3.0-64D2FF?style=flat-square&labelColor=0B0F19)](CHANGELOG.md)
[![Live Bench 25/32 PASS](https://img.shields.io/badge/live_bench-25%2F32_PASS-34D399?style=flat-square&labelColor=0B0F19)](package/cairn/scripts/bench/README.md)
[![MCP 17 Tools](https://img.shields.io/badge/MCP-17_Tools-38BDF8?style=flat-square&labelColor=0B0F19)](docs/mcp.md)
[![Linux x86_64 | Node >=22](https://img.shields.io/badge/platform-Linux_x86__64_%7C_Node_%3E%3D22-A78BFA?style=flat-square&labelColor=0B0F19)](docs/release.md)
[![MIT License](https://img.shields.io/badge/license-MIT-F5B041?style=flat-square&labelColor=0B0F19)](LICENSE)

<p>
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <b>日本語</b> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.pt.md">Português</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.ru.md">Русский</a>
</p>

[なぜ Cairn か](#なぜネイティブ-cdpdom--agent-os-がスクリーンショット型-computer-use-に勝るのか) · [4 層ハイブリッド構造](#4-層ハイブリッドアーキテクチャと-v130-の堅牢化) · [ベンチマーク](#検証済みベンチマーク-v130) · [導入と使い方](#linux-へのインストールと使い方) · [セキュリティ](#セキュリティゼロテレメトリと互換性)

</div>

---

## なぜネイティブ CDP/DOM + Agent-OS がスクリーンショット型 "Computer Use" に勝るのか

<div align="center">

<img src="docs/assets/cairn-vs-computer-use.svg" alt="Cairn vs Computer Use & Playwright" width="100%" />

</div>

スクリーンショットに基づく「Computer Use」方式は、1 ターンごとに画面描画・画像転送・ピクセル座標推定で **`2,000–8,000 ms`** を消費します。Cairn は構造化された **Accessibility / DOM / Network** 上で直接動作し、反復手順を再現可能な HTTP プレイブックへ蒸留します。

- **桁違いの実行速度**: Tier-0 読み取り **`1.17–3.62 ms`**（`276–852 pages/s`）、SPA 静止待機（`Quiescence`）**`82.07 ms`**（`p50`）、プレイブック再生 **`1.34 ms`**（`p50`、ウォーム時 **`88.54x`** 高速、100 回償却で **`32.58x`** 高速）。
- **圧倒的なトークン・ターン削減**: 100 回の連続実行でトークン消費を **`87.96%`** 削減（`59,196` トークン節約、`673 -> 68.96` tokens/run）。6 シナリオの Agent-OS ベンチマーク（`bench:agent`）では、ターン数を **`3.67x`**（`33 -> 9`）、`tokens_v1` を **`10.04x`**（`110,045 -> 10,965`）削減し、総合効率指数 **`36.85x`** を達成しました。
- **CoW `fork()` 投機実行 + `HostWriteBarrier`**: 分離された VM ブランチを **`1.26 ms` `p50`**（`3.098 ms` `p95`）でフォークし、`HostWriteBarrier` が非冪等な通信（`POST`/`PUT`/`PATCH`/`DELETE`）を捕捉します。破棄時（`fork_discard`）はオリジンへの誤送信 **`0` 件** を保証し、確定時（`fork_commit`）は `HttpOnly` Cookie を保持して再生します。
- **自己修復型因果プレイブック（`CausalPlaybookStoreV2`）**: 実行時の `401`/`403`/`410` や `schema_drift` を自動検知して再記録・修復します（51 回目の `401` を `125.2 ms` で自動修復、`schema_drift` 3 件違反を `132.3 ms` で修復）。`0o700`/`0o600` の平文ゼロ永続化を強制します。

---

## 4 層ハイブリッドアーキテクチャと `v1.3.0` の堅牢化

`HybridEngineRouter` は各ナビゲーションに最適な軽量カーネルを選び、必要に応じて `PortableSessionBundle`（`HttpOnly` Cookie、`localStorage`/`sessionStorage`、DOM 下書き、`TaintBit` マニフェスト）で状態を保ったまま上位エンジンへ昇格します。

| 層 / エンジン | ID | 実行機構と `v1.3.0` 強化点 | 選択条件 |
| :--- | :--- | :--- | :--- |
| **Tier-0** (`FastHttpDomEngine`) | `fast-http` | Chrome 不要の HTTP/DOM パーサ（`1.17–3.62 ms`）。汎用 **HTTP-200 Bot / Cookie / Anubis-PoW インタースティシャル検出**（`interstitial:bot_check`、`interstitial:js_pow_or_cookie_gate`）を搭載し、`codeberg-explore` や `kernel-git` を回避せず `waf_or_challenge` として正確に分類。 | 静的サイト、SSR、JSON-LD、ドキュメントページ。 |
| **Tier-1** (`WorkerSpaEngine`) | `worker-spa` | `child_process.fork` + `node:vm` + `Layout2D` AABB（`p50=4.00 ms`）+ `Quiescence`（`p50=82.07 ms`）+ CoW `fork()` ＆ `HostWriteBarrier`。**静止後空 DOM 検出**により自動で Tier-2 へ昇格（`empty_dom` 誤判定 **`0`**）。 | ハイドレーションが必要な SPA、フォーム、仮想リスト、投機的探索。 |
| **Tier-2 ネイティブ** (`ChromeCdpEngine` / `RemoteCdpEngine` / `FirefoxBiDiEngine`) | `chrome-cdp`, `remote-cdp`, `firefox-bidi` | `--remote-debugging-pipe` による永続 Linux Chrome（TCP ポート不要）、依存ゼロの RFC 6455 WebSocket クライアント（`remote-cdp`）、および `storageKey`（`userContext` + `sourceOrigin`）分離を備えた `FirefoxBiDiEngine`（Firefox `136+`）。 | WebGL、リッチエディタ、OOPIF、認証フロー、空 DOM 昇格時（例: `crates-serde`）。 |
| **Tier-2 IPC** (`ExternalProcEngine`) | `external-proc` | `stdio` または Unix ドメインソケット上の外部プロセス `cairn-ext-v1` NDJSON プロトコル（サニタイズ済み環境と watchdog 付き）。 | 外部エンジンの分離とライセンス境界の維持。 |

### `v1.3.0` の主な新機能

- **永続 Diff ベースライン（`DiffBaselineStore`）**: 増分スナップショットの基準データを `diff-baselines.json`（アトミック `0o600`、LRU `64` エントリ、TTL `24h`、上限 `2 MiB`）に永続化し、ホスト再起動後も差分計算を維持します。
- **`frameId` スコープによる iframe / OOPIF 分離**: diff キーと失効 ref 自己修復フィンガープリントを `frameId:backendNodeId` 単位で管理し、同一プロセス iframe と OOPIF 間の ID 衝突を解消しました。
- **`.deb` リリース CI 自動化と 19 項目 `cairn doctor`**: `tomato991/cairn-browser` の GitHub Releases で `cairn` / `cairn-ego-compat` `.deb` と `SHA256SUMS` を自動生成し、`cairn doctor` を **19 項目** へ拡張しました。

---

## 検証済みベンチマーク（`v1.3.0`）

<div align="center">

<img src="docs/assets/cairn-benchmarks-infographic.svg" alt="Cairn v1.3.0 Verified Benchmarks" width="100%" />

</div>

| スイート / 指標 | 実測結果（`v1.3.0`） | 測定条件・内訳 |
| :--- | :--- | :--- |
| **100 回自己修復プレイブック曲線** | **償却 `32.58x` 高速化**（`429.1 ms` vs `13,980.0 ms`）、**ウォーム `88.54x`**（`1.34 ms` `p50`、`98/100` ヒット）、**トークン `87.96%` 削減** | `R1` コールド `149.1 ms` -> `R2-50` `1.49 ms` `p50` -> `R51` `401` 自動修復 `125.2 ms` -> `R52-100` `1.26 ms` `p50`；`schema_drift` 修復 `132.3 ms`。 |
| **Live Public-Web Bench（実サイト 32 件）** | **オンライン `25/32` PASS**（`78.1%`、`liveNetworkVerified: true`）、**`empty_dom` `0` 件**、タイムアウト `0` | Tier-0 `fast-http` `24` 件、Tier-2 `remote-cdp` `1` 件（`crates-serde`）、バイパスなしの `waf_or_challenge` `7` 件；平均 `811.67 ms`（`p50=656.22 ms`）、推定メモリ節約 `4,320 MB`。 |
| **Agent-OS 6 シナリオ（`bench:agent`）** | **ターン数 `3.67x` 削減**（`33 -> 9`）、**`tokens_v1` `10.04x` 削減**（`110,045 -> 10,965`）、**総合効率 `36.85x`** | 抽出・フォーム精度 `100.0%`、敵対的プロンプト注入等 `3/3` ゲート検知。 |
| **スナップショット トークン削減** | `interactive` モードで `list` **`-84.3%`**、`table` **`-95.4%`**、`long` **`-98.3%`** | 操作対象要素を保ったまま冗長な本文を圧縮。 |
| **CoW `fork()` ＆ 並列コンテキスト密度** | `fork()` **`p50=1.26 ms / p95=3.098 ms`**；**`300` 分離コンテキスト**を **`73.15 KB/ctx`** で実行 | ベース `56.2 MB` に対し `+21.43 MB` RSS；コーパス `100/100`、Red-Team 汚染ブロック `20/20`。 |

再現手順と詳細は [package/cairn/scripts/bench/README.md](package/cairn/scripts/bench/README.md) を参照してください。

---

## Linux へのインストールと使い方

### システム要件

- **OS**: Linux `x86_64`（Chrome サンドボックスは常に有効のまま動作します）。
- **Node.js**: **`>= 22`**（ソースからのビルド・テスト時に必要；`.deb` には Node 22 ランタイムを同梱）。
- **ブラウザ**: Chrome または Chromium メジャーバージョン **`140–170`**（`CAIRN_CHROME_BIN` 指定可）。Firefox `136+` があれば `FirefoxBiDiEngine` を利用可能。

### 1. `.deb` リリース（`tomato991/cairn-browser`）またはソースから導入

`tomato991/cairn-browser` の Releases から `cairn_1.3.0_amd64.deb`（任意で `cairn-ego-compat_1.3.0_amd64.deb`）を取得し、`SHA256SUMS` で検証後にインストールします：

```bash
sudo dpkg -i cairn_1.3.0_amd64.deb
sudo dpkg -i cairn-ego-compat_1.3.0_amd64.deb   # ego-browser 互換エイリアス（任意）
cairn doctor
```

リポジトリのチェックアウトから導入・ビルドする場合：

```bash
sh skills/ego-browser/scripts/install-linux.sh
CAIRN_DEB_VERSION=1.3.0 sh skills/ego-browser/scripts/build-deb.sh
cairn doctor
```

`cairn doctor` は **19 項目**（Node、Chrome バージョン、ヘッドレスプローブ、Display、プロキシ、状態ディレクトリ権限、プロファイル分離、MCP、`DiffBaselineStore`、インタースティシャル検出）を診断します。

### 2. スクリプト実行（`cairn nodejs`）と MCP 接続（`cairn mcp`）

```bash
cairn nodejs <<'EOF'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot({ mode: 'interactive' }))
await page.click('a')
EOF
```

管理された Chrome ウィンドウを開く（`cairn open https://example.com`）か、Claude Code / Cursor / Codex から `stdio` 経由で **17 ツール**（**うち 8 個は読み取り専用**；`CAIRN_MCP_READONLY=1`、`CAIRN_MCP_TOOLS=snapshot,network`、`CAIRN_MCP_DISABLE=1` で制御可）の MCP サーバーに接続します：

```json
{ "mcpServers": { "cairn": { "command": "cairn", "args": ["mcp"] } } }
```

MCP スキーマ一覧は [docs/mcp.md](docs/mcp.md)、6 種類のスタジオテーマ（`cairn theme <id>`）は [README.md](README.md) をご覧ください。

---

## セキュリティ、ゼロテレメトリと互換性

- **テレメトリ完全非収集 ＆ 合成プロファイル分離**: Cairn は**利用状況データやテレメトリを一切収集しません**。また、初回起動時に**個人の Chrome ログイン情報や Cookie を取り込むこともありません**。すべてのプロファイルは専用の合成ディレクトリ（`0o700`/`0o600`）で分離されます。
- **ホスト側強制ポリシー（プロンプト外制御）**: ダウンロード・アップロード・ダイアログ・権限はデフォルト拒否。`{{cred:...}}` 資格情報はホスト側でのみ注入し、ストレージバンドルは AES-GCM 暗号化（`0600`）、監査ログも `0600` JSONL で記録します。SSRF 遮断および隠しテキストによるプロンプト注入を検知する `TaintBit` を備えています。
- **厳格な境界**: JS によるフィンガープリント偽装、CAPTCHA / アンチボット回避（`handoff` のみ）、Chrome サンドボックス無効化は一切行いません。
- **互換性と由来**: 環境変数は `CAIRN_*` を正規プレフィックスとしつつ `EGO_*` 互換マッピングを保持し、`globalThis.ego`、16 ヘルパー、`role "name" [ref=N]` スナップショット形式を維持しています。Cairn は `ego-lite`（MIT, © CitroLabs）から派生した独立の Linux プロジェクトであり、CitroLabs との提携・支援関係はありません。

[Changelog](CHANGELOG.md) · [MCP ドキュメント](docs/mcp.md) · [リリースガイド](docs/release.md) · [ベンチマーク](package/cairn/scripts/bench/README.md) · [セキュリティ](SECURITY.md) · [コントリビュート](CONTRIBUTING.md) · [サポート](SUPPORT.md) · [NOTICE](NOTICE) · [MIT ライセンス](LICENSE)
