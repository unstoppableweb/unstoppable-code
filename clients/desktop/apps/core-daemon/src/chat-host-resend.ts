import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { KeyedAsyncLock } from '@canopy/core-runtime/node/keyed-async-lock';
import type { CoreChatTurnLaunchIntent } from '@canopy/protocol/canopy-core';
import {
  messageHostAttachments,
  namesOnlyHeldFiles,
  type ChatHostAttachments,
} from './chat-host-attachments';
import { storedInstructions } from './chat-host-pending-instructions';
import { isTerminalInputOf } from './chat-host-terminal-plan';
import {
  latestUserMessageId,
  type DaemonChatTurnAttemptKey,
  type DaemonChatTurnAttempts,
  type DaemonChatTurnLaunchReceipt,
} from './chat-turn-launch';
import { pinnedConnectionOf } from './chat-turn-pinned-connection';
import { sentByScopedCaller } from './scoped-caller-families';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type StoredReceipt = NonNullable<
  Awaited<ReturnType<ChatStateV2Repository['getReceipt']>>
>;

const UNFINISHED: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export const REASON_NOT_RESENDABLE = 'This message cannot be sent again.';

export type ResendOutcome =
  | {
      readonly kind: 'applied' | 'already_applied';
      readonly revision: number;
      readonly launchReceipt: DaemonChatTurnLaunchReceipt;
    }
  | {
      readonly kind: 'not_found' | 'rejected' | 'conflict';
      readonly revision: number;
      readonly reason?: 'read_only' | 'chat_changed' | 'not_resendable';
    };

export interface ResendRequest {
  readonly scope: ScopeKey;
  readonly chatId: string;
  readonly messageId: string;
  readonly text: string;
  readonly commandId: string;
  readonly fingerprint: string;
  readonly resendOf: DaemonChatTurnLaunchReceipt;
  readonly files: ChatHostAttachments | undefined;
  readonly pendingSystemInstructionIds?: readonly string[];
  readonly intent?: CoreChatTurnLaunchIntent;
}

const MAX_INSTRUCTIONS = 100;

function holdsFiles(
  tab: ChatState['tabsFile']['tabs'][number],
  messageId: string,
  named: ChatHostAttachments | undefined,
): boolean {
  if (!named) return true;
  const message = tab.messages.find(({ id }) => id === messageId);
  return namesOnlyHeldFiles(named, message && messageHostAttachments(message));
}

function messageText(
  tab: ChatState['tabsFile']['tabs'][number],
  messageId: string,
): string | undefined {
  const message = tab.messages.find(
    (candidate) => candidate.id === messageId && candidate.role === 'user',
  );
  if (!message) return undefined;
  const block = message.blocks.find((candidate) => candidate.type === 'text');
  return block?.type === 'text' ? block.text : '';
}

const MAX_TRIES = 3;

export async function whileChatFree<T>(
  attempts: Pick<DaemonChatTurnAttempts, 'foregroundFree' | 'foregroundKnown'>,
  key: DaemonChatTurnAttemptKey,
  once: () => Promise<{ readonly outcome: T; readonly held: boolean }>,
): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    const { outcome, held } = await once();
    if (
      !held ||
      tries >= MAX_TRIES ||
      !(await attempts.foregroundKnown(key)) ||
      !attempts.foregroundFree(key)
    )
      return outcome;
  }
}

const resends = new KeyedAsyncLock();

export async function resendWithdrawnMessage(
  repository: ChatStateV2Repository,
  attempts: DaemonChatTurnAttempts,
  request: ResendRequest,
): Promise<ResendOutcome> {
  const { scope, chatId } = request;
  const key: DaemonChatTurnAttemptKey = {
    scope,
    chatId,
    messageId: request.messageId,
    eventNamespace: 'initial',
    admissionGeneration: 1,
  };
  return resends.run(
    JSON.stringify([scope.projectId, scope.worktreeId, chatId]),
    async (): Promise<ResendOutcome> => {
      if (!(await attempts.foregroundKnown(key)))
        return {
          kind: 'conflict',
          revision: await repository.getRevision(scope),
          reason: 'chat_changed',
        };
      return whileChatFree(attempts, key, () =>
        resendOnce(repository, attempts, request, key),
      );
    },
  );
}

