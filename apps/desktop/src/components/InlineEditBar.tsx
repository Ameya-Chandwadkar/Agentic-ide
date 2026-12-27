import { useEffect, useRef } from 'react';
import { useApp } from '../state/store.js';

/** The Ctrl/Cmd+K prompt: ask, wait, then review the proposed replacement before it touches the buffer. */
export function InlineEditBar({ onAccept }: { onAccept: () => void }) {
  const state = useApp((s) => s.inlineEdit);
  const { submitInlineEdit, closeInlineEdit, stopTask } = useApp.getState();
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (state?.phase === 'input') input.current?.focus();
  }, [state?.phase]);

  if (!state) return null;
  const lines = state.selection === '' ? 0 : state.selection.split('\n').length;

  return (
    <div className="inline-edit" role="dialog" aria-label="Edit with AI">
      {state.phase !== 'review' && (
        <div className="inline-row">
          <input
            ref={input}
            aria-label="What should change?"
            placeholder={
              lines === 0
                ? 'Describe the code to insert…'
                : `Describe the change to the ${lines} selected line${lines === 1 ? '' : 's'}…`
            }
            value={state.instruction}
            disabled={state.phase === 'loading'}
            onChange={(e) =>
              useApp.setState((s) => ({
                inlineEdit: s.inlineEdit && { ...s.inlineEdit, instruction: e.target.value },
              }))
            }
            onKeyDown={(e) => {
              if (e.key === 'Escape') closeInlineEdit();
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitInlineEdit();
            }}
          />
          {state.phase === 'loading' ? (
            <>
              <span className="spinner" />
              <button
                type="button"
                onClick={() => {
                  stopTask();
                  closeInlineEdit();
                }}
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="primary"
                disabled={!state.instruction.trim()}
                onClick={() => submitInlineEdit()}
              >
                Generate
              </button>
              <button type="button" onClick={closeInlineEdit}>
                Close
              </button>
            </>
          )}
        </div>
      )}
      {state.error && <div className="bad small">{state.error}</div>}
      {state.phase === 'review' && (
        <>
          <div className="small muted">Proposed replacement</div>
          {state.selection !== '' && <pre className="code diff-del">{state.selection}</pre>}
          <pre className="code diff-add">{state.replacement}</pre>
          <div className="card-actions">
            <button type="button" className="primary" onClick={onAccept}>
              Accept
            </button>
            <button
              type="button"
              onClick={() =>
                useApp.setState((s) => ({
                  inlineEdit: s.inlineEdit && {
                    ...s.inlineEdit,
                    phase: 'input',
                    replacement: undefined,
                  },
                }))
              }
            >
              Change request
            </button>
            <button type="button" onClick={closeInlineEdit}>
              Discard
            </button>
          </div>
        </>
      )}
    </div>
  );
}
