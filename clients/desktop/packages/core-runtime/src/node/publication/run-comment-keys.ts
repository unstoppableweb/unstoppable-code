import { createHash } from 'node:crypto';
import { worktreePublishedId } from '../w5/worktree-publication';

/*
 * The shared-run comment keys (CAN-397, CAN-10301 A2): pure helpers Electron
 * main and core-daemon share. The registry they key is core-daemon's alone
 * (run-comment-registry.ts); main never imports its writer.
 */

/** The shared chat a comment watch names. */
export interface SharedRunCommentTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export function sharedRunCommentKey(target: SharedRunCommentTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

// Fixed namespace UUID for Canopy shared-run idempotency keys (CAN-395).
const SHARED_RUN_NAMESPACE_UUID = '6f8d3a1e-2b7c-4c9a-9f1e-5a2b3c4d5e6f';

/**
 * Deterministic RFC 4122 UUIDv5 for a shared run, derived from its chat. It
 * is the hosted run's `clientLocalRunId`, so a re-share refreshes the same
 * grant, and the run's `publicationId` in `core.publication.comment.*`.
 */
export function sharedRunIdempotencyKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  const name = `${projectId}\n${worktreePublishedId(projectId, worktreeId)}\n${chatId}`;
  const namespaceBytes = Buffer.from(
    SHARED_RUN_NAMESPACE_UUID.replace(/-/g, ''),
    'hex',
  );
  const digest = createHash('sha1')
    .update(namespaceBytes)
    .update(name, 'utf8')
    .digest();
  const bytes = digest.subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}
