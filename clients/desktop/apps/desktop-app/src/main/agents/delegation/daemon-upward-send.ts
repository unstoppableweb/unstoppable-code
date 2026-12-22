import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';

/**
 * Main's own chat writer for a delegate's message to its root chat: a
 * `desktop-main:` feature caller, which the daemon chat route admits as this
 * computer's own writer. Never a window's or a remote device's identity.
 */
export const MANAGED_DELEGATION_CHAT_WRITER: Readonly<CanopyCallerDescriptor> =
  {
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop-main:managed-delegation',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.read', 'core.chat.write'],
  };

/**
 * CAN-9908: a delegate's upward message under the daemon chat route goes
 * through the daemon send and turn launch, as a builtin GitHub chat's first
 * turn does (daemon-builtin-gh-chat-route.ts), never through main's chat
 * state, which a daemon-owned build never builds. `in_process` when this
 * computer runs chat turns in process: the caller keeps main's dispatch.
 * The request goes as it is: fields the daemon cannot carry yet (the
 * delegate's sender, its hidden row, automation attribution) refuse typed
 * rather than send a delegate's words as the person's own.
 *
 * `refused` for any failure before anything reached `core.chat.message.send`
 * (a typed refusal, or a load or worktree lookup that failed), so nothing
 * was stored; `reason` is the typed refusal's `details.reason` when it has
 * one. A failure after the send (its turn launch included) throws: the
 * message may be stored.
 */
export type DelegationDaemonSend =
  | { readonly kind: 'in_process' }
  | { readonly kind: 'routed' }
  | { readonly kind: 'refused'; readonly reason: string };

function refusalReason(error: unknown): string {
  if (!(error instanceof CanopyOperationError)) return 'host_error';
  const details = error.payload.details;
  const reason =
    details && typeof details === 'object' && 'reason' in details
      ? details.reason
      : undefined;
  return typeof reason === 'string' ? reason : error.payload.kind;
}

export async function routeDelegationSendToDaemon(
  request: ChatSendMessageRequest,
): Promise<DelegationDaemonSend> {
  let reachedSend = false;
  try {
    // Lazy: the delegation service loads before the chat dispatch graph.
    const [
      { routeChatSendToDaemon },
      { getDesktopCanopyRuntime },
      { findWorkerRoot },
      { chatTurnApprovalRevision },
      { resolveWorktreeCwd },
    ] = await Promise.all([
      import('../../canopy-runtime/daemon-chat-send-launch'),
      import('../../canopy-runtime/desktop-runtime-access'),
      import('../../agent-runs/turn-runs'),
      import('../../agent-runs/turn-approval-revision'),
      import('../../lib/resolve-worktree'),
    ]);
    const routed = await routeChatSendToDaemon(request, {
      caller: () => MANAGED_DELEGATION_CHAT_WRITER,
      send: (params, options) => {
        reachedSend = true;
        return getDesktopCanopyRuntime().instruction(
          'core.chat.message.send',
          params,
          options,
        );
      },
      findWorkerRoot,
      resolveCwd: resolveWorktreeCwd,
      approvalRevision: chatTurnApprovalRevision,
    });
    return routed === undefined ? { kind: 'in_process' } : { kind: 'routed' };
  } catch (error) {
    if (!reachedSend) return { kind: 'refused', reason: refusalReason(error) };
    throw error;
  }
}
