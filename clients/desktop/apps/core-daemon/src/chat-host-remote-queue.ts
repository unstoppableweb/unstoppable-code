import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
  ChatSendAuthorizationRevokedError,
  confirmChatPairing,
  type ChatPairingCheck,
} from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import type {
  ChatQueueEntryGuard,
  ChatQueueService,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import { hasChatPersistentEffort } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { applyMutation } from '@canopy/core-runtime/node/chat/state/services/chat-state-reducer';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import type {
  CoreChatQueueRemoteActor,
  VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import {
  PersistentEffortWaitsError,
  REMOTE_LEGACY_EFFORT_REFUSAL,
} from './chat-host-lifecycle-remote';
import { namesWorkflowScope } from './chat-host-workflow-scopes';

export type RemoteQueueRefusal =
  | 'remote_actor_untrusted'
  | 'remote_authorization_unbound'
  | 'workflow_chat_local'
  | 'pairing_revoked'
  | 'remote_edit_refused'
  | 'legacy_effort';

function refusal(
  kind: 'permission_denied' | 'capability_unavailable' | 'failed_precondition',
  reason: RemoteQueueRefusal,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

function livePairing(ask: () => Promise<boolean>): ChatPairingCheck {
  let paired = true;
  return Object.assign((): boolean => paired, {
    confirm: async (): Promise<boolean> => {
      if (paired) paired = (await ask().catch(() => false)) && paired;
      return paired;
    },
  });
}

export interface RemoteQueueAction {
  readonly actor: CoreChatQueueRemoteActor;
  readonly canCommit: ChatPairingCheck;
  guard(
    repository: ChatStateV2Repository,
    target: {
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    },
    entryId: string,
    guard: ChatQueueEntryGuard | undefined,
  ): Promise<ChatQueueEntryGuard | undefined>;
  run<T>(action: () => Promise<T>): Promise<T>;
}

export function assertRemoteQueueActorTrusted(
  context: CanopyHandlerContext,
): void {
  const { interfaceKind, grants } = context.caller;
  if (
    interfaceKind !== 'desktop' ||
    !grants.includes('core.chat.ingest') ||
    !grants.includes('core.chat.write')
  )
    throw refusal(
      'permission_denied',
      'remote_actor_untrusted',
      "Only this computer's app may act for another computer.",
    );
}

export function assertHoldReleaseTrusted(
  params: { readonly remoteActor?: unknown },
  context: CanopyHandlerContext,
): void {
  assertRemoteQueueActorTrusted(context);
  if (params.remoteActor !== undefined)
    throw canopyInvalidArgumentError(
      "Another computer can't release a held message.",
    );
}

export async function openRemoteQueueAction(
  actor: CoreChatQueueRemoteActor | undefined,
  scope: { readonly workspaceId: string; readonly worktreeId: string },
  context: CanopyHandlerContext,
  remotePaired: ((bridge: VoiceBridgeIdentity) => Promise<boolean>) | undefined,
): Promise<RemoteQueueAction | undefined> {
  if (!actor) return undefined;
  assertRemoteQueueActorTrusted(context);
  if (
    namesWorkflowScope({
      projectId: scope.workspaceId,
      worktreeId: scope.worktreeId,
    })
  )
    throw refusal(
      'permission_denied',
      'workflow_chat_local',
      "Only this computer changes a workflow assistant's queue.",
    );
  if (!remotePaired || actor.sessionEnded)
    throw refusal(
      'capability_unavailable',
      'remote_authorization_unbound',
      "Another computer's queue changes are not available on this core.",
    );
  const canCommit = livePairing(() => remotePaired(actor.bridge));
  const run = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (error) {
      if (error instanceof ChatSendAuthorizationRevokedError)
        throw refusal(
          'permission_denied',
          'pairing_revoked',
          CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
        );
      if (readErrorClassification(error)?.code === 'input.remote_edit_refused')
        throw refusal(
          'failed_precondition',
          'remote_edit_refused',
          "This message can't be edited from another computer.",
        );
      throw error;
    }
  };
  await run(() => confirmChatPairing(canCommit));
  return {
    actor,
    canCommit,
    run,
    guard: async (repository, target, entryId, guard) => {
      if (!actor.legacyCodexEffort) return guard;
      const { chatId, ...scope } = target;
      const assertCompatible = (state: ChatState): void => {
        if (wantsPersistentEffort(state, chatId, entryId)) throw legacyEffort();
      };
      const readCompatible = async (): Promise<void> =>
        assertCompatible(
          await repository.getState(scope, { chatIds: [chatId] }),
        );
      await readCompatible();
      return {
        ...guard,
        legacyCodexEffort: true,
        beforeSteer: readCompatible,
        admitForce: (request) =>
          repository.acquireMutationGuard(scope, (current, mutations) => {
            if (mutations.length === 0) {
              if (hasEffort(request)) throw legacyEffort();
              assertCompatible(current);
              return;
            }
            const changes = mutations.filter(
              (mutation) =>
                (mutation.type === 'tab.created' &&
                  mutation.tab.id === chatId) ||
                (mutation.type === 'tab.metadata_patched' &&
                  mutation.tabId === chatId) ||
                (mutation.type === 'runtime.patched' &&
                  mutation.chatId === chatId),
            );
            if (
              changes.length > 0 &&
              wantsPersistentEffort(
                changes.reduce(applyMutation, current),
                chatId,
                entryId,
              )
            )
              throw new PersistentEffortWaitsError();
          }),
        confirmInterrupt: async (): Promise<void> => {
          if (await runsPersistentTurn(repository, target))
            throw legacyEffort();
        },
      };
    },
  };
}

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ForcedRequest = Parameters<
  NonNullable<ChatQueueEntryGuard['admitForce']>
>[0];

const legacyEffort = (): CanopyOperationError =>
  refusal('failed_precondition', 'legacy_effort', REMOTE_LEGACY_EFFORT_REFUSAL);

const hasEffort = (request: ForcedRequest | undefined): boolean =>
  hasChatPersistentEffort(request) ||
  hasChatPersistentEffort(request?.turnOverride);

function wantsPersistentEffort(
  state: ChatState,
  chatId: string,
  entryId: string,
): boolean {
  return (
    hasChatPersistentEffort(
      state.tabsFile.tabs.find(({ id }) => id === chatId),
    ) ||
    hasEffort(
      state.runtimeByChatId[chatId]?.queuedMessages?.find(
        ({ id }) => id === entryId,
      )?.request,
    )
  );
}

async function runsPersistentTurn(
  repository: ChatStateV2Repository,
  {
    chatId,
    ...scope
  }: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  },
): Promise<boolean> {
  const running = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts(scope),
    0,
  )
    .toLedger()
    .records.filter(
      (record) =>
        record.chatId === chatId &&
        (record.state === 'accepted' || record.state === 'claimed'),
    )
    .sort((a, b) => b.admissionGeneration - a.admissionGeneration)[0];
  const model = running?.intent?.model;
  return isRecord(model) && model.thinkingLevel === 'persistent';
}

export function createRemoteQueueHolds(
  getQueue: () => ChatQueueService | undefined,
): {
  readonly took: (owner: string) => void;
  readonly ended: (owner: string) => Promise<void>;
  readonly mainLost: () => void;
} {
  const owners = new Set<string>();
  const ended = async (owner: string): Promise<void> => {
    owners.delete(owner);
    await getQueue()?.releaseRemoteHolds(owner);
  };
  return {
    took: (owner) => void owners.add(owner),
    ended,
    mainLost: () => {
      for (const owner of [...owners]) void ended(owner).catch(() => undefined);
    },
  };
}
