import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Workspace } from '../workspace/workspace.js';

async function readJson(file: string): Promise<Record<string, unknown> | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await readFile(file);
    return true;
  } catch {
    return false;
  }
}

/** The npm placeholder `npm init` writes; running it would always fail. */
const PLACEHOLDER_TEST = /no test specified/i;

/**
 * Guesses how to check this project: the `test` script of a Node project, pytest/unittest for
 * Python, `go test`, `cargo test`. Returns [] when nothing is recognisable (verify is then
 * skipped). Users can always pass explicit commands instead.
 */
export async function detectVerifyCommands(workspace: Workspace): Promise<string[]> {
  const root = workspace.root;
  const pkg = await readJson(path.join(root, 'package.json'));
  if (pkg) {
    const scripts = pkg['scripts'];
    const test =
      typeof scripts === 'object' && scripts !== null
        ? (scripts as Record<string, unknown>)['test']
        : undefined;
    if (typeof test === 'string' && !PLACEHOLDER_TEST.test(test)) return ['npm test --silent'];
    return [];
  }
  if (await exists(path.join(root, 'go.mod'))) return ['go test ./...'];
  if (await exists(path.join(root, 'Cargo.toml'))) return ['cargo test --quiet'];
  if (
    (await exists(path.join(root, 'pytest.ini'))) ||
    (await exists(path.join(root, 'pyproject.toml'))) ||
    (await exists(path.join(root, 'setup.cfg')))
  ) {
    return ['python -m pytest -q'];
  }
  return [];
}
