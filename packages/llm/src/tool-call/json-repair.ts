/** Deterministic fixes applied to model output before giving up and re-prompting. */
export type RepairStep =
  'strip_code_fences' | 'extract_json_object' | 'remove_trailing_commas' | 'truncate_thought';

export type JsonRepairResult =
  | { ok: true; value: unknown; steps: RepairStep[] }
  | { ok: false; error: string; steps: RepairStep[] };

/**
 * Parses JSON written by a model, applying cheap deterministic repairs in order:
 * strip markdown code fences → extract the first balanced `{...}` → remove trailing commas.
 * Each step is attempted only if it changes the text; `steps` lists the ones that were needed.
 */
export function parseJsonLenient(raw: string): JsonRepairResult {
  const steps: RepairStep[] = [];
  let text = raw.trim();
  let lastError = '';

  const attempt = (): { value: unknown } | undefined => {
    try {
      return { value: JSON.parse(text) as unknown };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      return undefined;
    }
  };

  let parsed = attempt();
  if (parsed) return { ok: true, value: parsed.value, steps };

  const unfenced = stripCodeFences(text);
  if (unfenced !== text) {
    text = unfenced;
    steps.push('strip_code_fences');
    parsed = attempt();
    if (parsed) return { ok: true, value: parsed.value, steps };
  }

  const extracted = extractFirstJsonObject(text);
  if (extracted !== undefined && extracted !== text) {
    text = extracted;
    steps.push('extract_json_object');
    parsed = attempt();
    if (parsed) return { ok: true, value: parsed.value, steps };
  }

  const noTrailing = removeTrailingCommas(text);
  if (noTrailing !== text) {
    text = noTrailing;
    steps.push('remove_trailing_commas');
    parsed = attempt();
    if (parsed) return { ok: true, value: parsed.value, steps };
  }

  return { ok: false, error: `Invalid JSON: ${lastError}`, steps };
}

/** Returns the body of the first ```-fenced block, or strips an unterminated leading fence. */
export function stripCodeFences(text: string): string {
  const closed = /```[a-zA-Z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/.exec(text);
  if (closed?.[1] !== undefined) return closed[1].trim();
  const open = /^```[a-zA-Z0-9_-]*[ \t]*\r?\n?/.exec(text);
  if (open) return text.slice(open[0].length).trim();
  return text;
}

/** Finds the first balanced `{...}` span, ignoring braces inside JSON strings. */
export function extractFirstJsonObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

/** Drops commas that directly precede `}` or `]` (outside strings). */
export function removeTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? '')) j++;
      if (text[j] === '}' || text[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}
