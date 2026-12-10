import { PROTOCOL_VERSION } from '@localpilot/protocol';

/** Title shown in the shell; includes the folder name once a workspace is open. */
export function windowTitle(workspaceFolder?: string): string {
  const base = `LocalPilot (protocol v${PROTOCOL_VERSION})`;
  return workspaceFolder ? `${workspaceFolder} — ${base}` : base;
}
