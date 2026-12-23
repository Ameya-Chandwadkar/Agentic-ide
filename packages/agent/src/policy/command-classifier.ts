import path from 'node:path';
import { type ShellSegment, parseShell } from './shell-parse.js';

/**
 * `read_only`: inspects only. `mutating`: changes workspace state or runs unknown code.
 * `dangerous`: destructive, privileged, networked, or writes outside the workspace.
 * `blocked`: never allowed (wiping a disk, deleting the filesystem root or home, fork bombs).
 */
export type CommandRisk = 'read_only' | 'mutating' | 'dangerous' | 'blocked';

export interface CommandClassification {
  risk: CommandRisk;
  reasons: string[];
}

export interface ClassifyOptions {
  workspaceRoot: string;
  /** Absolute working directory the command runs in. */
  cwd: string;
  /** Command prefixes from config treated as read-only (e.g. "pnpm test"). */
  allowCommands?: readonly string[];
  platform?: NodeJS.Platform;
}

const RANK: Record<CommandRisk, number> = { read_only: 0, mutating: 1, dangerous: 2, blocked: 3 };

const READ_ONLY = new Set([
  'ls',
  'dir',
  'cat',
  'type',
  'head',
  'tail',
  'wc',
  'pwd',
  'echo',
  'printf',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'ag',
  'tree',
  'which',
  'where',
  'whoami',
  'date',
  'file',
  'stat',
  'du',
  'df',
  'less',
  'more',
  'diff',
  'cmp',
  'sort',
  'uniq',
  'cut',
  'tr',
  'jq',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'true',
  'false',
  'test',
  'printenv',
  'uname',
  'hostname',
  'id',
  'nl',
  'column',
  'od',
  'xxd',
  'hexdump',
  'sha256sum',
  'sha1sum',
  'md5sum',
  'shasum',
  'seq',
  'cd',
  'chdir',
  'pushd',
  'popd',
  'findstr',
  'get-childitem',
  'gci',
  'get-content',
  'gc',
  'select-string',
  'sls',
  'get-location',
  'gl',
  'set-location',
  'sl',
  'measure-object',
  'measure',
  'format-table',
  'ft',
  'format-list',
  'fl',
  'select-object',
  'select',
  'where-object',
  'sort-object',
  'get-item',
  'gi',
  'test-path',
  'resolve-path',
  'get-command',
  'gcm',
  'get-filehash',
  'get-date',
  'write-output',
  'write-host',
  'out-string',
  'convertto-json',
  'convertfrom-json',
  'get-process',
  'gps',
  'ps',
  'get-help',
]);

const DESTRUCTIVE = new Set([
  'rm',
  'rmdir',
  'del',
  'erase',
  'rd',
  'remove-item',
  'ri',
  'mv',
  'move',
  'move-item',
  'mi',
  'ren',
  'rename',
  'rename-item',
  'rni',
  'shred',
  'dd',
  'fdisk',
  'diskpart',
  'kill',
  'killall',
  'pkill',
  'taskkill',
  'stop-process',
  'spps',
  'shutdown',
  'reboot',
  'halt',
  'poweroff',
  'restart-computer',
  'stop-computer',
  'reg',
  'regedit',
  'setx',
  'schtasks',
  'sc',
  'net',
  'netsh',
  'bcdedit',
  'crontab',
  'launchctl',
  'systemctl',
  'service',
  'mount',
  'umount',
  'chattr',
  'truncate',
  'clear-content',
  'clc',
  'set-executionpolicy',
  'remove-itemproperty',
  'set-itemproperty',
]);

const PRIVILEGE = new Set(['sudo', 'su', 'doas', 'runas', 'gsudo', 'pkexec']);

const NETWORK = new Set([
  'curl',
  'wget',
  'invoke-webrequest',
  'iwr',
  'invoke-restmethod',
  'irm',
  'ssh',
  'scp',
  'sftp',
  'rsync',
  'ftp',
  'telnet',
  'nc',
  'ncat',
  'netcat',
  'socat',
  'nmap',
  'ping',
  'start-bitstransfer',
  'certutil',
  'bitsadmin',
  'npx',
  'pnpx',
  'bunx',
]);

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'powershell', 'pwsh', 'cmd']);
const EVALUATORS = new Set(['iex', 'invoke-expression', 'eval', 'source', '.']);

