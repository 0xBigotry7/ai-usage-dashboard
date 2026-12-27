# BurnRings

> 原 **BurnRings** — 本地优先的 AI 额度圆环、**BurnBoard** 排行榜与 **NextReset** 重置日历。

[![CI](https://github.com/0xBigotry7/ai-usage-dashboard/actions/workflows/ci.yml/badge.svg)](https://github.com/0xBigotry7/ai-usage-dashboard/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/0xBigotry7/ai-usage-dashboard)](https://github.com/0xBigotry7/ai-usage-dashboard/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 22.13+](https://img.shields.io/badge/Node.js-22.13%2B-5FA04E.svg)](package.json)
[![macOS 14+](https://img.shields.io/badge/macOS-14%2B-111111.svg)](apps/macos-menu-bar/README.zh-CN.md)

**一眼看清每个 AI 订阅还剩多少：配额窗口、重置倒计时、余额、真实 token
用量 —— 全部在本机采集，按你的方式呈现。**

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/zh-Hans/overview-light.png">
  <img src="docs/images/zh-Hans/menu-bar-overview.png" alt="macOS 窗口：左侧是来源列表，右侧是一排卡片，每道限额画成一个环，下方是按量付费余额" width="880">
</picture>

*图为 macOS 应用的离线演示，图中数字全部是虚构的。*

[English](README.md) · [快速开始](#快速开始) · [macOS 应用](#macos-应用) ·
[BurnBoard](#burnboard) · [支持的来源](#支持的来源) · [文档](#文档)

每个 AI 编程工具都把用量藏在不同的地方。本工具在你自己的机器上读取它们，
用三种界面呈现同一份诚实的数据：

- **macOS 应用**（需 macOS 14 或更高版本）—— 含重置日历的独立窗口、从刘海展开的
  面板、菜单栏弹窗和桌面小组件，支持八种语言；
- **浏览器仪表盘** —— 配额环、额度时间珠、重置倒计时、余额、分层 token 视图、历史趋势；
- **常亮小屏** —— 专为 480×320 / 800×480 副屏设计的 `/display` 视图。

开箱即支持 **OpenAI Codex、Claude Code、Grok Build、Antigravity、Kimi Code、
OpenCode Go、GitHub Copilot、OpenAI API、OpenRouter、DeepSeek**，另有一张手动
填写的 Meta Muse 卡片，并提供文档化的快照协议，可以接入其他任何来源。

除非你主动开启云同步，或自己提交 League 成绩，用量数据不出你的机器：采集器
只监听 `127.0.0.1`，向各家自己的工具或计费接口询问数字，不会导出消息内容，凭证
也不会进入仓库或浏览器。

## 哪些数据留在本机

各家的命令行工具和计费接口会向相应服务商验证身份。浏览器和可选的云同步服务
收不到服务商凭据。本机 API 没有密码，同一台电脑上的其他用户和程序也能读取
用量。共用电脑请先了解[本机 API 的访问范围](docs/security.md#network-boundaries)。

- **默认只在本地运行。** 采集器只绑定 `127.0.0.1`，并拒绝非本机 `Host`
  头的请求（`collector/server.mjs`）。没有遥测，也没有统计上报。读取额度时，
  采集器只联系你在用的服务商。macOS 应用另外每天向 GitHub 查询一次最新版本；
  不需要的话，在「通用 › 有新版本时」里选「仅手动」。macOS 应用的「联网查看重置动态与预测」
  默认关闭。BurnBoard 也默认关闭，从 tokscale.ai、viberank.app 和 clawdboard.ai
  下载[公开榜单](docs/league.md#global-board)之前会先问你。
- **由各家自己的工具去问。** Claude Code、Codex、Grok Build 和 Antigravity
  都能报告自己的用量。告诉采集器工具在哪里，它就运行该工具并读取结果；登录
  和续期都由工具自己负责。没有指定 Codex 工具时，采集器会读取 Codex 已保存的
  登录信息，但从不改写，也只发给 OpenAI。这里没有登录界面；读取用量不会发送
  提示词，因此不消耗额度。
- **key 只存在你自己的文件里**，在仓库之外，权限 `0600`：
  `~/.usage-hub/env`；在 macOS 应用里填写的 key 则存于
  `~/.usage-hub/desktop-connections.json`。凭证绝不会进入浏览器、日志或历史
  数据库。
- **会话日志只取数字。** Codex/Claude Code 解析器只留下 token 计数、
  模型名和会话关系元数据 —— 提示词和回复的正文不会被保存、导出或展示
  （`collector/session-log-estimate.mjs`、`collector/claude-session-log.mjs`）。
- **云同步默认关闭**，即使开启，云端接口也只接受严格字段白名单 ——
  数字用量、重置时间、展示元数据。白名单里没有放 OAuth token、API key、
  主机名、文件路径、提示词或原始日志的字段（`lib/remote-usage.ts`，有测试
  守护）；错误信息里的本机路径和邮箱地址，发出之前就会去掉
  （`collector/outbound-snapshot.mjs`）。

## 快速开始

已发布的 npm 包支持 macOS 和 Linux，需要 Node.js 22.13 或更高版本。在终端运行下面两条命令。

```bash
node --version
npx ai-usage-hub@latest
```

终端会显示仪表盘地址，浏览器会打开 <http://localhost:3000>。使用时保持终端运行，
按 **Ctrl-C** 停止。若想自己打开浏览器，用 `npx ai-usage-hub@latest --no-open`。
如果 3000 端口已占用，可改用 `PORT=3100 npx ai-usage-hub@latest`。采集器请保留
默认地址 `127.0.0.1:4317`（若端口冲突可用 `USAGE_HUB_PORT` 改端口，本地网页服务会自动透传给页面）。
在终端里也可以随时运行 `npx ai-usage-hub status [--json]` 查看实时额度，或运行
`npx ai-usage-hub doctor [--json]` 做只读健康诊断。

<img src="docs/images/web-dashboard.png" alt="网页仪表盘：一行来源、今日 token 总量，每个订阅一张卡片，周限额画成环，每道限额一条进度条" width="880">

*网页仪表盘，图中数据是虚构的。*

### 从源码运行

锁定的构建工具需要 Node.js 22.19 或更高版本，建议使用 24.x。先退出已运行的
采集器，包括 Mac 应用自带的那一个。

```bash
git clone https://github.com/0xBigotry7/ai-usage-dashboard.git
cd ai-usage-dashboard
npm ci
npm run local
```

打开 <http://localhost:3000>。已登录的 Codex CLI 或已有的 Claude Code 日志
可以提供首批读数。Claude Code 默认显示 token 计数，查看套餐限额还需
[指定可执行文件](docs/configuration.md#subscription-quota-opt-in)。
如果页面没有数据或已安装 Mac 应用，见[首次运行、更新与移除](docs/configuration.md#first-run-updates-and-removal)。

可选服务商各一条命令，不需要克隆仓库：

```bash
npx ai-usage-hub configure kimi                 # Kimi Code API key
npx ai-usage-hub configure openai-api           # 或 openrouter / deepseek / opencode-go / github-copilot
```

在源码目录里，对应的命令是 `npm run configure:kimi` 和
`npm run configure:provider -- openai-api`。

## macOS 应用

```bash
npx ai-usage-hub@latest menubar   # Apple 芯片，macOS 14+
```

如果 `/Applications` 里已有应用，命令会直接打开它。否则会在 `~/Applications`
安装或升级。下载版采用 ad-hoc 签名，首次打开前请了解[签名与分发限制](docs/macos-release.md)。
Intel Mac 也可以使用网页版。

要在自己的 Mac 上编译，请在上面的源码目录中使用 Swift 工具链和 macOS SDK。

```bash
npm run build:menubar
open "dist/AI Usage Dashboard Menu Bar.app"
```

应用自带采集器，并会替你启动。需要 macOS 14 或更高版本，以及 Node.js 22.13+
（Homebrew、nvm、mise、asdf、fnm 安装的都能自动找到，也可用
`USAGE_HUB_NODE` 指定）。把应用拖进 `/Applications`，打开「通用 › 登录时启动」即可常驻。自己
构建和使用不需要付费的 Apple Developer 会员；构建出来的是 ad-hoc 签名，要分发
给别人，请先读 [macOS 打包与签名](docs/macos-release.md)。

在源码目录里运行 `npm run menubar -- --demo` 即可离线体验模拟数据，无需账号或采集器。

### 重置日历与额度时间珠

环上的小圆点代表匀速使用时应剩的额度，悬停可查看差值。例如一周过半时还剩 40%，
说明已比匀速多用 10 个百分点。可以在「设置 › 外观 › 显示额度时间珠」关闭。
网页版的开关在「Manage › Time markers on rings」。只有日期、缺少具体时刻的额度不画时间珠。
月度账期缺少起点时，按 30 天估算的数值会标「约」。

「[重置日历](apps/macos-menu-bar/README.zh-CN.md#重置日历)」显示账号的下次刷新时间和本机近 30 天观测到的提前恢复，只需本机历史即可使用。
「设置 › 通用 › 联网查看重置动态与预测」默认关闭。开启后，采集期间约每 5 分钟读取一次
[公共数据](worker/resets/README.md)。服务端能看到 IP 地址，收不到账号、用量或凭据。
平台预测覆盖未来 24 或 48 小时，个人倒计时仍以服务商返回的账号读数为准。

当多个来源核对过的 Codex 公告评分达到 90%，预告截止时间在未来 48 小时内且早于正常周额度刷新时，
圆环上会出现金色菱形。评分描述的是公告可信度。某个账号确认提前恢复后，会单独收起它的标记。
预告到期、公告读取失败或平台已有外部观测时，标记也会消失。请查看账号读数确认额度是否到账。

运行 `npm run menubar -- --demo --demo-reset-feed` 可离线查看模拟公告。
已发布版本的功能见[更新日志](CHANGELOG.md)。

### 卡片只画会让你停下来的限额

一个环就是一道会让你停工的限额，画的是**还剩多少**。一个套餐既有每周限额、又有
5 小时限额，就画两个环。用量过了告警线，对应的环变红。表盘下方有一根进度条，
倒数到下一次重置。

- 点环或点行，选择进度条倒数哪一道限额。
- 拖动各行可以排序：排第一的用大数字显示，也决定主表盘。
- 长按卡片可以移动位置。
- 卡片底部的小圆点用来切换表盘的摆法。
- DeepSeek、OpenRouter 这类充值余额单独列成一条，附上大约还能用几天，
  不会硬凑成百分比。

### 刘海下面的面板

<img src="docs/images/zh-Hans/notch-panel.png" alt="展开的刘海面板：黑底上一排五张卡片，下方是按量付费余额" width="880">

把指针停在刘海上，所有卡片就会落下来，别的应用全屏时也可以。收起时，面板可以在
刘海两侧轮流显示各个套餐。没有刘海的屏幕有单独的设置。面板默认关闭，在
「其他入口 › 刘海面板」里打开。

### 每个来源一页

<img src="docs/images/zh-Hans/source-detail.png" alt="Claude Code 页面：表盘、每道限额及其重置时间、七天趋势和今日 token" width="880">

窗口左侧列出全部页面：总览、各个来源、按量付费、Token 用量、历史趋势、重置日历和设置。
来源页里有每道限额、照当前速度到周期末会用掉多少、一天／一周／一月的走势，以及
这台 Mac 上记录到的 token。

<details>
<summary>历史趋势页</summary>

<img src="docs/images/zh-Hans/history.png" alt="历史趋势页：每个来源一张图，每道限额一条线，另有告警线" width="880">

</details>

### 其他功能

- **同一服务的多个账号**叠成一摞卡片，各自通过自己的登录目录或 key 读取。见
  [同一来源的多个账号](docs/configuration.md#several-accounts-of-one-source)。
- **桌面小组件**有大中小三种尺寸；喜欢菜单栏的，可以打开**菜单栏图标**和弹窗。
- **八种语言**：英文、简体中文、繁体中文、日文、韩文、阿拉伯文（从右到左排版）、
  西班牙文、法文。跟随系统或自行选择，深色浅色都支持。
- **每个来源可选采集方式**：只读本地数据、主动查询账户，或优先用本地数据、过期
  再查询。见[采集方式](apps/macos-menu-bar/README.zh-CN.md#选择采集方式)。
- **更新由你决定**：提醒、自动安装，或只在你点的时候检查。自己构建的版本不会被
  自动替换。
- **一个总开关**：点边栏底部的开关，应用自带的采集器随即停止；在你重新打开之前，
  应用什么都不读。

每一项的细节见 [macOS 使用指南](apps/macos-menu-bar/README.zh-CN.md)。

## BurnBoard

一个可选页面，把你的 token 用量整理成可以对比的报告。默认关闭，需要时在 Mac 应用的
「设置 › 通用」或网页的「Manage」面板里打开。

- **你自己的用量。** 读取这台机器上 Codex、Claude Code、Kimi Code 和
  Antigravity CLI 的日志（包括压缩过的 Codex 日志），按来源或模型显示任意 UTC
  日期范围内含缓存的 token 总量。日志轮换之后，每天的计数仍
  [保留在本机](docs/league.md#local-history)。可以导入你其他设备的报告，卡片可以存成
  PNG，上面还有一个[称号](docs/league.md#titles)，共 24 种。
- **国际总榜只读。** 你同意之后，League 才会每天从 Tokscale、Viberank 和
  clawdboard 各下载一次公开榜单，看看你这个月会排在哪里。名次是在本机算出的
  估计。这些网站能看到你的 IP 地址，但收不到任何用量。可以在「下载设置」里暂停。模型库离线可用。
- **参与与否另行选择。** [社区榜](https://league-api.sailinglabs.ai/)默认只读。
  公开化名、邀请制圈子和提交成绩各自单独选择，每次提交发出之前都会先给你过目。
- **赛季与卡片。** 日赛季和月赛季保留你的本地名次历史，以及前 1%、5%、10% 徽章。
  挑战卡带有指向安装指南的二维码，朋友可以先在本地对比，不必提交成绩。

细节见 [BurnBoard](docs/league.md)，以及
[数据来源和别人能看到什么](docs/league.md#explore-league)。

---

# 细节

## 数字如何保持诚实

四个概念始终分开、分别标注，绝不混在一起算：

- **配额（quota）** —— 服务商返回的百分比与重置时间；
- **官方 API 用量** —— 文档化计费接口返回的精确 token/积分；
- **观测 token** —— 从本地 CLI 会话日志读出的计数器；
- **token 等价值** —— 你自己配置的容量 × 配额百分比。

总览分三个独立层（今日已记录、本订阅周期已记录、配额换算）。没有观测
来源的服务商显示为「不可用」，而不是伪造的零；估算出的重置时间会明确标注
「估算」。

## 支持的来源

| 来源 | 限额从哪里来 | 显示的用量 | 登录由谁保管 |
| --- | --- | --- | --- |
| OpenAI Codex | `codex app-server`；没有指定时用 CLI 已保存的登录 | 本地会话日志；可选配额换算 | Codex CLI。只读它的文件，从不写入 |
| Claude Code | Claude Code 自己的 `get_usage` 请求，需先[指定可执行文件](docs/configuration.md#subscription-quota-opt-in)。Fable 每周限额随它一起读取，画在同一张卡片上 | 本地会话日志，今日与近 7 天 | Claude Code |
| Grok Build | `grok` 命令行工具 | — | Grok CLI |
| Antigravity | `agy usage` | — | Antigravity CLI |
| Kimi Code | API key，或未过期的 CLI 会话 | 可选配额换算 | 你的 key，存于 `0600` 文件 |
| OpenCode Go | [文档化的用量接口](https://opencode.ai/docs/console/go/) | — | 你的 key，存于 `0600` 文件 |
| GitHub Copilot | 文档化的 AI Credits 计费接口 | 每月积分，对比你设的上限 | 细粒度 token，仅 `Plan: read` |
| OpenRouter | 文档化的 current-key 接口 | 该 key 的花费、上限与重置周期 | 你的 key，存于 `0600` 文件 |
| DeepSeek API | 文档化的余额接口 | 仅余额，不虚构配额窗口 | 你的 key，存于 `0600` 文件 |
| OpenAI API | — | 分模型的精确 7 天 token 与请求数 | 组织 admin key，存于 `0600` 文件 |
| Meta Muse | 你在 `/muse` 表单里手动填写的数字 | — | 无 |
| 自定义快照 | 任何输出规范化 schema 的采集器 | 任意规范化方式 | 云端只接受严格的字段白名单 |

Codex 与 Kimi 的配额接口是官方客户端在用、但没有对第三方文档化的接口；各家命令行
工具的用量请求也可能随版本变化。某个来源读不到时，卡片上会直说，不会把旧读数当成
当前读数。详见[安全与局限](docs/security.md)。

Codex、Claude Code、Grok Build、Antigravity 和 Kimi Code 也可以只读本机已有的
数据，不去查询账户。见[选择采集方式](apps/macos-menu-bar/README.zh-CN.md#选择采集方式)。

## Token 与用量方式

**官方 API 用量。** OpenAI Organization Usage 返回按模型分组的精确
token 与请求数；GitHub 返回 AI Credits，OpenRouter 返回 key 花费，
DeepSeek 返回账户余额。这些数值绝不换算成订阅配额。

**配额换算。** `估算 token = 周配额已用百分比 × 你配置的周容量`。
没有内置容量 —— 不校准就只显示百分比：

```bash
npx ai-usage-hub configure capacity kimi 10000000   # 或 codex；传 "clear" 清除
npm run configure:capacity -- kimi 10000000         # 同上，在源码目录里运行
```

**本地 CLI 日志。** Codex 与 Claude Code 适配器只取本地 JSONL 里的
token 计数器、模型名和会话关系元数据 —— 绝不取提示词或回复的正文。Codex
记录的是累计值，因此按增量累加；fork/续接会话重放祖先历史时会先剔除匹配
前缀，子代理的工作不会把父会话用量翻倍。Claude Code 按消息记录用量，同一条
消息记了两次也只算一次。`totalTokens = inputTokens + outputTokens`；缓存
输入与推理输出作为子集标注，不重复相加。此方式只覆盖本机。可用
`USAGE_HUB_CODEX_LOG_ESTIMATE=off` 或 `USAGE_HUB_CLAUDE_LOG_ESTIMATE=off`
关闭。

## macOS 应用如何保持更新

应用每 60 秒读一次自带的采集器。采集器对每个来源最多每 5 分钟问一次；请求失败时，
3 秒后再试一次（服务商返回 HTTP 429 时不再试），仍不成功就把间隔从 2 分钟逐步拉长到 30 分钟。电脑睡眠期间或刚唤醒时没有
得到回应的请求不算数；因请求无回应而进入的等待，唤醒后立即结束并重新读取。服务商返回的
HTTP 429 或 5xx 则是明确的答复，间隔照常等满。命令行工具不会把这类状态码传回来，所以
通过它读取的来源，等待同样在唤醒时结束。采集器意外退出时，应用会把它重新启动。

只有限额带有真实的周期和重置时间，才会显示用量节奏预测。通知需手动开启，以你设定
的告警线为准，每道限额每个周期只提醒一次。节奏与通知的设计借鉴自 CodexBar，见
[出处说明](docs/attribution.md#codexbar-implementation-review)。

## 外接常亮小屏

`/display` 在 480×320 与 800×480 下无需滚动，每 8 秒自动翻页，支持
全屏与屏幕常亮（Wake Lock）。见[外接屏与 kiosk 部署](docs/external-display.md)。

## 可选云端仪表盘

可部署到 Cloudflare Workers + D1：采集器通过 bearer 保护的接口推送
脱敏后的快照；查看者使用独立访问码。云端 schema 只接受数值用量与展示
元数据，没有放 OAuth token、API key、主机名、文件路径、提示词或原始日志的
字段。见[配置与部署](docs/configuration.md)。

## 新增服务商

本地适配器在 `collector/providers/index.mjs` 注册，只需返回一个规范化
provider 对象，所有界面自动适配。动手前请读
[Provider development](docs/provider-development.md) —— 新适配器应带来
可信的新能力，而不只是一个 logo。

## 目录结构

```text
app/                  仪表盘与云端 API 路由
app/display/          外接常亮小屏
collector/providers/  各来源的适配器与注册表
collector/league/     BurnBoard：本地报告与公开榜单
collector/            历史记录与 token 估算
lib/                  快照脱敏与查看者认证
db/ + drizzle/        D1 表结构与迁移
worker/               Cloudflare Worker 入口
worker/resets/        独立部署的可选公共重置服务
league/               League 社区榜的可选服务端
bin/                  `ai-usage-hub` 命令
scripts/              本地配置与构建脚本
apps/macos-menu-bar/  原生 macOS 应用：窗口、刘海面板、弹窗
apps/macos-widget/    桌面小组件
tests/                规范化、估算、安全与渲染测试
```

## 文档

除 macOS 使用指南外，以下文档目前只有英文版。

- [macOS 使用指南](apps/macos-menu-bar/README.zh-CN.md)
- [BurnBoard](docs/league.md)
- [架构与数据流](docs/architecture.md)
- [重置判断、预测口径与数据来源](docs/architecture.md#account-resets-and-public-forecasts)
- [外接屏与 kiosk 部署](docs/external-display.md)
- [macOS 打包、签名与 Homebrew](docs/macos-release.md)
- [配置与 Cloudflare 部署](docs/configuration.md)
- [Provider 开发](docs/provider-development.md)
- [安全模型与局限](docs/security.md)
- [出处说明](docs/attribution.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
- [路线图](docs/roadmap.md) · [更新日志](CHANGELOG.md) · [参与贡献](CONTRIBUTING.md)

## 状态与商标

早期开源项目，缺什么就如实空着：读不到的配额窗口就显示为缺失。内置
服务商图标来自 [`@lobehub/icons-static-svg` 1.94.0](https://github.com/lobehub/lobe-icons)
（MIT），本地存储。产品名称与 logo 归各自所有者。本项目与 OpenAI、
Anthropic、xAI、Google、Meta、Moonshot AI、DeepSeek、OpenRouter、OpenCode、
GitHub、Cloudflare、CodexBar、Lobe Icons、ccusage、Tokscale、Viberank、
clawdboard、SI Resets、AI Resets、codex-reset.com 均无关联。

## 许可证

[MIT](LICENSE)
