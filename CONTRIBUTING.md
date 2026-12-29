# Contributing to douyin-im-bridge

Thank you for helping improve `douyin-im-bridge`!

## Development Setup

Requirements: Node.js `>=22.13.0` (Node 24+ recommended).

```sh
npm install --ignore-scripts
npm run check
```

`npm run check` runs the full quality gate:
1. `npm run lint` (`biome check`)
2. `npm run typecheck` (`tsc --noEmit`)
3. `npm run build` (`tsc -p tsconfig.build.json`)
4. `npm run test` (`vitest run`)

## Adding a New Platform Adapter

1. Create `src/adapters/<platform>.ts` extending `BaseAdapter<YourConfig>`.
2. Add the config schema in `src/config.ts` (`BridgeConfigSchema`) and `config.example.json`.
3. Register the adapter in `src/adapters/index.ts` and export it in `src/index.ts`.
4. Route external messages through `this.handleExternalText({ text, replyToExternalId, topicId, contextId })` so all 17 slash commands, aliases, focus pinning, and mute filters work automatically.
5. Add unit tests in `tests/adapters.test.ts` with mocked network calls (zero live credentials required).

## Updating Douyin Web Selectors

If Douyin Web updates DOM attributes or React Fiber paths, update `WEB_SELECTORS` and `extractRoomIdFromElement` in `src/core/web-driver.ts`, then verify with `npm run doctor` and `node dist/cli.js send --uid <uid> --text "test" --dry-run`.

## Code Hygiene

- Never commit `config.json`, cookies, SQLite databases, or real personal UIDs.
- Keep `THIRD_PARTY_NOTICES.md` updated whenever adding or adapting third-party open-source code.
