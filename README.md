<p align="center">
  <img src="icon.svg" width="96" height="96" alt="douyin-im-bridge logo">
</p>
<h1 align="center">douyin-im-bridge</h1>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  Decoupled, bidirectional Douyin private-message gateway built on a <strong>Hybrid Protocol + Chrome CDP</strong> architecture.<br>
  Bridge Douyin IM to <strong>Telegram, Discord, OneBot v11 (QQ / Koishi / NoneBot2 / AstrBot), Feishu, QQ Official Bot</strong>, or any <strong>Webhook / REST / WebSocket</strong> client with a single browser login.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/douyin-im-bridge"><img alt="npm version" src="https://img.shields.io/npm/v/douyin-im-bridge?color=427ded"></a>
  <a href="https://www.npmjs.com/package/douyin-im-bridge"><img alt="npm downloads" src="https://img.shields.io/npm/dm/douyin-im-bridge?color=2f9e44"></a>
  <a href="https://github.com/AlaIchhe/douyin-im-bridge/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/AlaIchhe/douyin-im-bridge/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.typescriptlang.org/"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6"></a>
  <a href="https://biomejs.dev/"><img alt="Biome" src="https://img.shields.io/badge/Biome-checked-60a5fa"></a>
  <a href="https://nodejs.org/"><img alt="Node >=22.13" src="https://img.shields.io/badge/node-%3E%3D22.13-2f9e44"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-7461d5"></a>
</p>

<p align="center">
  <a href="#highlights">Highlights</a> · <a href="#architecture">Architecture</a> · <a href="#quick-start">Quick Start</a> · <a href="docs/configuration.md">Configuration</a> · <a href="docs/commands.md">Slash Commands</a> · <a href="CHANGELOG.md">Changelog</a>
</p>

## Highlights

- **Hybrid Protocol Inbound + Official Web CDP Outbound**: Receives structured private messages in real time via `@alemonjs/douyin/sdk`, while dispatching outbound messages through the official Douyin Web UI over Chrome CDP to bypass third-party protocol send rejections (`status=3, check=10509`) — with automatic `getChatHistory` delivery readback verification.
- **Single-Login CDP SSO**: Log in once inside Chromium (local or bundled Docker + noVNC). The gateway extracts cookies and owner UID directly from Chrome CDP to initialize the IM SDK — no second login required.
- **Strictly Serialized Outbound Queue & Recipient Guards**: All concurrent replies across adapters and plugins pass through a FIFO rate-limited queue with double React-Fiber `conversationId` verification and empty-draft guards so concurrent messages never cross-post.
- **6 Built-in Bidirectional Adapters**:
  - **Telegram**: Native long-polling, automatic `setMyCommands`, Forum Topics (1 friend ↔ 1 topic) & quote-reply routing.
  - **Discord**: Gateway v10 + REST, Thread-per-friend & quote-reply routing.
  - **OneBot v11 (Dual-Mode)**: `bridge-client` (connect to NapCat / Lagrange / LLOneBot) **and** `onebot-server` (expose Douyin IM natively to Koishi, NoneBot2, AstrBot, or OpenClaw).
  - **Feishu / Lark**: Auto-refreshed tenant token + HTTP callback + quote-reply routing.
  - **QQ Official Bot**: C2C private messaging + callback routing.
  - **Universal Webhook / REST / WebSocket**: Bearer-authenticated REST (`/health`, `/friends`, `/history`, `/send`, `/command`), HMAC-SHA256 outbound webhooks, and `/ws` real-time streaming.
- **17 Cross-Platform Slash Commands**: `/to`, `/chat` (pin default friend), `/unfocus`, `/history`, `/friends`, `/refresh`, `/alias`, `/mute`, `/dryrun`, `/spark` (`status|list|add|remove|on|off|send|reroll`), `/status`, `/whoami`, `/help`. See [`docs/commands.md`](docs/commands.md).
- **Extensible Plugin System**: Includes `DailySparkPlugin` (daily uniformly random-time spark scheduler persisted in SQLite with jitter and history-aware skip) and `AuthAlertPlugin` (login-expiry and disconnect broadcast alerts).

## Architecture

```text
                   ┌────────────────────────────────────────────┐
  Douyin IM SDK    │  Inbound  (WS real-time + history verify)  │
 ─────────────────►│                                            │     ┌── Telegram (Topics / Quote-Reply)
                   │             douyin-im-bridge               │◄───►├── Discord (Threads / Quote-Reply)
  Chrome CDP       │  • Single-Login SSO (CDP cookies -> SDK)   │     ├── OneBot v11 (Client & Server)
 ◄─────────────────│  • Serial FIFO Queue + roomId double-check │     ├── Feishu / Lark
  (Official Web)   │  • SQLite Store (map / topics / aliases)   │     ├── QQ Official Bot
                   │  • Plugins (dailySpark / authAlert)        │     └── Webhook + REST + WebSocket API
                   └────────────────────────────────────────────┘
```

## Quick Start

### Option 1: Docker Compose (Recommended, includes Chromium + noVNC)

```sh
git clone https://github.com/AlaIchhe/douyin-im-bridge.git
cd douyin-im-bridge
mkdir -p data && cp config.example.json data/config.json
# Edit data/config.json to enable your desired adapter(s)
docker compose up -d
```

1. Open `http://127.0.0.1:6080/vnc.html` (use an SSH tunnel for remote servers; never expose port `6080` publicly).
2. Log in to Douyin Web once in the bundled Chromium window and open the IM dialog once.
3. The gateway picks up your session automatically.

### Option 2: Host Node.js (`>=22.13.0`, Node 24+ recommended)

```sh
npm install --ignore-scripts
npm run build
cp config.example.json config.json

# Read-only diagnostics (checks CDP, login state, and SSO cookie extraction)
npm run doctor

# Sync & display friend list via CDP SSO
npm run friends

# Non-invasive send verification (never types or sends)
node dist/cli.js send --uid <uid-or-nickname> --text "hello" --dry-run

# Start the bidirectional gateway
npm start
```

## Development & Quality Gate

```sh
npm run check   # Runs biome lint + tsc --noEmit + tsc build + vitest run
```

## Disclaimer

This project is intended solely for **personal cross-platform messaging and technical research**. Do not use it for spam, bulk messaging, or any activity violating Douyin's Terms of Service. Keep `config.json`, `data/`, cookies, and CDP/noVNC ports strictly private. See [`SECURITY.md`](SECURITY.md).

## License & Third-Party Notices

Licensed under the [MIT License](LICENSE).

This project builds on open-source software including `@alemonjs/douyin` (MIT, adapted from `dmmdekkd/karin-plugin-adapter-douyin`, MIT), `playwright-core` (Apache-2.0), `ws` (MIT), and `zod` (MIT). Full upstream copyright statements and license texts are preserved in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
