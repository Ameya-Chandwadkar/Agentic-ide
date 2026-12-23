# Agent evaluation

`pnpm eval -- --model <name>` copies each fixture in `packages/agent/fixtures` to a temp folder, lets
the agent work on it in `auto` mode (max 25 steps), and passes a task only if the agent finishes,
`npm test` passes, the protected test files are unchanged, and the task-specific check holds.
Target from the spec: at least 3 of 5 with a real local model.

| Task             | Fixture | What it checks                               |
| ---------------- | ------- | -------------------------------------------- |
| fix-bug          | average | off-by-one in a loop plus an empty-list case |
| add-function     | slugify | implement a new function from a test spec    |
| rename-symbol    | rename  | rename two functions across three files      |
| implement-method | stack   | add two methods to a class                   |
| crlf-file        | crlf    | a one-line fix in a CRLF file must keep CRLF |

## Results

### qwen2.5-coder:3b on the 8 GB dev laptop (Intel i5-8365U, no GPU), 2026-12-21

Not a pass. The run was cut short because each reply takes tens of seconds on this machine.

| Task             | Result       | Notes                                                                                      |
| ---------------- | ------------ | ------------------------------------------------------------------------------------------ |
| fix-bug          | FAIL         | wrong edit (`numbers[i - 1]`), then repeated the same edit until the loop guard stopped it |
| add-function     | FAIL         | edited the protected test file (before the "never edit tests" rule was added)              |
| rename-symbol    | FAIL         | old names left in `src/`                                                                   |
| implement-method | not finished |                                                                                            |
| crlf-file        | not run      |                                                                                            |

Changes made after these runs: a rule against editing tests, a worked example in the prompt (unrelated to
any fixture), and running the project tests after every edit so the model sees the failure text.
A 3B model on CPU is too weak to judge the harness by; the offline suite proves the loop, tools and
verification work (a scripted model solves `fix-bug` and `crlf-file` end to end).

### Heavy model on the main machine

Not run yet. Run `pnpm eval -- --model qwen2.5-coder:7b` (or larger) on the machine that can host it and
paste the table here.