/** Commands that create or modify files; their path arguments are checked against the workspace. */
const FILE_WRITERS = new Set([
  'mkdir',
  'md',
  'touch',
  'cp',
  'copy',
  'copy-item',
  'cpi',
  'xcopy',
  'robocopy',
  'new-item',
  'ni',
  'set-content',
  'add-content',
  'ac',
  'out-file',
  'tee',
  'tee-object',
  'ln',
  'mklink',
  'chmod',
  'chown',
  'chgrp',
  'tar',
  'zip',
  'unzip',
  'expand-archive',
  'compress-archive',
  'patch',
  'install',
]);

const PACKAGE_MANAGERS = new Set([
  'npm',
  'pnpm',
  'yarn',
  'bun',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'cargo',
  'go',
  'gem',
  'composer',
  'dotnet',
  'brew',
  'apt',
  'apt-get',
  'dnf',
  'yum',
  'pacman',
  'winget',
  'choco',
  'scoop',
  'conda',
  'deno',
  'mvn',
  'gradle',
]);
const PACKAGE_INSTALL_SUBCOMMANDS = new Set([
  'install',
  'i',
  'add',
  'ci',
  'update',
  'upgrade',
  'up',
  'remove',
  'rm',
  'uninstall',
  'un',
  'link',
  'publish',
  'dlx',
  'exec',
  'x',
  'get',
  'fetch',
  'sync',
  'self-update',
  'login',
  'adduser',
]);

const INTERPRETER_EVAL_FLAGS: Record<string, readonly string[]> = {
  node: ['-e', '--eval', '-p', '--print'],
  python: ['-c'],
  python3: ['-c'],
  py: ['-c'],
  ruby: ['-e'],
  perl: ['-e', '-E'],
  php: ['-r'],
};

const GIT_READ_ONLY = new Set([
  'status',
  'diff',
  'log',
  'show',
  'blame',
  'grep',
  'ls-files',
  'ls-tree',
  'rev-parse',
  'describe',
  'shortlog',
  'cat-file',
  'whatchanged',
  'version',
  'help',
  'rev-list',
  'name-rev',
  'check-ignore',
  'merge-base',
  'count-objects',
]);
const GIT_DANGEROUS = new Set([
  'push',
  'checkout',
  'switch',
  'restore',
  'clean',
  'rebase',
  'filter-branch',
  'filter-repo',
  'rm',
  'mv',
  'fetch',
  'pull',
  'clone',
  'ls-remote',
  'submodule',
  'gc',
  'prune',
  'update-ref',
  'reflog',
  'worktree',
  'remote',
  'config',
  'stash',
  'branch',
  'tag',
  'reset',
  'am',
  'send-email',
]);
const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

const WRAPPERS = new Set(['env', 'time', 'nice', 'nohup', 'command', 'builtin', 'exec', 'xargs']);
const NULL_DEVICES = new Set(['/dev/null', 'nul', '$null', '/dev/stdout', '/dev/stderr']);

function normalizeName(token: string): string {
  const base = token.replace(/\\/g, '/').split('/').pop() ?? token;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/, '');
}

interface Verdict {
  risk: CommandRisk;
  reason: string;
}

class Collector {
  risk: CommandRisk = 'read_only';
  readonly reasons: string[] = [];
  add(risk: CommandRisk, reason: string): void {
    if (RANK[risk] > RANK[this.risk]) this.risk = risk;
    if (risk !== 'read_only' && !this.reasons.includes(reason)) this.reasons.push(reason);
  }
}

/**
 * Classifies a shell command line by its riskiest part. Unknown commands count as `mutating`, so
 * only commands positively known to be read-only (or allowlisted) run without approval.
 */
