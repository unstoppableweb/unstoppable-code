import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams';

export class CodexResumeLooserError extends Error {
  constructor() {
    super('Codex resumed the thread with looser permissions than asked.');
    this.name = 'CodexResumeLooserError';
  }
}

const field = (value: unknown, name: string): unknown =>
  Reflect.get(Object(value), name);

const READ_ONLY_APPROVALS: ReadonlySet<unknown> = new Set([
  'never',
  'on-request',
  'untrusted',
]);

function isKnownReadOnlyApproval(approvals: unknown): boolean {
  if (READ_ONLY_APPROVALS.has(approvals)) return true;
  const granular = field(approvals, 'granular');
  return (
    isRecord(granular) &&
    ['sandbox_approval', 'rules', 'mcp_elicitations'].every(
      (name) => typeof granular[name] === 'boolean',
    ) &&
    ['skill_approval', 'request_permissions'].every((name) =>
      ['boolean', 'undefined'].includes(typeof granular[name]),
    )
  );
}

export const keepsOtherProfile = (
  asked: Pick<ThreadResumeParams, 'permissions'>,
  answer: unknown,
): boolean =>
  field(field(answer, 'activePermissionProfile'), 'id') !== asked.permissions;

export function isLooserThanAsked(
  asked: Pick<ThreadResumeParams, 'permissions' | 'sandbox'>,
  answer: unknown,
): boolean {
  if (asked.sandbox !== 'read-only' && !asked.permissions) return false;
  const sandbox = field(answer, 'sandbox');
  const approvals = field(answer, 'approvalPolicy');
  const profile = field(field(answer, 'activePermissionProfile'), 'id');
  return (
    field(sandbox, 'type') !== 'readOnly' ||
    field(sandbox, 'networkAccess') !== false ||
    !isKnownReadOnlyApproval(approvals) ||
    (typeof asked.permissions === 'string' && profile !== asked.permissions)
  );
}
