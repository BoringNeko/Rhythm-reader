<p>
  <img src="assets/logo.png" width="80" height="80" alt="Rhythm Reader" />
</p>

# Rhythm Reader

Windows 11 x64 音游画面采集与实时成绩识别工具，提供独立 Material Design 3 桌面端与本机 HTTP / WebSocket API，当前正式内置 Phigros 插件，适用于个人游玩记录与直播叠层接入。

## 项目介绍

Rhythm Reader 在游玩桌面音游或手机/平板投屏时，从游戏画面实时识别曲目、难度、分数、连击、各项判定（P/G/B/M）、AP/FC 状态、进度与结算准确率，既可直接在桌面端查看，也可供直播伴侣或自定义叠层实时消费。

- **服务与界面解耦**：识别服务独立于桌面窗口和直播伴侣运行，多个客户端共用一条采集与判定链路；关闭或重启界面不中断当前局次。
- **低开销原生采集与混合视觉**：由预编译 C# 进程（`WindowWorker.exe`）完成 Windows Graphics Capture（WGC）抓帧、WinRT OCR、模板与 OpenCV（OpenCvSharp4）零拷贝分数/Combo 逐位分割及特效检测；主链路仅传结构化结果，不逐帧传输 JPEG/Base64 图像，缺少 OpenCV 依赖时自动回退至原视觉路径。
- **Phigros 识别与谱面时间轴辅助**：支持多路分数候选联合筛选、可信历史回退、停分与连击防跳变、开局金/蓝线与 Combo 遮挡保护、Hold 生命周期与同押逐键匹配、Bad/Miss 分类去重、零分重开与结算多帧锁定；支持按难度批量下载/导入本地谱面缓存，以开/闭窗上下界与可撤销缺口约束辅助实时判定。
- **桌面端（Material Design 3）**：提供「识别、游戏、曲库、设置」四页，支持按需实时预览（15 / 30 FPS）、识别区域（ROI）叠加、谱面批量下载弹窗与时间轴开关、曲绘缓存清理、性能监控、浅色/深色/跟随系统主题及离线字体图标。
- **插件化扩展**：游戏能力、判定项、ROI 与专属设置由插件 `manifest.json` 声明，界面按声明渲染。正式发行包仅包含 Phigros 插件；3/5/6 项判定模拟插件仅用于开发测试。

## 架构与核心行为

```text
游戏 / 投屏窗口 ─→ WGC (WindowWorker.exe: WinRT + OpenCvSharp4) ─┐
OBS 备用来源 ────→ OBS WebSocket ────────────────────────────────┼─→ 游戏插件 ─→ 识别服务 (127.0.0.1:3722)
录像 / JSONL ────→ 回放与回归脚本 ───────────────────────────────┘                 ├─→ Tauri 2 桌面端
                                                                                   └─→ 本机 HTTP / WS 客户端（直播伴侣、叠层等）
```

