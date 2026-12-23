import type { ApprovalRequestWire, ChatRecord, WireEvent } from '@localpilot/protocol';

export type ChatItem =
  | { kind: 'user'; id: string; text: string }
  | { kind: 'thought'; id: string; step: number; text: string }
  | {
      kind: 'tool';
      id: string;
      step: number;
      tool: string;
      args: unknown;
      result?: { ok: boolean; output: string; approval: string };
    }
  | { kind: 'diff'; id: string; step: number; path: string; diff: string; isNewFile: boolean }
  | { kind: 'verify'; id: string; step: number; command: string; ok: boolean; output: string }
  | { kind: 'phase'; id: string; text: string }
  | { kind: 'info'; id: string; level: 'info' | 'warning' | 'error'; text: string }
  | {
      kind: 'approval';
      id: string;
      approvalId: string;
      request: ApprovalRequestWire;
      status: 'pending' | 'approved' | 'declined';
    }
  | {
      kind: 'final';
      id: string;
      text: string;
      verified: boolean | null;
      aborted: boolean;
      /** The model server was the problem, so running the same task again may work. */
      retryable?: boolean;
    };

export interface TaskView {
  /** Items shown in the chat, oldest first. */
  items: ChatItem[];
  /** Raw model output of the step in progress (JSON envelope text); shown as a live "writing…" hint. */
  live: string;
  step: number;
  /** Role and model currently working, e.g. coder · qwen2.5-coder:7b. */
  working?: { role: string; model: string };
  /** Model being loaded right now, if any. */
  swapping?: string;
  context?: { used: number; num: number };
}

export const emptyTask = (): TaskView => ({ items: [], live: '', step: 0 });

let counter = 0;
const nextId = (prefix: string) => `${prefix}${++counter}`;

/** Folds one agent event into the chat. Pure apart from id generation. */
export function applyEvent(view: TaskView, event: WireEvent): TaskView {
  const items = view.items;
  const add = (item: ChatItem, extra: Partial<TaskView> = {}): TaskView => ({
    ...view,
    ...extra,
    items: [...items, item],
  });

  switch (event.type) {
    case 'token':
      // Thinking tokens are not shown; content tokens are the raw JSON reply being produced.
      return event.kind === 'content'
        ? { ...view, live: (view.live + event.text).slice(-600) }
        : view;
    case 'state':
      return event.state === 'PLAN' ? { ...view, step: event.step, live: '' } : view;
    case 'thought':
      return add(
        { kind: 'thought', id: nextId('t'), step: event.step, text: event.text },
        { live: '' },
      );
    case 'tool_call':
      return add(
        { kind: 'tool', id: nextId('c'), step: event.step, tool: event.tool, args: event.args },
        { live: '' },
      );
    case 'tool_result': {
      const idx = findLastIndex(
        items,
        (i) => i.kind === 'tool' && i.step === event.step && i.tool === event.tool && !i.result,
      );
      if (idx < 0) return view;
      const target = items[idx];
      if (target?.kind !== 'tool') return view;
      const next = items.slice();
      next[idx] = {
        ...target,
        result: { ok: event.ok, output: event.output, approval: event.approval },
      };
      return { ...view, items: next };
    }
    case 'diff_proposed':
      return add({
        kind: 'diff',
        id: nextId('d'),
        step: event.step,
        path: event.path,
        diff: event.diff,
        isNewFile: event.isNewFile,
      });
    case 'verify':
      return add({
        kind: 'verify',
        id: nextId('v'),
        step: event.step,
        command: event.command,
        ok: event.ok,
        output: event.output,
      });
    case 'phase':
      return add(
        {
          kind: 'phase',
          id: nextId('p'),
          text: `${event.role} · ${event.model}${event.shared ? ' (shared)' : ''}${event.fallbackFrom ? ` (fallback from ${event.fallbackFrom})` : ''}`,
        },
        { working: { role: event.role, model: event.model } },
      );
    case 'model_swap':
      return event.phase === 'start'
        ? { ...view, swapping: event.model }
        : { ...view, swapping: undefined };
    case 'model_fallback':
      return add({
        kind: 'info',
        id: nextId('i'),
        level: 'warning',
        text: `${event.wanted} unavailable (${event.reason}); using ${event.using} for ${event.role}.`,
      });
    case 'warning':
      return add({ kind: 'info', id: nextId('i'), level: 'warning', text: event.message });
    case 'repair':
      return event.kind === 'failed'
        ? add({
            kind: 'info',
            id: nextId('i'),
            level: 'warning',
            text: `Model reply could not be repaired: ${event.detail}`,
          })
        : view;
    case 'compaction':
      return add({
        kind: 'info',
        id: nextId('i'),
        level: 'info',
        text: `Context compacted (${event.compacted} old results shortened).`,
      });
    case 'context':
      return { ...view, context: { used: event.usedTokens, num: event.numCtx } };
    case 'done':
      return add(
        {
          kind: 'final',
          id: nextId('f'),
          text: event.final,
          verified: event.verified,
          aborted: false,
        },
        { live: '', working: undefined },
      );
    case 'abort':
      return add(
        {
          kind: 'final',
          id: nextId('f'),
          text: event.message,
          verified: null,
          aborted: true,
          ...(event.reason === 'model_error' ? { retryable: true } : {}),
        },
        { live: '', working: undefined, swapping: undefined },
      );
    default:
      return view;
  }
}

