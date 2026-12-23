import { useEffect, useRef, useState } from 'react';
import type { PolicyModeName } from '@localpilot/protocol';
import { formatTokens, previewArgs } from '../lib/format.js';
import type { ChatItem } from '../state/chat.js';
import { useApp } from '../state/store.js';

const NO_MODELS: readonly { name: string }[] = [];

const MODES: { id: PolicyModeName; label: string; hint: string }[] = [
  {
    id: 'ask-always',
    label: 'Ask always',
    hint: 'Every edit and command waits for your approval.',
  },
  {
    id: 'ask-destructive',
    label: 'Review edits',
    hint: 'Edits are applied and wait in the review list; risky commands ask first.',
  },
  {
    id: 'auto',
    label: 'Auto',
    hint: 'Edits and safe commands run without asking. Dangerous commands still ask.',
  },
];

function Approval({ item }: { item: Extract<ChatItem, { kind: 'approval' }> }) {
  const answer = useApp.getState().answerApproval;
  const r = item.request;
  return (
    <div
      className={`card approval approval-${item.status}`}
      role="group"
      aria-label="Approval request"
    >
      <div className="card-title">
        {r.kind === 'command' ? (
          <>
            <span className={`risk risk-${r.risk}`}>{r.risk.replace('_', ' ')}</span> Run command?
          </>
        ) : (
          <>
            {r.isNewFile ? 'Create' : 'Edit'} <code>{r.path}</code>?
          </>
        )}
      </div>
      {r.kind === 'command' ? (
        <pre className="code">{r.command}</pre>
      ) : (
        <pre className="code diff">{r.diff}</pre>
      )}
      <div className="muted small">{r.reason}</div>
      {r.kind === 'command' && r.reasons.length > 0 && (
        <ul className="small muted">
          {r.reasons.map((x) => (
            <li key={x}>{x}</li>
          ))}
        </ul>
      )}
      {item.status === 'pending' ? (
        <div className="card-actions">
          <button type="button" className="primary" onClick={() => answer(item.approvalId, true)}>
            Approve
          </button>
          <button type="button" onClick={() => answer(item.approvalId, false)}>
            Decline
          </button>
        </div>
      ) : (
        <div className="small muted">
          {item.status === 'approved' ? '✓ Approved' : '✗ Declined'}
        </div>
      )}
    </div>
  );
}

function Item({ item }: { item: ChatItem }) {
  const { review, openFile, explain } = useApp.getState();
  switch (item.kind) {
    case 'user':
      return <div className="msg msg-user">{item.text}</div>;
    case 'thought':
      return <div className="msg msg-thought">{item.text}</div>;
    case 'tool': {
      const state = item.result === undefined ? 'running' : item.result.ok ? 'ok' : 'failed';
      return (
        <details className={`card tool tool-${state}`}>
          <summary>
            <span className="tool-status" aria-label={state}>
              {state === 'running' ? '…' : state === 'ok' ? '✓' : '✗'}
            </span>
            <strong>{item.tool}</strong>
            <span className="muted"> {previewArgs(item.args)}</span>
          </summary>
          <pre className="code">{JSON.stringify(item.args, null, 2)}</pre>
          {item.result && <pre className="code output">{item.result.output}</pre>}
        </details>
      );
    }
    case 'diff':
      return (
        <div className="card diff-card">
          <div className="card-title">
            {item.isNewFile ? 'Created' : 'Edited'}{' '}
            <button type="button" className="link" onClick={() => void openFile(item.path)}>
              {item.path}
            </button>
          </div>
          <details>
            <summary className="small muted">Show diff</summary>
            <pre className="code diff">{item.diff}</pre>
          </details>
          <div className="card-actions">
            <button type="button" onClick={() => review(item.path)}>
              Review
            </button>
            <button type="button" onClick={() => explain({ path: item.path, diff: item.diff })}>
              Explain
            </button>
          </div>
        </div>
      );
    case 'verify':
      return (
        <details className={`card tool tool-${item.ok ? 'ok' : 'failed'}`}>
          <summary>
            <span className="tool-status">{item.ok ? '✓' : '✗'}</span>
            <strong>check</strong> <span className="muted">{item.command}</span>
          </summary>
          <pre className="code output">{item.output}</pre>
        </details>
      );
    case 'phase':
      return <div className="phase">{item.text}</div>;
    case 'info':
      return <div className={`msg msg-info msg-${item.level}`}>{item.text}</div>;
    case 'approval':
      return <Approval item={item} />;
    case 'final':
      return (
        <div className={`msg msg-final${item.aborted ? ' aborted' : ''}`}>
          {item.text}
          {item.retryable && <RetryButton />}
          {item.verified !== null && !item.aborted && (
            <div className={`small ${item.verified ? 'ok' : 'bad'}`}>
              {item.verified ? '✓ Checks passed' : '✗ Checks failed'}
            </div>
          )}
        </div>
      );
  }
}

function RetryButton() {
  const running = useApp((s) => s.taskId !== null);
  const connected = useApp((s) => s.status === 'connected');
  return (
    <div className="card-actions">
      <button
        type="button"
        disabled={running || !connected}
        onClick={() => useApp.getState().retryLastTask()}
      >
        ↻ Try again
      </button>
    </div>
  );
}

