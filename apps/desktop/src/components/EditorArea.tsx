import Editor, { type OnMount } from '@monaco-editor/react';
import { useEffect, useRef } from 'react';
import '../lib/monaco-setup.js';
import { monaco } from '../lib/monaco-setup.js';
import { baseName, languageFor } from '../lib/language.js';
import { InlineEditBar } from './InlineEditBar.js';
import { MAX_SELECTION_CHARS, splitAroundSelection } from '../lib/inline-edit.js';
import { isDirty } from '../state/tabs.js';
import { useApp } from '../state/store.js';

function TabBar() {
  const tabs = useApp((s) => s.tabs);
  const active = useApp((s) => s.activeTab);
  const reviewing = useApp((s) => s.reviewPath);
  const { setActiveTab, closeTab } = useApp.getState();
  return (
    <div className="tabbar" role="tablist">
      {tabs.map((t) => (
        <div
          key={t.path}
          role="tab"
          aria-selected={t.path === active && !reviewing}
          className={`tab${t.path === active && !reviewing ? ' active' : ''}`}
          title={t.path}
          onClick={() => setActiveTab(t.path)}
          onAuxClick={(e) => e.button === 1 && void closeTab(t.path)}
        >
          <span>{baseName(t.path)}</span>
          {isDirty(t) && (
            <span className="dirty" title="Unsaved changes">
              ●
            </span>
          )}
          <button
            type="button"
            className="icon tab-close"
            aria-label={`Close ${t.path}`}
            onClick={(e) => {
              e.stopPropagation();
              void closeTab(t.path);
            }}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

export default function EditorArea() {
  const tabs = useApp((s) => s.tabs);
  const activePath = useApp((s) => s.activeTab);
  const tab = tabs.find((t) => t.path === activePath);
  const { editTab, saveTab, reloadTab, keepMine, explain } = useApp.getState();
  const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
  const saveRef = useRef(saveTab);
  saveRef.current = saveTab;
  const activeRef = useRef(activePath);
  activeRef.current = activePath;
  const known = useRef<Set<string>>(new Set());

  // Free the Monaco model of a closed tab (undo history goes with it).
  useEffect(() => {
    const now = new Set(tabs.map((t) => t.path));
    for (const path of known.current) {
      if (!now.has(path)) monaco.editor.getModel(monaco.Uri.parse(`file:///${path}`))?.dispose();
    }
    known.current = now;
  }, [tabs]);

  // Scroll to a requested line (Insight links, diff cards).
  const nonce = tab?.reveal?.nonce;
  useEffect(() => {
    const line = tab?.reveal?.line;
    if (line !== undefined && editorRef.current) {
      editorRef.current.revealLineInCenter(line);
      editorRef.current.setPosition({ lineNumber: line, column: 1 });
    }
  }, [nonce, tab?.reveal?.line, tab?.path]);

  const acceptInlineEdit = () => {
    const st = useApp.getState();
    const edit = st.inlineEdit;
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!edit || edit.replacement === undefined || !editor || !model) return;
    if (model.getValueInRange(edit.range) !== edit.selection) {
      st.toast('error', 'The code changed while the model was working. Select it again and retry.');
      st.closeInlineEdit();
      return;
    }
    editor.pushUndoStop();
    editor.executeEdits('localpilot-inline', [
      { range: edit.range, text: edit.replacement, forceMoveMarkers: true },
    ]);
    editor.pushUndoStop();
    st.closeInlineEdit();
    editor.focus();
  };

  const onMount: OnMount = (editor, m) => {
    editorRef.current = editor;
    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
      if (activeRef.current) void saveRef.current(activeRef.current);
    });
    editor.addAction({
      id: 'localpilot.explain',
      label: 'LocalPilot: Explain this code',
      contextMenuGroupId: 'navigation',
      run: (ed) => {
        const path = activeRef.current;
        if (!path) return;
        const sel = ed.getSelection();
        const text = sel && !sel.isEmpty() ? (ed.getModel()?.getValueInRange(sel) ?? '') : '';
        explain({
          path,
          line: sel?.startLineNumber ?? 1,
          ...(text ? { note: `Selected code:\n${text.slice(0, 2500)}` } : {}),
        });
      },
    });
    editor.addAction({
      id: 'localpilot.inlineEdit',
      label: 'LocalPilot: Edit selection with AI',
      keybindings: [m.KeyMod.CtrlCmd | m.KeyCode.KeyK],
      contextMenuGroupId: 'navigation',
      run: (ed) => {
        const path = activeRef.current;
        const model = ed.getModel();
        const sel = ed.getSelection();
        if (!path || !model || !sel) return;
        // No selection: rewrite the current line.
        const range = sel.isEmpty()
          ? {
              startLineNumber: sel.startLineNumber,
              startColumn: 1,
              endLineNumber: sel.startLineNumber,
              endColumn: model.getLineMaxColumn(sel.startLineNumber),
            }
          : {
              startLineNumber: sel.startLineNumber,
              startColumn: sel.startColumn,
              endLineNumber: sel.endLineNumber,
              endColumn: sel.endColumn,
            };
        const start = model.getOffsetAt({
          lineNumber: range.startLineNumber,
          column: range.startColumn,
        });
        const end = model.getOffsetAt({ lineNumber: range.endLineNumber, column: range.endColumn });
        if (end - start > MAX_SELECTION_CHARS) {
          useApp
            .getState()
            .toast('warning', 'That selection is too large for an inline edit. Select less code.');
          return;
        }
        useApp
          .getState()
          .openInlineEdit({ path, range, ...splitAroundSelection(model.getValue(), start, end) });
      },
    });
    const line = useApp.getState().tabs.find((t) => t.path === activeRef.current)?.reveal?.line;
    if (line) editor.revealLineInCenter(line);
  };

  return (
    <div className="editor-area">
      <TabBar />
      {tab ? (
        <>
          {tab.externalChange && (
            <div className="banner banner-warn" role="alert">
              <span>{baseName(tab.path)} changed on disk while you have unsaved edits.</span>
              <span className="spacer" />
              <button type="button" onClick={() => void reloadTab(tab.path)}>
                Reload from disk
              </button>
              <button type="button" onClick={() => keepMine(tab.path)}>
                Keep mine
              </button>
            </div>
          )}
          <div className="editor-host">
            <InlineEditBar onAccept={acceptInlineEdit} />
            <Editor
              theme="localpilot-dark"
              path={`file:///${tab.path}`}
              defaultLanguage={languageFor(tab.path)}
              language={languageFor(tab.path)}
              value={tab.content}
              keepCurrentModel
              onChange={(v) => editTab(tab.path, v ?? '')}
              onMount={onMount}
              loading={<div className="empty">Loading editor…</div>}
              options={{
                automaticLayout: true,
                fontSize: 13,
                fontFamily: "'Cascadia Code', 'Fira Code', Consolas, monospace",
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                renderWhitespace: 'selection',
                smoothScrolling: true,
                tabSize: 2,
              }}
            />
          </div>
        </>
      ) : (
        <div className="empty">
          <p>Open a file from the explorer, or ask the agent to make a change.</p>
        </div>
      )}
    </div>
  );
}

export { TabBar };
