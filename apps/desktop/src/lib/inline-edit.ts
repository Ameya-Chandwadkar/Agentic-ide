export const MAX_SELECTION_CHARS = 60_000;
const MAX_CONTEXT_CHARS = 20_000;

export interface InlineContext {
  selection: string;
  before: string;
  after: string;
}

/** Splits an editor buffer around a selection, keeping the context within what the agent accepts. */
export function splitAroundSelection(text: string, start: number, end: number): InlineContext {
  return {
    selection: text.slice(start, end),
    before: text.slice(Math.max(0, start - MAX_CONTEXT_CHARS), start),
    after: text.slice(end, end + MAX_CONTEXT_CHARS),
  };
}
