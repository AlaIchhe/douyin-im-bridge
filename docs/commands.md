# Slash Commands Reference

All adapters share `CommandEngine` (`src/core/commands.ts`). Both `/` and `!` prefixes are supported, and Telegram group suffixes like `/friends@my_bot` are stripped automatically. Telegram also registers all 17 commands natively via `setMyCommands` on startup.

You can also execute any command over HTTP (`POST /command`) or WebSocket (`{ "type": "command", "command": "/status" }`) via the Webhook adapter.

## Messaging & Sessions

| Command | Aliases | Description |
| --- | --- | --- |
| `/to <target> <text>` | `/send` | Send a message to a friend by **alias**, **UID**, or **nickname** (multiline supported). |
| `/chat <target>` | `/use`, `/focus` | Pin a default Douyin friend for the current chat window; plain text messages automatically route to them. |
| `/unfocus` | `/exit`, `/blur` | Unpin the default friend so plain text is no longer auto-sent. |
| `/history [target] [count]` | `/hist` | Fetch 1–20 recent messages with a friend. Omit `<target>` inside a pinned chat or mapped Topic/Thread. |
| `/dryrun <target> <text>` | — | Non-invasive CDP pre-flight check (verifies login, room match, empty draft; never types or sends). |

## Contacts, Aliases & Mute

| Command | Aliases | Description |
| --- | --- | --- |
| `/friends [keyword]` | `/ls` | List synced Douyin friends with aliases and mute tags; filter by UID, nickname, or alias. |
| `/refresh` | — | Force-sync the latest friend list from Douyin. |
| `/alias <target> <alias>` | — | Bind a short single-token alias persisted in SQLite. |
| `/aliases` | — | List all saved aliases. |
| `/unalias <alias>` | — | Remove an alias. |
| `/mute <target>` | — | Suppress inbound forwarding from this friend (still allows `/to` and `/history`). |
| `/unmute <target>` | — | Re-enable inbound forwarding. |
| `/muted` | — | List currently muted friends. |

## Daily Random Spark

| Command | Description |
| --- | --- |
| `/spark` / `/spark status` | Show enable state, time window, friend count, and recent schedules. |
| `/spark list` | List all friends currently in the auto-spark roster and their configured message. |
| `/spark add <target> [msg]` | Add or update a friend in the runtime spark roster (persisted in SQLite). |
| `/spark remove <target>` | Remove a friend from the runtime spark roster. |
| `/spark on` / `/spark off` | Enable or pause daily random spark at runtime without restarting. |
| `/spark send <target> [msg]` | Immediately dispatch a single spark via the serialized CDP queue. |
| `/spark reroll` | Re-roll today's random trigger time (allowed only if today has not run yet). |

## Diagnostics

| Command | Description |
| --- | --- |
| `/help` (`/h`) | Show the full categorized command cheat sheet. |
| `/status` | Show SDK connectivity, Chrome CDP login state, friend count, queue depth, pinned chat, and spark status. |
| `/whoami` | Show current Douyin owner UID, active adapter, pinned friend, and Topic binding. |
