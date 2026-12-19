# LocalPilot

A desktop coding IDE whose built-in AI agent runs **only on local LLMs** (Ollama, optionally
llama.cpp server / LM Studio). No cloud APIs, no telemetry, no remote model dependencies at runtime.

> Status: **Phase 2 — tools and policy.** `packages/llm` talks to Ollama and OpenAI-compatible
> local servers and turns model replies into validated tool actions. `packages/agent` has the
> sandboxed tools (read/list/grep/edit/write/run command), the approval policy and the reviewable
> change set. The agent loop and IDE panels come in later phases (see `docs/decisions.md`).

## Setting up a new machine (Windows)

Everything needed is in this repo; nothing is assumed to be preinstalled except Windows 10/11
with `winget`. Copy just `install.ps1` to the new machine (it clones the repo itself), or clone and run it from the repo root:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It installs whatever is missing — Git, Node.js LTS, pnpm (pinned), Rust (pinned in
`apps/desktop/src-tauri/rust-toolchain.toml`), VS 2022 Build Tools (C++), WebView2, Ollama — then
runs `pnpm install` and `pnpm build`, and pulls a coder model sized to the machine's RAM (`qwen2.5-coder:7b` on 12 GB+, `3b` on 6-12 GB, `1.5b` below).
Re-running it is safe. Options: `-SkipDesktop` (agent/CLI only), `-SkipModels`, `-SkipBuild`,
`-Models a,b` (models to pull). The Build Tools install shows a UAC prompt.

## Layout

| Path                | What it is                                                              |
| ------------------- | ----------------------------------------------------------------------- |
| `apps/desktop`      | Tauri 2 shell (Rust core in `src-tauri`) + React 18 + Vite UI           |
| `packages/protocol` | Shared zod schemas/types for UI ↔ agent messages                        |
| `packages/llm`      | Local LLM clients (Ollama native, OpenAI-compatible), model router      |
| `packages/agent`    | Agent sidecar: state machine, tools, policy engine; also a headless CLI |
| `docs/`             | Decisions log, eval results, manual test scripts                        |

## Prerequisites (manual setup / macOS / Linux)

- **Node.js ≥ 20.19** and **pnpm** at the version in `package.json` → `packageManager`
- **Rust** via [rustup](https://rustup.rs) (the pinned toolchain installs itself) — only needed for
  the desktop app
- **Windows:** Visual Studio 2022 Build Tools with the "Desktop development with C++" workload, and
  the WebView2 runtime (preinstalled on Windows 11)
- **macOS / Linux:** see the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/)
- **Ollama** running at `http://localhost:11434`, with a coder model, e.g. `ollama pull qwen2.5-coder:3b` (8 GB RAM) or `:7b` (16 GB+)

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