- **采集与容错**：主来源为 WGC 窗口直采；支持配置 OBS 备用来源，断线按 `1 / 2 / 4 / 5 s` 退避重试，主来源恢复有效帧后自动切回并隔离迟到帧。
- **视觉候选策略**：默认 `visionMode=auto` 启用 OpenCV 数字分割（与 WinRT / 模板联合筛选）并保留原特效链路；可通过环境变量或选项切换 `legacy`、`opencv`、`opencv-digits`、`opencv-effects` 进行同帧对照。
- **会话与托盘**：每用户会话共享单一识别服务；桌面端单实例运行，关闭主窗口默认隐藏至系统托盘并暂停预览取帧与渲染，识别与推送持续运行；托盘显式退出仅清理本应用启动并拥有的服务进程。
- **数据与安全**：便携模式写入程序目录 `data/`，标准模式（`--standard`）写入 `%LOCALAPPDATA%\Rhythm Reader\`；OBS 密码由 Windows DPAPI 加密存储；普通日志保留 7 天、上限 50 MB；默认关闭调试截图、原始画面保存与遥测。

## 曲库与谱面数据来源

曲库索引、曲绘与谱面时间轴全部缓存在本地数据目录（`phigros-catalog.json`、`covers/`、`charts/`），同步失败时沿用上次可用数据；源码仓库与便携包均不打包第三方曲绘与谱面。

| 类别 | 来源 | 说明 |
| --- | --- | --- |
| 离线内置种子 | [plugins/phigros/songs.json](plugins/phigros/songs.json) | 仅含 3 首示例曲目元数据，用于离线基线与测试，不含曲绘 |
| 在线曲库主源 | [Catrong/phi-plugin](https://github.com/Catrong/phi-plugin)（`main`） | 拉取 `info.csv`、`infolist.json`、`notesInfo.json`、`spinfo.json`、`nicklist.yaml`，提供曲名、曲师、定数、BPM、时长、各难度物量、SP 谱面与别名 |
| 在线曲库补充源 | [7aGiven/Phigros_Resource](https://github.com/7aGiven/Phigros_Resource)（`info`） | 拉取 `info.tsv`、`difficulty.tsv`，补充缺失曲目与难度定数 |
| 单曲字段回退 | Phigros Fandom Wiki、B站 Phigros Wiki | 仅在已同步曲库缺少 BPM / 时长 / 物量时，通过 MediaWiki API 按需解析词条 |
| 曲绘按需缓存 | [Catrong/phi-plugin-ill](https://github.com/Catrong/phi-plugin-ill) → [7aGiven/Phigros_Resource](https://github.com/7aGiven/Phigros_Resource) → 上述 Wiki | 识别到曲目时按顺序下载并缓存到本地，可在设置页一键清理 |
| 谱面时间轴主源 | [7aGiven/Phigros_Resource](https://github.com/7aGiven/Phigros_Resource/tree/chart)（`chart` 分支） | 仅在用户点击「曲库 → 下载谱面」按难度（EZ/HD/IN/AT/SP）手动触发时后台下载并生成本地时间轴缓存（支持校验跳过与断点续传），曲库同步与开局均不自动下载 |
| 谱面版本校验 | [Dehou23333-awa/PhiResources](https://github.com/Dehou23333-awa/PhiResources) | 可选读取 `Chart_info.json` 核对游戏版本与谱面 MD5；限个人学习与研究，不重新分发谱面包 |

- 在线拉取通过 jsDelivr、ghfast 与 GitHub Raw 多镜像依次回退；支持在设置页或通过 `POST /api/v1/import-legacy` 导入旧版配置与曲库，也支持通过 `POST /api/v1/charts/import` 导入本地谱面 JSON 文件或目录。
- **版权声明**：本项目为非官方社区工具，与 Pigeon Games 无关；Phigros 相关曲名、谱面数据与曲绘版权归各自原作者及官方所有，不受本项目 GPL-3.0 协议覆盖。

## 运行环境

| 场景 | 依赖 |
| --- | --- |
| 便携包运行 | Windows 11 x64、WebView2 Runtime、.NET Framework 4.8、WinRT OCR 英语语言包（中/日语包可选，提升曲名识别）；包内自带 Node.js 运行时、预编译 `WindowWorker.exe` 及 OpenCvSharp4 运行时 DLL；仅使用 OBS 来源时需启用 OBS WebSocket |
| 源码开发与构建 | 上述运行环境 + Node.js 24（x64）；构建 `WindowWorker.exe` 需系统 `.NET Framework 4.x csc.exe`（首次构建会自动拉取 `OpenCvSharp4 4.14.0.20261127` 及其 6 个运行时 DLL 缓存至 `.cache/`，后续离线复用）；构建原生桌面壳 `Rhythm Reader.exe` 需 Rust（`stable-x86_64-pc-windows-msvc`）与 MSVC 构建工具 |

## 快速开始

### 便携包

解压 `Rhythm-Reader-<version>-win-x64.zip` 至可写目录，运行 `Rhythm Reader.exe`：
1. 在顶栏选择目标投屏或游戏窗口，点击「开始识别」查看预览、曲目、判定与性能指标。
2. 如需启用谱面时间轴辅助，打开「曲库 → 下载谱面」按难度选择下载（可在「游戏」页即时开关「谱面时间轴辅助」）。

| 入口 | 用途 | 参数 |
| --- | --- | --- |
| `Rhythm Reader.exe` | 原生桌面端，自动拉起或复用服务 | `--tray`、`--service-only`、`--port`、`--data-dir`、`--standard` |
| `Rhythm Reader.cmd` | 用内置 Node.js 启动服务并打开界面 | `--port`、`--data-dir`、`--standard` |
| `start-service.cmd` | 仅启动本机识别服务 | `--port`、`--data-dir`、`--standard` |
| `stop-all.cmd` | 停止当前便携包启动并拥有的识别服务 | `--data-dir` |

### 源码运行

```powershell
# 1. 预编译 C# 识别进程与 OpenCvSharp4 运行时依赖（输出至 plugins/phigros/bin/）
npm run build:worker

