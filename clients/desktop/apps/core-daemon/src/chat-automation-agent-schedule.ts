import { CanopyOperationError } from '@canopy/core-runtime';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { CanopyInstructionParams } from '@canopy/protocol/canopy-core';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { stableStringify } from '@canopy/protocol/plans';
import { provenAgentSendOf } from './chat-turn-launch-features';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;

export type DaemonSavedScheduleReader = (
  scheduleId: string,
  signal: AbortSignal,
) => Promise<unknown>;

const SCHEDULE_READ_MS = 10_000;

function refused(
  reason: 'schedule_unverified' | 'schedule_unread',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message:
      reason === 'schedule_unread'
        ? "The saved schedule couldn't be read, so its message was not sent."
        : 'This message does not match the saved schedule it names, so it was not sent.',
    details: { reason, effects: 'none' },
    retry: { kind: 'never' },
  });
}

const same = (one: unknown, other: unknown): boolean =>
  one !== undefined && stableStringify(one) === stableStringify(other);

function namesItsBots(
  sent: unknown,
  saved: unknown,
  checked: boolean,
): boolean {
  const named = parseBotModeOrigins(sent);
  if (named.kind !== 'set') return named.kind === 'none';
  const known = parseBotModeOrigins(saved);
  if (known.kind !== 'set') return named.origins.length > 0;
  return (
    (named.origins.length > 0 || checked) &&
    known.origins.every((origin) => named.origins.includes(origin))
  );
}

function isItsMessage(params: SendParams, schedule: unknown): boolean {
  const send = provenAgentSendOf(params);
  if (!send || !isRecord(schedule)) return false;
  const { agentScheduledSend: captured, action, executionContext } = schedule;
  if (
    !isRecord(captured) ||
    !isRecord(captured.provenance) ||
    !isRecord(action)
  )
    return false;
  const { provenance, automationDispatch } = send;
  const { scope, chatId } = params;
  return (
    action.type === 'worktree_session_prompt' &&
    action.workspaceId === scope.workspaceId &&
    action.worktreeId === scope.worktreeId &&
    action.chatId === chatId &&
    automationDispatch?.executionContext === (executionContext ?? 'personal') &&
    same(provenance.sender, captured.provenance.sender) &&
    same(provenance.owner, captured.provenance.owner) &&
    namesItsBots(
      provenance.botModeOrigins,
      captured.provenance.botModeOrigins,
      captured.botModeOriginsChecked === true,
    )
  );
}

export async function assertAgentScheduleSaved(
  readSchedule: DaemonSavedScheduleReader | undefined,
  params: SendParams,
): Promise<void> {
  const send = provenAgentSendOf(params);
  const scheduleId = send?.automationDispatch?.scheduleId;
  if (!send || send.provenance.sender.kind === 'pipeline') return;
  if (scheduleId === undefined) return;
  if (!readSchedule) throw refused('schedule_unread');
  let schedule: unknown;
  try {
    schedule = await readSchedule(
      scheduleId,
      AbortSignal.timeout(SCHEDULE_READ_MS),
    );
  } catch {
    throw refused('schedule_unread');
  }
  if (!isItsMessage(params, schedule)) throw refused('schedule_unverified');
}
