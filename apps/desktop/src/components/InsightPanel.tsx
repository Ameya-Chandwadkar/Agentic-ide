import { useApp } from '../state/store.js';

export function InsightPanel() {
  const insights = useApp((s) => s.insights);
  const on = useApp((s) => s.insightOn);
  const { setInsight, openFile } = useApp.getState();
  const shown = [...insights].reverse();

  return (
    <div className="panel insight">
      <div className="panel-header">
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={on}
            onChange={(e) => setInsight(e.target.checked)}
          />
          <span>Explain what the agent does</span>
        </label>
      </div>
      <div className="scroll">
        {!on && insights.length === 0 && (
          <div className="empty small">
            <p>Insight writes a short what / how / why note beside each change the agent makes.</p>
            <p className="muted">
              It uses a small model in the background and never slows the agent down. Turn it on
              above, or right-click code in the editor and choose “Explain this code”.
            </p>
          </div>
        )}
        {on && insights.length === 0 && (
          <div className="empty small">Waiting for the agent’s next change…</div>
        )}
        {shown.map((i) => (
          <article key={i.id} className="card insight-card">
            <header className="small muted">
              {new Date(i.at).toLocaleTimeString()} · {i.trigger.replace('_', ' ')}
              {i.source !== 'model' && (
                <span className="tag" title="Built from the diff, not written by a model">
                  {i.source === 'on_demand' ? 'on demand' : 'summary'}
                </span>
              )}
            </header>
            <dl>
              <dt>What</dt>
              <dd>{i.what}</dd>
              <dt>How</dt>
              <dd>{i.how}</dd>
              <dt>Why</dt>
              <dd>{i.why}</dd>
            </dl>
            {i.where.length > 0 && (
              <div className="where">
                {i.where.map((w, n) => (
                  <button
                    key={`${w.path}:${w.start_line ?? 0}:${n}`}
                    type="button"
                    className="link"
                    onClick={() => void openFile(w.path, w.start_line)}
                  >
                    {w.path}
                    {w.start_line
                      ? `:${w.start_line}${w.end_line && w.end_line !== w.start_line ? `–${w.end_line}` : ''}`
                      : ''}
                  </button>
                ))}
              </div>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
