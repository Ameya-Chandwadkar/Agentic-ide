import { rm } from 'node:fs/promises';
import { createTwoFilesPatch } from 'diff';
import { atomicWrite, readTextOrNull } from './text-file.js';

/** A file change computed by a write tool but not yet applied. */
export interface ProposedFileChange {
  relPath: string;
  absPath: string;
  /** Content the tool read; `null` when the file doesn't exist yet. */
  before: string | null;
  after: string;
}

/** A file changed by the agent and awaiting the user's Accept/Reject. */
export interface PendingChange {
  relPath: string;
  absPath: string;
  /** Content before the first unreviewed edit (`null` = file was created). */
  original: string | null;
  current: string;
}

/** One write performed through the change set, kept for undo. */
export interface SnapshotEntry {
  id: number;
  relPath: string;
  absPath: string;
  before: string | null;
  /** `null` when the operation deleted the file (rejecting a created file). */
  after: string | null;
  source: string;
  at: number;
  /** Review state of this path before the write, restored on undo. */
  pendingBefore: PendingChange | undefined;
}

export class FileConflictError extends Error {
  override readonly name = 'FileConflictError';
}

export function unifiedDiff(relPath: string, before: string | null, after: string | null): string {
  return createTwoFilesPatch(
    before === null ? '/dev/null' : `a/${relPath}`,
    after === null ? '/dev/null' : `b/${relPath}`,
    before ?? '',
    after ?? '',
    undefined,
    undefined,
    { context: 3 },
  );
}

/**
 * The only writer of workspace files. Every write is atomic, snapshotted for undo, and (when
 * `review` is set) tracked as a pending change the user can accept or reject per file.
 */
export class ChangeSet {
  private readonly history: SnapshotEntry[] = [];
  private readonly pendingByPath = new Map<string, PendingChange>();
  private nextId = 1;

  /** Applies a proposed change. Fails if the file changed on disk since the tool read it. */
  async apply(
    change: ProposedFileChange,
    opts: { review: boolean; source: string },
  ): Promise<SnapshotEntry> {
    const onDisk = await readTextOrNull(change.absPath);
    if (onDisk !== change.before) {
      throw new FileConflictError(
        `${change.relPath} changed on disk since it was read; read it again before editing.`,
      );
    }
    const pendingBefore = this.pendingByPath.get(change.relPath);
    await atomicWrite(change.absPath, change.after);
    const entry = this.record(
      change.relPath,
      change.absPath,
      change.before,
      change.after,
      opts.source,
      pendingBefore,
    );

    if (opts.review || pendingBefore) {
      this.setPending({
        relPath: change.relPath,
        absPath: change.absPath,
        original: pendingBefore ? pendingBefore.original : change.before,
        current: change.after,
      });
    }
    return entry;
  }

  pending(): readonly PendingChange[] {
    return [...this.pendingByPath.values()];
  }

  /** Diff from the pre-review original to the current content. */
  pendingDiff(relPath: string): string | undefined {
    const p = this.pendingByPath.get(relPath);
    return p ? unifiedDiff(p.relPath, p.original, p.current) : undefined;
  }

  /** Keeps the change; it stays undoable via history. */
  accept(relPath: string): boolean {
    return this.pendingByPath.delete(relPath);
  }

  acceptAll(): string[] {
    const paths = [...this.pendingByPath.keys()];
    this.pendingByPath.clear();
    return paths;
  }

  /** Restores the pre-review content (deleting files the agent created). */
  async reject(relPath: string): Promise<SnapshotEntry> {
    const p = this.pendingByPath.get(relPath);
    if (!p) throw new Error(`No pending change for ${relPath}.`);
    const onDisk = await readTextOrNull(p.absPath);
    if (onDisk !== p.current) {
      throw new FileConflictError(`${relPath} was modified outside the agent; not reverting it.`);
    }
    await this.writeOrDelete(p.absPath, p.original);
    this.pendingByPath.delete(relPath);
    return this.record(relPath, p.absPath, p.current, p.original, 'reject', p);
  }

  async rejectAll(): Promise<SnapshotEntry[]> {
    const out: SnapshotEntry[] = [];
    for (const relPath of [...this.pendingByPath.keys()]) out.push(await this.reject(relPath));
    return out;
  }

  /** Reverts the most recent write (including rejects), restoring its review state too. */
  async undo(): Promise<SnapshotEntry | undefined> {
    const entry = this.history.at(-1);
    if (!entry) return undefined;
    const onDisk = await readTextOrNull(entry.absPath);
    if (onDisk !== entry.after) {
      throw new FileConflictError(
        `${entry.relPath} was modified after the last agent change; undo refused.`,
      );
    }
    await this.writeOrDelete(entry.absPath, entry.before);
    this.history.pop();
    if (entry.pendingBefore) this.setPending(entry.pendingBefore);
    else this.pendingByPath.delete(entry.relPath);
    return entry;
  }

  snapshots(): readonly SnapshotEntry[] {
    return [...this.history];
  }

  private setPending(p: PendingChange): void {
    // A file whose content is back to its original has nothing left to review.
    if (p.original === p.current) this.pendingByPath.delete(p.relPath);
    else this.pendingByPath.set(p.relPath, p);
  }

  private async writeOrDelete(absPath: string, content: string | null): Promise<void> {
    if (content === null) await rm(absPath, { force: true });
    else await atomicWrite(absPath, content);
  }

  private record(
    relPath: string,
    absPath: string,
    before: string | null,
    after: string | null,
    source: string,
    pendingBefore: PendingChange | undefined,
  ): SnapshotEntry {
    const entry: SnapshotEntry = {
      id: this.nextId++,
      relPath,
      absPath,
      before,
      after,
      source,
      at: Date.now(),
      pendingBefore,
    };
    this.history.push(entry);
    return entry;
  }
}
