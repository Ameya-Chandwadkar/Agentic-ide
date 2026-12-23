import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';
import { desktop, isTauri, listen } from '../lib/platform.js';
import { useApp } from '../state/store.js';

function TerminalView({ cwd, visible }: { cwd: string | undefined; visible: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const fitRef = useRef<{ fit: () => void } | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const term = new Terminal({
      fontSize: 13,
      fontFamily: "'Cascadia Code', Consolas, monospace",
      cursorBlink: true,
      theme: { background: '#101216', foreground: '#d4d7dd' },
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host.current);
    fit.fit();
    fitRef.current = fit;
    let id: number | undefined;
    let disposed = false;
    const cleanups: (() => void)[] = [];

    void (async () => {
      try {
        const opened = await desktop.ptyOpen(cwd, term.cols, term.rows);
        if (disposed) return void desktop.ptyClose(opened);
        id = opened;
        cleanups.push(
          await listen<{ id: number; data: string }>(
            'pty-data',
            (p) => p.id === opened && term.write(p.data),
          ),
          await listen<{ id: number }>(
            'pty-exit',
            (p) => p.id === opened && term.write('\r\n[process exited]\r\n'),
          ),
        );
        term.onData((data) => void desktop.ptyWrite(opened, data));
        term.onResize(({ cols, rows }) => void desktop.ptyResize(opened, cols, rows));
      } catch (err) {
        term.write(
          `Could not start a shell: ${err instanceof Error ? err.message : String(err)}\r\n`,
        );
      }
    })();

    const observer = new ResizeObserver(() => {
      if (host.current && host.current.offsetParent !== null) fit.fit();
    });
    observer.observe(host.current);
    return () => {
      disposed = true;
      observer.disconnect();
      for (const c of cleanups) c();
      if (id !== undefined) void desktop.ptyClose(id);
      term.dispose();
    };
  }, [cwd]);

  useEffect(() => {
    if (visible) setTimeout(() => fitRef.current?.fit(), 0);
  }, [visible]);

  return (
    <div ref={host} className="terminal-host" style={{ display: visible ? 'block' : 'none' }} />
  );
}

export default function TerminalPanel() {
  const workspace = useApp((s) => s.workspace);
  const [terms, setTerms] = useState<{ key: number; title: string }[]>([
    { key: 1, title: 'Terminal 1' },
  ]);
  const [active, setActive] = useState(1);
  const [counter, setCounter] = useState(1);

  if (!isTauri()) {
    return (
      <div className="empty">
        The terminal needs the desktop app (it uses a native pseudo-terminal).
      </div>
    );
  }

  const add = () => {
    const key = counter + 1;
    setCounter(key);
    setTerms((t) => [...t, { key, title: `Terminal ${key}` }]);
    setActive(key);
  };
  const close = (key: number) => {
    setTerms((t) => {
      const rest = t.filter((x) => x.key !== key);
      if (active === key) setActive(rest.at(-1)?.key ?? 0);
      return rest;
    });
  };

  return (
    <div className="terminal-panel">
      <div className="tabbar">
        {terms.map((t) => (
          <div
            key={t.key}
            className={`tab${t.key === active ? ' active' : ''}`}
            onClick={() => setActive(t.key)}
          >
            <span>{t.title}</span>
            <button
              type="button"
              className="icon tab-close"
              aria-label={`Close ${t.title}`}
              onClick={(e) => {
                e.stopPropagation();
                close(t.key);
              }}
            >
              ×
            </button>
          </div>
        ))}
        <button type="button" className="icon" title="New terminal" onClick={add}>
          ＋
        </button>
      </div>
      <div className="terminal-body">
        {terms.map((t) => (
          <TerminalView key={t.key} cwd={workspace} visible={t.key === active} />
        ))}
        {terms.length === 0 && <div className="empty">No terminals. Press ＋ to open one.</div>}
      </div>
    </div>
  );
}
