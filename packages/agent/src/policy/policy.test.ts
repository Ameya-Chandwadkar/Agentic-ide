import { describe, expect, it } from 'vitest';
import type { CommandRisk } from './command-classifier.js';
import { DEFAULT_POLICY_MODE, type PolicyMode, type PolicySubject, decide } from './policy.js';

const cmd = (risk: CommandRisk): PolicySubject => ({
  kind: 'command',
  command: 'x',
  classification: { risk, reasons: risk === 'read_only' ? [] : [`${risk} reason`] },
});
const write: PolicySubject = { kind: 'write', relPath: 'src/a.ts', isNewFile: false };
const modes: PolicyMode[] = ['ask-always', 'ask-destructive', 'auto'];

describe('decide', () => {
  it('defaults to ask-destructive', () => {
    expect(DEFAULT_POLICY_MODE).toBe('ask-destructive');
  });

  // [name, subject, ask-always, ask-destructive, auto]
  it.each<[string, PolicySubject, string, string, string]>([
    ['read', { kind: 'read' }, 'allow', 'allow', 'allow'],
    ['write', write, 'ask', 'allow+review', 'allow'],
    ['read-only command', cmd('read_only'), 'ask', 'allow', 'allow'],
    ['mutating command', cmd('mutating'), 'ask', 'ask', 'allow'],
    ['dangerous command', cmd('dangerous'), 'ask', 'ask', 'ask'],
    ['blocked command', cmd('blocked'), 'deny', 'deny', 'deny'],
  ])('%s', (_name, subject, ...expected) => {
    const got = modes.map((mode) => {
      const d = decide(subject, mode);
      return d.outcome === 'allow' && d.review ? 'allow+review' : d.outcome;
    });
    expect(got).toEqual(expected);
  });

  it('explains asks and denials with the classifier reasons', () => {
    expect(decide(cmd('dangerous'), 'auto').reason).toBe('dangerous reason');
    expect(decide(cmd('blocked'), 'auto').reason).toBe('refused: blocked reason');
  });
});
