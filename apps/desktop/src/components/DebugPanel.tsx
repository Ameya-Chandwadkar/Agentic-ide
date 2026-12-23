import { useState } from 'react';
import type { LogEntryWire } from '@localpilot/protocol';
import { useApp } from '../state/store.js';

type View = 'model' | 'traffic';

const KIND_LABEL: Record<string, string> = {
  prompt: 'prompt',
  response: 'reply',
  repair: 'repair',
  model_error: 'error',
  handoff: 'handoff',
};

/** One-line summary shown on the collapsed row. */
function summary(e: LogEntryWire): string {
  const d = (e.data ?? {}) as Record<string, unknown>;
  switch (e.kind) {
    case 'prompt': {
      const n = Array.isArray(d.messages) ? d.messages.length : 0;
      return `step ${String(d.step)} · ${String(d.model)} · ${n} messages`;
    }
    case 'response':
      return `step ${String(d.step)} · ${d.ok ? 'valid' : 'INVALID'} · ${String(d.attempts)} call(s)`;
    case 'repair':
      return `step ${String(d.step)} · ${String(d.kind)}${d.error ? ` · ${String(d.error)}` : ''}`;
    case 'model_error':
      return String(d.message ?? '');
    default:
      return '';
  }
}

function body(e: LogEntryWire): string {
  const d = e.data as Record<string, unknown> | undefined;
  if (e.kind === 'prompt' && d && Array.isArray(d.messages)) {
    return (d.messages as { role: string; content: string }[])
      .map((m) => `── ${m.role} ──\n${m.content}`)
      .join('\n\n');
  }
  if (e.kind === 'response' && d && typeof d.rawReply === 'string') {
    return `${d.error ? `error: ${String(d.error)}\n\n` : ''}${d.rawReply}`;
  }
  if (d && typeof d.preview === 'string' && e.truncated) return d.preview;
  return JSON.stringify(e.data, null, 2);
}

function ModelLog() {
  const logs = useApp((s) => s.logs);
  const [kind, setKind] = useState('all');
  const kinds = [...new Set(logs.map((l) => l.kind))];
  const shown = logs.filter((l) => kind === 'all' || l.kind === kind).slice(-150);
  return (
    <>
      <div className="panel-header">
        <select aria-label="Entry type" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="all">All entries</option>
          {kinds.map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k] ?? k}
            </option>
          ))}
        </select>
        <span className="spacer" />
        <button type="button" onClick={() => useApp.getState().clearLogs()}>
          Clear
        </button>
      </div>
      <div className="scroll small">
        {shown.map((l, i) => (
          <details key={`${l.at}-${i}`} className={`dbg-entry dbg-${l.kind}`}>
            <summary>
              <span className="muted">{new Date(l.at).toLocaleTimeString()}</span>{' '}
              <strong>{KIND_LABEL[l.kind] ?? l.kind}</strong>{' '}
              <span className="muted">{summary(l)}</span>
              {l.truncated && <span className="warn"> (shortened)</span>}
            </summary>
            <pre className="code output">{body(l)}</pre>
          </details>
        ))}
        {shown.length === 0 && (
          <div className="empty small">
            Raw prompts, model replies and repair attempts appear here while the agent works. They
            also go to <code>.localpilot/sessions/</code> in the project.
          </div>
        )}
      </div>
    </>
  );
}

function Traffic() {
  const lines = useApp((s) => s.debug);
  const [filter, setFilter] = useState('');
  const [hideTokens, setHideTokens] = useState(true);
  const shown = lines
    .filter((l) => (hideTokens ? !l.text.includes('"type":"token"') : true))
    .filter((l) => (filter ? l.text.toLowerCase().includes(filter.toLowerCase()) : true))
    .slice(-300);

  return (
    <>
      <div className="panel-header">
        <input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="check small">
          <input
            type="checkbox"
            checked={hideTokens}
            onChange={(e) => setHideTokens(e.target.checked)}
          />{' '}
          hide tokens
        </label>
        <span className="spacer" />
        <button type="button" onClick={() => useApp.setState({ debug: [] })}>
          Clear
        </button>
      </div>
      <div className="scroll mono small">
        {shown.map((l, i) => (
          <div key={`${l.at}-${i}`} className={`dbg dbg-${l.dir}`}>
            <span className="muted">
              {new Date(l.at).toLocaleTimeString()}{' '}
              {l.dir === 'in' ? '←' : l.dir === 'out' ? '→' : '•'}
            </span>{' '}
            {l.text}
          </div>
        ))}
        {shown.length === 0 && <div className="empty small">No traffic yet.</div>}
      </div>
    </>
  );
}

export function DebugPanel() {
  const [view, setView] = useState<View>('model');
  return (
    <div className="panel debug">
      <div className="seg" role="tablist" aria-label="Debug view">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'model'}
          className={view === 'model' ? 'active' : ''}
          onClick={() => setView('model')}
        >
          Model I/O
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'traffic'}
          className={view === 'traffic' ? 'active' : ''}
          onClick={() => setView('traffic')}
        >
          Traffic
        </button>
      </div>
      {view === 'model' ? <ModelLog /> : <Traffic />}
    </div>
  );
}
