import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isWorkflowChatScope } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type {
  CanopyCallerDescriptor,
  CoreChatQueueRemoteActor,
  VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import type {
  ChatCommandExecutionOptions,
  ChatCommandRequest,
} from '@canopy/desktop-shared/types';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { LEGACY_PERSISTENT_EFFORT_REFUSAL } from '../remote-control/host/persistent-effort-compatibility';
import {
  assertChatPairingAuthorized,
  ChatSendAuthorizationRevokedError,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import { currentLegacyChatMessageCommand } from './core-chat-message-command-adapter';

const QUEUE_COMMANDS: ReadonlySet<string> = new Set([
  'chat.edit_queued_message',
  'chat.move_queued_message',
  'chat.cancel_queued_message',
  'chat.steer_queued_message',
  'chat.force_queued_message',
  'chat.set_queued_message_edit_lock',
]);

const LOCAL_ONLY_FACTS = ['releaseHold', 'portalSend'] as const;

const HOSTED_SESSION_PREFIX = 'hosted-session:';

export function isRemoteQueueAction(
  request: Pick<ChatCommandRequest, 'origin'> & {
    readonly command: { readonly type: string };
  },
  options: ChatCommandExecutionOptions | undefined,
): boolean {
  return (
    options?.canCommitSend !== undefined &&
    LOCAL_ONLY_FACTS.every((fact) => options[fact] === undefined) &&
    (request.origin === 'portal'
      ? request.command.type === 'chat.steer_queued_message'
      : QUEUE_COMMANDS.has(request.command.type))
  );
}

interface QueueParams {
  readonly scope: { readonly workspaceId: string; readonly worktreeId: string };
  readonly commandId: string;
  readonly chatId: string;
  readonly entryId: string;
}

async function bridgeOf(
  canCommit: ChatPairingCheck,
  portal: boolean,
  caller: CanopyCallerDescriptor,
): Promise<{ bridge: VoiceBridgeIdentity; dispose: () => void } | null> {
  if (portal) {
    if (!caller.clientInstanceId.startsWith(HOSTED_SESSION_PREFIX)) return null;
    const { holdSessionPairing } = await import('../voice/voice-bridge');
    return holdSessionPairing(caller.clientInstanceId, canCommit);
  }
  const { initiatingBridge } = await import('./daemon-chat-main-hosted-bridge');
  try {
    return {
      bridge: await initiatingBridge(canCommit),
      dispose: () => undefined,
    };
  } catch {
    return null;
  }
}

export interface RemoteQueueSend {
  readonly remoteActor: CoreChatQueueRemoteActor;
  readonly assertStillPaired: () => void;
  readonly dispose: () => void;
}

function assertNoWorkflowChat({ scope }: QueueParams): void {
  if (
    scope.workspaceId.toLowerCase() !== PIPELINE_EDITOR_PROJECT_ID &&
    !isWorkflowChatScope(scope.worktreeId)
  )
    return;
  throw new CanopyOperationError({
    kind: 'permission_denied',
    message: "Only this computer changes a workflow assistant's queue.",
    details: { reason: 'workflow_chat_local' },
    retry: { kind: 'never' },
  });
}

export async function remoteQueueSendOf(
  params: QueueParams,
  caller: CanopyCallerDescriptor,
): Promise<RemoteQueueSend | undefined> {
  const legacy = currentLegacyChatMessageCommand();
  const options = legacy?.executionOptions;
  const canCommit = options?.canCommitSend;
  if (!legacy || !options || !canCommit) return undefined;
  assertNoWorkflowChat(params);
  const { request } = legacy;
  const { command } = request;
  if (
    !isRemoteQueueAction(request, options) ||
    !caller.grants.includes('core.chat.write') ||
    !('queuedMessageId' in command) ||
    request.commandId !== params.commandId ||
    request.projectId !== params.scope.workspaceId ||
    request.worktreeId !== params.scope.worktreeId ||
    command.chatId !== params.chatId ||
    command.queuedMessageId !== params.entryId
  )
    return undefined;
  assertChatPairingAuthorized(canCommit);
  const portal = request.origin === 'portal';
  const held = await bridgeOf(canCommit, portal, caller);
  assertChatPairingAuthorized(canCommit);
  if (!held) return undefined;
  const { remoteHoldOwner, remoteSenderLabel, legacyCodexEffort } = options;
  return {
    remoteActor: {
      bridge: held.bridge,
      ...(!portal && remoteHoldOwner && { holdOwner: remoteHoldOwner }),
      ...(!portal && remoteSenderLabel && { senderLabel: remoteSenderLabel }),
      ...(legacyCodexEffort && { legacyCodexEffort: true as const }),
    },
    assertStillPaired: () => assertChatPairingAuthorized(canCommit),
    dispose: held.dispose,
  };
}

function refusalReason(error: unknown): unknown {
  const details: unknown =
    error instanceof CanopyOperationError || error instanceof CanopyClientError
      ? error.payload.details
      : undefined;
  return typeof details === 'object' && details !== null
    ? Reflect.get(details, 'reason')
    : undefined;
}

export async function runRemoteQueueSend<
  T extends { readonly outcome: string },
>(
  params: QueueParams,
  send: RemoteQueueSend,
  write: () => Promise<T>,
): Promise<
  | T
  | {
      commandId: string;
      revision: number;
      outcome: 'rejected';
      reason: string;
    }
> {
  try {
    send.assertStillPaired();
    return await write();
  } catch (error) {
    switch (refusalReason(error)) {
      case 'pairing_revoked':
        throw new ChatSendAuthorizationRevokedError();
      case 'remote_edit_refused':
        throw classifyError(
          new Error("This message can't be edited from another computer."),
          'input.remote_edit_refused',
        );
      case 'legacy_effort':
        return {
          commandId: params.commandId,
          revision: 0,
          outcome: 'rejected',
          reason: LEGACY_PERSISTENT_EFFORT_REFUSAL,
        };
      default:
        throw error;
    }
  } finally {
    send.dispose();
  }
}

const holds = new Map<
  string,
  { settled: Promise<unknown>; release: () => Promise<unknown> }
>();

export function noteDaemonRemoteHold(
  holdOwner: string,
  lock: Promise<unknown>,
  release: () => Promise<unknown>,
): void {
  const earlier = holds.get(holdOwner)?.settled;
  holds.set(holdOwner, {
    settled: Promise.allSettled([earlier, lock]),
    release,
  });
}

const RELEASE_RETRY_DELAYS_MS = [200, 1_000, 5_000];

export async function releaseDaemonRemoteHolds(
  holdOwner: string,
): Promise<void> {
  const held = holds.get(holdOwner);
  if (!held) return;
  await held.settled;
  for (const delay of [...RELEASE_RETRY_DELAYS_MS, undefined])
    try {
      await held.release();
      if (holds.get(holdOwner) === held) holds.delete(holdOwner);
      return;
    } catch (error) {
      if (delay === undefined)
        logMainProcessWarn(
          "[remote-queue] Couldn't release a closed session's edit holds",
          error,
        );
      else await new Promise((resolve) => setTimeout(resolve, delay));
    }
}
