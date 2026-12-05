# FloatTune 浮音

轻巧不碍眼的网易云音乐伴生桌面小工具。播放留在官方客户端（播放记录/播放量不受影响），浮窗负责展示与控制。

[![CI](https://github.com/RTXkv/FloatTune/actions/workflows/ci.yml/badge.svg)](https://github.com/RTXkv/FloatTune/actions/workflows/ci.yml)

## 功能

- **两种形态**（托盘右键随时切换）：
  - 「极简浮窗」一行歌词 + 控制，最不碍眼
  - 「全览浮窗」小封面 + 歌名/歌词/进度/控制
- **歌词五档**（托盘/设置即点即切）：关闭 / 当前一句 / 多行渐隐 / 歌词滚动（单行横向，逐字歌跟字居中）/ **逐字卡拉OK**（yrc 字级点亮）；超长句自动滚动，无歌词时随机颜文字
- **歌词翻译**（关闭 / 自动 / 始终，默认自动）：外语歌词在原文下方以小字显示中文译文（英语、中文不译）。译文取自网易歌词接口自带的翻译字段，不依赖任何翻译服务；作词/作曲等署名行自动过滤
- **实时性**：暂停/播放约 1 秒响应（配 InfLink 时），渐隐/渐显动画；「暂停后延迟消失」0–120s 可调
- **真实播放进度**（配 InfLink 时）：每秒推送的厘秒级进度，歌词/卡拉OK绝对同步；进度条只读显示
- **不碍眼机制**：鼠标离开自动变淡（时长/透明度可调）、分区点击穿透（非功能区直接点到背后应用，托盘可锁定/解除）、前台全屏自动避让（可关）、仅播放时显示（可关）
- **临时隐身（幽灵模式）**：托盘菜单或快捷键 Alt+F12（设置项，默认关）一键把浮窗降到约 8% 透明度、点击完全穿透——挡住要看的内容时按一下即可"看穿"，再按恢复；隐身不影响播放状态与进度跟踪
- **控制**：上一首/播放暂停/下一首（SMTC 定向指令，幂等重试，媒体键兜底）；按住封面拖动窗口、边缘拖拽调大小、位置/大小记忆；滚轮微调歌词偏移 ±0.5s
- **其他**：开机自启动（设置项）、单实例（重复启动唤出设置窗口）、托盘菜单

## 实时性如何工作

网易云客户端原生不向系统上报播放进度，暂停状态上报延迟 10–20 秒（实测穷尽：SMTC 时间线恒空、本地端口无接口、界面元素读不到）。FloatTune 按信号可用性自动分层：

1. **InfLink 在位**（推荐，[InfLink-rs](https://github.com/apoint123/inflink-rs) 经 BetterNCM 注入网易云内部）：即时播放状态 + 厘秒级真实进度 + 歌曲精确 ID（歌词按 ID 匹配，根除重名误配），暂停/播放 ~1 秒响应。
2. **电平看门狗**（内置，不依赖任何插件）：InfLink 的状态推送在网易云长时间运行后偶发失效（暂停后状态要等自带 SMTC 的 ~10 秒延迟值，重启网易云恢复）。FloatTune 同时读网易云音频会话的峰值电平，只要"在播放"的声明与声音矛盾就纠正——无论声明来自 InfLink 状态、SMTC 还是音频会话状态（后者可能在静音时长时间卡在 Active）：声明在放但持续静音 3 秒判暂停（网易云的暂停带约 1.2 秒淡出，阈值不能再短），声明暂停但持续出声判播放。InfLink 正常时不触发。失效时暂停响应约 3.4 秒。
3. **都不可用**（未装 InfLink 且电平不可用）：音频会话 Active 判定（恢复 ~1.2 秒 / 暂停方向有 OS 迟滞）+ 本地时钟估算进度，切歌自动校准。

进度同理：InfLink 时间轴在推进时以它为准；停住或不存在时由本地时钟接管（按句时长匀速推进，暂停/卡顿自动停住），时间轴恢复推送时自动校准回去。

## 关键架构决策

### 快慢分离采样
WinRT 元数据请求在网易云暂停/切歌时会阻塞数秒。决策循环（~130ms/拍）只用纯 Win32/CoreAudio 信号（窗口标题"歌名 - 歌手"、音频会话峰值电平）；SMTC 元数据、封面、时间轴全部隔离在独立线程，卡多久只影响封面。

### 隐藏 = 两段式溶解
WebView2 透明窗口的常见隐藏路径会**永久冻结渲染面**（恢复后空白）。FloatTune 的方案：页面淡出到 opacity 0.004 → 480ms 后窗口 hide()；恢复 = show + ±1px 尺寸抖动强制重绘 + 直接注入透明度淡回。所有延迟任务持有 generation 代数，状态翻转即整体失效，杜绝快速暂停-恢复/连续切歌时的竞态错乱。

### 自绘拖动
`data-tauri-drag-region` 原生拖动会触发 Win11 Snap 分屏提示，改为 Rust 侧 GetCursorPos 轮询跟随移动窗口。

### 命令串行队列 + 幂等验证
所有媒体指令串行处理，连续同类型命令折叠成批（偶数次播放/暂停等价为 no-op）；PlayPause 用定向 Play/Pause（幂等）而非 toggle，验证超时只同向重试，永不反向。命令验证优先看音频电平（即时），不被滞后的状态报告拖住。

## 代码结构

```
Tauri 2 + WebView2 + 原生 TS 前端（无框架）
src-tauri/src/
  lib.rs        入口、状态、Tauri 命令、窗口事件、分区穿透线程、单实例
  visibility.rs 可见性决策（两段式溶解 + 延迟渐隐 + generation 竞态防护）
  smtc.rs       快慢分离采样、状态判定（InfLink 优先 + 电平看门狗）、
                时间轴消费、命令队列与幂等验证
  volume.rs     音频会话峰值电平采样（看门狗信号源）+ 会话状态兜底
  netease.rs    公开接口：搜索→id→歌词(LRC+yrc+译文)→封面，双层本地缓存、代理回退
  win32.rs      任务栏矩形、全屏检测、置顶维护、媒体键、窗口标题探测
  modes.rs      两种形态的布局与几何记忆（污染位置校验）
  drag.rs       自绘窗口拖动（不触发 Win11 分屏提示）
  tray.rs       托盘菜单（形态/歌词/穿透/设置）
  settings.rs   设置持久化（原子写入、损坏备份、数值钳制）
src/
  core/         store(状态总线) clock(进度时钟) lyrics/lyricparse(解析+语种)
                lyricsession(请求状态机) karaoke(逐字)
  ui/           card / strip / settings / marquee / subline(译文副行)
thirdparty/     BetterNCM 安装器、InfLink 插件、FloatTuneFix 源码
harness/        界面验证页（无头浏览器截图回归）
```

## 数据来源与限制

- 歌词/封面/翻译：网易公开接口（免登录，不碰账号），缓存于 `%APPDATA%/com.floatune.app/`（含日志 `floatune.log`）
- 进度：InfLink 在位 = 真实；否则本地时钟估算——在客户端内拖动进度条外部无法感知，会漂移（滚轮微调 ±0.5s，切歌自动校准）
- InfLink 状态推送失效时，暂停响应从 ~1s 退到 ~3.4s（看门狗接管），重启网易云完全恢复；日志出现 `level watchdog: smtc status lagging` 即此情况
- 网易云被**应用级**静音或音量调到 0 时电平读数无效，看门狗自动让位（此时若 InfLink 状态也失效，暂停响应退回 ~10s；系统音量静音不受影响）
- 极少数重名歌曲在无 InfLink 时可能错配（在位时按歌曲 ID 精确匹配）
- BetterNCM v3 的标题栏关闭按钮擦边框为上游外观 bug，与本应用无关

## 开发 / 构建

```bash
npm install
npm run app:dev    # 开发运行（需 Rust + VS Build Tools）
npm run app:build  # 产出 NSIS 安装包
```

- 前端单测：`node scripts/test-ts.mjs`（esbuild + node:test，零额外依赖）
- Rust 单测：`cargo test --features custom-protocol`
- CI（GitHub Actions，windows-latest）：tsc 类型检查、前端单测、cargo check/test/clippy（警告即失败）、NSIS 安装包构建并上传 artifact

## 依赖的外部组件

- [BetterNCM](https://github.com/std-microblock/BetterNCM-Installer) + [InfLink-rs](https://github.com/apoint123/inflink-rs)：推荐（即时状态 + 真实进度 + 歌曲精确 ID）。不装也能用，自动落到会话/电平判定与时钟估算
- 已测试环境：Windows 11 (26200) + 网易云 3.1.43 + InfLink v3.4.0
