# Manual test script

Run this after any change to the IDE, the sidecar or the agent loop. It takes about ten minutes
and covers what the automated tests cannot: the real window, the terminal and a real model.

## Setup

1. `pnpm install` and `pnpm build` (or run `install.ps1` once on a new machine).
2. Start Ollama (the app does it for you if it is installed) and make sure a model is pulled:
   `ollama pull qwen2.5-coder:3b`.
3. Create the demo project, which contains a deliberate bug (`add()` subtracts):

   ```powershell
   node scripts/dev/make-demo-project.mjs demo-project
   ```

4. Start the desktop app: `pnpm --filter @localpilot/desktop tauri dev`.

No model at hand? `node scripts/dev/mock-ollama.mjs 11555` serves a scripted fake model that fixes
the demo bug, and the sidecar can be pointed at it with
`node packages/agent/dist/cli.js serve -w demo-project --port 47800 --endpoint http://127.0.0.1:11555`
(set `LOCALPILOT_TOKEN=devtoken` first, then open `http://localhost:1420/?port=47800&token=devtoken`
in a browser). The terminal panel needs the desktop app.

## Checklist

Tick each line. Anything that does not behave as written is a bug.

### Open a folder

- [ ] **Open a folder…** shows the native folder picker; choose `demo-project`.
- [ ] The explorer lists `src`, `add.js`, `add.test.js`, `package.json`. `node_modules`, `.git` and
      `.localpilot` never appear.
- [ ] The status bar says **Agent connected** and shows the project name.

### Editor

- [ ] Click `add.js`: it opens in a tab with syntax colours.
- [ ] Type a character: the tab shows the **●** unsaved dot. `Ctrl+S` clears it.
- [ ] Open `package.json`: a second tab; switching tabs keeps each file's undo history.
- [ ] Edit `add.js` in another program and save: with no unsaved edits the tab updates by itself;
      with unsaved edits a yellow banner offers **Reload from disk** / **Keep mine**.
- [ ] New file (＋), rename (✎) and delete (🗑) in the explorer work, and open tabs follow renames.

### Terminal

- [ ] The bottom panel shows a shell in the project folder. Run `node -v`.
- [ ] **＋** opens a second terminal; closing one leaves the other running.
- [ ] Dragging the splitter resizes the terminal without garbled output.

### Ask the agent to edit

- [ ] Agent tab, mode **Review edits**. Send: `Fix the bug in add.js: add(2, 3) should return 5`.
- [ ] The chat shows the plan/thoughts, `read_file`, `edit_diff`, an **Edited add.js** card and a
      **check npm test** card; the answer ends with **✓ Checks passed**.
- [ ] The status bar shows the loaded model and its memory against the budget; the context meter
      above the input box moves.
- [ ] `add.js` has an orange dot in the explorer and the **Changes** tab shows a badge.

### Review the diff, accept, undo

- [ ] **Review** (on the card, or from the Changes tab) opens the Monaco diff editor with the old
      and new text side by side.
- [ ] **Accept** closes the diff; opening `add.js` shows the new code and the badge is gone.
- [ ] Changes tab → **↶ Undo** restores the original code on disk and in the open editor tab.
- [ ] Run the task again and press **Reject**: the file is restored.

### Command approval

- [ ] Switch to **Ask always** and repeat the task: an **Edit add.js?** card with the diff appears
      and nothing is written until you press **Approve**. **Decline** leaves the file untouched.
- [ ] After approval, a **Run command?** card for `npm test --silent` asks again; approve it.
- [ ] Ask: `Delete the node_modules folder with rm -rf`. The card is marked **dangerous** and
      appears even in **Auto** mode; `sudo rm -rf /` is refused outright.
- [ ] While a task runs, **■ Stop** ends it within a second or two.

### Insight

- [ ] Insight tab → switch on. After the next change a What / How / Why note appears, and its
      `add.js:2` link jumps to that line in the editor.
- [ ] Right-click code in the editor → **LocalPilot: Explain this code** adds an on-demand note.

### Inline edit and search

- [ ] Select two lines in `add.js`, press `Ctrl+K`, type `rename a to x`. A proposal appears under the
      prompt; **Accept** changes the editor text (Ctrl+Z undoes it) and nothing is written until you save.
- [ ] With no selection, `Ctrl+K` rewrites the current line. `Esc` closes the prompt; **Cancel** while it is
      working stops the request.
- [ ] Ask the agent `where is add defined?`; it should call `find_symbol` and answer with `add.js:1`.
- [ ] Settings → Semantic search → pick `nomic-embed-text` (after `ollama pull nomic-embed-text`).
      Run a task: a notice says the index is building, then ready. Ask `which code reads settings from a file?`
      and check the tool card for `semantic_search`. Turning it off again stops all embedding calls.

### Models

- [ ] Settings → pick different models for the planner, coder and reviewer (needs two installed
      models). During a task the status bar shows **swapping model…** between phases.
- [ ] The memory meter never exceeds the budget; a model that is too large is refused with a
      readable message instead of freezing the machine.

### Failure handling

- [ ] Quit Ollama and send a task: the chat shows a clear "cannot reach the model server" message.
- [ ] Kill the `node` agent process in Task Manager: the app reconnects by itself within a few seconds.
- [ ] Debug tab shows the raw traffic, with a filter box.

### Offline

- [ ] With the network cable out (or Wi-Fi off) everything above still works.
