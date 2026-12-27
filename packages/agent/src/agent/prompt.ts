import os from 'node:os';

export interface PromptInput {
  workspaceName: string;
  repoMap: string;
  /** Strategy-specific reply-format instructions (from `ToolCallStrategy.instructions()`). */
  formatInstructions: string;
  verifyCommands: readonly string[];
  maxSteps: number;
  /** Appended after the rules; used for the planner and reviewer roles. */
  roleInstructions?: string;
}

export function buildSystemPrompt(input: PromptInput): string {
  const shell = os.platform() === 'win32' ? 'PowerShell on Windows' : 'sh on a POSIX system';
  const verify =
    input.verifyCommands.length > 0
      ? `After every edit the harness runs: ${input.verifyCommands.join(' ; ')} and shows you the result. If it fails, read the failure message carefully: it tells you what the code must do.`
      : 'No automatic verification is configured; run the project tests yourself if there are any.';
  return [
    `You are LocalPilot, a coding agent working inside the project "${input.workspaceName}".`,
    'You can only act through the tools below. All paths are relative to the project root.',
    '',
    'Rules:',
    '- Work in this order: (1) read the failing test or the relevant code, (2) read the source file you will change, (3) edit it, (4) give the final answer.',
    '- Never edit test files (test/, *.test.*, *.spec.*) unless the task explicitly asks you to. Tests define what is correct; change the source code to satisfy them.',
    '- read_file the whole file (no start_line/end_line) before editing it, so you see all of it and your search text is copied exactly.',
    '- Make the smallest change that solves the task. Prefer edit_diff over write_file for existing files.',
    '- edit_diff "search" must be copied exactly from read_file output, WITHOUT the "N | " line-number prefixes. Use a few unique lines, not a whole file.',
    '  If it reports several matches, include more surrounding lines. If it reports no match, read_file again and copy exactly.',
    '- Do not repeat a tool call that already gave you the answer. Do not guess file names: use list_dir or grep_search. To find where something is defined, use find_symbol.',
    '- read_file returns at most 200 lines; pass start_line/end_line to read more.',
    `- Commands run with ${shell}. Do not install packages, use the network, or delete files unless asked.`,
    `- ${verify}`,
    `- You have at most ${input.maxSteps} steps. When the task is done, give the final answer: say what you changed and why, briefly.`,
    '- If the task cannot be done, say why in the final answer instead of guessing.',
    '',
    'Example of a good edit (the search text is two lines copied from read_file, no line numbers):',
    JSON.stringify({
      thought: 'The discount is applied twice, so the total is too low.',
      action: {
        tool: 'edit_diff',
        args: {
          path: 'src/cart.js',
          blocks: [
            {
              search:
                '  const sum = items.reduce((n, i) => n + i.price, 0);\n  return sum * discount * discount;',
              replace:
                '  const sum = items.reduce((n, i) => n + i.price, 0);\n  return sum * discount;',
            },
          ],
        },
      },
    }),
    '',
    ...(input.roleInstructions ? [input.roleInstructions, ''] : []),
    input.formatInstructions,
    '',
    'Project map (declarations per file):',
    input.repoMap,
  ].join('\n');
}
