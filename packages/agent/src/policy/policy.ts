import type { CommandClassification } from './command-classifier.js';

/**
 * `ask-always`: approve every write (before it happens) and every command.
 * `ask-destructive` (default): writes apply immediately into a reviewable change set; read-only
 * commands run; anything else asks.
 * `auto`: writes and non-dangerous commands run without asking.
 * In every mode, `dangerous` commands ask and `blocked` commands are refused.
 */
export type PolicyMode = 'ask-always' | 'ask-destructive' | 'auto';

export const DEFAULT_POLICY_MODE: PolicyMode = 'ask-destructive';

export type PolicySubject =
  | { kind: 'read' }
  | { kind: 'write'; relPath: string; isNewFile: boolean }
  | { kind: 'command'; command: string; classification: CommandClassification };

export interface PolicyDecision {
  outcome: 'allow' | 'ask' | 'deny';
  /** For writes: track the change for per-file Accept/Reject after it is applied. */
  review: boolean;
  reason: string;
}

const allow = (reason: string, review = false): PolicyDecision => ({
  outcome: 'allow',
  review,
  reason,
});
const ask = (reason: string): PolicyDecision => ({ outcome: 'ask', review: false, reason });

/** Pure policy table. */
export function decide(subject: PolicySubject, mode: PolicyMode): PolicyDecision {
  switch (subject.kind) {
    case 'read':
      return allow('reads have no side effects');

    case 'write':
      if (mode === 'ask-always') return ask(`approve the change to ${subject.relPath}`);
      if (mode === 'ask-destructive') {
        return allow('applied with a snapshot; review it in the change set', true);
      }
      return allow('auto mode');

    case 'command': {
      const { risk, reasons } = subject.classification;
      const why = reasons.join('; ');
      if (risk === 'blocked') return { outcome: 'deny', review: false, reason: `refused: ${why}` };
      if (risk === 'dangerous') return ask(why);
      if (mode === 'ask-always') return ask(risk === 'read_only' ? 'ask-always mode' : why);
      if (risk === 'read_only') return allow('read-only command');
      return mode === 'auto' ? allow('auto mode') : ask(why);
    }
  }
}
