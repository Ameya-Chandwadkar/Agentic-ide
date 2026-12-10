# Decisions

Choices not dictated by the master prompt, with the reason for each. Newest last.

## Phase 0

1. **TypeScript pinned to `~6.0`.** TS 7 (native) is out, but `typescript-eslint` 8.x only supports
   `<6.1`. Revisit when typescript-eslint supports TS 7.
2. **Vitest 4, not 5.** Vitest 5 requires Node ≥ 22; the agent sidecar targets Node 20, and dev
   tooling should run on the same runtime. `@types/node` is pinned to `^20` so Node 22+-only APIs
   fail typecheck.
3. **Minimum Node is 20.19** (not 20.0): Vite 8 and ESLint 10 require `^20.19`.
4. **Packages consume each other through built `dist/`** (`exports` → `dist/index.js` + `.d.ts`)
   rather than TS project references or source-condition tricks. Simplest option; the cost is that
   `pnpm build` must run before cross-package tests/typechecks on a fresh clone. `pnpm -r` runs
   builds in dependency order.
5. **ESM everywhere** (`"type": "module"`, `module: NodeNext`, `.js` extensions in relative
   imports) for the Node packages; the desktop app uses `moduleResolution: Bundler` for Vite.
6. **ESLint flat config at the root** with `typescript-eslint` strict (non type-aware for now),
   `no-explicit-any: error`, `eslint-config-prettier` to keep formatting in Prettier only.
7. **Desktop-only Tauri targets.** Mobile icon sets from `tauri icon` were removed; the app icon
   source is `apps/desktop/app-icon.svg` (regenerate with `pnpm tauri icon app-icon.svg` from
   `apps/desktop`).
8. **CSP is restrictive from day one:** scripts from `'self'` only; `connect-src` limited to
   `'self'`, Tauri IPC and `localhost`/`127.0.0.1` (the agent WebSocket and local model endpoints).
   Will be widened only as needed (e.g. Monaco workers already allowed via `worker-src blob:`).
9. **Tauri bundle identifier** `dev.localpilot.ide`.
