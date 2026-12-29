# AGENTS.md

Repository guidance for AI coding agents working on `douyin-im-bridge`.

- **Language & Toolchain**: Strict TypeScript (`tsconfig.json`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`, `noImplicitOverride`), Biome (`biome.json`), Vitest (`vitest.config.ts`), Node.js native `node:sqlite`.
- **Quality Gate**: Always run `npm run check` (`lint` + `typecheck` + `build` + `test`) after code changes.
- **Safety Invariants**:
  - Never send real messages to Douyin friends during tests or diagnostics; use mocks or `--dry-run`.
  - Keep all web DOM / React Fiber selectors isolated in `src/core/web-driver.ts` (`WEB_SELECTORS`).
  - Never bypass recipient `conversationId` double-verification or the empty-draft check in `sendViaWebCdp`.
  - Never commit `config.json`, `data/`, cookies, or SQLite files.
