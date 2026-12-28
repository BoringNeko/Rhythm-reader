<p>
  <img src="assets/logo.png" width="80" height="80" alt="Rhythm Reader" />
</p>

# Rhythm Reader

音游画面采集与实时成绩识别工具，独立输出至桌面端与本机 API，已经完成 Phigros 的识别，可用于直播等

## 项目介绍

Rhythm Reader 用于在游玩桌面音游或手机/平板投屏时，从游戏画面实时提取曲目、难度、分数、连击、各项判定（P/G/B/M）、AP/FC 状态、进度与结算准确率，既可作为独立桌面工具查看，也可通过本机 HTTP / WebSocket 供直播伴侣或直播叠层直接接入。

- **服务与界面解耦**：识别服务独立于桌面窗口和直播伴侣运行，多个客户端共用一条采集与判定链路；重启界面或伴侣不中断当前局次。
- **低开销主链路**：由预编译 C# 进程完成 Windows Graphics Capture（WGC）抓帧、像素检测与 WinRT OCR，主链路只传结构化识别结果，不逐帧做图片编解码或 Base64 传输。
- **桌面端（Material Design 3）**：提供「识别、游戏、曲库、设置」四页，支持实时画面预览、识别区域（ROI）叠加、性能监控、浅色/深色/跟随系统主题与离线字体图标。
- **插件化扩展**：游戏能力、判定项与状态由插件 `manifest.json` 声明，界面按声明渲染。当前正式版仅内置 Phigros 插件；3/5/6 项判定模拟插件仅用于开发测试。

## 架构与核心行为

```text
游戏 / 投屏窗口 ─→ WGC (WindowWorker.exe) ─┐
OBS 备用来源 ────→ OBS WebSocket ──────────┼─→ 游戏插件 ─→ 识别服务 (127.0.0.1:3722)
录像 / JSONL ────→ 回放脚本 ───────────────┘                 ├─→ Tauri 2 桌面端
                                                             └─→ 本机 HTTP / WS 客户端（直播伴侣、叠层等）
```

- **采集与容错**：主来源为 WGC 窗口直采；支持配置 OBS 备用来源，断线按退避策略重连并在主来源恢复有效帧后自动切回。
- **Phigros 识别**：覆盖开局、暂停、零分重开、结算多帧锁定、分数反推 P/G、Bad/Miss 特效去重与判定线颜色识别。
- **会话与托盘**：每用户会话共享单一识别服务；桌面端单实例运行，关闭主窗口默认隐藏至系统托盘并暂停预览渲染，识别与推送持续运行。
- **数据与安全**：便携模式写入程序目录 `data/`，标准模式（`--standard`）写入 `%LOCALAPPDATA%\Rhythm Reader\`；OBS 密码由 Windows DPAPI 加密存储；日志保留 7 天、上限 50 MB；默认关闭调试截图、原始画面保存与遥测。

## 曲库数据来源

曲库索引与曲绘按以下来源分级获取，全部在本地缓存（数据目录下的 `phigros-catalog.json` 与 `covers/`），同步失败时沿用上次可用数据：

| 类别 | 来源 | 说明 |
| --- | --- | --- |
| 离线内置种子 | [plugins/phigros/songs.json](plugins/phigros/songs.json) | 仅含 3 首示例曲目元数据，用于离线基线与测试，不含曲绘 |
| 在线曲库主源 | [Catrong/phi-plugin](https://github.com/Catrong/phi-plugin)（`main`） | 拉取 `info.csv`、`infolist.json`、`notesInfo.json`、`spinfo.json`、`nicklist.yaml`，提供曲名、曲师、定数、BPM、时长、各难度物量、SP 谱面与别名 |
| 在线曲库补充源 | [7aGiven/Phigros_Resource](https://github.com/7aGiven/Phigros_Resource)（`info`） | 拉取 `info.tsv`、`difficulty.tsv`，补充缺失曲目与难度定数 |
| 单曲字段回退 | Phigros Fandom Wiki、B站 Phigros Wiki | 仅在已同步曲库缺少 BPM / 时长 / 物量时，通过 MediaWiki API 按需解析词条 |
| 曲绘按需缓存 | [Catrong/phi-plugin-ill](https://github.com/Catrong/phi-plugin-ill) → [7aGiven/Phigros_Resource](https://github.com/7aGiven/Phigros_Resource) → 上述 Wiki | 识别到曲目时按顺序下载并缓存到本地，源码与便携包均不打包曲绘 |

- 在线拉取通过 jsDelivr、ghfast 与 GitHub Raw 多镜像依次回退；也支持通过设置页或 `POST /api/v1/import-legacy` 导入旧版曲库文件。
- **版权声明**：本项目为非官方社区工具，与 Pigeon Games 无关；Phigros 相关曲名、谱面数据与曲绘版权归各自原作者及官方所有，不受本项目 GPL-3.0 协议覆盖。

## 运行环境

| 场景 | 依赖 |
| --- | --- |
| 便携包运行 | Windows 11 x64、WebView2 Runtime、.NET Framework 4.8、WinRT OCR 英语语言包（中/日语包可选，提升曲名识别）；无需安装 Node.js；仅使用 OBS 来源时需启用 OBS WebSocket |
| 源码开发与构建 | 上述运行环境 + Node.js 24（x64）；构建 `WindowWorker.exe` 需系统 `.NET Framework 4.x csc.exe`；构建原生桌面壳 `Rhythm Reader.exe` 需 Rust 与 MSVC 工具链 |

## 快速开始

### 便携包

解压 `Rhythm-Reader-<version>-win-x64.zip` 至可写目录，运行 `Rhythm Reader.exe`：在顶栏选择目标窗口并点击「开始识别」，即可查看预览、曲目、判定与性能指标。

| 入口 | 用途 | 参数 |
| --- | --- | --- |
| `Rhythm Reader.exe` | 原生桌面端，自动拉起或复用服务 | `--tray`、`--service-only`、`--port`、`--data-dir`、`--standard` |
| `Rhythm Reader.cmd` | 用内置 Node.js 启动服务并打开界面 | `--port`、`--data-dir`、`--standard` |
| `start-service.cmd` | 仅启动本机识别服务 | `--port`、`--data-dir`、`--standard` |
| `stop-all.cmd` | 停止当前便携包启动并拥有的识别服务 | `--data-dir` |

### 源码运行

```powershell
# 1. 预编译 C# 识别进程（可选；开发模式下未编译时会在首次窗口直采时自动编译）
npm run build:worker