function ChatHistory({ disabled }: { disabled: boolean }) {
  const chats = useApp((s) => s.chats);
  const current = useApp((s) => s.currentChat);
  const { chatNew, chatOpen, chatDelete } = useApp.getState();
  return (
    <div className="chat-history">
      <select
        aria-label="Chat history"
        value={current ?? ''}
        disabled={disabled}
        onChange={(e) => (e.target.value === '' ? chatNew() : chatOpen(e.target.value))}
        title="Earlier chats in this project"
      >
        <option value="">New chat</option>
        {chats.map((c) => (
          <option key={c.id} value={c.id}>
            {c.title} · {new Date(c.updatedAt).toLocaleDateString()}
          </option>
        ))}
      </select>
      <button type="button" className="icon" title="New chat" disabled={disabled} onClick={chatNew}>
        ＋
      </button>
      <button
        type="button"
        className="icon"
        title="Delete this chat"
        aria-label="Delete this chat"
        disabled={disabled || current === null}
        onClick={() => current && chatDelete(current)}
      >
        🗑
      </button>
    </div>
  );
}

function ContextMeter() {
  const ctx = useApp((s) => s.task.context);
  if (!ctx) return null;
  const pct = Math.min(100, Math.round((ctx.used / ctx.num) * 100));
  return (
    <div className="meter" title={`Context: about ${ctx.used} of ${ctx.num} tokens used`}>
      <div
        className={`meter-fill${pct > 85 ? ' hot' : pct > 65 ? ' warm' : ''}`}
        style={{ width: `${pct}%` }}
      />
      <span>
        ctx {formatTokens(ctx.used)}/{formatTokens(ctx.num)}
      </span>
    </div>
  );
}

export function AgentPanel({ onOpenSettings }: { onOpenSettings: () => void }) {
  const items = useApp((s) => s.task.items);
  const live = useApp((s) => s.task.live);
  const working = useApp((s) => s.task.working);
  const swapping = useApp((s) => s.task.swapping);
  const taskId = useApp((s) => s.taskId);
  const mode = useApp((s) => s.settings.mode);
  const model = useApp((s) => s.settings.model);
  const selected = useApp((s) => s.models?.selected);
  const installed = useApp((s) => s.models?.installed ?? NO_MODELS);
  const connected = useApp((s) => s.status === 'connected');
  const { runTask, stopTask, updateSettings } = useApp.getState();
  const [text, setText] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = list.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [items, live]);

  const send = () => {
    if (!text.trim() || taskId) return;
    runTask(text);
    setText('');
    pinned.current = true;
  };
  const running = taskId !== null;

  return (
    <div className="panel agent">
      <div className="agent-head">
        <select
          aria-label="Model"
          value={model ?? ''}
          onChange={(e) =>
            updateSettings({ model: e.target.value === '' ? undefined : e.target.value })
          }
          disabled={running}
          title="Default model for all roles (set per-role models in Settings)"
        >
          <option value="">{selected ? `Auto (${selected})` : 'Auto'}</option>
          {installed.map((m) => (
            <option key={m.name} value={m.name}>
              {m.name}
            </option>
          ))}
        </select>
        <button type="button" className="icon" title="Settings" onClick={onOpenSettings}>
          ⚙
        </button>
      </div>
      <ChatHistory disabled={running || !connected} />
      <div className="seg" role="radiogroup" aria-label="Approval mode">
        {MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            role="radio"
            aria-checked={mode === m.id}
            className={mode === m.id ? 'active' : ''}
            title={m.hint}
            onClick={() => updateSettings({ mode: m.id })}
          >
            {m.label}
          </button>
        ))}
      </div>

      <div
        className="chat"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {items.length === 0 && (
          <div className="empty small">
            <p>
              Describe a change and the agent will plan it, edit files, run your checks and show you
              the diff.
            </p>
            <p className="muted">Everything runs on your own models.</p>
          </div>
        )}
        {items.map((it) => (
          <Item key={it.id} item={it} />
        ))}
        {running && (
          <div className="working" aria-live="polite">
            <span className="spinner" />
            {swapping ? (
              <span>Swapping model… loading {swapping}</span>
            ) : (
              <span>{working ? `${working.role} (${working.model}) is working…` : 'Working…'}</span>
            )}
            {live && !swapping && <div className="live">{live.slice(-160)}</div>}
          </div>
        )}
      </div>

      <div className="composer">
        <ContextMeter />
        <textarea
          aria-label="Task for the agent"
          placeholder={
            connected
              ? 'Ask the agent to change something…  (Enter to send, Shift+Enter for a new line)'
              : 'Connecting to the agent…'
          }
          value={text}
          rows={3}
          disabled={!connected}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="composer-actions">
          {running ? (
            <button type="button" className="danger" onClick={stopTask}>
              ■ Stop
            </button>
          ) : (
            <button
              type="button"
              className="primary"
              disabled={!connected || !text.trim()}
              onClick={send}
            >
              Send
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
