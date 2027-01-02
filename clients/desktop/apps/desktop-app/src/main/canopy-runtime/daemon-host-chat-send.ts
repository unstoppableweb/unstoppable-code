import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED,
  CORE_CHAT_HOST_SEND_HOOK_FEATURES,
  isBotDecisionWatcher,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import {
  isTerminalBackedInterfaceMode,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  carriesHostFacts,
  HOST_AND_DAEMON_SEND_FIELDS,
  withoutRetiredFields,
} from './chat-send-wire-fields';
import {
  hostSendOf,
  hostStateUnwired,
  routeChatSendToDaemon,
  type DaemonChatSendLaunchDependencies,
} from './daemon-chat-send-launch';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import { retrySendOf } from './main-hosted-retries';
import { whileSendIsWanted } from './service-overload-repeat';
import {
  isOwnUsageResume,
  OWN_RESUME_SERVICE_OLDER,
  ownResumeSend,
} from './own-usage-resume';

export const MAIN_HOSTED_HOOK_FEATURES: readonly (typeof CORE_CHAT_HOST_SEND_HOOK_FEATURES)[number][] =
  Object.freeze([...CORE_CHAT_HOST_SEND_HOOK_FEATURES]);
export type MainHostedHookFeature = (typeof MAIN_HOSTED_HOOK_FEATURES)[number];

const HOOK_FEATURES: ReadonlySet<string> = new Set(MAIN_HOSTED_HOOK_FEATURES);

export function isMainHostedHookFeature(
  feature: string | undefined,
): feature is MainHostedHookFeature {
  return feature !== undefined && HOOK_FEATURES.has(feature);
}

export type DaemonHostChatFeature =
  | 'usage-resume'
  | 'watcher-delivery'
  | 'managed-delegation'
  | MainHostedHookFeature;

export type DaemonHostChatInitiator = 'local' | 'remote';

const HOST_CHAT_CLIENT_IDS: Readonly<Record<DaemonHostChatFeature, string>> = {
  'usage-resume': 'desktop-main:usage-resume',
  'watcher-delivery': 'desktop-main:watcher-delivery',
  'managed-delegation': 'desktop-main:managed-delegation',
  'builtin-gh-chat': 'desktop-main:builtin-gh-chat',
  'hook-chat': 'desktop-main:hook-chat',
  'rebase-conflict-chat': 'desktop-main:rebase-conflict-chat',
};

export function daemonHostChatCaller(
  feature: DaemonHostChatFeature,
): CanopyCallerDescriptor {
  return {
    principalId: 'local-desktop-user',
    clientInstanceId: HOST_CHAT_CLIENT_IDS[feature],
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.write'],
  };
}

export function daemonHostChatFeatureOf(
  request: ChatSendMessageRequest,
): DaemonHostChatFeature | undefined {
  if (request.watcherFired !== undefined) return 'watcher-delivery';
  if (
    request.managedDelegationDeliveryId !== undefined ||
    request.agentSent !== undefined
  )
    return 'managed-delegation';
  if (request.resumesInterruptedTurn === true) return 'usage-resume';
  return undefined;
}

export function carriesOwedInstructions(
  request: ChatSendMessageRequest,
): boolean {
  return (
    request.asyncQuestionId === undefined &&
    !request.pendingSystemInstructions?.length &&
    daemonHostChatFeatureOf(request) !== 'managed-delegation' &&
    !isTerminalBackedInterfaceMode(request.interfaceMode)
  );
}

export function takesStoredInstructions(
  request: ChatSendMessageRequest,
  remote: boolean,
): boolean {
  return (
    !remote &&
    request.asyncQuestionId === undefined &&
    request.remoteInput !== true &&
    (request.initiationSource ?? 'user') === 'user' &&
    daemonHostChatFeatureOf(request) === undefined &&
    !isTerminalBackedInterfaceMode(request.interfaceMode)
  );
}

