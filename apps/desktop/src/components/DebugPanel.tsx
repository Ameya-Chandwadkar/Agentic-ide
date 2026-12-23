import { useState } from 'react';
import { useApp } from '../state/store.js';

export function DebugPanel() {
  const lines = useApp((s) => s.debug);
  const [filter, setFilter] = useState('');
  const [hideTokens, setHideTokens] = useState(true);
  const shown = lines
    .filter((l) => (hideTokens ? !l.text.includes('"type":"token"') : true))
    .filter((l) => (filter ? l.text.toLowerCase().includes(filter.toLowerCase()) : true))
    .slice(-300);

  return (
    <div className="panel debug">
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
    </div>
  );
}
