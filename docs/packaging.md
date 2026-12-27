# Packaging

`pnpm package` builds an installer that needs **nothing preinstalled**: no Node.js, no pnpm, no
ripgrep. Only Ollama (or another local model server) is separate, by design.

```powershell
pnpm install
pnpm package            # = pnpm package:sidecar, then tauri build with the bundle config
```

What it does:

1. `pnpm build` compiles every package.
2. `scripts/package/prepare-sidecar.mjs` creates `apps/desktop/src-tauri/resources/sidecar/` with
   - `cli.cjs` — the agent and all its dependencies as one minified file (about 310 KB),
   - `node(.exe)` — a copy of the Node.js runtime that ran the script (about 90 MB, so build with Node 20+),
   - `rg(.exe)` — ripgrep for the `grep_search` tool,

   and then starts the bundle with only that runtime as a smoke test. It fails loudly if the bundle
   cannot reach the "ready" line.

3. `tauri build --config src-tauri/tauri.bundle.conf.json` adds that folder to the installer as
   `sidecar/` next to the app. The extra config is separate so `pnpm tauri dev` never needs the 90 MB folder.

At run time the Rust shell (`sidecar.rs`) looks for `sidecar/cli.cjs`, runs it with the `node` next to
it and tells it where `rg` is (`LOCALPILOT_RG`). In a development checkout it falls back to
`packages/agent/dist/cli.js` and `node` from `PATH`. Overrides: `LOCALPILOT_AGENT_JS`, `LOCALPILOT_NODE`.

Notes

- The bundle is built per platform: run `pnpm package` on each OS you ship for. The runtime copied is
  the one on the build machine.
- The first `tauri build` downloads WiX/NSIS (Windows) and compiles Rust in release mode: expect
  10–20 minutes and several GB of disk. This was not run on the development laptop; the sidecar bundle
  step and the Rust code path were.
- Node's single-executable mechanism (SEA) was considered and not used: it needs a patched binary per
  platform and cannot carry native add-ons such as ripgrep, while a plain bundle plus runtime is
  simpler to debug and ships the same result.
