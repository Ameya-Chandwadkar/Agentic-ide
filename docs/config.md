# Project configuration: `.localpilot.json`

Put a `.localpilot.json` in the root of a project to tune the agent for it. The file is optional, is
read by both the IDE and the headless CLI, and a mistake in it never stops the agent: each setting is
checked on its own, bad ones are skipped, and the IDE shows a warning for each.

```json
{
  "verify": ["pnpm test", "pnpm lint"],
  "ignore": ["dist/", "coverage/", "*.log"],
  "allowCommands": ["pnpm test", "pnpm lint", "pnpm typecheck"],
  "model": "qwen2.5-coder:7b",
  "roles": { "planner": "qwen2.5:14b" },
  "mode": "ask-destructive",
  "numCtx": 16384,
  "maxSteps": 30,
  "budgetGb": 12,
  "usePlanner": true,
  "useReviewer": true,
  "insight": false,
  "embeddingModel": "nomic-embed-text",
  "commandTimeoutSeconds": 120
}
```

| Setting                                | What it does                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `verify`                               | Commands that must pass before the agent may finish. Run after every edit. Omit to auto-detect. |
| `ignore`                               | Extra gitignore-style patterns hidden from the explorer, search and the agent.                  |
| `allowCommands`                        | Command prefixes that run without asking (`pnpm test` also allows `pnpm test -- --run x`).      |
| `model` / `roles`                      | Default model, and per-role overrides (`planner`, `coder`, `reviewer`, `explainer`).            |
| `mode`                                 | `ask-always`, `ask-destructive` (default) or `auto`.                                            |
| `numCtx`, `maxSteps`                   | Context window and the step limit of one task.                                                  |
| `budgetGb`                             | Memory the loaded models may use together (0 = half of RAM).                                    |
| `embeddingModel`                       | Turns on `semantic_search` with this embedding model (`ollama pull nomic-embed-text`).          |
| `usePlanner`, `useReviewer`, `insight` | Turn the extra phases and the Insight explainer on or off.                                      |
| `commandTimeoutSeconds`                | Default timeout of one terminal command.                                                        |

## Precedence

built-in defaults < `.localpilot.json` < CLI flags < changes made in the IDE settings.

`verify`, `ignore`, `allowCommands` and `commandTimeoutSeconds` are re-read **at the start of every
task**, so edits take effect immediately (the explorer's `ignore` list applies after reopening the
project). The other settings seed the IDE when it connects.

## What a project cannot do

- It cannot choose the model server (`backend`, `endpoint`). A repository you clone must not be able to
  point the agent at another machine; use the IDE settings or `--endpoint`.
- It cannot make dangerous commands silent. `allowCommands` only relaxes commands that would
  otherwise ask because they run project scripts or are unrecognised. `sudo`, `curl | sh`, `rm -rf`,
  `git push` and the like still ask, and blocked commands are still refused.

Because `verify` and `allowCommands` run project code without a prompt, the IDE lists them in a notice
when a project that defines them is opened. Only open projects you trust; this is the same trust you
give a repository when you run its tests.