# 2. 启动本机识别服务 (http://127.0.0.1:3722)
npm start

# 3. 安装并启动桌面前端 (http://127.0.0.1:5173)
npm --prefix desktop install
npm run desktop:dev
```

- 原生 Tauri 窗口调试：`npm --prefix desktop run tauri dev`
- 传递服务参数需加 `--`：如 `npm start -- --host 127.0.0.1 --port 3722 --data-dir <目录> --standard`。

### 视觉与回退环境变量

| 环境变量 | 可选值 | 说明 |
| --- | --- | --- |
| `PHIGROS_VISION_MODE` | `auto`（默认）、`legacy`、`opencv`、`opencv-digits`、`opencv-effects` | 控制 Phigros 插件消费的视觉候选组合 |
| `RHYTHM_READER_OPENCV` | `0` | 禁用 C# 端 OpenCV 路径，强制回退至 `PhiVisionFast + WinRT` |
| `RHYTHM_READER_OPENCV_DIGITS` | `0` | 仅关闭 OpenCV 分数与 Combo 逐位分割 |
| `RHYTHM_READER_OPENCV_EFFECTS` | `0` | 仅关闭 OpenCV HSV 特效与判定线检测 |
| `RHYTHM_READER_TEST_PLUGINS` | `1` | 开发态暴露 3/5/6 项判定模拟插件（便携发行包自动屏蔽） |

## 本机 API

### 识别服务 API v1（`http://127.0.0.1:3722`）

仅接受本机与 Tauri 来源请求。

| 接口 | 说明 |
| --- | --- |
| `GET /api/v1/status`、`GET /api/v1/metrics` | 服务状态、当前来源、采集/识别/预览 FPS、延迟 P95、跳帧与重连统计 |
| `GET /api/v1/state` | 最新局次快照（含 `runId`、`seq`、曲目、分数、连击与按项判定来源） |
| `GET /api/v1/games`、`GET /api/v1/sources?type=wgc\|obs` | 插件能力与 ROI 声明、可用窗口或 OBS 来源列表 |
| `POST /api/v1/start`、`POST /api/v1/stop`、`POST /api/v1/reconnect` | 启停采集与手动重连（同来源调帧复用当前局次） |
| `GET /api/v1/catalog`、`POST /api/v1/catalog/sync`、`POST /api/v1/catalog/clear-covers` | 按 `q`、`difficulty`、`summary=1` 查询曲库、在线同步或清理曲绘缓存；`GET /api/v1/catalog/cover/:id` 读取缓存曲绘 |
| `GET /api/v1/charts/status`、`POST /api/v1/charts/download`、`POST /api/v1/charts/cancel`、`POST /api/v1/charts/import` | 查询谱面清单与缓存状态（支持 `?refresh=1`）、按难度批量下载、取消任务或导入本地谱面 JSON/目录 |
| `GET /api/v1/config`、`PATCH /api/v1/config` | 读写全局与插件配置（含 `pluginSettings.phigros.chartTimelineEnabled`；OBS 密码仅写入，查询返回 `obsPasswordConfigured`） |
| `POST /api/v1/preview`、`GET /api/v1/preview/frame`、`WS /api/v1/preview` | 按需开关预览（15 / 30 FPS）与二进制 JPEG 帧流 |
| `WS /api/v1/events` | 建连先推送 `snapshot`，后续按 `runId` 与递增 `seq` 推送 `state` 更新 |
| `GET /api/v1/environment`、`GET /api/v1/logs`、`POST /api/v1/import-legacy` | 环境自检（`?checkObs=1` 附加 OBS 检查）、日志查询、旧版配置与曲库导入 |

调用示例（PowerShell）：

