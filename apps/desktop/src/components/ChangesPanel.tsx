import { useApp } from '../state/store.js';

const count = (diff: string, sign: '+' | '-') =>
  diff.split('\n').filter((l) => l.startsWith(sign) && !l.startsWith(`${sign}${sign}${sign}`))
    .length;

export function ChangesPanel() {
  const changes = useApp((s) => s.changes);
  const canUndo = useApp((s) => s.canUndo);
  const reviewing = useApp((s) => s.reviewPath);
  const { changesAction, review, explain } = useApp.getState();

  return (
    <div className="panel changes">
      <div className="panel-header">
        <span>
          {changes.length === 0
            ? 'No pending changes'
            : `${changes.length} file${changes.length === 1 ? '' : 's'} to review`}
        </span>
        <span className="spacer" />
        <button
          type="button"
          disabled={!canUndo}
          title="Undo the last change the agent or a review action made"
          onClick={() => changesAction('undo')}
        >
          ↶ Undo
        </button>
      </div>
      {changes.length > 0 && (
        <div className="bulk">
          <button type="button" className="primary" onClick={() => changesAction('accept_all')}>
            Accept all
          </button>
          <button type="button" className="danger" onClick={() => changesAction('reject_all')}>
            Reject all
          </button>
        </div>
      )}
      <ul className="scroll change-list">
        {changes.map((c) => (
          <li key={c.path} className={c.path === reviewing ? 'active' : ''}>
            <button
              type="button"
              className="link change-name"
              onClick={() => review(c.path)}
              title="Open the diff"
            >
              {c.path}
            </button>
            <span className="small">
              {c.isNewFile && <span className="tag">new</span>}{' '}
              <span className="ok">+{count(c.diff, '+')}</span>{' '}
              <span className="bad">−{count(c.diff, '-')}</span>
            </span>
            <span className="change-actions">
              <button
                type="button"
                className="icon"
                title="Explain"
                onClick={() => explain({ path: c.path, diff: c.diff })}
              >
                ⓘ
              </button>
              <button
                type="button"
                className="icon ok"
                title="Accept"
                aria-label={`Accept ${c.path}`}
                onClick={() => changesAction('accept', c.path)}
              >
                ✓
              </button>
              <button
                type="button"
                className="icon bad"
                title="Reject (restores the original)"
                aria-label={`Reject ${c.path}`}
                onClick={() => changesAction('reject', c.path)}
              >
                ✗
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
