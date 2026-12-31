import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type {
  ChatCommand,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { raceWithTimeout } from '../memory/memory-context';
import {
  holdPairedCreateCheck,
  pairedUpdateGuardPrefix,
  type PairedMarkCommand,
  type PairedSettingsCommand,
} from './paired-create-owner-responder';
import { REMOTE_SETTINGS_REVOKED_REASON } from './remote-chat-settings-dispatch';

const OWNER_STREAM_WAIT_MS = 10_000;

export const PAIRED_SETTINGS_UNCHECKED_REASON =
  'This computer could not check the paired session.';

const DAEMON_REFUSALS: ReadonlySet<string> = new Set([
  REMOTE_SETTINGS_REVOKED_REASON,
  PAIRED_SETTINGS_UNCHECKED_REASON,
]);

export interface PairedSettingsTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly commandId: string;
  readonly command: PairedSettingsCommand | PairedMarkCommand;
}

export function isPairedSettingsCommand(
  command: ChatCommand,
): command is PairedSettingsCommand {
  return (
    command.type === 'chat.patch_tab_settings' ||
    command.type === 'chat.set_scheduled_send_draft'
  );
}

export function pairedSettingsGuardId({
  projectId,
  worktreeId,
  commandId,
  command,
}: PairedSettingsTarget): string {
  return `${pairedUpdateGuardPrefix(command.type)}${createHash('sha256')
    .update(stableStringify([projectId, worktreeId, commandId, command]))
    .digest('hex')}`;
}

function refused(commandId: string, reason: string): ChatCommandResult {
  return { commandId, revision: 0, outcome: 'rejected', reason };
}

const PAIRED_SETTINGS_GUARD_FIELD = 'action.pairedSettingsGuardId';

function fieldRefused(error: unknown): boolean {
  const payload =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload
      : undefined;
  if (payload?.kind === 'invalid_argument') return true;
  if (payload?.kind !== 'capability_unavailable') return false;
  const unsupported: unknown =
    typeof payload.details === 'object' && payload.details !== null
      ? Reflect.get(payload.details, 'unsupported')
      : undefined;
  return (
    Array.isArray(unsupported) &&
    unsupported.includes(PAIRED_SETTINGS_GUARD_FIELD)
  );
}

export async function waitForPairedSettingsOwnerStream(): Promise<void> {
  await raceWithTimeout(
    import('../pipelines/daemon-pipeline-owner').then(
      ({ ensureDaemonPipelineOwnerSettlement }) =>
        ensureDaemonPipelineOwnerSettlement(),
    ),
    OWNER_STREAM_WAIT_MS,
  );
}

export async function sendHeldPairedSettings<
  T extends { readonly outcome: string; readonly reason?: string },
>(
  target: PairedSettingsTarget,
  canCommit: () => boolean,
  send: (guardId: string) => Promise<T>,
  { waited = false }: { readonly waited?: boolean } = {},
): Promise<T | ChatCommandResult> {
  const { projectId, worktreeId, commandId, command } = target;
  if (!canCommit()) return refused(commandId, REMOTE_SETTINGS_REVOKED_REASON);
  const guardId = pairedSettingsGuardId(target);
  const hold = holdPairedCreateCheck(guardId, {
    projectId,
    worktreeId,
    command,
    canCommit,
    verify: () => Promise.resolve(null),
  });
  try {
    if (!waited) await waitForPairedSettingsOwnerStream();
    if (!canCommit()) return refused(commandId, REMOTE_SETTINGS_REVOKED_REASON);
    const result = await send(guardId);
    if (result.outcome !== 'rejected') return result;
    if (hold.refusal() !== undefined)
      return refused(commandId, REMOTE_SETTINGS_REVOKED_REASON);
    return result.reason !== undefined && DAEMON_REFUSALS.has(result.reason)
      ? refused(commandId, result.reason)
      : result;
  } catch (error) {
    if (hold.refusal() !== undefined)
      return refused(commandId, REMOTE_SETTINGS_REVOKED_REASON);
    if (fieldRefused(error))
      return refused(commandId, PAIRED_SETTINGS_UNCHECKED_REASON);
    throw error;
  } finally {
    hold.dispose();
  }
}
