# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.2] - 2027-01-01

### Fixed
- Prefer the main Douyin tab over temporary video and photo pages for chat navigation. Allow slow conversation clicks to complete and verify the actual room after a timeout, without repeating the click or retrying a send. Recipient and empty-draft checks remain mandatory.

## [1.5.1] - 2027-01-01

### Fixed
- With `shareMediaAutoSend` enabled, QQ Official now forwards the original Douyin video or photo post after a shared comment. Missing or unavailable comment images no longer prevent the original post from being forwarded.

## [1.5.0] - 2027-01-01

### Added
- Forward ordinary files to Douyin private chats from QQ Official, Telegram, Discord, Feishu, OneBot v11 and Webhook/WS. The bridge accepts one nonempty file up to 25 MiB, subject to platform limits.
- OneBot supports `file` segments and CQ codes. Webhook/WS accepts `fileBase64` or `mediaKind: "file"` with `mediaUrl` and an optional `fileName`.
- Check filenames, download sources, recipient, draft and upload preview before sending. File delivery confirmation checks new outgoing history for matching file metadata. Check Douyin history before retrying an unconfirmed upload.

### Fixed
- QQ Official no longer treats generic `file` attachments as missing images. Mixed captions require a one-time `/file <code>` confirmation.

## [1.4.0] - 2026-12-31

### Added
- **QQ Official video attachment forwarding**: Supports forwarding QQ C2C MP4 video attachments (`video/*`, `.mp4`/`.mov`/`.m4v`, up to 500 MiB) to Douyin private chats via streaming download (`downloadQqVideo`) and CDP upload, with `/video <code>` confirmation for mixed captions and sanitized attachment logs.
- **Full multi-platform bidirectional media parity**:
  - Added unified `OutboundMedia` in `DouyinGateway` and shared `resolveInboundMedia` / `resolveTargetForExternal` helpers in `BaseAdapter`, plus SSRF-safe external image/video downloaders (`downloadExternalImage`, `downloadExternalVideo`).
  - Added `shareMediaAutoSend` (default `false`) across **Telegram**, **Discord**, **OneBot v11**, **Feishu**, and **Webhook** so every adapter can forward Douyin shared videos, photo posts, comment images (with HEIC-to-JPEG conversion), and stickers (`msgType=5`).
  - Enabled outbound image/sticker and MP4 video forwarding to Douyin from **Telegram** (`photo`/`sticker`/`video`/`animation`/`document`), **Discord** (CDN attachments), **OneBot v11** (message segments & CQ codes in both `bridge-client` and `onebot-server` modes), **Feishu** (`image`/`media`/`file` resources), and **Webhook / WS** (`imageBase64`/`videoBase64`/`mediaUrl`).
  - Unified Bilibili video link progress notifications and media-aware delivery confirmations across all chat adapters.

## [1.3.1] - 2026-12-31

### Fixed
- Normalized string and malformed `createTime` timestamps returned by `@alemonjs/douyin/sdk` across `DailySparkPlugin`, `/history`, and `DouyinGateway` (`normalizeEpochMs`), fixing `Invalid time value` errors that prevented daily spark scheduling from firing.
- Recognized `aweType=0` photo and live-photo share cards (`awemeType=68` / `cover_url` / `content_thumb`) in `parseShareCardMetadata` even when real-time Frontier pushes omit or fall back `messageType`.
- Added 5-second timeouts to `page.evaluate`, `context.cookies`, and `page.close` in `resolveShareMedia` so stalled Douyin pages cannot leak Chromium tabs or block subsequent downloads.

## [1.3.0] - 2026-12-30

