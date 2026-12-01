import { AUTH_GATE_ERRORS } from '@/lib/account-api-contracts';
import { jsonError } from '@/lib/session-user';
import type {
  CloudLifecycleState,
  CloudTrashTarget,
} from './cloud-lifecycle-service';
export function cloudTrashGate(user: {
  readonly isAnonymous: boolean;
}): Response | null {
  return user.isAnonymous
    ? jsonError(401, AUTH_GATE_ERRORS.unauthorized)
    : null;
}
export function parseLifecycleState(
  value: unknown,
): CloudLifecycleState | null {
  return value === 'active' ||
    value === 'archived' ||
    value === 'deleted' ||
    value === 'purged'
    ? value
    : null;
}
export function parseRemovalMode(
  value: string | null,
): 'archive' | 'delete' | null {
  return value === null || value === 'archive'
    ? 'archive'
    : value === 'delete'
      ? 'delete'
      : null;
}
export function parseTrashTargets(
  value: unknown,
): readonly CloudTrashTarget[] | null {
  if (!Array.isArray(value)) return null;
  const rows: readonly unknown[] = value;
  if (rows.length === 0 || rows.length > 100) return null;
  const result: CloudTrashTarget[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (
      typeof row !== 'object' ||
      row === null ||
      !('kind' in row) ||
      !('externalId' in row) ||
      (row.kind !== 'chat' &&
        row.kind !== 'workspace' &&
        // A repository worktree (REG-3022) is its own retained item.
        row.kind !== 'worktree') ||
      typeof row.externalId !== 'string' ||
      !row.externalId.trim() ||
      row.externalId.length > 128
    )
      return null;
    const key = `${row.kind}:${row.externalId}`;
    if (!seen.has(key))
      result.push({ kind: row.kind, externalId: row.externalId });
    seen.add(key);
  }
  return result;
}
