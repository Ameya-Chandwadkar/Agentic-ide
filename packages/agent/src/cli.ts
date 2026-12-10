#!/usr/bin/env node
import { getAgentInfo } from './index.js';

// Phase 0 placeholder: the real CLI (workspace, task, approvals) arrives in Phase 3.
const info = getAgentInfo();
process.stdout.write(
  `${info.name} (protocol v${info.protocolVersion}) — model endpoint ${info.modelEndpoint}\n` +
    'The agent loop is not implemented yet (Phase 3).\n',
);
