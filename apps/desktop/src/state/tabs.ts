import type { FileContent } from '@localpilot/protocol';

export interface Tab {
  path: string;
  /** Text in the editor. */
  content: string;
  /** Text as last loaded from or saved to disk. */
  saved: string;
  mtimeMs: number;
  eol: 'lf' | 'crlf';
  /** The file changed on disk while the tab had unsaved edits. */
  externalChange: boolean;
  /** Line to scroll to when the tab is shown (from an Insight link or a diff). */
  reveal?: { line: number; nonce: number };
  error?: string;
}

export const isDirty = (t: Tab): boolean => t.content !== t.saved;

export const tabFromFile = (f: FileContent): Tab => ({
  path: f.path,
  content: f.content,
  saved: f.content,
  mtimeMs: f.mtimeMs,
  eol: f.eol,
  externalChange: false,
});

/** Applies content read from disk after an external change: silently for clean tabs, flagged for dirty ones. */
export function withDiskContent(tab: Tab, file: FileContent): Tab {
  if (file.content === tab.saved && file.mtimeMs === tab.mtimeMs) return tab;
  if (!isDirty(tab)) {
    return {
      ...tab,
      content: file.content,
      saved: file.content,
      mtimeMs: file.mtimeMs,
      eol: file.eol,
      externalChange: false,
    };
  }
  if (file.content === tab.content) {
    // The user's edits happen to match what is on disk now.
    return { ...tab, saved: file.content, mtimeMs: file.mtimeMs, externalChange: false };
  }
  return { ...tab, externalChange: true };
}

export function upsertTab(tabs: readonly Tab[], tab: Tab): Tab[] {
  const i = tabs.findIndex((t) => t.path === tab.path);
  if (i < 0) return [...tabs, tab];
  const next = tabs.slice();
  next[i] = tab;
  return next;
}

/** After closing `path`, which tab should become active. */
export function nextActive(
  tabs: readonly Tab[],
  closing: string,
  active: string | undefined,
): string | undefined {
  if (active !== closing) return active;
  const i = tabs.findIndex((t) => t.path === closing);
  const rest = tabs.filter((t) => t.path !== closing);
  return (rest[i] ?? rest[i - 1])?.path;
}

/** Re-targets open tabs after a rename of a file or folder. */
export function renameTabs(tabs: readonly Tab[], from: string, to: string): Tab[] {
  return tabs.map((t) =>
    t.path === from
      ? { ...t, path: to }
      : t.path.startsWith(`${from}/`)
        ? { ...t, path: `${to}${t.path.slice(from.length)}` }
        : t,
  );
}
