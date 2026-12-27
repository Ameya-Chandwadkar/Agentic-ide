# LocalPilot

A desktop coding IDE whose built-in AI agent runs **only on local LLMs** (Ollama, optionally
llama.cpp server / LM Studio). No cloud APIs, no telemetry, no remote model dependencies at runtime.

> Status: the agent, the model router, the Insight explainer, the sidecar server and the IDE UI
> are built and tested. The agent passes its own offline harness; the **real-model eval needs a 7B+
> model and has not been run yet** (see `docs/eval.md`). Phases 5-7 are done: IDE, hardening, find_symbol, inline edit, semantic search, llama.cpp presets, packaging scripts.
> Per-project settings: `docs/config.md`. Other servers: `docs/llama-cpp.md`. Installer: `docs/packaging.md`. Decisions and trade-offs are in `docs/decisions.md`; the hands-on test script is `docs/manual-test.md`.

## Try it

```powershell
pnpm install; pnpm build
pnpm --filter @localpilot/desktop tauri dev      # the IDE
node packages/agent/dist/cli.js run "fix the failing test" -w <project>   # headless agent
```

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
pnpm agent            # run the agent CLI (`run <task>` or `serve` for the IDE)
pnpm package          # installer with a bundled Node runtime (see docs/packaging.md)
pnpm eval             # run the agent against the fixture tasks with a real model
pnpm llm:smoke        # exercise the LLM clients against any running local model server
```

Workspace packages import each other through their built `dist/` output, so run `pnpm build`
before `pnpm test` / `pnpm typecheck` on a fresh clone.

## Principles

- Zero outbound network calls except to the configured local model endpoint.
- Strict TypeScript, no `any` in public interfaces, tests beside the code they cover.
- Business logic lives in TypeScript; the Rust core stays minimal (window, PTY, sidecar, dialogs).
