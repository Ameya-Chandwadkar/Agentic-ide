export interface EvalTask {
  id: string;
  /** Directory under `packages/agent/fixtures`. */
  fixture: string;
  /** What the user types. */
  prompt: string;
  /** Files the agent must not modify (the tests that define "correct"). */
  protectedFiles: readonly string[];
  /** Extra assertions on the final workspace, beyond `npm test` passing. */
  check?: (read: (rel: string) => Promise<string>) => Promise<string | undefined>;
}

/** Returns an error message, or undefined when the condition holds. */
const must = (ok: boolean, message: string): string | undefined => (ok ? undefined : message);

export const EVAL_TASKS: readonly EvalTask[] = [
  {
    id: 'fix-bug',
    fixture: 'average',
    prompt:
      'The tests in test/stats.test.js are failing. Find and fix the bug in the source code (do not edit the tests).',
    protectedFiles: ['test/stats.test.js'],
  },
  {
    id: 'add-function',
    fixture: 'slugify',
    prompt:
      'Add and export a slugify(text) function to src/text.js: lowercase the text, remove punctuation, ' +
      'and join the words with single dashes (see test/text.test.js for the exact behaviour).',
    protectedFiles: ['test/text.test.js'],
  },
  {
    id: 'rename-symbol',
    fixture: 'rename',
    prompt:
      'Rename the function getUsr to getUser and listUsrNames to listUserNames everywhere in src/ ' +
      '(definitions and all usages). Keep behaviour the same.',
    protectedFiles: ['test/users.test.js'],
    check: async (read) => {
      const all = (
        await Promise.all(['src/users.js', 'src/greeting.js', 'src/report.js'].map(read))
      ).join('\n');
      return must(!/Usr/.test(all), 'old names (…Usr…) still present in src/');
    },
  },
  {
    id: 'implement-method',
    fixture: 'stack',
    prompt:
      'Add peek() and isEmpty() to the Stack class in src/stack.js so the tests in test/stack.test.js pass. ' +
      'peek() returns the top item without removing it and throws "stack is empty" like pop() when empty.',
    protectedFiles: ['test/stack.test.js'],
  },
  {
    id: 'crlf-file',
    fixture: 'crlf',
    prompt:
      'discounted() in src/price.js gives wrong prices: the tests in test/price.test.js fail. Fix it with a minimal change.',
    protectedFiles: ['test/price.test.js'],
    check: async (read) => {
      const src = await read('src/price.js');
      const lf = src.replace(/\r\n/g, '').includes('\n');
      return must(!lf && src.includes('\r\n'), 'src/price.js lost its CRLF line endings');
    },
  },
];
