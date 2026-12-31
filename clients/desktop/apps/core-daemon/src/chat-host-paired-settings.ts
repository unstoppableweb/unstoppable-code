import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';

export const PAIRED_SETTINGS_CHECK_DEADLINE_MS = 2_000;

export const REASON_PAIRED_SETTINGS_REVOKED =
  'The paired session no longer authorizes this change.';
export const REASON_PAIRED_SETTINGS_UNCHECKED =
  'This computer could not check the paired session.';
export const DAEMON_CHAT_PAIRED_SETTINGS_REASONS = [
  REASON_PAIRED_SETTINGS_REVOKED,
  REASON_PAIRED_SETTINGS_UNCHECKED,
] as const;

export interface DaemonPairedSettingsTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly guardId: string;
}

export interface DaemonPairedSettingsCheck {
  assertMayCommit(target: DaemonPairedSettingsTarget): Promise<void>;
}

export class PairedSettingsRefusal extends Error {
  public override readonly name = 'PairedSettingsRefusal';
  public constructor(
    public readonly reason:
      | typeof REASON_PAIRED_SETTINGS_REVOKED
      | typeof REASON_PAIRED_SETTINGS_UNCHECKED,
  ) {
    super(reason);
  }
}

export function pairedSettingsGuardIdOf(action: object): string | undefined {
  const value: unknown = Reflect.get(action, 'pairedSettingsGuardId');
  return typeof value === 'string' ? value : undefined;
}

const REMOTE_SESSION = /^(remote-bridge:|remote-device:)/u;

function pairedSession(caller: CanopyCallerDescriptor): boolean {
  return (
    REMOTE_SESSION.test(caller.clientInstanceId) ||
    REMOTE_SESSION.test(caller.principalId)
  );
}

function callerRefused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message,
    details: { reason: 'paired_settings_caller' },
    retry: { kind: 'never' },
  });
}

function isOwnApp(caller: CanopyCallerDescriptor): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes('core.chat.ingest') &&
    caller.grants.includes('core.chat.write')
  );
}

export function assertPairedSettingsCaller(
  action: object,
  caller: CanopyCallerDescriptor,
): void {
  if (pairedSession(caller))
    throw callerRefused(
      "A paired computer's chat settings change only through this computer's app.",
    );
  if (
    Reflect.get(action, 'appendedSystemInstruction') !== undefined &&
    !isOwnApp(caller)
  )
    throw callerRefused(
      "Only this computer's app may add a system instruction to a chat.",
    );
  if (pairedSettingsGuardIdOf(action) === undefined) {
    if (Reflect.get(action, 'remoteCaller') !== undefined)
      throw callerRefused(
        "Another computer's chat change needs this computer's pairing check.",
      );
    return;
  }
  if (!isOwnApp(caller))
    throw callerRefused(
      "Only this computer's app may hold a change to a paired session.",
    );
}

export function pairedMarkChatId(
  action: { readonly type: string },
  worktreeId: string,
): string | undefined {
  if (pairedSettingsGuardIdOf(action) === undefined) return undefined;
  if (action.type === 'chat.mark_all_archives_read') return worktreeId;
  const field = PAIRED_MARK_CHAT_FIELD.get(action.type);
  const value: unknown =
    field === undefined ? undefined : Reflect.get(action, field);
  return typeof value === 'string' ? value : undefined;
}

const PAIRED_MARK_CHAT_FIELD: ReadonlyMap<string, string> = new Map([
  ['chat.activate_tab', 'tabId'],
  ['chat.mark_read', 'chatId'],
  ['chat.mark_unread', 'chatId'],
  ['chat.dismiss_attention', 'chatId'],
  ['chat.mark_archive_read', 'archiveEntryId'],
]);

export function pairedSettingsPublishCheck(
  check: DaemonPairedSettingsCheck | undefined,
  target: DaemonPairedSettingsTarget,
  deadlineMs: number = PAIRED_SETTINGS_CHECK_DEADLINE_MS,
): () => Promise<void> {
  return pairedPublishCheck(
    check ? () => check.assertMayCommit(target) : undefined,
    deadlineMs,
  );
}

export function pairedPublishCheck(
  ask: (() => Promise<void>) | undefined,
  deadlineMs: number = PAIRED_SETTINGS_CHECK_DEADLINE_MS,
): () => Promise<void> {
  return async () => {
    if (!ask) throw new PairedSettingsRefusal(REASON_PAIRED_SETTINGS_UNCHECKED);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), deadlineMs);
    });
    let answer: 'allowed' | 'timeout';
    try {
      answer = await Promise.race([
        ask().then(() => 'allowed' as const),
        deadline,
      ]);
    } catch (error) {
      throw new PairedSettingsRefusal(
        error instanceof CanopyOperationError &&
          error.payload.kind === 'permission_denied'
          ? REASON_PAIRED_SETTINGS_REVOKED
          : REASON_PAIRED_SETTINGS_UNCHECKED,
      );
    } finally {
      clearTimeout(timer);
    }
    if (answer !== 'allowed')
      throw new PairedSettingsRefusal(REASON_PAIRED_SETTINGS_UNCHECKED);
  };
}
