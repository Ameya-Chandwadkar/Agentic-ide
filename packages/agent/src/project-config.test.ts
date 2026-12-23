import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_CONFIG_FILE, loadProjectConfig, parseProjectConfig } from './project-config.js';

describe('parseProjectConfig', () => {
  it('maps a full config onto settings and tool limits', () => {
    const c = parseProjectConfig(
      JSON.stringify({
        $schema: 'x',
        verify: ['pnpm test', 'pnpm lint'],
        ignore: ['dist/', '*.log'],
        allowCommands: ['pnpm test'],
        model: 'qwen2.5-coder:7b',
        roles: { planner: 'big:14b' },
        mode: 'auto',
        numCtx: 16384,
        maxSteps: 40,
        budgetGb: 12,
        usePlanner: false,
        useReviewer: false,
        insight: true,
        commandTimeoutSeconds: 120,
      }),
    );
    expect(c.warnings).toEqual([]);
    expect(c.settings).toEqual({
      verifyCommands: ['pnpm test', 'pnpm lint'],
      model: 'qwen2.5-coder:7b',
      roles: { planner: 'big:14b' },
      mode: 'auto',
      numCtx: 16384,
      maxSteps: 40,
      budgetGb: 12,
      usePlanner: false,
      useReviewer: false,
      insight: true,
    });
    expect(c.tools).toEqual({
      ignoredPaths: ['dist/', '*.log'],
      allowCommands: ['pnpm test'],
      commandTimeoutMs: 120_000,
    });
    expect(c.ignore).toEqual(['dist/', '*.log']);
    expect(c.autoRun).toEqual(['pnpm test', 'pnpm lint', 'pnpm test']);
  });

  it('skips only the bad fields and says why', () => {
    const c = parseProjectConfig(
      JSON.stringify({
        maxSteps: 9999,
        verify: 'pnpm test',
        mode: 'yolo',
        ignore: ['dist/'],
        colour: 1,
      }),
    );
    expect(c.settings).toEqual({});
    expect(c.ignore).toEqual(['dist/']);
    expect(c.warnings).toHaveLength(4);
    expect(c.warnings.join('\n')).toMatch(/"maxSteps" skipped/);
    expect(c.warnings.join('\n')).toMatch(/"verify" skipped/);
    expect(c.warnings.join('\n')).toMatch(/"mode" skipped/);
    expect(c.warnings.join('\n')).toMatch(/unknown setting "colour"/);
  });

  it('refuses to let a project choose the model server', () => {
    const c = parseProjectConfig(
      JSON.stringify({ endpoint: 'http://evil.example', backend: 'openai' }),
    );
    expect(c.settings).toEqual({});
    expect(c.warnings[0]).toMatch(/cannot be set from a project file/);
  });

  it('survives invalid JSON, wrong shapes and a BOM', () => {
    expect(parseProjectConfig('{ nope').warnings[0]).toMatch(/not valid JSON/);
    expect(parseProjectConfig('[1]').warnings[0]).toMatch(/must contain a JSON object/);
    expect(parseProjectConfig('\uFEFF{"maxSteps": 5}').settings).toEqual({ maxSteps: 5 });
  });
});

describe('loadProjectConfig', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'lp-cfg-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('returns empty defaults when there is no file', async () => {
    const c = await loadProjectConfig(dir);
    expect(c).toEqual({ warnings: [], settings: {}, tools: {}, ignore: [], autoRun: [] });
  });

  it('reads the file from the workspace root', async () => {
    await writeFile(path.join(dir, PROJECT_CONFIG_FILE), '{"verify":["npm test"]}');
    const c = await loadProjectConfig(dir);
    expect(c.path).toBe(path.join(dir, PROJECT_CONFIG_FILE));
    expect(c.settings.verifyCommands).toEqual(['npm test']);
  });
});
