import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  routeChatSendToDaemon,
  type DaemonChatSendLaunchDependencies,
} from './daemon-chat-send-launch';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';

/*
 * CAN-9908: Electron main's own host-initiated chat sends under the daemon
 * chat route: a usage-limit Resume, a watcher delivery and a managed
 * delegation message. Each sends as its own main feature caller
 * (`desktop-main:<feature>`), never as a window, and through the composer's
 * daemon send (`routeChatSendToDaemon`), so the daemon admits, queues and
 * drains it and main never dispatches it in process.
 *
 * REFUSED TODAY: these sends carry main's own automation facts
 * (`initiationSource: 'automation'`, `autoResume`, `resumesInterruptedTurn`,
 * `hiddenContext`, `watcherFired`, `agentSent`, `internalRow`), which
 * `routeChatSendToDaemon` takes only from a `trustedHostSend` (#15254). This
 * composition names none yet, so each is refused typed
 * (`host_send_untrusted`) before any daemon call. Nothing falls back to main;
 * a refused Resume stays queued (`isDaemonHostSendRefusal`).
 */

export type DaemonHostChatFeature =
  | 'usage-resume'
  | 'watcher-delivery'
  | 'managed-delegation';

/**
 * Where the person who started a host send pressed it: this computer, or
 * another device (a Remote Control click or a paired computer's decision).
 * Producers derive it from the real remote-bridge sender, never assume it.
 */
export type DaemonHostChatInitiator = 'local' | 'remote';

const HOST_CHAT_CLIENT_IDS: Readonly<Record<DaemonHostChatFeature, string>> = {
  'usage-resume': 'desktop-main:usage-resume',
  'watcher-delivery': 'desktop-main:watcher-delivery',
  'managed-delegation': 'desktop-main:managed-delegation',
};

/** The main feature caller one host send writes as. */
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

/** Which host feature a send is, by the facts main attached to it. */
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

const UNWIRED_REASONS: ReadonlySet<string> = new Set([
  'host_send_untrusted',
  'host_state_unwired',
  'host_send_unwired',
  'remote_host_send_unwired',
]);

/**
 * A host send another device started: the daemon send carries no remote
 * input provenance yet, so it would be recorded as this computer's user's.
 * The same refusal #15254's trusted host send gives a `remote` initiator.
 */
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

/** A host send the daemon route cannot take yet; nothing ran anywhere. */
export function daemonHostSendUnwired(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'host_send_unwired' },
    retry: { kind: 'never' },
  });
}

/**
 * Whether `error` is the daemon route refusing a host send it cannot take
 * yet, before any write: a later daemon may accept it, so a queued Resume
 * stays queued rather than failing for good.
 */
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

/**
 * Composes the host send over the composer's daemon send. It answers false
 * only off the daemon route; `hasRuntime` false refuses the caller there.
 */
export function createDaemonHostChatSend(
  deps: Omit<DaemonChatSendLaunchDependencies, 'caller'> & {
    readonly hasRuntime: () => boolean;
  },
): (
  request: ChatSendMessageRequest,
  feature: DaemonHostChatFeature,
  initiator: DaemonHostChatInitiator,
) => Promise<boolean> {
  const { hasRuntime, ...send } = deps;
  return async (request, feature, initiator) => {
    // Never reaches the daemon as this computer's user.
    if (initiator !== 'local') throw daemonRemoteHostSendUnwired();
    return (
      (await routeChatSendToDaemon(request, {
        ...send,
        caller: () =>
          hasRuntime() ? daemonHostChatCaller(feature) : undefined,
      })) !== undefined
    );
  };
}
