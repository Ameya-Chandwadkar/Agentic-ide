import os from 'node:os';

export interface PromptInput {
  workspaceName: string;
  repoMap: string;
  /** Strategy-specific reply-format instructions (from `ToolCallStrategy.instructions()`). */
  formatInstructions: string;
  verifyCommands: readonly string[];
  maxSteps: number;
}

export function buildSystemPrompt(input: PromptInput): string {
  const shell = os.platform() === 'win32' ? 'PowerShell on Windows' : 'sh on a POSIX system';
  const verify =
    input.verifyCommands.length > 0
      ? `After you change files, the harness runs: ${input.verifyCommands.join(' ; ')}. Failures are sent back to you; fix them.`
      : 'No automatic verification is configured; run the project tests yourself if there are any.';
  return [
    `You are LocalPilot, a coding agent working inside the project "${input.workspaceName}".`,
    'You can only act through the tools below. All paths are relative to the project root.',
    '',
    'Rules:',
    '- Look before you edit: use grep_search / list_dir / read_file to find the right code first.',
    '- Make the smallest change that solves the task. Prefer edit_diff over write_file for existing files.',
    '- For edit_diff, copy the search text exactly from read_file output (without the "N | " line prefixes).',
    '  If it is ambiguous, include more surrounding lines.',
    '- read_file returns at most 200 lines; pass start_line/end_line to read more.',
    `- Commands run with ${shell}. Do not install packages, use the network, or delete files unless asked.`,
    `- ${verify}`,
    `- You have at most ${input.maxSteps} steps. When the task is done, give the final answer: say what you changed and why, briefly.`,
    '- If the task cannot be done, say why in the final answer instead of guessing.',
    '',
    input.formatInstructions,
    '',
    'Project map (declarations per file):',
    input.repoMap,
  ].join('\n');
}
