import type { ModelRole } from '@localpilot/protocol';

export const MODEL_ROLE_LIST: { id: ModelRole; label: string; hint: string }[] = [
  {
    id: 'planner',
    label: 'Planner model',
    hint: 'Reads the project and writes a short plan. A stronger reasoning model helps here.',
  },
  { id: 'coder', label: 'Coder model', hint: 'Makes the edits and runs the checks.' },
  { id: 'reviewer', label: 'Reviewer model', hint: 'Checks the finished change against the plan.' },
  {
    id: 'explainer',
    label: 'Insight model',
    hint: 'A small model that writes the what/how/why notes.',
  },
];