### Added
- **Bilibili video forwarding to Douyin DM**: Automatically detects Bilibili video links (`bilibili.com/video/BV...`, `bilibili.com/video/av...`, `m.bilibili.com`, and `b23.tv` short links), downloads 720p MP4 with SSRF-safe public HTTPS redirect validation, caches locally, and uploads as a Douyin private video message via CDP (bypassing Playwright's 50 MiB file transfer cap). Supports `/dryrun` metadata verification.
- **Bidirectional sticker & image forwarding (Douyin ↔ QQ)**:
  - Inbound: Downloads and forwards Douyin sticker messages (`msgType=5`) to QQ when `adapters.qqOfficial.shareMediaAutoSend` is enabled.
  - Outbound: Forwards QQ C2C image/sticker attachments (PNG/JPG/GIF/WebP up to 10 MiB) to Douyin private chats via CDP, with `/image <code>` confirmation for mixed text+image messages.

### Changed
- Simplified QQ forwarded message header to `来自 <friend> ：`.

### Fixed
- Safely map mismatched push `senderUid` values to the known peer UID inside verified 1-on-1 conversations so friend nicknames are preserved instead of falling back to raw numeric IDs.
- Allow trusted Bilibili CDN `302` redirects to public HTTPS edge CDN nodes while blocking private/reserved IPs and non-HTTPS targets.

## [1.2.0] - 2026-12-29

### Added
- Shared comments now show the author, comment text and original post link when available. With `adapters.qqOfficial.shareMediaAutoSend` enabled, QQ receives the comment image instead of the parent video. HEIC comment images are converted to JPEG.
- Show readable summaries for shared comments, dynamic cards and spark companion invitations in forwarded messages and `/history`. Invitations still require action in Douyin.

### Fixed
- Recognize dynamic video shares (`11054`) before applying the generic card fallback, so QQ can forward the video and its link.
- Preserve bracketed card labels such as `[分享视频]` and distinguish HEIC images from MP4 files.

## [1.1.0] - 2026-12-29

### Added
- QQ Official Bot now receives private messages over the WebSocket Gateway, reconnects automatically, and reuses available passive replies.
- Enable `adapters.qqOfficial.shareMediaAutoSend` to forward Douyin video and photo cards to QQ. Files of 5 MiB or more use the official QQ SDK's chunked uploader. This option defaults to `false`.

### Changed
- QQ WebSocket reception defaults to enabled and the HTTP callback port now defaults to `0` (disabled). For callback-only deployments, set `wsEnabled: false` and specify `callbackPort` explicitly.

### Fixed
- Match private chat titles by conversation ID when the SDK returns a UID instead of a nickname. Preserve cached names and retry while Chromium loads.
- Recognize both `itemId` and `item_id` in share cards and preserve full-length numeric IDs in forwarded links.
- Handle stale Chromium profile locks after container restarts.

## [1.0.2] - 2026-12-29

### Security
- Replaced polynomial-backtracking regular expressions in `parseSlashCommand` and `splitFirstToken` (`src/core/commands.ts`) with linear `O(n)` whitespace-index parsing to eliminate ReDoS vectors (`js/polynomial-redos`).
- Sanitized HTTP and WebSocket error responses in `WebhookAdapter` (`src/adapters/webhook.ts`) via static public error codes while keeping raw diagnostic details in server logs (`js/stack-trace-exposure`).
- Clamped remote Discord Gateway `heartbeat_interval` values in `DiscordAdapter` (`src/adapters/discord.ts`) to `[5_000, 300_000]` ms with fallback to `41_250` ms to prevent timer resource exhaustion (`js/resource-exhaustion`).

### Changed
- Upgraded devDependencies: `typescript` to `7.1.2` and `@types/node` to `26.6.12`.
- Added regression test coverage for adversarial whitespace inputs in command parsing (`tests/commands.test.ts`).

## [1.0.1] - 2026-12-29

### Fixed
- Normalized `package.json` `bin` entry to `dist/cli.js` and ensured executable permissions during `npm run build`.

### Changed
- Upgraded GitHub Actions workflows to `actions/checkout@v7`, `actions/setup-node@v7`, `github/codeql-action@v4`, `docker/login-action@v4`, and `docker/build-push-action@v7`.
- Added live npm version & downloads badges to `README.md` and `README.zh-CN.md`.
- Verified end-to-end npm Trusted Publishing (GitHub OIDC + `--provenance`) and GHCR container release pipeline.

## [1.0.0] - 2026-12-29

### Added
- **Hybrid Douyin Gateway** (`src/core/gateway.ts`, `src/core/web-driver.ts`): Real-time private message reception & history readback via `@alemonjs/douyin/sdk`, combined with official Douyin Web UI dispatch over Chrome CDP to bypass `10509` send restrictions.
- **Single-Login CDP SSO**: Extracts session cookies and owner UID directly from a logged-in Chromium instance.
- **Decoupled MessageBus & SQLite Store** (`src/core/bus.ts`, `src/core/store.ts`): Inbound dedup, self-echo anti-loop, muted peer filtering, strictly serialized FIFO outbound queue, and bidirectional `message_map` / `topic_map` / `aliases` persistence.
- **6 Bidirectional Adapters**: Universal Webhook/REST/WS, Dual-Mode OneBot v11 (`bridge-client` & `onebot-server`), Telegram (Forum Topics + quote-reply + auto `setMyCommands`), Discord (Threads + Gateway v10), Feishu/Lark, and QQ Official Bot.
- **17 Cross-Platform Slash Commands** (`src/core/commands.ts`): `/help`, `/status`, `/friends`, `/refresh`, `/to`, `/chat`, `/unfocus`, `/history`, `/alias`, `/aliases`, `/unalias`, `/spark`, `/mute`, `/unmute`, `/muted`, `/dryrun`, `/whoami`.
- **Plugin System**: `DailySparkPlugin` (daily uniformly random-time scheduler with SQLite persistence, jitter, and history check) and `AuthAlertPlugin`.
- **Modern TypeScript Toolchain**: Strict TypeScript (`ES2024`/`NodeNext`), Zod 4 runtime config validation, Biome 2.x linting/formatting, Vitest 5 test suite, multi-stage Dockerfile with noVNC, systemd unit, and GitHub Actions CI/CodeQL/Release pipelines.
