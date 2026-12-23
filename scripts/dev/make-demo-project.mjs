#!/usr/bin/env node
// Creates a tiny project with a deliberate bug for trying LocalPilot (works with the mock model
// and with a real one):  node scripts/dev/make-demo-project.mjs [folder]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const dir = resolve(process.argv[2] ?? 'demo-project');
mkdirSync(join(dir, 'src'), { recursive: true });
writeFileSync(join(dir, 'add.js'), 'export function add(a, b) {\n  return a - b;\n}\n');
writeFileSync(
  join(dir, 'add.test.js'),
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from './add.js';\n\ntest('adds two numbers', () => {\n  assert.equal(add(2, 3), 5);\n});\n",
);
writeFileSync(
  join(dir, 'package.json'),
  JSON.stringify(
    { name: 'demo-project', type: 'module', scripts: { test: 'node --test' } },
    null,
    2,
  ) + '\n',
);
writeFileSync(
  join(dir, 'src', 'notes.md'),
  '# Notes\n\nThe add() function is broken: add(2, 3) returns -1.\n',
);
console.log(`Demo project ready in ${dir}`);
