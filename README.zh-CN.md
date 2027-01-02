<div align="center">
  <img src="public/favicon.svg" width="64" height="64" alt="BurnRings" />

  <h1>BurnRings</h1>

  <h3>活干到一半，AI 额度说没就没？</h3>

  <p>订了好几个 AI 套餐，却说不清每个还剩多少、什么时候重置。<br />
  <strong>BurnRings 是一块装在你电脑上的额度表，每个套餐的余量和重置时间一眼看清</strong>，在 Mac 菜单栏、刘海或浏览器里都能看。</p>

  <p><sub><a href="README.md">English</a> · <strong>简体中文</strong></sub></p>
</div>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/images/zh-Hans/overview-light.png">
    <img src="docs/images/zh-Hans/menu-bar-overview.png" alt="BurnRings macOS 窗口：左侧来源列表与右侧液态玻璃额度圆环卡片、额度时间珠、重置倒计时与按量余额" width="880">
  </picture>
  <br />
  <sub><em>BurnRings macOS 应用离线演示模式（图中数据均为虚构）。</em></sub>
</p>

- **撞墙之前先看见。** 每个限额一个圆环，画的是还剩多少；低于你设的告警线，卡片就会给出警示。Mac 应用还可以发通知。
- **知道什么时候回血。** 每个套餐都有重置倒计时，接下来的重置排在一张日历里。
- **只看不碰，只有一处例外。** Claude Code 要是还没有状态行，Mac 应用会在它的设置里[加上一行](docs/configuration.md#claude-keep-current)，让 Claude 圆环保持最新。加之前先告诉你，点「撤销」就拿掉。BurnRings 不是代理，也不是网关，不会夹在你的工具和模型之间。没有遥测，提示词内容不保存、不上传，[会发出去的数据可以自己先查](#隐私与可验证透明)。

支持 **Claude Code、OpenAI Codex、Grok Build、Antigravity、Kimi Code、GitHub Copilot、OpenCode Go** 和按量付费余额（[完整列表](#支持的来源)）。

```bash
curl -fsSL https://burnrings.com/install.sh | sh
```

应用打开后是一个窗口。菜单栏图标和刘海面板一开始是关的，在「设置 › 显示」里打开。

<sub>只要是 Apple 芯片的 Mac、macOS 14+，不用先装别的。已有 Node.js 22.13+ 时，`npx burnrings@latest menubar` 装的是同一个应用。Linux 或其他 Mac 上运行 `npx burnrings@latest`，在浏览器里看同样的圆环（[快速开始](#快速开始)）。免费，MIT 开源，目前是 ad-hoc 签名（[签名说明](docs/macos-release.md)）。</sub>

<div align="center">
  <p>
    <a href="https://github.com/0xBigotry7/burnrings/actions/workflows/ci.yml"><img src="https://github.com/0xBigotry7/burnrings/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://github.com/0xBigotry7/burnrings/releases"><img src="https://img.shields.io/github/v/release/0xBigotry7/burnrings" alt="Release" /></a>
    <a href="https://www.npmjs.com/package/burnrings"><img src="https://img.shields.io/npm/v/burnrings?label=npm" alt="npm" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
    <a href="package.json"><img src="https://img.shields.io/badge/Node.js-22.13%2B-5FA04E.svg" alt="Node.js 22.13+" /></a>
    <a href="apps/macos-menu-bar/README.zh-CN.md"><img src="https://img.shields.io/badge/macOS-14%2B-111111.svg" alt="macOS 14+" /></a>
  </p>

  <p><sub>
    <a href="https://burnrings.com">网站</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#macos-应用">macOS 应用</a> ·
    <a href="#隐私与可验证透明">隐私与透明</a> ·
    <a href="#burnboard">BurnBoard</a> ·
    <a href="#nextreset">NextReset</a> ·
    <a href="#支持的来源">支持来源</a> ·
    <a href="#文档">文档</a>
    <br />原名 <strong>AI Usage Dashboard</strong>。
  </sub></p>
</div>

---

## 为什么做 BurnRings

每个 AI 编程工具都把额度和用量藏在不同的 CLI、网页或计费后台里。**BurnRings** 在你自己的电脑上统一采集，通过三种界面呈现同一份诚实的数据：

- **原生 macOS 应用（macOS 14+，Apple 芯片）** —— SwiftUI 独立窗口，集成 **NextReset** 重置日历、**BurnBoard** 排行榜、悬停展开的**刘海面板**、菜单栏弹窗和 3 种尺寸桌面小组件；支持**八种语言**及**跟随系统 / 浅色 / 深色**一键切换。
- **浏览器仪表盘（`localhost:3000`）** —— 跨 macOS 与 Linux 提供额度圆环、时间珠、重置倒计时、余额、分层 Token 视图和历史趋势。
- **外接常亮副屏（`/display`）** —— 专为桌面 480×320 / 800×480 小屏打造的无滚动轮播看板。

开箱即支持 **OpenAI Codex、Claude Code、Grok Build、Antigravity、Kimi Code、OpenCode Go、GitHub Copilot、OpenAI API、OpenRouter、DeepSeek**，另含手动填报的 **Meta Muse** 卡片与规范化自定义快照协议。

### 核心特性

- **双环配额 + 额度时间珠（Pace Bead）** —— 每个圆环直觉呈现**还剩多少**，环上的白色时间珠标出当前时刻匀速消耗应处的位置，快了慢了一目了然。
- **本地历史**保留最近 31 天的详细读数，更早记录按小时汇总。BurnBoard 每日统计单独保存，需自行开启。
- **隐私设置**可以管理联网权限、预览同步数据和暂停上传。终端也可运行 `npx burnrings inspect-outbound`。
- **多设备同步**登录即开始：总览显示所有设备的合计用量，还能看到其他 Mac 的圆环，一个开关即可暂停。支持 GitHub、Google、邮箱验证码和恢复码登录。
- **BurnBoard 排行榜与用量报告** —— 本地 Token 报表、24 种工作称号、只读全球对比榜（Tokscale / Viberank / clawdboard）、可选社区榜与私密圈子，完整适配**明亮液态玻璃**与**深色模式**。
- **NextReset 重置日历** —— 聚合账号到期倒计时与本机近 30 天提前恢复记录；可选订阅高权重的官方重置动态，采用克制的琥珀红点 / 单次横幅提醒，不打扰工作流。

---

## 快速开始

### 1. 原生 macOS 应用（Apple 芯片推荐）

需要 **macOS 14+**。一行命令装好并打开应用，有没有装过 Node.js 都行：

```bash
curl -fsSL https://burnrings.com/install.sh | sh
```

这个地址给出的是 [`install.sh`](install.sh) 的副本。脚本下载最新发布版，校验 SHA-256，把应用放进 `/Applications`（或 `~/Applications`）。卸载时，要是给 Claude Code 加过那一行，先在「来源」里点「撤销」，再运行 `curl -fsSL https://burnrings.com/install.sh | sh -s -- --uninstall`，应用和它的 Node.js 都会删掉（加 `--purge` 会同时删除设置和历史）。

这台 Mac 已有 Node.js 22.13+ 时，也可以这样装同一个应用：

```bash
npx burnrings@latest menubar
```

若 `/Applications` 中已安装应用会直接打开，否则自动在 `~/Applications` 安装或升级；也可以直接从 [GitHub Releases](https://github.com/0xBigotry7/burnrings/releases) 下载 `.zip`。发布包使用 ad-hoc 签名，所以下载的那份第一次打开会被 macOS 拦下；按[这几步](apps/macos-menu-bar/README.zh-CN.md#下载应用)点过即可。

无论用哪种方式安装，应用都要靠 Node.js 读取用量。这台 Mac 没有或版本太旧时，应用会在第一次启动时自动从 nodejs.org 下载官方 Node.js 24（28 MB），校验 SHA-256，放在 `~/.usage-hub/node` 只给自己用：不用点击，不要密码，不改 `PATH`，也不改 shell 配置。总览页会显示下载进度。选择了「纯净本地」或没有联网时，会先用一个按钮询问。你自己装了 Node.js 22.13+ 时总是优先使用，之后才装也一样。

**首次打开**无需任何设置。BurnRings 会[找到这台 Mac 上已登录的工具](docs/configuration.md#automatic-discovery)，先读它们留在本机的数据，再只向对应服务商查询你的额度，读到一个就显示一个圆环。有两个圆环，要打开对应的工具才会更新：

- **Claude Code**：BurnRings 不会自行向 Claude 查询。圆环显示的是 Claude Code 上次为自己保存的用量，在它里面打开 `/usage` 就会存下新的读数。超过 45 分钟，卡片会标为旧读数。如果 Claude Code 还没有状态行，Mac 应用会加上一行，你在终端里使用它时，它就会[交出剩余额度](docs/configuration.md#claude-keep-current)。应用会先说明，并可随时**撤销**。已有自己的状态行，或不用应用时，由你决定。
- **Kimi Code**：关闭后，它的登录往往几分钟内就会过期，BurnRings 不会替它续期。卡片会保留上次的读数和时间，再次打开 Kimi Code 就会更新。

应用以「本地 + 公共情报」模式启动，总览页会说明这一点。不想查询服务商时，可在「来源」关闭单个来源、关闭「允许查询服务商额度」，或在「设置 › 同步与隐私」选择「纯净本地」。更新前做过的选择会保留。AGY 和 Grok 默认账号的原生读数即将过期时，可通过官方 CLI [提前补查](docs/configuration.md#grok-build-and-antigravity)。没有读数不代表登录失效。

启动时，各账号读完就能显示，慢一些的来源会自动补齐。重启后，Codex、Claude Code、Kimi Code 和 Antigravity 可以[复用本机缓存](docs/configuration.md#local-log-caches)。BurnBoard 也能复用解析结果，无需开启历史保存。

**两台 Mac** 分别在「设置 › 同步与隐私」登录同一 BurnRings 账号即可。登录后自动同步每日 Token 用量、剩余额度和预付余额，两边都能看到对方的圆环，总览里的「所有设备合计」把两台加在一起，一个开关即可暂停。丢失或卖掉的电脑可以[从另一台上移除](docs/cloud-sync.md#remove-a-computer)。无需打开 BurnBoard 或保存本机历史，登录也不会在 BurnBoard 公开任何内容。首次同步后，支持增量同步的客户端和服务端只传回有变化的日期和额度小时记录。用旧版本连接的 Mac 保留原设置，只会询问一次是否同步额度。两台 Mac 共用的套餐只显示一张卡片，并采用较新的读数。每台电脑升级后都要先读取一次本机额度。每个服务商仅同步本机主账号的额度。无需私有仪表盘、SSH 或复制服务商登录凭据。[版本要求与限制](docs/cloud-sync.md)

### 2. 浏览器仪表盘与命令行（macOS / Linux）

需要 **Node.js 22.13+**：

```bash
node --version
npx burnrings@latest
```

终端会启动监听在 `127.0.0.1:4317` 的本地采集器并打开 <http://localhost:3000>，按 **Ctrl-C** 退出。全局安装（`npm install -g burnrings`）后可直接使用 `burnrings`（兼容旧命令 `ai-usage-hub`）：

| 命令 | 说明 |
| --- | --- |
| `npx burnrings@latest` | 启动本地采集器 + 网页仪表盘（支持 `--no-open`、`PORT=3100`、`USAGE_HUB_PORT=4317`） |
| `npx burnrings@latest menubar` | 安装、更新或启动原生 macOS 应用 |
| `npx burnrings status [--json]` | 在终端直接查看实时配额与重置倒计时 |
| `npx burnrings doctor [--json]` | 本地只读环境与来源健康诊断 |
| `npx burnrings claude-statusline [on\|off]` | 在终端里使用 Claude Code 时，[让 Claude 圆环保持最新](docs/configuration.md#claude-keep-current) |
| `npx burnrings inspect-outbound [--json]` | 逐项审计当前开启的出站接口与脱敏后将发送的数据内容 |
| `npx burnrings configure <provider>` | 配置密钥或工具，支持 `kimi` `openai-api` `openrouter` `deepseek` `opencode-go` `github-copilot` `zai` `minimax` `volcengine` `alibaba` `relay` |
| `npx burnrings configure capacity <provider> <tokens>` | 校准周配额换算容量（`kimi` / `codex`，传 `clear` 清除） |

<p align="center">
  <img src="docs/images/web-dashboard.png" alt="BurnRings 网页仪表盘：各服务商额度圆环、分层 Token 统计与重置倒计时" width="880">
  <br />
  <sub><em>浏览器仪表盘（图中数据均为虚构）。</em></sub>
</p>

### 3. 从源码运行与自行编译

构建工具需要 **Node.js 22.19+**（推荐 24.x），运行前请先退出已有采集器（含 Mac 应用自带的采集器）：

```bash
git clone https://github.com/0xBigotry7/burnrings.git
cd burnrings
npm ci
npm run local          # 启动本地采集器与网页仪表盘 http://localhost:3000
```

在 Mac 上自行体验或编译原生应用（需 Swift 工具链与 macOS SDK）：

```bash
npm run menubar -- --demo                 # 离线模拟数据体验，无需登录任何账号
npm run build:menubar                     # 编译并打包 macOS 应用
open "dist/AI Usage Dashboard Menu Bar.app"
```

> **为什么构建产物文件名仍叫 `AI Usage Dashboard Menu Bar.app`？**
> 系统里（程序坞、访达、聚焦搜索、菜单栏）均显示为 **BurnRings**（本地化的 `CFBundleDisplayName`）；保留底层 `.app` 路径与 Bundle ID 是为了让老版本 `v1.0.0` 用户无缝一键覆盖升级，不会丢失系统权限和开机自启设置。

---

## 隐私与可验证透明

BurnRings 坚持**本地优先**：除非使用云端同步，读数和历史都留在你的电脑上；登录凭据和密钥只会发送给对应的服务商。Mac 应用直接以「本地 + 公共情报」启动，不会先询问。随时可在「设置 › 同步与隐私」切换：

| 模式 | 开启的能力 | 离开本机的数据 |
| --- | --- | --- |
| **纯净本地** | 本地快照、日志、历史和重置倒计时 | 受管采集器不对外请求，暂停自动检查更新 |
| **本地 + 公共情报**（首次启动即是） | 向本机已有工具的服务商查询你的额度、版本检查，以及可选的公共重置动态和只读排行 | 各服务商只会收到它自己的登录凭据或密钥，不含其他来源的信息。公共请求会暴露 IP，禁止云同步和提交排名 |
| **云端同步与 BurnBoard** | 登录、登录后自动进行且可暂停的设备同步，以及可选的社区榜和私密圈子 | 设备标签及选定的用量数据，公开排名需单独开启 |

两种联网模式都会向本机已有工具及你配置过的来源的服务商发送额度请求。可在「设置 › 同步与隐私」关闭「允许查询服务商额度」。离开云模式会关闭自动同步、额度共享和自动上榜，已上传数据不会被删除。没有 Mac 隐私策略的独立 CLI 同样会查找这些工具，可能访问服务商；设置 `USAGE_HUB_AUTO_DISCOVERY=0` 即不再查找。详见[配置指南](docs/configuration.md)。

- **外发预览**可在「设置 › 同步与隐私 › 检查外发数据」或 `npx burnrings inspect-outbound --json` 查看同步目标、请求样本和各批次字节数。预览仅覆盖相应的同步操作。
- **纯本机回环采集器。** 仅绑定 `127.0.0.1:4317`，拦截非本机 `Host` 头并对敏感路由校验 `Origin` / `Sec-Fetch-Site`（`collector/server.mjs`），无任何遥测埋点。*（本机回环接口不设密码；共用多用户电脑请先阅读[本机 API 访问边界](docs/security.md#network-boundaries)。）*
- **登录留在各家工具里。** Grok Build、Antigravity 和 OpenCode 通过各自的命令行查询，查询时不会让它们自动更新。Codex、Kimi Code 的登录和 OpenCode 保存的 Go Key 从这些工具自己的存放位置读取，只发送给对应的服务商；Go Key 只有在 OpenCode 自己报告不了套餐时才会发送。BurnRings 从不续期、改写、复制或上传它们。不发提示词、不消耗额度。只有你[主动选择](docs/configuration.md#subscription-quota-opt-in)时才会用到 Claude 的登录。
- **本地密钥**保存在仅自己可读的私有文件中，向指定的服务商认证时使用。请妥善保管 `~/.usage-hub/env`、`desktop-connections.json` 和 `cloud-sync.json`。
- **会话日志**在本机解析，提取 Token 计数、模型和会话关系。同步报表不含提示词或回复正文。
- **云端严格字段白名单。** 云端接收端只放行数值用量、重置时间与展示元数据（`lib/remote-usage.ts`，单元测试强制守护）；报错文本出站前会自动剔除本机路径与邮箱地址（`collector/outbound-snapshot.mjs`）。

---

## macOS 应用

Mac 应用内置本地采集器、崩溃自动拉起，并在所有原生窗口与内嵌网页中统一支持**跟随系统 / 浅色 / 深色**三种主题。

### 卡片只画会让你停工的限额

每个圆环代表一道限额，呈现**剩余百分比**。同时拥有周额度与 5 小时额度的订阅会绘制双层同心环。圆环始终用套餐自己的颜色；跌破你设定的告警线时，数字变红并加上警示标记，卡片上还有一行字说明能不能撑到重置。

- 点击圆环或任意一行，可切换底部重置进度条跟踪的窗口。
- 拖动行排序：排第一的限额决定主大数字与主环。
- 长按卡片即可自由拖拽排版；点卡片底部小圆点可切换表盘样式。
- DeepSeek、OpenRouter 等按量充值余额独立显示金额与预计可用天数，绝不强行凑成百分比。

### 刘海下的悬停面板

<p align="center">
  <img src="docs/images/zh-Hans/notch-panel.png" alt="BurnRings 刘海面板展开：五张额度卡片与下方按量付费余额条" width="880">
</p>

把光标停在 MacBook 刘海区域即可丝滑落下所有卡片，即使其他应用处于全屏模式也能随时瞄一眼；收起时支持在刘海两侧轮播关键额度。无刘海屏幕也有独立顶部停靠选项。一开始是关的，在「设置 › 显示 › 菜单栏与刘海」里打开。

### 每个来源独立详情、Token 用量与历史趋势

<p align="center">
  <img src="docs/images/zh-Hans/source-detail.png" alt="Claude Code 详情页：表盘、每道限额与重置时间、卡片显示在哪里，以及七日趋势" width="880">
</p>

左侧边栏涵盖**总览**、各**服务商详情**、**按量付费**、**历史趋势**、**NextReset**、**BurnBoard** 与**设置**。

<details>
<summary>展开查看历史趋势页截图</summary>

<img src="docs/images/zh-Hans/history.png" alt="BurnRings 历史趋势页：每个来源的额度走势曲线与告警线" width="880">

</details>

### 更多原生细节

- **同一服务多账号并存** —— 自动识别常见的独立 Codex 目录。Mac 上可在侧栏给账号改名、按组收起，选择每张卡片显示在哪些地方，在「显示 → 卡片顺序」调整卡片顺序。也可手动指定登录目录或 API 密钥（[配置方法](docs/configuration.md#several-accounts-of-one-source)）。
- **桌面小组件与菜单栏弹窗** —— 小/中/大三种 macOS 桌面小组件，带圆环和各家图标 + 可选菜单栏图标与弹窗。
- **八种语言** —— 英文、简体中文、繁体中文、日文、韩文、阿拉伯文（完整 RTL 排版）、西班牙文、法文。
- **按来源自选采集方式** —— 支持纯本地被动读、主动查询账号，或本地优先、过期再查（[说明](apps/macos-menu-bar/README.zh-CN.md#选择采集方式)）。
- **版本更新自己做主** —— 新版提醒一键升级、自动安装或纯手动检查；自行源码构建的版本绝不会被静默替换。
- **一键总停开关** —— 侧栏左下角拨动即可立刻停掉采集器，不再读写任何数据。

完整功能介绍见 [macOS 使用指南](apps/macos-menu-bar/README.zh-CN.md)。

---

## NextReset

**NextReset** 聚合你各个账号的下次重置时间，以及本机过去 30 天内观测到的提前恢复记录 —— 默认完全离线运行。

- **圆环时间珠（Pace Bead）。** 标出按时间匀速消耗时应剩的百分比，悬停直接看超前/落后百分点；可在「设置 › 显示 › 显示额度时间珠」或网页「Manage › Time markers on rings」开关。
- **可选重置动态与预测。** 在「设置 › 同步与隐私 › 联网查看重置动态与预测」开启后，每约 5 分钟拉取一次[公共数据](worker/resets/README.md)（不发送账号、用量或凭据）。
- **官方信源加权与克制提醒。** 对经交叉验证的官方重置公告（如 Codex 官方预告）赋予更高权重，在圆环上点亮金色菱形，并以低打扰的琥珀红点与单次可关闭横幅提示；一旦本机检测到你的账号实际恢复，标记自动收起。

在源码目录运行 `npm run menubar -- --demo --demo-reset-feed` 可离线体验模拟公告效果。

---

## BurnBoard

从 Mac 边栏或网页仪表盘打开 **BurnBoard**。如果没有看到入口，可在 Mac 联网模式的「设置 › 同步与隐私」或网页的「Manage」中开启。

| 页面 | 可以做什么 |
| --- | --- |
| **我的用量** | 按本地日历比较各时段趋势，查看每日明细。点选模型可在内置模型库中查询价格和能力。 |
| **排行榜** | 默认展示「本月」。允许下载公开榜单后，「今天」「本月」「上月」使用 Tokscale 缓存，点「本周」自动加载 UTC 周一至今的完整榜单。四个时段都能在榜单完整后查看本地试排和「我的附近」。点昵称可查看该用户的[公开资料](docs/league.md#tokscale-public-standings)。 |
| **我的圈子** | 创建或加入私人圈子后自动参赛。同一期有两人成绩即可[查看排名](docs/images/zh-Hans/burnboard-circle.png)。可随时暂停更新或撤回成绩。 |

打开 BurnBoard 时会自动读取已选日志。开启每日统计后，先显示上一次读完的整份报告，再在后台增量更新。默认只列出有本机会话或已保存统计的工具。可在「添加来源」中手动选择其他支持的工具。

- **我的用量、排行榜试排和自动圈内排名**都会合并已同步的有效会话。同一会话按 UTC 日、来源和模型取较大值。已开启自动更新的圈子接收 UTC 当天和当月的 Token 总数，无最低用量要求。Mac 端需开启「云端同步」并保持应用运行。已有圈子保留原设置。[圈子隐私与更新频率](docs/league.md#circles-and-open-league)
- **成就与分享卡**使用同一套数学曲线图案。点开任意一枚[成就徽章](docs/images/zh-Hans/burnboard-achievements.png)，拖动即可旋转查看立体线稿。共 37 枚徽章，分享卡支持三种画幅及 [24 种称号](docs/league.md#titles)。计价完整时可选展示 API 等价金额与缓存净节省。月费和回本倍数不出现在卡上。
- **国际总榜**经你同意后每天从 **Tokscale**、**Viberank**、**clawdboard** 下载公开排名，在本机估算你本月的百分位。无需向这三个网站发送你的用量。
- **云同步和社区榜**可以分别开启。新设备登录后会自动同步总览里的每日统计和剩余额度，已有设备保留原有同步设置。选择加入社区榜后会自动加载榜单。开启自动上榜会立即同步，此次和后续同步都可能向 [BurnBoard](https://burnboard.burnrings.com/) 提交取整的 Token 总量。
- **赛季与挑战卡**保留你每日和每月的本地排位记录与前 1% / 5% / 10% 徽章。挑战卡附带安装二维码，朋友可在本地直接对比。

详见 [docs/league.md](docs/league.md) 与 [docs/cloud-sync.md](docs/cloud-sync.md)。

---

## 支持的来源

四个数据口径**严格分离标注**，绝不混算：**配额（quota）**、**官方 API 用量**、**观测 Token（本地日志）**、**Token 等价值（自设容量 × 配额%）**。

| 来源 | 限额来源 | 展示用量 | 登录凭证归属 |
| --- | --- | --- | --- |
| **OpenAI Codex** | `codex app-server`，或已存 CLI 登录态 | 本地会话日志；可选配额换算 | Codex CLI（只读不写） |
| **Claude Code** | [Claude Code 为自己保存的用量](docs/configuration.md#claude-saved-usage)；实时的 `get_usage` 需[主动开启](docs/configuration.md#subscription-quota-opt-in)。两者都含 Fable 周限额 | 本地会话日志（仅可用日志） | Claude Code CLI |
| **Grok Build** | 自动找到的 `grok` CLI，或 [macOS 版 Grok Bot 的周额度缓存](docs/configuration.md#passive-grok-bot) | 本地会话记录 | Grok CLI 或 Grok Bot |
| **Antigravity** | 自动找到的 `agy usage`，或通过 [AGY 状态栏](docs/configuration.md#passive-antigravity) 被动读取 Gemini 额度 | 本地会话日志 | Antigravity CLI |
| **Kimi Code** | CLI 登录，过期后保留[上次的读数](docs/configuration.md#kimi-code)；或 API Key | 本地日志；可选配额换算 | Kimi CLI（只读不写）或你的 Key（`0600` 文件） |
| **OpenCode Go** | OpenCode 自己的用量限额，或[文档化用量接口](https://opencode.ai/docs/console/go/) | [本地 OpenCode 日志中的 Go 套餐用量](docs/configuration.md#opencode-local-logs) | 由 OpenCode 管理、OpenCode 保存的 Key（只读不写）或你的 Key（`0600` 文件） |
| **GitHub Copilot** | 文档化 AI Credits 计费接口 | 月度积分对比自设上限 | 细粒度 Token（仅 `Plan: read`） |
| **OpenRouter** | 文档化 current-key 接口 | 花费、上限与重置周期 | 你的 Key（`0600` 文件） |
| **DeepSeek API** | 文档化余额接口 | 仅显示余额，不虚构配额窗口 | 你的 Key（`0600` 文件） |
| **OpenAI API** | — | 按模型分列的精确 7 天 Token 与请求数 | 组织 Admin Key（`0600` 文件） |
| **Z.AI / MiniMax** | 已配置的编程套餐或 API | 套餐窗口或余额 | 服务商密钥 |
| **火山方舟 / 阿里百炼** | 账号接口或官方命令行工具 | 可读的套餐额度 | 服务商凭据或 CLI |
| **Relay** | 用户指定的服务端点 | 上报的余额或点数 | 中转站凭据 |
| **ZCode** | 本机 v2 用量数据库 | BurnBoard 本机 Token 统计 | 无需登录 BurnRings |
| **OpenCode / Gemini CLI（历史）/ Qwen Code / Command Code / MiniMax Code** | 本地会话日志 | 仅已观测的 Token | 无需登录 BurnRings |
| **Magpie**（仅探测） | — | 暂未读取：`burnrings doctor` 只报告是否存在 Magpie 用量日志及其行数 | 无需登录；不打开任何密钥或登录文件 |
| **Meta Muse** | 在 `/muse` 表单手动填写 | — | 无 |
| **自定义快照** | 任意输出规范化 Schema 的采集器 | 任意规范化口径 | 云端严格字段白名单 |

> Codex 与 Kimi 订阅配额接口由官方客户端使用，并非稳定公开的第三方 API；若某来源接口失效，卡片会如实报错，绝不拿旧数据冒充实时读数。详见[安全与局限](docs/security.md)。

---

## 架构与目录结构

```text
app/                  网页仪表盘、BurnRings 前端组件与云端 API 路由
app/display/          外接常亮小屏视图（/display，适配 480×320 / 800×480）
apps/macos-menu-bar/  原生 SwiftUI macOS 应用（主窗口、刘海面板、菜单栏、首次引导）
apps/macos-widget/    macOS WidgetKit 桌面小组件（小/中/大）
bin/                  命令行入口（`burnrings`）
collector/            本地采集器（127.0.0.1:4317）、SQLite 历史、出站审计器
collector/providers/  各服务商适配器与注册表
collector/league/     BurnBoard 本地统计引擎、国际只读榜与前端页面
league/               可选 Cloudflare Worker + D1 后端（云同步与 BurnBoard 社区榜）
worker/               可选自部署 Cloudflare 云端仪表盘 Worker
worker/resets/        可选 NextReset 公共重置动态 Worker
lib/                  快照脱敏、白名单校验与访问认证
scripts/              构建、签名、截图生成与服务商配置脚本
tests/                单元测试、安全测试、npm 包校验与构建产物测试
```

### 轮询、休眠与可靠性

Mac 应用每 60 秒轮询自带采集器；采集器对每个上游服务商最多每 5 分钟请求一次，遇 HTTP 429/5xx 自动指数退避，并在电脑睡眠唤醒时自动重置无响应等待，不产生假冷却。节奏预测与告警线思路借鉴自 CodexBar，详见 [docs/attribution.md](docs/attribution.md)。

### 外接常亮小屏、自托管云端与扩展服务商

- **桌面常亮小屏：** 访问 `/display` 即可在 480×320 / 800×480 副屏上每 8 秒自动翻页，支持全屏与 Wake Lock（[部署指南](docs/external-display.md)）。
- **自托管 Cloudflare 仪表盘：** 通过 Bearer Token 将脱敏快照推送到你自己的 Cloudflare Worker + D1，并用独立访问码查看（[部署配置](docs/configuration.md)）。
- **新增服务商**时需核对发现逻辑、CLI 配置、桌面字段、翻译、隐私和测试。详见[开发契约](docs/provider-development.md)。

---

## 文档

除 macOS 使用指南外，以下进阶文档目前以英文为主：

- [macOS 使用指南（逐页详解）](apps/macos-menu-bar/README.zh-CN.md) · [English Guide](apps/macos-menu-bar/README.md)
- [BurnBoard 排行榜与隐私说明](docs/league.md)
- [云端同步与无密码认证架构](docs/cloud-sync.md) · [无界面 Agent](docs/headless-agent.md)
- [协作指南](AGENTS.md) · [设计规范](DESIGN.md)
- [整体架构与数据流](docs/architecture.md)
- [配置与 Cloudflare 部署指南](docs/configuration.md)
- [外接副屏与 Kiosk 模式](docs/external-display.md)
- [macOS 打包、签名与 Homebrew](docs/macos-release.md)
- [Provider 适配器开发契约](docs/provider-development.md)
- [安全模型与信任边界](docs/security.md) · [安全策略](SECURITY.md)
- [出处说明](docs/attribution.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
- [路线图](docs/roadmap.md) · [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md)

---

## 参与贡献与商标说明

欢迎提交 PR —— 尤其是具备可靠数据源的新服务商适配器、脱敏测试夹具、无障碍与小屏体验优化，以及多语言润色。提交前请运行 `npm run check` 与 `git diff --check`，详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [行为准则](CODE_OF_CONDUCT.md)。

内置服务商图标来自 [`@lobehub/icons-static-svg` 1.94.0](https://github.com/lobehub/lobe-icons)（MIT），本地存储。各产品名称与商标归对应所有者所有。BurnRings 与 OpenAI、Anthropic、xAI、Google、Meta、Moonshot AI、DeepSeek、OpenRouter、OpenCode、GitHub、Cloudflare、CodexBar、Lobe Icons、ccusage、Tokscale、Viberank、clawdboard、SI Resets、AI Resets、codex-reset.com 均无关联。

## 许可证

[MIT](LICENSE)
