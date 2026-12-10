# LocalPilot

A desktop coding IDE whose built-in AI agent runs **only on local LLMs** (Ollama, optionally
llama.cpp server / LM Studio). No cloud APIs, no telemetry, no remote model dependencies at runtime.

> Status: **Phase 1 — LLM client.** `packages/llm` talks to Ollama and OpenAI-compatible local
> servers, auto-selects a coder model, and turns model replies into validated tool actions with a
> repair loop. The agent and IDE panels are built in later phases (see `docs/decisions.md`).

## Layout

| Path                | What it is                                                              |
| ------------------- | ----------------------------------------------------------------------- |
| `apps/desktop`      | Tauri 2 shell (Rust core in `src-tauri`) + React 18 + Vite UI           |
| `packages/protocol` | Shared zod schemas/types for UI ↔ agent messages                        |
| `packages/llm`      | Local LLM clients (Ollama native, OpenAI-compatible), model router      |
| `packages/agent`    | Agent sidecar: state machine, tools, policy engine; also a headless CLI |
| `docs/`             | Decisions log, eval results, manual test scripts                        |

## Prerequisites

- **Node.js ≥ 20.19** and **pnpm 10** (`npm install -g pnpm@10`)
- **Rust** (stable, via [rustup](https://rustup.rs)) — only needed for the desktop app
- **Windows:** Visual Studio 2022 Build Tools with the "Desktop development with C++" workload, and
  the WebView2 runtime (preinstalled on Windows 11)
- **macOS / Linux:** see the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)
- **Ollama** (for later phases) running at `http://localhost:11434`

## Commands

```sh
pnpm install          # install all workspace dependencies
pnpm build            # build every package (topological order)
pnpm typecheck        # tsc --noEmit in every package
pnpm lint             # eslint across the repo
pnpm test             # vitest in every package
pnpm check            # build + typecheck + lint + format check + test
pnpm format           # prettier --write

pnpm tauri dev        # run the desktop app (Vite dev server on :1420 + Rust shell)
pnpm tauri build      # produce a release bundle
pnpm agent            # run the agent CLI (placeholder until Phase 3)
pnpm llm:smoke        # exercise the LLM clients against any running local model server
```

Workspace packages import each other through their built `dist/` output, so run `pnpm build`
before `pnpm test` / `pnpm typecheck` on a fresh clone.

## Principles

- Zero outbound network calls except to the configured local model endpoint.
- Strict TypeScript, no `any` in public interfaces, tests beside the code they cover.
- Business logic lives in TypeScript; the Rust core stays minimal (window, PTY, sidecar, dialogs).
