import { describe, expect, it } from 'vitest';
import { windowTitle } from './title.js';

describe('windowTitle', () => {
  it('shows the bare product name without a workspace', () => {
    expect(windowTitle()).toMatch(/^LocalPilot \(protocol v\d+\)$/);
  });

  it('prefixes the workspace folder', () => {
    expect(windowTitle('sample-app')).toMatch(/^sample-app — LocalPilot/);
  });
});
