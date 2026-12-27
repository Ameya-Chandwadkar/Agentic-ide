import { editDiffTool } from './edit-diff.js';
import { findSymbolTool } from './find-symbol.js';
import { grepSearchTool } from './grep-search.js';
import { listDirTool } from './list-dir.js';
import { readFileTool } from './read-file.js';
import { runTerminalCommandTool } from './run-terminal-command.js';
import type { Tool } from './types.js';
import { writeFileTool } from './write-file.js';

/** The agent's default tool set, in the order presented to the model. */
export const DEFAULT_TOOLS: readonly Tool[] = [
  readFileTool,
  listDirTool,
  grepSearchTool,
  findSymbolTool,
  editDiffTool,
  writeFileTool,
  runTerminalCommandTool,
];

export {
  editDiffTool,
  findSymbolTool,
  grepSearchTool,
  listDirTool,
  readFileTool,
  runTerminalCommandTool,
  writeFileTool,
};
