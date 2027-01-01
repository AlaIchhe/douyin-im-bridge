# Configuration Reference

Configuration is validated at startup by Zod 4 (`BridgeConfigSchema` in `src/config.ts`). Start from [`config.example.json`](../config.example.json).

## Environment Variable Overrides

| Variable | Overrides |
| --- | --- |
| `DOUYIN_BRIDGE_CONFIG` | Path to `config.json` |
| `DOUYIN_DATA_DIR` | `dataDir` |
| `DOUYIN_CDP_URL` | `douyin.cdpUrl` |
| `DOUYIN_OWNER_UID` | `douyin.ownerUid` |
| `DOUYIN_AUTH_MODE` | `douyin.authMode` (`cdp` or `cookie-file`) |
| `DOUYIN_COOKIE_FILE` | `douyin.cookieFile` |
| `WEBHOOK_TOKEN` | `adapters.webhook.token` |
| `WEBHOOK_PORT` | `adapters.webhook.port` |
| `TELEGRAM_BOT_TOKEN` | `adapters.telegram.botToken` |
| `DISCORD_BOT_TOKEN` | `adapters.discord.botToken` |

## `douyin`

- `cdpUrl`: Chrome DevTools Protocol endpoint (default `http://127.0.0.1:33818`).
- `authMode`: `"cdp"` (default single-login SSO) or `"cookie-file"`.
- `sendMinIntervalMs`: Minimum delay between consecutive outbound CDP dispatches (default `2000`).
- `verifyDelivery`: Verify each sent message via SDK `getChatHistory` readback (default `true`).
- `allowScrollSearch`: Incrementally scroll the web conversation list if a friend is below the fold (default `true`).

## `adapters`

Enable one or more adapters simultaneously by setting `"enabled": true`:

- **`webhook`**: HTTP REST (`GET /health`, `GET /friends`, `GET /history`, `POST /send`, `POST /command`) + HMAC-SHA256 outbound webhook + `/ws` bidirectional WebSocket.
- **`telegram`**: Long-polling Bot API. Set `useTopics: true` in a Forum-enabled supergroup for automatic 1-friend ↔ 1-topic mapping, or `false` for quote-reply / `/chat` mode.
- **`onebot11`**:
  - `mode: "bridge-client"`: Connect to NapCat / Lagrange / LLOneBot (`wsUrl`, `targetType`, `targetId`).
  - `mode: "onebot-server"`: Expose Douyin IM directly as a standard OneBot v11 WS server (`serverHost`, `serverPort`, `accessToken`) for Koishi, NoneBot2, AstrBot, or OpenClaw.
- **`discord`**: Bot token + `channelId`. Enable `useThreads: true` for 1-friend ↔ 1-thread mapping.
- **`feishu`**: App ID/Secret + `receiveId` + local HTTP callback server (`im.message.receive_v1`).
- **`qqOfficial`**: Official QQ Bot AppID/Secret + `openid` with WebSocket Gateway inbound (`wsEnabled: true`, default `GROUP_AND_C2C` intent `1 << 25`) and optional HTTP C2C callback server (`callbackPort`). Set `shareMediaAutoSend: true` to resolve Douyin share cards (videos and 图文) through the logged-in Chromium CDP session and forward the downloaded media to the QQ C2C chat; files at or above 5MB use the official QQ Bot SDK chunked upload, and files over QQ's per-type size limits are skipped after sending the title/link.

With QQ `shareMediaAutoSend` enabled, shared comments forward the comment text, any available comment image, and the original post (video or photos). A missing comment image does not prevent forwarding the post.

### Sending files to Douyin

Send one nonempty file at a time (up to 25 MiB, subject to platform limits). Use `/chat` or reply to a mapped message before sending a Telegram document, Discord attachment, Feishu file, QQ file or OneBot file. The bridge uses the supplied filename or `attachment.bin` when missing. Captions are not forwarded. Check Douyin history before retrying an unconfirmed upload.

- OneBot `send_private_msg`: `[{"type":"file","data":{"name":"notes.txt","file":"base64://YWJj"}}]` or `[CQ:file,name=notes.txt,url=https://example.org/notes.txt]`. In bridge-client mode, file IDs require `get_file` to return a download URL.
- Webhook `/send` or WebSocket send payload: `{"uid":"200","fileName":"notes.txt","fileBase64":"YWJj","dryRun":true}`. For larger files replace `fileBase64` with `"mediaKind":"file","mediaUrl":"https://example.org/notes.txt"`. HTTP JSON bodies are limited to 16 MiB including Base64 overhead. URLs must be public HTTPS; local paths are not supported.

## `plugins`

- **`dailySpark`**: `windowStart` / `windowEnd` (`HH:MM`, local timezone via `timezoneOffsetHours`), `defaultMessage`, `minJitterMs`, `maxJitterMs`, `friends: [{ uid, message }]`. Can also be toggled and edited live via `/spark` commands.
- **`authAlert`**: `checkIntervalMs` (default 5 min) and `cooldownMs` (default 1 hour).
