<p align="center">
  <img src="icon.svg" width="96" height="96" alt="douyin-im-bridge logo">
</p>
<h1 align="center">douyin-im-bridge</h1>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  解耦式双向抖音私信网关 —— 采用 <strong>「协议实时收消息 + Chrome CDP 官方网页发消息」</strong> 混合架构。<br>
  一次浏览器登录，即可双向接入 <strong>Telegram、Discord、OneBot v11（QQ / Koishi / NoneBot2 / AstrBot）、飞书、QQ 官方机器人</strong> 及任意 <strong>Webhook / REST / WebSocket</strong> 客户端。
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/douyin-im-bridge"><img alt="npm 版本" src="https://img.shields.io/npm/v/douyin-im-bridge?color=427ded"></a>
  <a href="https://www.npmjs.com/package/douyin-im-bridge"><img alt="npm 月下载量" src="https://img.shields.io/npm/dm/douyin-im-bridge?color=2f9e44"></a>
  <a href="https://github.com/AlaIchhe/douyin-im-bridge/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AlaIchhe/douyin-im-bridge/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6"></a>
  <a href="https://biomejs.dev/"><img alt="Biome" src="https://img.shields.io/badge/Biome-checked-60a5fa"></a>
  <a href="https://nodejs.org/"><img alt="Node >=22.13" src="https://img.shields.io/badge/node-%3E%3D22.13-2f9e44"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-7461d5"></a>
</p>

<p align="center">
  <a href="#核心特性">核心特性</a> · <a href="#架构原理">架构原理</a> · <a href="#快速开始">快速开始</a> · <a href="docs/configuration.md">配置手册</a> · <a href="docs/commands.md">斜杠指令</a> · <a href="CHANGELOG.md">更新日志</a>
</p>

## 核心特性

- **协议收 + 官方网页 CDP 发 + 历史回查闭环**：复用 `@alemonjs/douyin/sdk` 实时 WebSocket 接收结构化私信，发送走 Chrome CDP 驱动官方抖音网页版绕过第三方协议 `10509` 拦截，并通过 `getChatHistory` 自动回查服务端 `serverMessageId` 确认送达。
- **单次登录（CDP SSO）**：只需在 Chromium（本机或 Docker 内置 noVNC）登录一次抖音网页版，网关自动通过 CDP 提取 Cookie 与当前账号 UID 拉起 IM SDK，彻底告别双套登录态。
- **严格串行出站队列与防串台校验**：多平台并发回复经 `MessageBus` 严格 FIFO 串行限频调度，输入前与回车前双重校验 React Fiber 精确 `conversationId`、域名及空草稿箱。
- **内置 6 个解耦双向适配器**：
  - **Telegram**：原生 `fetch` 长轮询，启动自动注册 `setMyCommands` 菜单，支持 **Forum Topics（1 好友 ↔ 1 话题）** 与引用回复。
  - **Discord**：Gateway v10 + REST，支持 **Thread 一对一** 与引用回复。
  - **OneBot v11（双模式）**：`bridge-client` 连接 NapCat / Lagrange / LLOneBot 实现 QQ 双向互通；`onebot-server` 直接将抖音暴露为标准 OneBot v11 服务端，原生对接 **Koishi、NoneBot2、AstrBot、OpenClaw**。
  - **飞书 / Lark**：租户 Token 自动刷新 + 事件回调服务 + 引用回复。
  - **QQ 官方机器人**：C2C 私聊收发与回调路由。
  - **通用 Webhook / REST / WebSocket**：Bearer 鉴权 REST API（`/health`、`/friends`、`/history`、`/send`、`/command`）、HMAC-SHA256 出站 Webhook 与 `/ws` 实时双向通道。
- **完整 17 个跨平台斜杠指令**：涵盖 `/to`、`/chat`（锁定默认对话）、`/unfocus`、`/history`、`/friends`、`/refresh`、`/alias`、`/mute`、`/dryrun`、`/spark` 全子命令、`/status`、`/whoami`、`/help`，详见 [`docs/commands.md`](docs/commands.md)。
- **可扩展插件体系**：内置 `DailySparkPlugin`（每日窗口内均匀随机抽时、SQLite 持久化、历史防重、好友抖动）与 `AuthAlertPlugin`（掉线/登录失效冷却告警）。

## 架构原理

```text
                   ┌────────────────────────────────────────────┐
  Douyin IM SDK    │  Inbound  (WS 实时收消息 + 历史消息回查)    │
 ─────────────────►│                                            │     ┌── Telegram (Topics / 引用回复)
                   │             douyin-im-bridge               │◄───►├── Discord (Thread / 引用回复)
  Chrome CDP       │  • 单次登录 SSO (CDP Cookie -> IM SDK)     │     ├── OneBot v11 (客户端 & 服务端双模式)
 ◄─────────────────│  • 严格 FIFO 串行队列 + 双重 roomId 校验    │     ├── 飞书 / Lark
  (官方网页 UI)     │  • SQLite 状态库 (映射 / 话题 / 别名 / 静音) │     ├── QQ 官方机器人
                   │  • 插件层 (每日随机续火花 / 掉线告警)        │     └── 通用 Webhook + REST + WebSocket
                   └────────────────────────────────────────────┘
```

## 快速开始

### 方式一：Docker Compose（推荐，内置 Chromium + noVNC）

```sh
git clone https://github.com/AlaIchhe/douyin-im-bridge.git
cd douyin-im-bridge
mkdir -p data && cp config.example.json data/config.json
# 编辑 data/config.json，启用需要的适配器
docker compose up -d
```

1. 在浏览器打开 `http://127.0.0.1:6080/vnc.html`（远程服务器请通过 SSH 隧道转发，切勿直接将 `6080` 暴露公网）。
2. 在内置 Chromium 完成一次抖音网页登录并打开一次私信面板。
3. 网关自动接管并开始双向同步。

### 方式二：本机 Node.js（`>=22.13.0`，推荐 Node 24+）

```sh
npm install --ignore-scripts
npm run build
cp config.example.json config.json

# 只读诊断（检查 CDP、网页登录状态与 SSO Cookie 提取）
npm run doctor

# 查看已同步好友列表
npm run friends

# 无损发送演练（不输入、不发消息，仅校验收件人与空草稿）
node dist/cli.js send --uid <UID或昵称> --text "测试" --dry-run

# 启动双向网关
npm start
```

## 开发与质量门禁

```sh
npm run check   # 一键执行 biome lint + tsc --noEmit + tsc 编译 + vitest 全量测试
```

## 免责声明与安全建议

本项目仅用于**个人跨端消息同步与技术研究**，严禁用于群发营销、骚扰或违反平台条款的用途。请妥善保管 `config.json`、`data/` 及浏览器配置，勿在公网裸露 CDP/noVNC 端口。详见 [`SECURITY.md`](SECURITY.md)。

## 开源协议与第三方版权致谢

本项目基于 [MIT License](LICENSE) 开源。

本项目复用并致谢 `@alemonjs/douyin`（MIT，其核心适配自 `dmmdekkd/karin-plugin-adapter-douyin`，MIT）、`playwright-core`（Apache-2.0）、`ws`（MIT）与 `zod`（MIT）。完整上游版权声明与许可证原文详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
