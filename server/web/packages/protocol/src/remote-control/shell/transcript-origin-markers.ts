import {
  safetyDenyReasonSchema,
  type SafetyDenyReason,
} from '../../canopy-core/approval-safety';

/**
 * Chat parts for the desktop transcript's origin and change markers
 * (CAN-9201): what started a chat (a hook, an automation, a rebase or pull
 * request workflow), files rolled back, a Claude Code sync warning, and a
 * command the safety rules refused. Each mirrors a desktop block that rides a
 * `system` message. The owner's Remote Control wire carries them; publishing
 * a chat leaves them out.
 */
export const REMOTE_CONTROL_CHAT_ORIGIN_MARKER_KINDS = [
  'hook_start',
  'automation_start',
  'terminal_sync_warning',
  'revert',
  'rebase_resolution',
  'pull_request_workflow',
  'safety_denial',
] as const;

export type RemoteControlChatOriginMarkerKind =
  (typeof REMOTE_CONTROL_CHAT_ORIGIN_MARKER_KINDS)[number];

/** A marker part's data, with `kind` naming its part kind. */
export type RemoteControlChatOriginMarker = { occurredAt: number } & (
  | { kind: 'hook_start'; hookName: string }
  | { kind: 'automation_start'; activityName?: string }
  | { kind: 'terminal_sync_warning'; message?: string }
  | { kind: 'revert'; fileCount: number }
  | {
      kind: 'rebase_resolution';
      conflict: 'rebase_conflict' | 'stash_pop_conflict';
      repoName: string;
      branchName: string;
    }
  | {
      kind: 'pull_request_workflow';
      /** Desktop's workflow kind; a renderer shows unknown ones neutrally. */
      workflow: string;
      repoName?: string;
      branchName?: string;
    }
  | { kind: 'safety_denial'; reason: SafetyDenyReason; command: string }
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isRemoteControlChatOriginMarkerKind(
  kind: string,
): kind is RemoteControlChatOriginMarkerKind {
  return ORIGIN_MARKER_KINDS.has(kind);
}
const ORIGIN_MARKER_KINDS: ReadonlySet<string> = new Set(
  REMOTE_CONTROL_CHAT_ORIGIN_MARKER_KINDS,
);

/** A marker part's data, or undefined when it is malformed. */
export function readRemoteControlChatOriginMarker(
  kind: string,
  data: unknown,
): RemoteControlChatOriginMarker | undefined {
  if (!isRecord(data)) return undefined;
  const record = data;
  const text = (key: string): string | undefined => {
    const value = record[key];
    return typeof value === 'string' ? value : undefined;
  };
  const occurredAt =
    typeof record.occurredAt === 'number' && Number.isFinite(record.occurredAt)
      ? record.occurredAt
      : undefined;
  if (occurredAt === undefined) return undefined;
  const optional = (key: string): Record<string, string> => {
    const value = text(key);
    return value === undefined ? {} : { [key]: value };
  };
  switch (kind) {
    case 'hook_start': {
      const hookName = text('hookName');
      return hookName ? { kind, occurredAt, hookName } : undefined;
    }
    case 'automation_start':
      return { kind, occurredAt, ...optional('activityName') };
    case 'terminal_sync_warning':
      return { kind, occurredAt, ...optional('message') };
    case 'revert': {
      const fileCount = record.fileCount;
      return typeof fileCount === 'number' &&
        Number.isSafeInteger(fileCount) &&
        fileCount >= 0
        ? { kind, occurredAt, fileCount }
        : undefined;
    }
    case 'rebase_resolution': {
      const conflict = record.conflict;
      const repoName = text('repoName');
      const branchName = text('branchName');
      return (conflict === 'rebase_conflict' ||
        conflict === 'stash_pop_conflict') &&
        repoName !== undefined &&
        branchName !== undefined
        ? { kind, occurredAt, conflict, repoName, branchName }
        : undefined;
    }
    case 'pull_request_workflow': {
      const workflow = text('workflow');
      return workflow
        ? {
            kind,
            occurredAt,
            workflow,
            ...optional('repoName'),
            ...optional('branchName'),
          }
        : undefined;
    }
    case 'safety_denial': {
      const reason = safetyDenyReasonSchema.safeParse(record.reason);
      const command = text('command');
      return reason.success && command !== undefined
        ? { kind, occurredAt, reason: reason.data, command }
        : undefined;
    }
    default:
      return undefined;
  }
}
