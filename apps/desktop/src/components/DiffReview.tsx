import { DiffEditor } from '@monaco-editor/react';
import { useEffect, useRef, useState } from 'react';
import '../lib/monaco-setup.js';
import { languageFor } from '../lib/language.js';
import { useApp } from '../state/store.js';

/** Monaco diff editor for one pending agent change, with Accept / Reject. */
export default function DiffReview({ path }: { path: string }) {
  const change = useApp((s) => s.changes.find((c) => c.path === path));
  const { changesAction, review, explain } = useApp.getState();
  const [sideBySide, setSideBySide] = useState(true);
  const editorRef = useRef<
    Parameters<NonNullable<React.ComponentProps<typeof DiffEditor>['onMount']>>[0] | null
  >(null);

  // Detach the models before they are disposed, otherwise Monaco throws while unmounting.
  useEffect(
    () => () => {
      const ed = editorRef.current;
      editorRef.current = null;
      if (!ed) return;
      const models = ed.getModel();
      ed.setModel(null);
      models?.original.dispose();
      models?.modified.dispose();
    },
    [],
  );

  if (!change) return <div className="empty">This change is no longer pending.</div>;
  const hasTexts = change.current !== undefined;

  return (
    <div className="diff-review">
      <div className="banner">
        <strong>
          {change.isNewFile ? 'New file' : 'Changed'}: {path}
        </strong>
        <span className="spacer" />
        <label className="check">
          <input
            type="checkbox"
            checked={sideBySide}
            onChange={(e) => setSideBySide(e.target.checked)}
          />{' '}
          Side by side
        </label>
        <button type="button" onClick={() => explain({ path, diff: change.diff })}>
          Explain
        </button>
        <button type="button" className="danger" onClick={() => changesAction('reject', path)}>
          Reject
        </button>
        <button type="button" className="primary" onClick={() => changesAction('accept', path)}>
          Accept
        </button>
        <button type="button" onClick={() => review(undefined)}>
          Close
        </button>
      </div>
      <div className="editor-host">
        {hasTexts ? (
          <DiffEditor
            theme="localpilot-dark"
            original={change.original ?? ''}
            modified={change.current ?? ''}
            language={languageFor(path)}
            originalModelPath={`diff-original:///${path}`}
            modifiedModelPath={`diff-modified:///${path}`}
            keepCurrentOriginalModel
            keepCurrentModifiedModel
            onMount={(ed) => {
              editorRef.current = ed;
            }}
            options={{
              readOnly: true,
              renderSideBySide: sideBySide,
              automaticLayout: true,
              fontSize: 13,
              minimap: { enabled: false },
              scrollBeyondLastLine: false,
            }}
          />
        ) : (
          <pre className="raw-diff">{change.diff}</pre>
        )}
      </div>
    </div>
  );
}
