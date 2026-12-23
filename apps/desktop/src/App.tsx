import { Suspense, lazy, useEffect, useState } from 'react';
import { AgentPanel } from './components/AgentPanel.js';
import { ChangesPanel } from './components/ChangesPanel.js';
import { DebugPanel } from './components/DebugPanel.js';
import { DialogHost } from './components/DialogHost.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { Explorer } from './components/Explorer.js';
import { InsightPanel } from './components/InsightPanel.js';
import { SettingsDialog } from './components/SettingsDialog.js';
import { Splitter } from './components/Splitter.js';
import { StatusBar } from './components/StatusBar.js';
import { Toasts } from './components/Toasts.js';
import { Welcome } from './components/Welcome.js';
import { windowTitle } from './lib/title.js';
import { type RightTab, useApp } from './state/store.js';

// Monaco and xterm are large; load them only when the IDE is actually shown.
const EditorArea = lazy(() => import('./components/EditorArea.js'));
const DiffReview = lazy(() => import('./components/DiffReview.js'));
const TerminalPanel = lazy(() => import('./components/TerminalPanel.js'));

function usePersistedSize(key: string, initial: number): [number, (n: number) => void] {
  const [size, setSize] = useState(() => {
    const saved = Number(localStorage.getItem(`localpilot.${key}`));
    return Number.isFinite(saved) && saved > 0 ? saved : initial;
  });
  return [
    size,
    (n) => {
      setSize(n);
      localStorage.setItem(`localpilot.${key}`, String(Math.round(n)));
    },
  ];
}

const RIGHT_TABS: { id: RightTab; label: string }[] = [
  { id: 'agent', label: 'Agent' },
  { id: 'insight', label: 'Insight' },
  { id: 'changes', label: 'Changes' },
  { id: 'debug', label: 'Debug' },
];

export function App() {
  const workspace = useApp((s) => s.workspace);
  const status = useApp((s) => s.status);
  const showExplorer = useApp((s) => s.showExplorer);
  const showBottom = useApp((s) => s.showBottom);
  const rightTab = useApp((s) => s.rightTab);
  const reviewPath = useApp((s) => s.reviewPath);
  const pending = useApp((s) => s.changes.length);
  const toast = useApp((s) => s.toast);
  const { toggleExplorer, toggleBottom, setRightTab, openFolder } = useApp.getState();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [leftW, setLeftW] = usePersistedSize('leftW', 240);
  const [rightW, setRightW] = usePersistedSize('rightW', 400);
  const [bottomH, setBottomH] = usePersistedSize('bottomH', 240);

  useEffect(() => {
    useApp.getState().connectDev();
  }, []);

  useEffect(() => {
    const folder = workspace?.split(/[\\/]/).at(-1);
    document.title = windowTitle(folder);
  }, [workspace]);

  // The IDE is shown once the agent has said hello; before that, the welcome screen.
  const inIde = workspace !== undefined && status !== 'idle';
  if (!inIde) {
    return (
      <>
        <Welcome />
        <Toasts />
        <DialogHost />
      </>
    );
  }

  return (
    <div className="ide">
      <header className="toolbar">
        <strong className="brand">LocalPilot</strong>
        <span className="muted folder" title={workspace}>
          {workspace.split(/[\\/]/).at(-1)}
        </span>
        <button type="button" onClick={() => void openFolder()} title="Open another folder">
          Open…
        </button>
        <span className="spacer" />
        <button
          type="button"
          className={showExplorer ? 'toggled' : ''}
          onClick={toggleExplorer}
          title="Toggle explorer"
        >
          Explorer
        </button>
        <button
          type="button"
          className={showBottom ? 'toggled' : ''}
          onClick={toggleBottom}
          title="Toggle terminal"
        >
          Terminal
        </button>
        <button type="button" onClick={() => setSettingsOpen(true)}>
          Settings
        </button>
      </header>

      <div className="workbench">
        {showExplorer && (
          <>
            <aside style={{ width: leftW }} className="left">
              <ErrorBoundary label="the explorer" onError={(e) => toast('error', e.message)}>
                <Explorer />
              </ErrorBoundary>
            </aside>
            <Splitter axis="x" size={leftW} min={160} max={520} onChange={setLeftW} />
          </>
        )}

        <section className="center">
          <div className="center-top">
            <ErrorBoundary label="the editor" onError={(e) => toast('error', e.message)}>
              <Suspense fallback={<div className="empty">Loading editor…</div>}>
                {reviewPath ? <DiffReview path={reviewPath} /> : <EditorArea />}
              </Suspense>
            </ErrorBoundary>
          </div>
          {showBottom && (
            <>
              <Splitter axis="y" size={bottomH} min={100} max={600} invert onChange={setBottomH} />
              <div className="bottom" style={{ height: bottomH }}>
                <ErrorBoundary label="the terminal">
                  <Suspense fallback={<div className="empty">Loading terminal…</div>}>
                    <TerminalPanel />
                  </Suspense>
                </ErrorBoundary>
              </div>
            </>
          )}
        </section>

        <Splitter axis="x" size={rightW} min={300} max={720} invert onChange={setRightW} />
        <aside style={{ width: rightW }} className="right">
          <nav className="tabbar" role="tablist">
            {RIGHT_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={rightTab === t.id}
                className={`tab${rightTab === t.id ? ' active' : ''}`}
                onClick={() => setRightTab(t.id)}
              >
                {t.label}
                {t.id === 'changes' && pending > 0 && <span className="count">{pending}</span>}
              </button>
            ))}
          </nav>
          <div className="right-body">
            <ErrorBoundary label="this panel" onError={(e) => toast('error', e.message)}>
              {rightTab === 'agent' && <AgentPanel onOpenSettings={() => setSettingsOpen(true)} />}
              {rightTab === 'insight' && <InsightPanel />}
              {rightTab === 'changes' && <ChangesPanel />}
              {rightTab === 'debug' && <DebugPanel />}
            </ErrorBoundary>
          </div>
        </aside>
      </div>

      <StatusBar />
      {settingsOpen && <SettingsDialog onClose={() => setSettingsOpen(false)} />}
      <Toasts />
      <DialogHost />
    </div>
  );
}