export function addApproval(
  view: TaskView,
  approvalId: string,
  request: ApprovalRequestWire,
): TaskView {
  return {
    ...view,
    items: [
      ...view.items,
      { kind: 'approval', id: nextId('a'), approvalId, request, status: 'pending' },
    ],
  };
}

export function resolveApproval(view: TaskView, approvalId: string, approved: boolean): TaskView {
  return {
    ...view,
    items: view.items.map((i) =>
      i.kind === 'approval' && i.approvalId === approvalId
        ? { ...i, status: approved ? 'approved' : 'declined' }
        : i,
    ),
  };
}

export function addUser(view: TaskView, text: string): TaskView {
  return { ...view, items: [...view.items, { kind: 'user', id: nextId('u'), text }] };
}

export function addFinal(
  view: TaskView,
  text: string,
  aborted: boolean,
  retryable = false,
): TaskView {
  return {
    ...view,
    items: [
      ...view.items,
      {
        kind: 'final',
        id: nextId('f'),
        text,
        verified: null,
        aborted,
        ...(retryable ? { retryable } : {}),
      },
    ],
  };
}

/**
 * Rebuilds a transcript from saved records (opening a chat, or reconnecting to a running task).
 * `unfinished` is the id of a last task that never recorded a result: it is either still running
 * or the sidecar died; the caller knows which.
 */
export function replayRecords(records: readonly ChatRecord[]): {
  view: TaskView;
  unfinished: string | undefined;
} {
  let view = emptyTask();
  let open: string | undefined;
  for (const r of records) {
    if (r.kind === 'user') {
      if (open !== undefined)
        view = addInfo(view, 'warning', 'The agent stopped before that task finished.');
      open = r.taskId;
      view = addUser(view, r.text);
    } else if (r.kind === 'event') {
      view = applyEvent(view, r.event);
    } else {
      if (view.items.at(-1)?.kind !== 'final') {
        view = addFinal(view, r.message, r.status === 'aborted', r.reason === 'model_error');
      }
      if (open === r.taskId) open = undefined;
    }
  }
  return { view: { ...view, live: '', working: undefined, swapping: undefined }, unfinished: open };
}

export function addInfo(
  view: TaskView,
  level: 'info' | 'warning' | 'error',
  text: string,
): TaskView {
  return { ...view, items: [...view.items, { kind: 'info', id: nextId('i'), level, text }] };
}

function findLastIndex<T>(arr: readonly T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i] as T)) return i;
  return -1;
}
