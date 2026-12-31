import { createHash } from 'node:crypto';
import type { WorkEntryRegistryCodecRow } from './codec';

/** The identity every registry row carries; hosts add display fields. */
export interface WorkEntryRegistryRow {
  id: string;
  createdAt: string;
}

export interface WorkEntryRegistryFile<Row extends WorkEntryRegistryRow> {
  version: 1;
  entries: Row[];
  /**
   * Durable evidence that a custom Bot's first Task committed, kept after
   * that row is removed. Every writer carries it forward unchanged.
   */
  firstTaskCommitted?: true;
}

/**
 * An opaque value that changes when the registry's membership, row identity
 * or order changes. Display fields (titles, pins, summaries, touches) are
 * excluded so routine writes never conflict. Computed from content and never
 * stored: the codec drops unknown top-level fields.
 */
export function workEntryRegistryRevision(
  rows: readonly WorkEntryRegistryRow[],
): string {
  const identity = JSON.stringify(rows.map((row) => [row.id, row.createdAt]));
  return `wer1-${createHash('sha256').update(identity).digest('hex').slice(0, 32)}`;
}

interface WorkEntryReuseRow extends WorkEntryRegistryRow {
  title?: string;
  pinned?: boolean;
  status?: WorkEntryRegistryCodecRow['status'];
  createdBy?: WorkEntryRegistryCodecRow['createdBy'];
  hasUserChanges?: boolean;
  summary?: WorkEntryRegistryCodecRow['summary'];
}

/** Bind inspection to ordered reuse facts. Background touches and summary
 * refreshes can advance while desktop checks layout and history. */
export function workEntryReuseFingerprint(
  rows: readonly WorkEntryReuseRow[],
): string {
  const facts = rows.map((row) => [
    row.id,
    row.createdAt,
    row.title,
    row.pinned,
    row.status,
    row.createdBy,
    row.hasUserChanges,
    row.summary?.chatCount,
    row.summary?.lastMessageAt !== undefined,
  ]);
  return createHash('sha256').update(JSON.stringify(facts)).digest('hex');
}

export class WorkEntryRegistryRevisionConflictError extends Error {
  public readonly expected: string;
  public readonly current: string;

  public constructor(expected: string, current: string) {
    super('Work Entry registry changed since it was read');
    this.name = 'WorkEntryRegistryRevisionConflictError';
    this.expected = expected;
    this.current = current;
  }
}

/**
 * A reorder whose ids are not every registry row exactly once. It keeps the
 * plain `Error` name, so an IPC caller reads the same text it always has.
 */
export class WorkEntryReorderMismatchError extends Error {
  public constructor() {
    super('Work entry reorder does not match entries');
  }
}

export class WorkEntryRowIncarnationConflictError extends Error {
  public readonly entryId: string;
  public readonly expectedCreatedAt: string;
  public readonly currentCreatedAt: string;

  public constructor(
    entryId: string,
    expectedCreatedAt: string,
    currentCreatedAt: string,
  ) {
    super(`Work Entry ${entryId} was recreated since it was read`);
    this.name = 'WorkEntryRowIncarnationConflictError';
    this.entryId = entryId;
    this.expectedCreatedAt = expectedCreatedAt;
    this.currentCreatedAt = currentCreatedAt;
  }
}

export function workEntryProjectDeletedError(workspaceId: string): Error {
  return new Error(`Work Entry project has been deleted: ${workspaceId}`);
}
