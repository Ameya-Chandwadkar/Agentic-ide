import { windowTitle } from './lib/title.js';

export function App() {
  return (
    <main className="app-shell">
      <h1>{windowTitle()}</h1>
      <p>Local-only coding IDE. Editor, terminal and agent panels arrive in later phases.</p>
    </main>
  );
}