const MAIN_HARNESS_FIELDS = [
  'pendingSystemInstructions',
  'startsNewTrackedChat',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'delegationNoticeBatchId',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

function isMainHostedHostField(field: string): boolean {
  return (
    HOST_AND_DAEMON_SEND_FIELDS.has(field) ||
    MAIN_HARNESS_FIELDS.some((each) => each === field)
  );
}

export function mainHostedSourceAllowed(
  initiationSource: ChatSendMessageRequest['initiationSource'],
  feature: DaemonHostChatFeature,
): boolean {
  if (isMainHostedHookFeature(feature)) return initiationSource === 'hook';
  return (
    initiationSource === undefined ||
    initiationSource === 'user' ||
    initiationSource === 'automation' ||
    (initiationSource === 'unknown' && feature === 'watcher-delivery')
  );
}

export function mainHostedHostSend(
  given: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
): NonNullable<ReturnType<typeof hostSendOf>> {
  const request = withoutRetiredFields(given);
  if (request.remoteInput && !isBotDecisionWatcher(request.watcherFired))
    throw daemonRemoteHostSendUnwired();
  const hook = isMainHostedHookFeature(feature);
  if (daemonHostChatFeatureOf(request) !== (hook ? undefined : feature))
    throw daemonHostSendUnwired(
      'This message cannot run on the background service yet.',
    );
  const {
    initiationSource,
    hiddenContext,
    remoteInput: _remote,
    ...sent
  } = request;
  void _remote;
  if (
    Object.entries(sent).some(
      ([field, value]) =>
        value !== undefined &&
        !(Array.isArray(value) && value.length === 0) &&
        !isMainHostedHostField(field),
    ) ||
    !mainHostedSourceAllowed(initiationSource, feature) ||
    isTerminalBackedInterfaceMode(request.interfaceMode)
  )
    throw hostStateUnwired();
  const facts = hostSendOf(
    {
      ...request,
      hiddenContext: hiddenContext?.text ? hiddenContext : undefined,
    },
    daemonHostChatCaller(feature),
    { feature, initiator: 'local' },
  );
  if (!facts) throw hostStateUnwired();
  return facts;
}

const UNWIRED_REASONS: ReadonlySet<string> = new Set([
  'host_state_unwired',
  'host_send_unwired',
  'remote_host_send_unwired',
  'chat_unread',
  'history_owed',
  CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED,
]);

export function daemonRemoteHostSendUnwired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'A message started on another device cannot be sent here yet.',
    details: {
      reason: 'remote_host_send_unwired',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

export type PinnedUsageResumeSend = (
  request: ChatSendMessageRequest,
  requiredAccountProxyConnectionId: string,
) => Promise<void>;
let pinnedUsageResumeSend: PinnedUsageResumeSend | undefined;

export function servePinnedUsageResume(
  send: PinnedUsageResumeSend | undefined,
): void {
  pinnedUsageResumeSend = send;
}

export function pinnedUsageResumeSender(): PinnedUsageResumeSend | undefined {
  return pinnedUsageResumeSend;
}

const pinnedUsageResumeSends = new Set<string>();

function pinnedSendKey(
  send: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
): string {
  return JSON.stringify([
    send.projectId,
    send.worktreeId,
    send.chatId,
    send.userMessageId,
  ]);
}

export async function withPinnedUsageResumeSend<T>(
  request: ChatSendMessageRequest,
  run: () => Promise<T>,
): Promise<T> {
  const key = pinnedSendKey(request);
  pinnedUsageResumeSends.add(key);
  try {
    return await run();
  } finally {
    pinnedUsageResumeSends.delete(key);
  }
}

export function isPinnedUsageResumeSend(
  request: Pick<
    ChatSendMessageRequest,
    'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
  >,
): boolean {
  return pinnedUsageResumeSends.has(pinnedSendKey(request));
}

export function daemonHostSendUnwired(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'host_send_unwired' },
    retry: { kind: 'never' },
  });
}

export function isDaemonHostSendRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, details } = error.payload;
  if (kind !== 'capability_unavailable') return false;
  const reason: unknown =
    typeof details === 'object' && details !== null
      ? Reflect.get(details, 'reason')
      : undefined;
  return typeof reason === 'string' && UNWIRED_REASONS.has(reason);
}

async function assertRunsAppSend(
  request: ChatSendMessageRequest,
): Promise<void> {
  const { assertDaemonRunsAppSend } =
    await import('../lib/stored-send-settings');
  await assertDaemonRunsAppSend(request);
}

export function createDaemonHostChatSend(
  deps: Omit<DaemonChatSendLaunchDependencies, 'caller'> & {
    readonly hasRuntime: () => boolean;
  },
): (
  request: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
  initiator: DaemonHostChatInitiator,
  requiredAccountProxyConnectionId?: string,
) => Promise<boolean> {
  const { hasRuntime, ...send } = deps;
  return async (request, feature, initiator, requiredConnectionId) => {
    if (initiator !== 'local') throw daemonRemoteHostSendUnwired();
    const ownResume =
      requiredConnectionId === undefined &&
      feature === 'usage-resume' &&
      isOwnUsageResume(request);
    if (isMainHostedHookFeature(feature))
      throw daemonHostSendUnwired(
        'This chat starts its first turn in the app, not on the background service.',
      );
    const own: Awaited<ReturnType<typeof ownResumeSend>> = ownResume
      ? await ownResumeSend(request)
      : { send: request };
    if ('refusal' in own) throw daemonHostSendUnwired(own.refusal);
    const { send: sent, expectedAccount } = own;
    const trustedHostSend =
      requiredConnectionId !== undefined
        ? {
            feature,
            initiator,
            requiredAccountProxyConnectionId: requiredConnectionId,
          }
        : ownResume
          ? {
              feature,
              initiator,
              ...(expectedAccount !== undefined && { expectedAccount }),
            }
          : send.trustedHostSend;
    const sendWhileWanted: typeof send.send = (params, options) => {
      const wanted = retrySendOf(request);
      wanted?.assertWanted();
      return whileSendIsWanted({ assertWanted: wanted?.assertWanted }, () =>
        send.send(params, options),
      );
    };
    return (
      (await routeChatSendToDaemon(sent, {
        ...send,
        ...(trustedHostSend && { trustedHostSend }),
        ...(ownResume && { send: sendWhileWanted }),
        ...((ownResume || requiredConnectionId !== undefined) && {
          assertCanRun: assertRunsAppSend,
        }),
        caller: () => {
          if (!hasRuntime())
            throw daemonHostSendUnwired(
              'The background service is not ready for this message yet.',
            );
          if (!trustedHostSend && carriesHostFacts(sent))
            throw daemonHostSendUnwired(
              "This chat doesn't allow deferred plugins, so messages can't be sent into it automatically yet. Send a message in it yourself, or allow deferred plugins in its Plugins window.",
            );
          return daemonHostChatCaller(feature);
        },
      }).catch((error: unknown): never => {
        throw expectedAccount !== undefined &&
          error instanceof CanopyOperationError &&
          error.payload.kind === 'invalid_argument'
          ? daemonHostSendUnwired(OWN_RESUME_SERVICE_OLDER)
          : error;
      })) !== undefined
    );
  };
}
