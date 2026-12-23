import { formatBytes } from '../lib/format.js';
import { desktop, isTauri } from '../lib/platform.js';
import { useApp } from '../state/store.js';

export function StatusBar() {
  const status = useApp((s) => s.status);
  const detail = useApp((s) => s.statusDetail);
  const workspace = useApp((s) => s.workspace);
  const models = useApp((s) => s.models);
  const swapping = useApp((s) => s.task.swapping);
  const mode = useApp((s) => s.settings.mode);

  const loaded = models?.running ?? [];
  const used = loaded.reduce((n, m) => n + m.sizeBytes, 0);
  const budget = models?.budgetBytes ?? 0;
  const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0;
  const label =
    status === 'connected'
      ? 'Agent connected'
      : status === 'failed'
        ? 'Agent unavailable'
        : status === 'idle'
          ? 'Not connected'
          : 'Connecting to agent…';

  return (
    <footer className="statusbar">
      <span className={`dot dot-${status}`} title={detail ?? label} />
      <span title={detail}>{label}</span>
      {workspace && (
        <span className="muted" title={workspace}>
          {workspace.split(/[\\/]/).at(-1)}
        </span>
      )}
      <span className="spacer" />
      {models?.error && (
        <span className="bad offline" title={models.error}>
          Model server unreachable
          <button
            type="button"
            className="link"
            onClick={() => {
              const { refreshModels, toast } = useApp.getState();
              if (!isTauri()) return void refreshModels();
              void desktop
                .ensureOllama()
                .then((r) => {
                  if (!r.running) toast('error', r.message ?? 'Ollama could not be started.');
                  return refreshModels();
                })
                .catch(() => refreshModels());
            }}
          >
            {isTauri() ? 'Start / retry' : 'Retry'}
          </button>
        </span>
      )}
      {swapping && (
        <span className="swap">
          <span className="spinner" /> swapping model… {swapping}
        </span>
      )}
      {!models?.error && (
        <span
          className="ram"
          title={
            loaded.length
              ? loaded.map((m) => `${m.name} (${formatBytes(m.sizeBytes)})`).join('\n')
              : 'No model loaded'
          }
        >
          <span className="meter small-meter">
            <span
              className={`meter-fill${pct > 85 ? ' hot' : pct > 65 ? ' warm' : ''}`}
              style={{ width: `${pct}%` }}
            />
          </span>
          {loaded.length === 0
            ? 'no model loaded'
            : `${loaded.map((m) => m.name).join(', ')} · ${formatBytes(used)} / ${formatBytes(budget)}`}
        </span>
      )}
      <span className="muted">{mode}</span>
    </footer>
  );
}