# 2. 启动本机识别服务 (http://127.0.0.1:3722)
npm start

# 3. 安装并启动桌面前端 (http://127.0.0.1:5173)
npm --prefix desktop install
npm run desktop:dev
```

- 原生 Tauri 窗口调试：`npm --prefix desktop run tauri dev`
- 传递脚本参数需加 `--`：如 `npm start -- --host 127.0.0.1 --port 3722 --data-dir <目录> --standard`。

## 本机 API

### 识别服务 API v1（`http://127.0.0.1:3722`）

仅接受本机与 Tauri 来源请求。

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/status`、`GET /api/v1/metrics` | 服务状态、当前来源、帧率、延迟 P95、跳帧与重连统计 |
| `GET /api/v1/state` | 最新局次快照（含 `runId`、`seq`、曲目、分数、连击与判定来源） |
| `GET /api/v1/games`、`GET /api/v1/sources?type=wgc\|obs` | 插件能力声明、可用窗口或 OBS 来源列表 |
| `POST /api/v1/start`、`POST /api/v1/stop`、`POST /api/v1/reconnect` | 启停采集与手动重连（同来源调帧复用当前局次） |
| `GET /api/v1/catalog`、`POST /api/v1/catalog/sync` | 按 `q`、`difficulty`、`summary=1` 查询曲库或在线同步；`GET /api/v1/catalog/cover/:id` 获取缓存曲绘 |
| `GET /api/v1/config`、`PATCH /api/v1/config` | 读写配置（OBS 密码仅写入，查询返回 `obsPasswordConfigured`） |
| `POST /api/v1/preview`、`GET /api/v1/preview/frame`、`WS /api/v1/preview` | 按需开关预览（15 / 30 FPS）与二进制 JPEG 帧流 |
| `WS /api/v1/events` | 建连先推送 `snapshot`，后续按 `runId` 与递增 `seq` 推送 `state` 更新 |
| `GET /api/v1/environment`、`GET /api/v1/logs`、`POST /api/v1/import-legacy` | 环境自检、日志查询、旧版配置与曲库导入 |

调用示例（PowerShell）：

```powershell
# 查看窗口列表
Invoke-RestMethod http://127.0.0.1:3722/api/v1/sources?type=wgc

# 启动 Phigros 窗口直采
Invoke-RestMethod -Method Post http://127.0.0.1:3722/api/v1/start `
  -ContentType application/json `
  -Body '{"game":"phigros","source":{"type":"wgc","title":"Phigros"},"targetFps":60}'

# 读取快照并停止
Invoke-RestMethod http://127.0.0.1:3722/api/v1/state
Invoke-RestMethod -Method Post http://127.0.0.1:3722/api/v1/stop `
  -ContentType application/json -Body '{}'
```

## 测试、回放与打包

```powershell
# 运行 Node 回归、协议、多插件与打包测试
npm test

# 桌面端类型检查与构建
npm run desktop:typecheck
npm run desktop:build

# Tauri 原生壳单元测试
cargo test --manifest-path desktop/src-tauri/Cargo.toml

# 离线录像或 JSONL 采集记录回放核对
npm run replay -- 录屏.mp4 --notes 1142 --fps 30 --expect 1140,2,0,0

# 构建 Tauri 原生可执行文件与 Windows x64 便携包 ZIP（输出至 dist/）
npm --prefix desktop run tauri build
npm run build:portable
```

`npm run build:portable -- --out-dir <目录> --skip-ui-build` 可自定义输出目录或跳过前端构建。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `service/` | Node.js 本机识别服务、HTTP v1 / WebSocket、配置、自检、日志与旧版迁移 |
| `plugins/phigros/` | Phigros 识别插件、C# WGC/OCR 源码、分数反推、特效追踪、曲库与回放工具 |
| `desktop/` | Vue 3 + Vuetify 3（MD3）前端界面与 Tauri 2 Rust 原生壳 |
| `scripts/` | Worker 编译、便携包构建与服务启停脚本 |
| `test/` | 多判定（3/5/6 项）模拟插件与测试夹具 |

## 许可

本项目采用 GPL-3.0 协议开源，见 [LICENSE](LICENSE)；第三方组件许可声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。

## 补充

项目使用 Gemini + chatGPT 完成
