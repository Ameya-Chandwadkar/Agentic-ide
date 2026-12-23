import { isTauri } from '../lib/platform.js';
import { useApp } from '../state/store.js';

export function Welcome() {
  const recent = useApp((s) => s.recent);
  const status = useApp((s) => s.status);
  const detail = useApp((s) => s.statusDetail);
  const { openFolder } = useApp.getState();
  const tauri = isTauri();

  return (
    <main className="welcome">
      <h1>LocalPilot</h1>
      <p className="muted">A coding IDE whose agent runs only on models on your own machine.</p>
      {tauri ? (
        <>
          <button
            type="button"
            className="primary big"
            disabled={status === 'connecting'}
            onClick={() => void openFolder()}
          >
            {status === 'connecting' ? 'Starting the agent…' : 'Open a folder…'}
          </button>
          {status === 'failed' && (
            <p className="bad" role="alert">
              {detail}
            </p>
          )}
          {recent.length > 0 && (
            <section>
              <h2>Recent</h2>
              <ul className="recent">
                {recent.map((r) => (
                  <li key={r}>
                    <button type="button" className="link" onClick={() => void openFolder(r)}>
                      {r}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      ) : (
        <div className="card">
          <p>
            This page is running in a plain browser, so it cannot start the agent itself. Start the
            sidecar and pass its address:
          </p>
          <pre className="code">{`pnpm --filter @localpilot/agent build
node packages/agent/dist/cli.js serve -w <your project>
# then open this page with  ?port=<port>&token=<token>  from the LOCALPILOT_READY line`}</pre>
          <p className="muted small">
            The desktop app (<code>pnpm tauri dev</code>) does all of this for you.
          </p>
        </div>
      )}
    </main>
  );
}
