// Builds everything the installer needs besides the Tauri binary, into
// apps/desktop/src-tauri/resources/sidecar/:
//   cli.cjs    the agent, bundled into one CommonJS file (no node_modules needed)
//   node(.exe) the Node.js runtime that is running this script, so users do not need Node
//   rg(.exe)   ripgrep for the grep_search tool
// Run from the repo root after `pnpm build`:  node scripts/package/prepare-sidecar.mjs
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = path.join(root, 'apps', 'desktop', 'src-tauri', 'resources', 'sidecar');
const entry = path.join(root, 'packages', 'agent', 'dist', 'cli.js');
const exe = process.platform === 'win32' ? '.exe' : '';

if (!existsSync(entry)) {
  console.error(`Missing ${entry}. Run "pnpm build" first.`);
  process.exit(1);
}
if (Number(process.versions.node.split('.')[0]) < 20) {
  console.error(`Node ${process.versions.node} is too old to bundle (need 20+).`);
  process.exit(1);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// 1. The agent as one file. The "type: module" of the workspace packages is irrelevant once bundled.
const bundle = await rolldown({
  input: entry,
  platform: 'node',
  logLevel: 'warn',
  // Optional native accelerators of `ws`; it falls back to plain JS without them.
  external: ['bufferutil', 'utf-8-validate'],
});
await bundle.write({
  file: path.join(out, 'cli.cjs'),
  format: 'cjs',
  minify: true,
  codeSplitting: false,
});
await bundle.close();
console.log(
  `bundled agent  -> cli.cjs (${(statSync(path.join(out, 'cli.cjs')).size / 1024).toFixed(0)} KB)`,
);

// 2. Node runtime.
copyFileSync(process.execPath, path.join(out, `node${exe}`));
if (exe === '') chmodSync(path.join(out, 'node'), 0o755);
console.log(`copied Node ${process.version} -> node${exe}`);

// 3. ripgrep, from the package the agent already depends on.
const require = createRequire(path.join(root, 'packages', 'agent', 'package.json'));
const { rgPath } = require('@vscode/ripgrep');
if (!existsSync(rgPath)) {
  console.error(`ripgrep binary not found at ${rgPath}; run "pnpm install" again.`);
  process.exit(1);
}
copyFileSync(rgPath, path.join(out, `rg${exe}`));
if (exe === '') chmodSync(path.join(out, 'rg'), 0o755);
console.log(`copied ripgrep -> rg${exe}`);

// 4. Smoke test: the bundle must start with only the copied runtime and report ready.
const probe = spawnSync(
  path.join(out, `node${exe}`),
  [path.join(out, 'cli.cjs'), 'serve', '-w', root],
  {
    input: '',
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...process.env, LOCALPILOT_TOKEN: 'smoke', LOCALPILOT_RG: path.join(out, `rg${exe}`) },
  },
);
if (!probe.stdout.includes('LOCALPILOT_READY')) {
  console.error('The bundled sidecar did not become ready:\n', probe.stdout, probe.stderr);
  process.exit(1);
}
console.log('smoke test passed: bundled sidecar starts and reports ready');
