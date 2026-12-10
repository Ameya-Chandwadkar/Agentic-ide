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

## Phase 1

10. **Tool specs are generic in `packages/llm`.** `ToolSpec = { name, description, argsSchema }`;
    the concrete tools live in `packages/agent` (Phase 2). The envelope schema is built from
    whatever specs the caller passes.
11. **Envelope = `{thought, action: {tool, args} | {final}}`** as zod
    `union([discriminatedUnion('tool', …), {final}])`, sent to the server as a draft-7 JSON schema.
    The schema is cleaned before sending: no `$schema`, no ±`MAX_SAFE_INTEGER` bounds that zod adds
    to `.int()` (they bloat llama.cpp grammars), single-member `oneOf`/`anyOf` unwrapped.
12. **Overlong `thought` is truncated, not re-prompted.** It's a deterministic repair
    (`truncate_thought`), alongside strip code fences → extract first balanced `{}` → remove
    trailing commas.
13. **Union validation errors are expanded** into the most plausible branch (fewest missing-key
    errors) so the re-prompt says `action.args.path: expected string, received number` rather than
    zod's bare `action: Invalid input`.
14. **Native tool-calling semantics.** Strategy `auto` picks native when `/api/show` reports the
    `tools` capability, else the envelope. In native mode the first tool call is the action (one
    per turn), the reply text is the thought, plain text with no call is the final answer, and an
    envelope written as text is accepted too. Invalid calls are answered with `role: tool` error
    messages (one per call id) before retrying, as OpenAI-style servers require.
15. **Re-prompt budget:** 1 attempt + 2 repairs = at most 3 model calls per step; every repair is
    reported through `onRepair` (kinds `deterministic`, `reprompt`, `failed`).
16. **Timeouts:** discovery calls (`/api/tags`, `/api/show`, `/v1/models`) time out after 10 s;
    streaming chat has no total timeout because loading/swapping a model can take minutes —
    callers cancel with an `AbortSignal` (Stop button).
17. **OpenAI-compatible limits:** `numCtx`, `numThread`, `keepAlive` and `think` are ignored (fixed
    at server load time); `show()` can't report context length or tool support, so it reports only
    `completion` (or `embedding`) and the envelope strategy is used. JSON-schema output uses
    `response_format: {type: 'json_schema', strict: true}` (supported by llama.cpp server and
    LM Studio).
18. **Model auto-selection:** skips embedding models, ranks coder families (qwen-coder, devstral,
    deepseek-coder, codestral, …) before general ones, and within a family picks the largest model
    that fits the 10 GB weight budget; if nothing fits, it uses the best over-budget model and says
    so. `foo` and `foo:latest` are treated as the same model.
19. **`pnpm llm:smoke`** tries Ollama, then OpenAI-compatible servers on `localhost:1234`
    (LM Studio) and `localhost:8080` (llama.cpp); unreachable servers are skipped and the run exits
    0 when none is up.
