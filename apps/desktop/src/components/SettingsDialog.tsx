import { useState } from 'react';
import { MODEL_ROLE_LIST } from '../lib/roles.js';
import { useApp } from '../state/store.js';
import type { Settings } from '@localpilot/protocol';

const NO_MODELS: readonly { name: string }[] = [];
const EMBEDDING_NAME = /embed|bge-|minilm|(^|[-/])e5-/i;

const PRESETS = [
  { id: 'ollama', label: 'Ollama', backend: 'ollama', endpoint: undefined },
  {
    id: 'llamacpp',
    label: 'llama.cpp server (llama-server)',
    backend: 'openai',
    endpoint: 'http://127.0.0.1:8080',
  },
  { id: 'lmstudio', label: 'LM Studio', backend: 'openai', endpoint: 'http://127.0.0.1:1234' },
] as const;

function presetOf(s: Pick<Settings, 'backend' | 'endpoint'>): string {
  const base = s.endpoint?.replace(/\/+$/, '').replace(/\/v1$/, '');
  return (
    PRESETS.find(
      (p) => p.backend === s.backend && (p.endpoint ?? undefined) === (base || undefined),
    )?.id ?? 'custom'
  );
}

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
            <legend>Semantic search</legend>
            <label>
              Embedding model (finds code by meaning; indexed in the background)
              <select
                aria-label="Embedding model"
                value={draft.embeddingModel ?? ''}
                onChange={(e) =>
                  set('embeddingModel', e.target.value === '' ? undefined : e.target.value)
                }
              >
                <option value="">Off</option>
                {installed
                  .filter((m) => EMBEDDING_NAME.test(m.name))
                  .map((m) => (
                    <option key={m.name} value={m.name}>
                      {m.name}
                    </option>
                  ))}
                {draft.embeddingModel &&
                  !installed.some((m) => m.name === draft.embeddingModel) && (
                    <option value={draft.embeddingModel}>
                      {draft.embeddingModel} (not installed)
                    </option>
                  )}
              </select>
            </label>
            <p className="small muted">
              Needs an embedding model, e.g. <code>ollama pull nomic-embed-text</code> (about 270
              MB).
            </p>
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
              Preset
              <select
                aria-label="Model server preset"
                value={presetOf(draft)}
                onChange={(e) => {
                  const p = PRESETS.find((x) => x.id === e.target.value);
                  if (!p) return;
                  setDraft((d) => ({ ...d, backend: p.backend, endpoint: p.endpoint }));
                }}
              >
                {PRESETS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
                <option value="custom">Custom address…</option>
              </select>
            </label>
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
              LocalPilot only talks to the address entered here (normally this computer). With
              llama.cpp the server loads one model, set when you start it; the model picker above
              then just names it.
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