async function resendOnce(
  repository: ChatStateV2Repository,
  attempts: DaemonChatTurnAttempts,
  request: ResendRequest,
  key: DaemonChatTurnAttemptKey,
): Promise<{ readonly outcome: ResendOutcome; readonly held: boolean }> {
  const { scope, chatId, messageId, resendOf } = request;
  let held = false;
  const settled = (
    outcome: ResendOutcome,
  ): { readonly outcome: ResendOutcome; readonly held: boolean } => ({
    outcome,
    held,
  });
  let outcome: ResendOutcome | undefined;
  const commandResult: Omit<StoredReceipt, 'revision'> = {
    commandId: request.commandId,
    outcome: 'applied',
    entityId: chatId,
    messageId,
    sendRequestFingerprint: request.fingerprint,
  };
  const commit = await repository.transactWith(
    scope,
    (current, revision, transaction) => {
      const refuse = (
        kind: 'not_found' | 'rejected' | 'conflict',
        reason?: 'read_only' | 'chat_changed' | 'not_resendable',
      ): [] => {
        outcome = { kind, revision, ...(reason && { reason }) };
        return [];
      };
      const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
      if (!tab || tab.kind === 'file') return refuse('not_found');
      if (tab.readOnly) return refuse('rejected', 'read_only');
      if (isTerminalInputOf(tab, messageId))
        return refuse('rejected', 'not_resendable');
      const view = transaction.turnLaunchAttempts;
      if (!view) return refuse('conflict', 'not_resendable');
      const newest = view.forMessage(chatId, messageId);
      const named = view.find(resendOf.attemptRef);
      if (
        newest &&
        newest.attemptRef !== resendOf.attemptRef &&
        newest.admissionGeneration > resendOf.admissionGeneration &&
        (!named ||
          (named.chatId === chatId &&
            named.messageId === messageId &&
            named.admissionGeneration === resendOf.admissionGeneration))
      ) {
        outcome = {
          kind: 'already_applied',
          revision,
          launchReceipt: {
            attemptRef: newest.attemptRef,
            admissionGeneration: newest.admissionGeneration,
          },
        };
        return [];
      }
      if (
        !newest ||
        newest.attemptRef !== resendOf.attemptRef ||
        newest.admissionGeneration !== resendOf.admissionGeneration
      )
        return refuse('conflict', 'not_resendable');
      if (
        newest.state !== 'stopped' ||
        newest.claim !== undefined ||
        newest.agentSend !== undefined ||
        newest.stagedTextDigest !== undefined ||
        newest.remoteBridge !== undefined ||
        newest.queueEntryId !== undefined ||
        newest.scoped !== undefined ||
        sentByScopedCaller(tab.messages, messageId)
      )
        return refuse('conflict', 'not_resendable');
      const text = messageText(tab, messageId);
      if (text === undefined) return refuse('not_found');
      if (text !== request.text || !holdsFiles(tab, messageId, request.files))
        return refuse('conflict', 'not_resendable');
      const runtime = current.runtimeByChatId[chatId];
      if (
        latestUserMessageId(tab.messages) !== messageId ||
        (runtime &&
          (UNFINISHED.has(runtime.status) ||
            runtime.queuedMessageIds.length > 0 ||
            (runtime.queuedMessages?.length ?? 0) > 0 ||
            runtime.turn?.current !== undefined))
      )
        return refuse('conflict', 'chat_changed');
      held = !attempts.foregroundFree(key);
      if (held) return refuse('conflict', 'chat_changed');
      const instructionIds = storedInstructions(tab, [
        ...(newest.pendingSystemInstructionIds ?? []),
        ...(request.pendingSystemInstructionIds ?? []),
      ])
        .map(({ id }) => id)
        .slice(0, MAX_INSTRUCTIONS);
      const launchReceipt = attempts.mint(transaction, {
        key,
        ...(request.intent && { intent: request.intent }),
        ...(instructionIds.length > 0 && {
          pendingSystemInstructionIds: instructionIds,
        }),
        ...(newest.hiddenContext && { hiddenContext: newest.hiddenContext }),
        ...(newest.automationRun && { automationRun: true as const }),
        ...(newest.automationGrants && {
          automationGrants: newest.automationGrants,
        }),
        ...pinnedConnectionOf(newest),
        ...(newest.sentOwner && { sentOwner: newest.sentOwner }),
        ...(newest.agentSent && { agentSent: newest.agentSent }),
        ...(newest.sentOwner && { sentOwner: newest.sentOwner }),
      });
      outcome = { kind: 'applied', revision, launchReceipt };
      const ends = tab.unacceptedTurnEnds;
      if (!ends || !Object.prototype.hasOwnProperty.call(ends, messageId))
        return [];
      const { [messageId]: _resent, ...kept } = ends;
      void _resent;
      return [
        {
          type: 'tab.metadata_patched',
          tabId: chatId,
          patch: {
            unacceptedTurnEnds: Object.keys(kept).length > 0 ? kept : null,
          },
        },
      ];
    },
    {
      source: 'renderer-command',
      mutationId: request.commandId,
      commandResult,
      chatIds: [chatId],
      messageAnchor: { messageId },
    },
  );
  if (!outcome)
    return settled({
      kind: 'conflict',
      revision: commit.revision,
      reason: 'chat_changed',
    });
  if (outcome.kind === 'applied')
    return settled(
      commit.applied
        ? { ...outcome, revision: commit.revision }
        : {
            kind: 'conflict',
            revision: commit.revision,
            reason: 'chat_changed',
          },
    );
  return settled(outcome);
}
