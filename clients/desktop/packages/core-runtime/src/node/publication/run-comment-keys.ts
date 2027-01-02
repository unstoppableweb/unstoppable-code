import { createHash } from 'node:crypto';
import { worktreePublishedId } from '../w5/worktree-publication';

export interface SharedRunCommentTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export function sharedRunCommentKey(target: SharedRunCommentTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

const SHARED_RUN_NAMESPACE_UUID = '6f8d3a1e-2b7c-4c9a-9f1e-5a2b3c4d5e6f';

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
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function normalizeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}
