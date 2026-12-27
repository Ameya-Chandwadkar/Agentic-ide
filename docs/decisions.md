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

## Phase 2

20. **Policy table.** Reads always run. Writes: `ask-always` asks first (showing the diff);
    `ask-destructive` (default) applies the write immediately and adds it to a pending change set
    where Reject restores the original (or deletes a created file); `auto` applies without review.
    Commands are classified `read_only | mutating | dangerous | blocked`: read-only runs except in
    `ask-always`; mutating asks unless `auto`; **dangerous always asks, even in `auto`**; **blocked
    is always refused** (e.g. `rm -rf /`, `format C:`, `mkfs`, `dd of=/dev/…`, fork bombs —
    including behind `sudo`).
21. **Unknown commands are `mutating`, not read-only.** The read-only allowlist is explicit; project
    commands the user trusts (e.g. `pnpm test`) go in `ToolConfig.allowCommands`, matched by prefix.
    Allowlisting covers only that segment: `pnpm test && rm -rf src` is still dangerous.
22. **Command parsing is a quote-aware tokenizer, not a full shell parser.** It splits on `&&`,
    `||`, `|`, `;`, newlines and `&`, collects redirect targets, and flags `$(…)`/backticks (POSIX)
    as substitution (→ at least mutating, since the inner command can't be judged).
23. **Shell:** PowerShell 5.1 (`powershell.exe -NoProfile -NonInteractive`) on Windows, `/bin/sh -c`
    elsewhere. The PowerShell wrapper forces UTF-8 output and turns a failed last command into a
    non-zero exit. Commands get `CI=1`, `NO_COLOR=1`, `TERM=dumb` so tools don't prompt or emit
    ANSI codes; stdin is closed.
24. **Process-tree kill:** `taskkill /T /F` on Windows, process-group `kill(-pid)` on POSIX
    (children are spawned detached). Timeout default 60 s, max 10 min; output keeps the head and
    tail and drops the middle.
25. **Edit matching order:** exact → whitespace-normalised line window (replacement re-indented to
    the file's indentation) → the same after stripping `N | ` prefixes the model copied from
    `read_file`. Any ambiguity is an error listing every matching line; a miss returns the closest
    window by bigram similarity. Blocks apply all-or-nothing, and edits/writes keep the file's BOM
    and line endings.
26. **Snapshots are in memory** (per session) — enough for undo/reject in a session; persisting
    them to `.localpilot/` is a Phase 6 hardening item.
27. **Ripgrep comes from `@vscode/ripgrep`** (per-platform binary packages, no download script), so
    a fresh clone gets it from `pnpm install`. Results are sorted by path and `.gitignore` is applied
    even outside a git repo (`--no-require-git`), matching `list_dir`.
28. **Network guard in agent tests.** A vitest setup file patches `net.Socket#connect` and DNS
    lookups to throw for any host other than localhost/127.0.0.1/::1, so any accidental outbound
    call fails the suite.
29. **Portable setup.** The project must set up on another machine from a git clone alone:
    `install.ps1` installs every prerequisite with winget (skipping what's present),
    pnpm is pinned via `packageManager`, Rust via `apps/desktop/src-tauri/rust-toolchain.toml`, and
    models are pulled with `ollama pull` (never committed).

## Phase 3

30. **Model budget follows the machine.** The 10 GB weight budget is now `min(10 GB, RAM / 2)`
    (`modelBudgetForMemory`). The dev laptop has 7.8 GB RAM and no GPU, where a 7B model (4.7 GB) swaps
    for minutes per reply; the budget makes auto-selection pick `qwen2.5-coder:3b` there. `install.ps1`
    picks the default pull the same way (1.5b below 6 GB, 3b below 12 GB, otherwise 7b).
31. **Repo map is regex-based, not tree-sitter (yet).** `buildRepoMap` extracts top-level
    declarations for TS/JS, Python, Rust, Go and Java-likes with line regexes, keeps tree order and a
    ~4000-character budget, and degrades to bare file names. Tree-sitter needs WASM grammars (tens of
    MB of downloads) for little gain with small models; revisit in Phase 6 if the map proves too
    coarse. Tracked as deferred.
32. **Compaction is deterministic, with no model call.** At 70% of `num_ctx` the oldest tool
    observations (never the system prompt, the task, or the last 6 messages) become one-line stubs
    until usage is back under 50%; as a last resort the oldest messages are dropped with a note.
    Token counts are estimated at 4 characters per token. A model-written summary (and the
    HandoffPacket) comes with the ModelRouter in Phase 3A.
33. **State machine:** each loop iteration is PLAN (one validated model turn) -> ACT (policy-checked
    tool call) -> OBSERVE (result appended as a `Tool result (...)` user message) -> loop; VERIFY runs
    only when the model gives a final answer after files changed, then the loop continues on failure
    (up to 3 failing verifications, after which it finishes with a warning). Running tests after
    every single edit would cost a 3B model too much time, and edits often need several steps to
    become consistent.
34. **Verify commands are trusted config.** They come from `--verify`, or are auto-detected (a Node
    `test` script, pytest, `go test`, `cargo test`); they are added to the command allowlist so they
    run without prompting, except in `ask-always`.
35. **Envelope strategy by default** (`--strategy envelope`): constrained JSON decoding works with
    every model, including ones without native tool calling. History always records the model's turn
    as envelope JSON and results as user messages, even if `native`/`auto` is chosen.
36. **Loop safety:** hard cap of 25 steps; an identical tool call (arguments compared with sorted
    keys) seen 3 times in the last 8 calls is _not run_ and the model is told so; after 3 such strikes
    the run aborts (`repeated_action`). Two unusable model replies in a row abort
    (`invalid_model_output`). Backend failures and Stop (AbortSignal) become abort results; `runAgent`
    does not throw for them.
37. **CLI approvals:** with a TTY it prompts `[y/N]` (showing the diff or command and why); without a
    TTY every prompt is declined unless `--yes`. Exit codes: 0 done, 1 aborted/failed, 2 usage.
38. **Eval:** five fixture repos (`packages/agent/fixtures`, plain Node + `node --test`, no
    dependencies). A task passes only if the agent finishes, `npm test` passes, the protected test files
    are byte-identical, and the task-specific check holds (e.g. CRLF preserved). `pnpm eval` runs them
    against real Ollama; results are recorded in `docs/eval.md`. The harness itself is tested offline
    with a scripted model.

## Phase 3A / 3B

39. **Router lives in `packages/llm`** and talks to Ollama through `ModelControl` (`/api/ps`,
    `/api/generate` with `keep_alive: 0` to unload and an empty prompt with `keep_alive` to load).
    Servers without it (llama.cpp, LM Studio) skip swapping: the router just returns the model name.
    Swaps are serialised, wait until `/api/ps` shows the expected state, and run only at phase
    boundaries. `planSwap` is a pure function: least-recently-used idle models go first, models
    held by a lease are never evicted, and at most one model above 4 GB is resident.
40. **Fallback order** for a role: configured model, its `fallbacks`, then any smaller installed chat
    model (largest first). A model that fails to load, or whose run dies with an out-of-memory style
    error, is remembered as broken and the phase is retried once on the next candidate. Every
    fallback is an event (`model_fallback`) so the UI can warn.
41. **The explainer shares instead of evicting.** If its small model does not fit next to a busy large
    model, it runs on the busy model (`model_shared`) rather than swapping the coder out.
42. **Role phases:** planner (read-only tools, at most 8 steps) -> coder (full tools) -> reviewer
    (read-only, at most 6 steps, sees the diff) -> coder again once if the reviewer answers `ISSUES:`.
    When all roles resolve to the same model the pipeline is a plain single-agent run: no handoff
    and no extra phases, which is the right default for small machines. The planner and reviewer
    can be switched off (`usePlanner` / `useReviewer`).
43. **Handoff packets are built deterministically** from the event stream (files read, changed line
    ranges, verification result, recent errors, symbols of changed files) and rendered to at most
    1500 estimated tokens by trimming the least important sections first. The outgoing model does
    not write free text yet (`HandoffNotes` exists in the protocol for it); the incoming model gets
    only the rendered packet plus excerpts of the changed ranges, never the previous chat. Every
    packet is appended to the session log (`.localpilot/sessions/<id>.jsonl`).
44. **Explainer** (`Insight`): `push()` is synchronous and cannot throw. Work is coalesced per
    file, capped at the newest 3 items, rate-limited to one model call per 3 s after an 800 ms
    debounce, aborted when newer work arrives, and cut off after 25 s. Anything that fails
    (invalid JSON, timeout, no model, low memory) degrades to a deterministic note built from the
    diff, flagged `source: "fallback"`. Pure reads are skipped unless `verbose`. It pauses itself
    with a notice below 300 MB free RAM and generates with half the logical cores.

## Phase 4

45. **Transport:** one WebSocket server per workspace (`localpilot-agent serve`), bound to
    `127.0.0.1` only. The UI must come from an allowed origin (Tauri webview or a local dev server;
    any other web page is refused with 403) and send `hello` with a shared token within 5 s. The
    token is passed to the sidecar through the `LOCALPILOT_TOKEN` environment variable, never as a
    command-line argument, and the sidecar announces `LOCALPILOT_READY {port,token,...}` on stdout.
    It exits when its stdin closes, so it cannot outlive the shell that started it.
46. **One shared session, many windows.** Settings, the review list and the running task live in
    one `AgentSession`; every connected UI receives the same events. A second `run_task` while one
    is running is refused with `busy`.
47. **Policy mode is read per tool call**, so switching it in the UI applies mid-task. Model and
    context changes apply from the next task.
48. **User saves bypass the agent's change set** (they are the user's own edits) but are conflict
    checked: `fs_write` carries the mtime the editor saw and is refused if the file changed since.
    Saves keep the file's BOM and line endings; the editor always sees LF.
49. **File operations are confined to the workspace** with the same symlink-aware resolver the
    agent tools use. The IDE refuses to delete the workspace root or `.git`.
50. **Session logs go to `.localpilot/sessions/`**, which gets a catch-all `.gitignore` the first time
    so they never show up in the user's `git status`.

## Phase 5

51. **State** lives in one zustand store; the chat is a pure reducer over wire events
    (`state/chat.ts`) and open files are plain data (`state/tabs.ts`), so both are unit tested
    without a DOM. Components only read the store.
52. **The UI also runs in a plain browser** against a sidecar (`?port=…&token=…`). That is how it was
    developed and checked without a window; only the terminal and the folder picker need Tauri.
53. **Monaco and its workers are bundled**, never loaded from a CDN (`lib/monaco-setup.ts`), and
    Monaco, xterm and the diff editor are lazy chunks. The CSP allows only `self` plus the
    local agent socket. Checked in the browser: every request goes to the local dev server.
54. **Raw model tokens are not shown in the chat** (with constrained JSON they are an envelope, not
    prose). The chat shows the model's `thought`, tool cards and the answer; the live raw text appears
    as a one-line "working…" hint and in the Debug tab.
55. **External edits**: a clean tab reloads silently; a tab with unsaved edits keeps them and shows a
    banner. Saves carry the mtime the editor saw, so the sidecar can refuse to overwrite newer content.
56. **In-app dialogs** replace `confirm()`/`prompt()`, which native webviews handle inconsistently.
57. **Rust stays small**: `sidecar.rs` (spawn, read the ready line, restart with backoff, kill on exit),
    `pty.rs` (portable-pty, UTF-8 safe reads), `ollama.rs` (start `ollama serve` with the four
    performance variables only when nothing answers on :11434, and stop it only if we started it).
    The agent script is found next to the executable, in the repo, or via `LOCALPILOT_AGENT_JS`;
    Node comes from `PATH` or `LOCALPILOT_NODE`. Bundling a Node runtime is Phase 7.

## Phase 6

58. **`.localpilot.json`** is validated field by field (`project-config.ts`): one typo skips one
    setting and shows a warning instead of discarding the file. Unknown keys warn too. `backend` and
    `endpoint` are refused on purpose (a cloned repo must not redirect model traffic). See `docs/config.md`.
59. **Allowlist semantics changed**: an allowlist entry only relaxes `mutating` verdicts. It can no
    longer turn `dangerous`/`blocked` commands into silent ones, so neither a mistake nor a hostile
    project file can switch off the prompt for `sudo`, `curl | sh` or `rm -rf`.
60. **Saved chats are JSON lines, not SQLite.** The spec suggested SQLite, but `node:sqlite` needs
    Node 22+ and `better-sqlite3` is a native module that complicates the portable install and the
    packaged sidecar. One append-only `.jsonl` per chat in `.localpilot/chats/` (git-ignored) gives the
    same behaviour here: crash-safe appends, newest-first listing, deletion, replay. A store interface
    (`ChatStore`) keeps SQLite possible later. Limits: 100 chats, 3000 records replayed, token events
    never stored.
61. **A chat is a transcript, not model memory.** Each task still starts from a fresh prompt and the
    repo map; reopening a chat restores what you saw. Feeding old turns back to a small model costs
    context it cannot spare, and the handoff packets already carry what a phase needs.
62. **The review list is not persisted.** Edits are already on disk; only "pending review" and the
    undo history live in memory, so a sidecar restart loses them. `git diff` remains the safety net.
63. **Raw prompts and replies are logged once per model call** (`prompt`, `response`, `repair` entries
    in `.localpilot/sessions/*.jsonl`, newest 40 kept) and streamed to the debug panel, cut at 60 KB per
    entry. Per-token events are no longer written to the file.
64. **Model server down**: connection errors, timeouts and 5xx are retried three times (1 s, 3 s, 8 s,
    interruptible with Stop) with a visible "retrying" warning; anything else fails at once. The
    status bar keeps re-checking every 5 s and offers _Start / retry_ (starts Ollama in the desktop app).
    A failed request shows a **Try again** button. A model that was unloaded in the meantime is simply
    reloaded by Ollama on the next request.
65. Decision 33 is superseded: verification now runs after **every** edit, not only before finishing.

## Phase 7

66. **find_symbol** reuses the repo map's regex declarations (now with line numbers, plus class
    methods) instead of adding a parser: no native dependency, works offline on any text, good enough
    for "where is X defined". It ranks exact, case-insensitive, prefix, then substring matches.
67. **Inline edit (Ctrl/Cmd+K)** is a single, tool-free model call on the coder model with 30 lines of
    context before and 15 after. The reply is cleaned (fences, thinking blocks) and shown for
    Accept/Discard; Accept edits the Monaco buffer (so Ctrl+Z works) and never writes to disk. It
    overrides Monaco's Ctrl+K chord prefix on purpose; comment toggling stays on Ctrl+/.
68. **Semantic search is opt-in** (`embeddingModel`). The index is plain files in `.localpilot/index/`
    (Float32 vectors + JSON, saved atomically), brute-force cosine search, at most 2 hits per file.
    Brute force is instant up to the 20,000-chunk cap and avoids a vector-database dependency. It
    indexes in the background and the tool works on partial results, so the first task is never blocked.
69. **Embeddings stay off the router**: the 270 MB embedding model is not counted in the model memory
    budget or swap plan; it is only used when explicitly enabled.
70. **llama.cpp / LM Studio** need no new client (the OpenAI-compatible one already existed); Phase 7
    added presets, embeddings for that client and `docs/llama-cpp.md` with its limits.
71. **Packaging**: bundle the agent with rolldown into one `.cjs`, ship the build machine's Node binary
    and ripgrep beside it, and add them through a separate Tauri config. SEA was rejected (see
    `docs/packaging.md`). `@vscode/ripgrep` is loaded lazily and `LOCALPILOT_RG` overrides it. The
    installer itself was not built on the development laptop.
