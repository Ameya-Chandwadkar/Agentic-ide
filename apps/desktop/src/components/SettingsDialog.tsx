import { useState } from 'react';
import { MODEL_ROLE_LIST } from '../lib/roles.js';
import { useApp } from '../state/store.js';
import type { Settings } from '@localpilot/protocol';

const NO_MODELS: readonly { name: string }[] = [];

export function SettingsDialog({ onClose }: { onClose: () => void }) {
  const current = useApp((s) => s.settings);
  const installed = useApp((s) => s.models?.installed ?? NO_MODELS);
  const busy = useApp((s) => s.taskId !== null);
  const [draft, setDraft] = useState<Settings>(current);
  const [verify, setVerify] = useState(current.verifyCommands.join('\n'));
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) =>
    setDraft((d) => ({ ...d, [k]: v }));

  const apply = () => {
    const verifyCommands = verify
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    useApp.getState().updateSettings({ ...draft, verifyCommands });
    onClose();
  };

  const modelSelect = (
    value: string | undefined,
    onChange: (v: string | undefined) => void,
    blank: string,
  ) => (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
    >
      <option value="">{blank}</option>
      {installed.map((m) => (
        <option key={m.name} value={m.name}>
          {m.name}
        </option>
      ))}
      {value && !installed.some((m) => m.name === value) && (
        <option value={value}>{value} (not installed)</option>
      )}
    </select>
  );

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && onClose()}
      >
        <h3>Settings</h3>
        {busy && (
          <p className="small muted">
            A task is running: model and context changes apply from the next task.
          </p>
        )}
        <div className="form">
          <fieldset>
            <legend>Models</legend>
            <label>
              Default model
              {modelSelect(
                draft.model,
                (v) => set('model', v),
                'Auto (best installed coder model that fits)',
              )}
            </label>
            {MODEL_ROLE_LIST.map((r) => (
              <label key={r.id} title={r.hint}>
                {r.label}
                {modelSelect(
                  draft.roles[r.id],
                  (v) =>
                    setDraft((d) => {
                      const roles = Object.fromEntries(
                        Object.entries(d.roles).filter(([role]) => role !== r.id),
                      );
                      return { ...d, roles: v ? { ...roles, [r.id]: v } : roles };
                    }),
                  'Same as default',
                )}
              </label>
            ))}
            <label className="check">
              <input
                type="checkbox"
                checked={draft.usePlanner}
                onChange={(e) => set('usePlanner', e.target.checked)}
              />{' '}
              Use a planner phase (when the planner model differs)
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.useReviewer}
                onChange={(e) => set('useReviewer', e.target.checked)}
              />{' '}
              Use a reviewer phase (when the reviewer model differs)
            </label>
            <label>
              Memory budget for loaded models (GB, 0 = automatic)
              <input
                type="number"
                min={0}
                step={0.5}
                value={draft.budgetGb}
                onChange={(e) => set('budgetGb', Number(e.target.value))}
              />
            </label>
          </fieldset>
          <fieldset>
            <legend>Agent</legend>
            <label>
              Context window (tokens)
              <input
                type="number"
                min={512}
                step={512}
                value={draft.numCtx}
                onChange={(e) => set('numCtx', Number(e.target.value))}
              />
            </label>
            <label>
              Max steps per task
              <input
                type="number"
                min={1}
                max={200}
                value={draft.maxSteps}
                onChange={(e) => set('maxSteps', Number(e.target.value))}
              />
            </label>
            <label>
              Checks to run after each edit (one command per line; empty = detect automatically)
              <textarea
                rows={3}
                value={verify}
                onChange={(e) => setVerify(e.target.value)}
                spellCheck={false}
                placeholder="npm test"
              />
            </label>
          </fieldset>
          <fieldset>
            <legend>Insight</legend>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.insight}
                onChange={(e) => set('insight', e.target.checked)}
              />{' '}
              Explain changes as they happen
            </label>
            <label className="check">
              <input
                type="checkbox"
                checked={draft.insightVerbose}
                onChange={(e) => set('insightVerbose', e.target.checked)}
              />{' '}
              Also explain file reads
            </label>
          </fieldset>
          <fieldset>
            <legend>Model server</legend>
            <label>
              Type
              <select
                value={draft.backend}
                onChange={(e) => set('backend', e.target.value as Settings['backend'])}
              >
                <option value="ollama">Ollama</option>
                <option value="openai">OpenAI-compatible (llama.cpp, LM Studio)</option>
              </select>
            </label>
            <label>
              Address (blank = default)
              <input
                value={draft.endpoint ?? ''}
                placeholder={
                  draft.backend === 'ollama' ? 'http://127.0.0.1:11434' : 'http://127.0.0.1:1234/v1'
                }
                onChange={(e) =>
                  set('endpoint', e.target.value === '' ? undefined : e.target.value)
                }
              />
            </label>
            <p className="small muted">
              Only local addresses are used. LocalPilot never contacts any other host.
            </p>
          </fieldset>
        </div>
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="primary" onClick={apply}>
            Apply
          </button>
        </div>
      </div>
    </div>
  );
}