export function classifyCommand(command: string, opts: ClassifyOptions): CommandClassification {
  const platform = opts.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const out = new Collector();
  const parsed = parseShell(command, platform);

  if (parsed.malformed) out.add('mutating', 'could not fully parse the command');
  if (parsed.hasSubstitution) out.add('mutating', 'uses command substitution');
  if (parsed.hasBackground) out.add('mutating', 'runs a background process');
  if (/:\s*\(\s*\)\s*\{.*:\s*\|\s*:.*\}/.test(command)) out.add('blocked', 'fork bomb');
  if (parsed.segments.length === 0) out.add('mutating', 'empty command');

  const outsideWorkspace = (target: string): boolean => {
    if (target.startsWith('~')) return true;
    const resolved = p.resolve(opts.cwd, target);
    const rel = p.relative(opts.workspaceRoot, resolved);
    return rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel);
  };

  for (const seg of parsed.segments) {
    for (const target of seg.redirects) {
      if (NULL_DEVICES.has(target.toLowerCase())) continue;
      if (outsideWorkspace(target))
        out.add('dangerous', `redirects output outside the workspace (${target})`);
      else out.add('mutating', `writes a file via redirection (${target})`);
    }
    const v = classifySegment(seg, opts, outsideWorkspace);
    out.add(v.risk, v.reason);
  }
  return { risk: out.risk, reasons: out.reasons };
}

function matchesAllowlist(tokens: readonly string[], allow: readonly string[]): boolean {
  return allow.some((entry) => {
    const want = entry.trim().split(/\s+/);
    if (want.length === 0 || want.length > tokens.length) return false;
    return want.every((w, i) => {
      const t = tokens[i] ?? '';
      return i === 0 ? normalizeName(t) === normalizeName(w) : t === w;
    });
  });
}

function classifySegment(
  seg: ShellSegment,
  opts: ClassifyOptions,
  outsideWorkspace: (target: string) => boolean,
): Verdict {
  let tokens = seg.tokens;
  // Skip `VAR=value` prefixes and transparent wrappers (`env`, `time`, `xargs`, …).
  for (;;) {
    while (tokens[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]))
      tokens = tokens.slice(1);
    const first = tokens[0];
    if (first === undefined || !WRAPPERS.has(normalizeName(first))) break;
    tokens = tokens.slice(1);
    while (tokens[0]?.startsWith('-')) tokens = tokens.slice(1);
  }
  const first = tokens[0];
  if (first === undefined) return { risk: 'read_only', reason: '' };
  const name = normalizeName(first);
  const args = tokens.slice(1);
  const flags = args.filter((a) => a.startsWith('-'));
  const hasFlag = (...fs: string[]) => flags.some((f) => fs.includes(f.toLowerCase()));

  const verdict = classifyNamed(name, args, flags, hasFlag, seg, opts, outsideWorkspace);
  // An allowlist only relaxes "runs project scripts / unknown command". It never lifts a command
  // that is dangerous or blocked, so a bad entry (or a hostile project config) cannot switch off
  // the approval prompt for `sudo`, `curl | sh` or `rm -rf`.
  if (
    verdict.risk === 'mutating' &&
    opts.allowCommands &&
    matchesAllowlist(tokens, opts.allowCommands)
  ) {
    return { risk: 'read_only', reason: 'allowlisted' };
  }
  return verdict;
}