```powershell
# 查看窗口列表
Invoke-RestMethod http://127.0.0.1:3722/api/v1/sources?type=wgc

# 启动 Phigros 窗口直采
Invoke-RestMethod -Method Post http://127.0.0.1:3722/api/v1/start `
  -ContentType application/json `
  -Body '{"game":"phigros","source":{"type":"wgc","title":"Phigros"},"targetFps":60}'

# 查看谱面时间轴缓存状态并触发 IN 难度下载
Invoke-RestMethod "http://127.0.0.1:3722/api/v1/charts/status?refresh=1"
Invoke-RestMethod -Method Post http://127.0.0.1:3722/api/v1/charts/download `
  -ContentType application/json `
  -Body '{"difficulties":["IN"]}'

# 读取快照并停止
Invoke-RestMethod http://127.0.0.1:3722/api/v1/state
Invoke-RestMethod -Method Post http://127.0.0.1:3722/api/v1/stop `
  -ContentType application/json -Body '{}'
```

## 测试、回放、基准与打包

### 自动化测试

```powershell
# 运行全部 Node 回归、协议、谱面、多插件、M4 打包与 Tauri 壳测试
npm test

# 桌面端类型检查与离线前端构建
npm run desktop:typecheck
npm run desktop:build

# Tauri 原生壳 Rust 单元测试（Windows 需使用 MSVC 工具链）
cargo test --manifest-path desktop/src-tauri/Cargo.toml
```

### 离线回放、自动回归与实机基准

```powershell
# 单段录像或 JSONL 采集记录回放核对（支持 --chart-timeline / --no-chart-timeline / --data-dir）
npm run replay -- 录屏.mp4 --notes 1142 --fps 30 --chart-timeline --expect 1140,2,0,0

# 批量多帧率同帧对照回归（支持 60 / 30-even / 30-odd / 10、时间轴与视觉模式矩阵、基线比对）
npm run replay:regression -- --input 采集.jsonl --fps 60,30-even,30-odd,10 --compare-timeline --compare-vision --data-dir data --out report.json

# 使用样本清单对含边框录屏执行只读内存裁剪回放
npm run replay:regression -- --manifest plugins/phigros/regression-samples.json --allow-inline-crop --compare-timeline --data-dir data --out report.json

# 实机吞吐与延迟基准采样（默认 300 秒 / 5 秒窗口 / P95 ≤ 100 ms；2 小时稳定性设 --duration 7200）
npm run benchmark -- --duration 300 --label preview-on --out benchmark.json
```

### 构建 Windows x64 便携包

```powershell
# 1. 使用 Tauri CLI 构建内嵌离线前端的 Release 可执行文件（确保使用 MSVC 工具链）
#    注意：请勿以 cargo build --release 替代，否则不会开启 custom-protocol 嵌入前端资源
npm --prefix desktop run tauri build

# 2. 编译 WindowWorker.exe（含 OpenCvSharp4 依赖）并打包便携 ZIP 至 dist/
npm run build:portable -- --skip-ui-build

# 3. 对生成的便携 ZIP 执行隔离环境下的 Tauri 原生壳实机集成测试
node --test scripts/tauri-shell.test.js
```

`npm run build:portable -- --out-dir <目录> --skip-ui-build` 可自定义输出目录或跳过前端构建。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `service/` | Node.js 本机识别服务、HTTP v1 / WebSocket、配置持久化、环境自检、日志与旧版迁移 |
| `plugins/phigros/` | Phigros 识别插件、C# WGC/WinRT/OpenCvSharp4 采集与识别源码、分数反推、特效与音符追踪、谱面时间轴缓存与同步、曲库及录像回归工具 |
| `desktop/` | Vue 3 + Vuetify 3（MD3）前端界面（含谱面批量下载弹窗）与 Tauri 2 Rust 原生壳 |
| `scripts/` | Worker 与 OpenCV 依赖编译、便携包构建、服务启停、实机基准采样及发布验证脚本 |
| `test/` | 多判定（3/5/6 项）模拟插件与测试夹具 |

## 许可

本项目采用 GPL-3.0 协议开源，见 [LICENSE](LICENSE)；第三方组件（含 Vue、Vuetify、Tauri、Node.js、OpenCvSharp4/OpenCV 及 .NET 运行时依赖、字体与图标）许可声明见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。

## 补充

项目使用 Gemini + chatGPT 完成
