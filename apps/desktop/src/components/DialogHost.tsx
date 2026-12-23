import { useEffect, useRef, useState } from 'react';
import { useDialog } from '../lib/dialogs.js';

export function DialogHost() {
  const current = useDialog((s) => s.current);
  const close = useDialog((s) => s.close);
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (current?.kind === 'text') {
      setText(current.initial);
      setTimeout(() => {
        input.current?.focus();
        input.current?.select();
      }, 0);
    }
  }, [current]);

  if (!current) return null;
  const cancel = () => {
    if (current.kind === 'confirm') current.resolve(false);
    else current.resolve(null);
    close();
  };
  const accept = () => {
    if (current.kind === 'confirm') current.resolve(true);
    else current.resolve(text.trim() === '' ? null : text.trim());
    close();
  };

  return (
    <div className="modal-backdrop" onMouseDown={cancel}>
      <div
        className="modal modal-small"
        role="dialog"
        aria-modal="true"
        aria-label={current.title}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') cancel();
          if (e.key === 'Enter' && current.kind === 'text') accept();
        }}
      >
        <h3>{current.title}</h3>
        {current.kind === 'confirm' ? (
          <p>{current.message}</p>
        ) : (
          <input
            ref={input}
            value={text}
            onChange={(e) => setText(e.target.value)}
            spellCheck={false}
          />
        )}
        <div className="modal-actions">
          <button type="button" onClick={cancel}>
            Cancel
          </button>
          <button
            type="button"
            className={current.kind === 'confirm' && current.danger ? 'danger' : 'primary'}
            onClick={accept}
            autoFocus={current.kind === 'confirm'}
          >
            {current.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