function classifyNamed(
  name: string,
  args: string[],
  flags: string[],
  hasFlag: (...fs: string[]) => boolean,
  seg: ShellSegment,
  opts: ClassifyOptions,
  outsideWorkspace: (target: string) => boolean,
): Verdict {
  if (PRIVILEGE.has(name)) {
    // Classify the elevated command too, so `sudo rm -rf /` is still blocked.
    let inner = args;
    while (inner[0]?.startsWith('-')) inner = inner.slice(1);
    const wrapped =
      inner.length > 0
        ? classifySegment({ ...seg, tokens: inner }, opts, outsideWorkspace)
        : undefined;
    if (wrapped?.risk === 'blocked') return wrapped;
    return { risk: 'dangerous', reason: `elevates privileges (${name})` };
  }
  if (EVALUATORS.has(name))
    return { risk: 'dangerous', reason: `evaluates arbitrary code (${name})` };
  if (SHELLS.has(name)) {
    return seg.pipedInto
      ? { risk: 'dangerous', reason: `pipes input into a shell (${name})` }
      : { risk: 'mutating', reason: `runs a nested shell (${name})` };
  }
  if (name === 'format' && args.some((a) => /^[a-z]:\\?$/i.test(a))) {
    return { risk: 'blocked', reason: 'formats a disk' };
  }
  if (/^mkfs/.test(name)) return { risk: 'blocked', reason: 'formats a disk' };
  if (name === 'dd' && args.some((a) => /^of=\/dev\//.test(a))) {
    return { risk: 'blocked', reason: 'writes to a raw device' };
  }

  if (DESTRUCTIVE.has(name)) {
    const isDelete = ['rm', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri'].includes(name);
    if (isDelete) {
      const targets = args.filter((a) => !a.startsWith('-') && !/^\/[a-z]$/i.test(a));
      const wipesRoot = targets.some((t) =>
        /^(\/|\/\*|~|~\/|~\/\*|[a-z]:\\?|[a-z]:\\\*|\$home|\$env:userprofile)$/i.test(t),
      );
      if (wipesRoot)
        return { risk: 'blocked', reason: 'deletes the filesystem root or home directory' };
      if (targets.some(outsideWorkspace))
        return { risk: 'dangerous', reason: 'deletes files outside the workspace' };
      return { risk: 'dangerous', reason: `deletes files (${name})` };
    }
    return { risk: 'dangerous', reason: `destructive or system-level command (${name})` };
  }
  if (NETWORK.has(name))
    return { risk: 'dangerous', reason: `accesses the network or downloads code (${name})` };

  if (name === 'git') return classifyGit(args);

  if (PACKAGE_MANAGERS.has(name)) {
    const sub = args.find((a) => !a.startsWith('-'))?.toLowerCase();
    if (sub === undefined) {
      return args.length > 0 &&
        args.every((a) => ['--version', '-v', '-V', '--help', '-h'].includes(a))
        ? { risk: 'read_only', reason: '' }
        : { risk: 'mutating', reason: `runs ${name}` };
    }
    if (PACKAGE_INSTALL_SUBCOMMANDS.has(sub)) {
      return {
        risk: 'dangerous',
        reason: `installs/changes packages or downloads code (${name} ${sub})`,
      };
    }
    return {
      risk: 'mutating',
      reason: `runs project scripts or builds (${name} ${sub}); allowlist it in config to auto-run`,
    };
  }

  const evalFlags = INTERPRETER_EVAL_FLAGS[name];
  if (evalFlags) {
    if (args.length > 0 && args.every((a) => ['--version', '-v', '-V'].includes(a))) {
      return { risk: 'read_only', reason: '' };
    }
    if (args.some((a) => evalFlags.includes(a)))
      return { risk: 'mutating', reason: `executes inline code (${name})` };
    return { risk: 'mutating', reason: `runs a script (${name})` };
  }

  if (name === 'find') {
    if (hasFlag('-delete')) return { risk: 'dangerous', reason: 'find -delete removes files' };
    if (hasFlag('-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls')) {
      return { risk: 'mutating', reason: 'find runs commands or writes files' };
    }
    return { risk: 'read_only', reason: '' };
  }
  if (name === 'sed') {
    return flags.some((f) => f === '-i' || f.startsWith('-i') || f === '--in-place')
      ? { risk: 'mutating', reason: 'sed -i edits files in place' }
      : { risk: 'read_only', reason: '' };
  }
  if (name === 'awk' || name === 'gawk')
    return { risk: 'mutating', reason: 'awk can run commands' };
  if (name === 'tsc') {
    return hasFlag('--noemit', '--version', '-v')
      ? { risk: 'read_only', reason: '' }
      : { risk: 'mutating', reason: 'tsc writes build output' };
  }
  if (name === 'eslint') {
    return hasFlag('--fix')
      ? { risk: 'mutating', reason: 'eslint --fix edits files' }
      : { risk: 'read_only', reason: '' };
  }
  if (name === 'prettier') {
    return hasFlag('--write', '-w')
      ? { risk: 'mutating', reason: 'prettier --write edits files' }
      : { risk: 'read_only', reason: '' };
  }
  if (name === 'ruff') {
    const sub = args.find((a) => !a.startsWith('-'));
    return sub === 'check' && !hasFlag('--fix')
      ? { risk: 'read_only', reason: '' }
      : { risk: 'mutating', reason: 'ruff may edit files' };
  }

  if (FILE_WRITERS.has(name)) {
    const targets = args.filter((a) => !a.startsWith('-'));
    if (targets.some(outsideWorkspace))
      return { risk: 'dangerous', reason: `writes outside the workspace (${name})` };
    const recursivePerm =
      ['chmod', 'chown', 'chgrp'].includes(name) && hasFlag('-r', '-R', '--recursive');
    if (recursivePerm)
      return { risk: 'dangerous', reason: `recursively changes permissions (${name})` };
    return { risk: 'mutating', reason: `creates or modifies files (${name})` };
  }

  if (READ_ONLY.has(name)) return { risk: 'read_only', reason: '' };
  return { risk: 'mutating', reason: `unrecognised command (${name})` };
}

function classifyGit(args: readonly string[]): Verdict {
  let i = 0;
  while (i < args.length && (args[i] ?? '').startsWith('-')) {
    const a = args[i] ?? '';
    i += GIT_OPTS_WITH_VALUE.has(a) ? 2 : 1;
  }
  const sub = args[i]?.toLowerCase();
  const rest = args.slice(i + 1);
  if (sub === undefined) return { risk: 'read_only', reason: '' };
  const has = (...fs: string[]) => rest.some((r) => fs.includes(r));
  const positional = rest.filter((r) => !r.startsWith('-'));

  if (GIT_READ_ONLY.has(sub)) {
    if (sub === 'diff' && has('--output'))
      return { risk: 'mutating', reason: 'git diff --output writes a file' };
    return { risk: 'read_only', reason: '' };
  }
  // Read-only forms of otherwise state-changing subcommands.
  if (
    sub === 'branch' &&
    !has('-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '-f', '--force') &&
    positional.length === 0
  ) {
    return { risk: 'read_only', reason: '' };
  }
  if (sub === 'tag' && (positional.length === 0 || has('-l', '--list')) && !has('-d', '--delete')) {
    return { risk: 'read_only', reason: '' };
  }
  if (sub === 'stash' && (positional[0] === 'list' || positional[0] === 'show'))
    return { risk: 'read_only', reason: '' };
  if (sub === 'remote' && (positional.length === 0 || positional[0] === 'get-url'))
    return { risk: 'read_only', reason: '' };
  if (
    sub === 'config' &&
    (has('--get', '--list', '-l', '--get-all', '--get-regexp') || positional.length === 1)
  ) {
    return { risk: 'read_only', reason: '' };
  }
  if (sub === 'reflog' && (positional.length === 0 || positional[0] === 'show'))
    return { risk: 'read_only', reason: '' };
  if (sub === 'worktree' && positional[0] === 'list') return { risk: 'read_only', reason: '' };
  if (sub === 'reset' && !has('--hard', '--merge', '--keep')) {
    return { risk: 'mutating', reason: 'git reset changes the index' };
  }
  if (sub === 'branch' || sub === 'tag') {
    if (has('-d', '-D', '--delete', '-f', '--force', '-M'))
      return { risk: 'dangerous', reason: `git ${sub} deletes or overwrites refs` };
    return { risk: 'mutating', reason: `git ${sub} creates or renames refs` };
  }
  if (GIT_DANGEROUS.has(sub))
    return {
      risk: 'dangerous',
      reason: `git ${sub} can discard work, rewrite history or use the network`,
    };
  return { risk: 'mutating', reason: `git ${sub} changes the repository` };
}
