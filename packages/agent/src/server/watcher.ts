import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';
import { IgnoreMatcher } from '../workspace/ignore.js';
import { toPosix } from '../workspace/workspace.js';

/**
 * Reports external file changes (editors, git, the agent) so the IDE can refresh its tree and open
 * tabs. Changes are batched for `delayMs`; ignored folders (node_modules, .git…) are skipped.
 */
export function watchWorkspace(
  root: string,
  onChange: (paths: string[]) => void,
  opts: { delayMs?: number; extraIgnores?: readonly string[] } = {},
): { close(): void } {
  const matcher = new IgnoreMatcher(root, opts.extraIgnores ?? []);
  const delay = opts.delayMs ?? 150;
  let pending = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  const flush = () => {
    timer = undefined;
    const batch = [...pending].sort();
    pending = new Set();
    if (!closed && batch.length > 0) onChange(batch);
  };

  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(root, { recursive: true, persistent: false }, (_event, filename) => {
      if (closed || filename === null) return;
      const rel = toPosix(filename.toString());
      if (rel === '' || path.isAbsolute(rel)) return;
      void matcher.isIgnored(rel, false).then((ignored) => {
        if (ignored || closed) return;
        pending.add(rel);
        timer ??= setTimeout(flush, delay);
      });
    });
    watcher.on('error', () => undefined);
  } catch {
    // Recursive watching is unsupported on this platform; the UI falls back to manual refresh.
  }

  return {
    close() {
      closed = true;
      if (timer) clearTimeout(timer);
      watcher?.close();
    },
  };
}
