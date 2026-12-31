import { createHash } from 'node:crypto';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_SEND_SUPERSEDE_END_UNSTARTED_REVISION,
  CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION,
  chatSendCommandId,
  type CoreChatUnchangedSendOutcome,
} from '@canopy/protocol/canopy-core';
import {
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';

export interface UnstartedSendTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
  readonly commandId?: string;
}

export type UnstartedSendEnd =
  | 'ended'
  | 'unchanged'
  | 'never_saved'
  | 'other_command'
  | 'unsupported';

export type UnstartedSendAnswer =
  | {
      readonly end: 'unchanged';
      readonly outcome: CoreChatUnchangedSendOutcome;
    }
  | { readonly end: Exclude<UnstartedSendEnd, 'unchanged'> };

export async function endUnstartedSend(
  target: UnstartedSendTarget,
): Promise<UnstartedSendEnd> {
  return (await askToEnd(target, false)).end;
}

export function endUnstartedSendWithOutcome(
  target: UnstartedSendTarget,
): Promise<UnstartedSendAnswer> {
  return askToEnd(target, true);
}

async function askToEnd(
  {
    projectId: workspaceId,
    worktreeId,
    chatId,
    userMessageId,
    commandId = chatSendCommandId(chatId, userMessageId, (input) =>
      createHash('sha256').update(input).digest('hex'),
    ),
  }: UnstartedSendTarget,
  wantsOutcome: boolean,
): Promise<UnstartedSendAnswer> {
  try {
    const client = await openDaemonChatSession('electron-main:chat-messaging', [
      'core.chat.write',
      'core.chat.ingest',
    ]);
    const revision =
      client.manifest.schemaRevisions?.get('core.chat.send.supersede') ?? 1;
    if (revision < CORE_CHAT_SEND_SUPERSEDE_END_UNSTARTED_REVISION)
      return { end: 'unsupported' };
    const answer = await client.instruction('core.chat.send.supersede', {
      scope: { workspaceId, worktreeId },
      chatId,
      commandId,
      endUnstarted: {
        messageId: userMessageId,
        ...(wantsOutcome &&
          revision >= CORE_CHAT_SEND_SUPERSEDE_OUTCOME_REVISION && {
            reportOutcome: true,
          }),
      },
    });
    if (answer.outcome === 'superseded') return { end: 'never_saved' };
    return answer.unstarted === 'ended'
      ? { end: 'ended' }
      : { end: 'unchanged', outcome: answer.unchangedOutcome ?? 'unknown' };
  } catch (error) {
    const typed = typedChatDaemonError(error);
    if (
      typed instanceof CanopyOperationError &&
      isRecord(typed.payload.details) &&
      typed.payload.details.reason === 'other_command'
    )
      return { end: 'other_command' };
    throw typed;
  }
}
