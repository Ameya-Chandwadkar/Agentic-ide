/** A simple command between shell operators (`;`, `&&`, `||`, `|`, `&`, newline). */
export interface ShellSegment {
  tokens: string[];
  /** Output redirection targets (`>`, `>>`, `2>`, `*>`, `&>`); fd duplications like `2>&1` excluded. */
  redirects: string[];
  /** This segment receives another segment's stdout. */
  pipedInto: boolean;
}

export interface ParsedShell {
  segments: ShellSegment[];
  /** `$(...)`, `<(...)` or (POSIX) backticks: contents can't be analysed statically. */
  hasSubstitution: boolean;
  /** A trailing/inner `&` runs something in the background. */
  hasBackground: boolean;
  /** Unbalanced quotes etc. */
  malformed: boolean;
}

/**
 * Quote-aware splitter for POSIX sh and PowerShell command lines. It's deliberately simple: anything
 * it can't understand makes the classifier more cautious, never less.
 */
export function parseShell(
  command: string,
  platform: NodeJS.Platform = process.platform,
): ParsedShell {
  const result: ParsedShell = {
    segments: [],
    hasSubstitution: false,
    hasBackground: false,
    malformed: false,
  };
  let seg: ShellSegment = { tokens: [], redirects: [], pipedInto: false };
  let token = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let pendingRedirect = false;

  const endToken = () => {
    if (!inToken) return;
    if (pendingRedirect) {
      seg.redirects.push(token);
      pendingRedirect = false;
    } else {
      seg.tokens.push(token);
    }
    token = '';
    inToken = false;
  };
  const endSegment = (nextPiped: boolean) => {
    endToken();
    if (pendingRedirect) {
      result.malformed = true;
      pendingRedirect = false;
    }
    if (seg.tokens.length > 0 || seg.redirects.length > 0) result.segments.push(seg);
    seg = { tokens: [], redirects: [], pipedInto: nextPiped };
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i] ?? '';
    const next = command[i + 1] ?? '';

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        if (quote === '"' && ch === '$' && next === '(') result.hasSubstitution = true;
        if (quote === '"' && ch === '`' && platform !== 'win32') result.hasSubstitution = true;
        if (
          quote === '"' &&
          ch === '\\' &&
          (next === '"' || next === '\\') &&
          platform !== 'win32'
        ) {
          token += next;
          i++;
          continue;
        }
        token += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && next === '(') {
      result.hasSubstitution = true;
    }
    if (ch === '`' && platform !== 'win32') {
      result.hasSubstitution = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      endToken();
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';') {
      endSegment(false);
      continue;
    }
    if (ch === '|') {
      if (next === '|') {
        i++;
        endSegment(false);
      } else {
        endSegment(true);
      }
      continue;
    }
    if (ch === '&') {
      if (next === '&') {
        i++;
        endSegment(false);
        continue;
      }
      if (next === '>') {
        // `&>file` (bash): redirect both streams.
        endToken();
        i++;
        if (command[i + 1] === '>') i++;
        pendingRedirect = true;
        continue;
      }
      // PowerShell call operator at the start of a segment (`& "C:\tool.exe" args`).
      if (!inToken && seg.tokens.length === 0) continue;
      result.hasBackground = true;
      endSegment(false);
      continue;
    }
    if (ch === '>') {
      // An fd/stream prefix like `2>` or `*>` belongs to the operator, not the previous word.
      if (inToken && /^[0-9*]$/.test(token)) {
        token = '';
        inToken = false;
      } else {
        endToken();
      }
      if (next === '>') i++;
      if (command[i + 1] === '&') {
        // `2>&1`, `>&2`: duplication, not a file.
        i++;
        while (/[0-9-]/.test(command[i + 1] ?? '')) i++;
        continue;
      }
      pendingRedirect = true;
      continue;
    }
    token += ch;
    inToken = true;
  }
  if (quote) result.malformed = true;
  endSegment(false);
  return result;
}
