// ---------------------------------------------------------------------------
// New Task's first message: its status changes and its post (REG-3094).
// Server-only. See `cloud-worktree-first-message.ts` for the stored shape.
//
// - Every status change is a compare-and-set under the worktree row lock,
//   and bumps the DTO revision so a client patch is never older than it.
// - `held` → `sending` → `sent` | `held` (a failure a retry can clear) |
//   `failed` (a typed refusal, with its code). A `sending` found again means
//   an earlier attempt stopped mid-post: its retry asks Core for the copy it
//   may already have accepted (`replayHint`), under the same request id.
// - `held` or `failed` → `withdrawn`: the user's Stop or Edit, a cancelled
//   setup or an archive. Once `sending`, the post owns the outcome.
// ---------------------------------------------------------------------------

import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { getDefaultBrand, resolveBrandById } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { ModelPolicyDeniedError } from '@/lib/model-policy/model-policy-service';
import { ModelRoutingDigestConflictError } from '@/lib/model-routing/model-routing-service';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { prisma } from '@/lib/prisma';
import { WorkOwnerRefusedError } from '@/lib/work-owner/verified-work-owner';
import {
  ProductActivitySurface,
  ProductActivitySurfaceSource,
} from '../../../generated/client';
import { CloudAutoModelReplayUnavailableError } from './auto-model-routing';
import { CloudBillingError } from './cloud-billing';
import {
  CloudChatActorInputError,
  type CloudChatActor,
} from './cloud-chat-actor';
import { CloudChatFileReferenceError } from './cloud-chat-file-references';
import { sendCloudChatMessageForActor } from './cloud-chat-send-for-actor';
import { sendCloudConversationTurnForActor } from './cloud-conversation-turn-for-actor';
import { CloudNotFoundError } from './cloud-errors';
import { acceptedClientRequest } from './cloud-conversation-service';
import { CloudInvalidModelError, getOwnedChat } from './cloud-service';
import {
  cloudWorktreeFirstMessageJson,
  cloudWorktreeFirstMessagePending,
  readCloudWorktreeFirstMessage,
  type CloudWorktreeFirstMessage,
  type WorkspaceFileReference,
} from './cloud-worktree-first-message';
import {
  markCloudTurnProvenanceAccepted,
  moveCloudTurnProvenanceSession,
  upsertCloudTurnProvenance,
} from './cloud-turn-provenance';
import type { TurnSessionRebound } from './cloud-worktree-chat-continuation';
import type { CloudWorktreeFirstMessageOrigin } from './cloud-worktree-server-create';
import { lockCloudWorktree } from './cloud-worktree-store';

const log = loggerFor('cloud-worktree-first-message');

/** Posts tried before a failure no refusal explains is given up on. */
const MAX_DELIVERY_ATTEMPTS = 10;

const UNDELIVERABLE_MESSAGE =
  "Couldn't send your message. Edit it and send it again.";

class CloudWorktreeFirstMessageDeliveryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CloudWorktreeFirstMessageDeliveryError';
  }
}

type Transition = (
  message: CloudWorktreeFirstMessage,
  row: {
    readonly state: string;
    readonly archivedAt: Date | null;
    readonly activeCombineId: number | null;
  },
) => CloudWorktreeFirstMessage | null;

/**
 * Applies `transition` to the stored message under the row lock; null when
 * there is no message, the row is purged, or the transition declines. The
 * DTO revision moves with every change.
 */
async function transitionFirstMessage(
  worktreeId: number,
  transition: Transition,
): Promise<{
  readonly before: CloudWorktreeFirstMessage;
  readonly after: CloudWorktreeFirstMessage;
} | null> {
  return prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: worktreeId },
      select: {
        firstMessage: true,
        state: true,
        archivedAt: true,
        purgedAt: true,
        activeCombineId: true,
      },
    });
    if (row === null || row.purgedAt !== null) return null;
    const before = readCloudWorktreeFirstMessage(row.firstMessage);
    if (before === null) return null;
    const after = transition(before, row);
    if (after === null) return null;
    await tx.cloudWorktree.updateMany({
      where: { id: worktreeId },
      data: {
        firstMessage: cloudWorktreeFirstMessageJson(after),
        revision: { increment: 1 },
      },
    });
    return { before, after };
  });
}

/**
 * Moves an origin-bound first message and its provenance together before the
 * actor sender posts to a continued session. A stale delivery attempt cannot
 * move either durable pin.
 */
async function continueFirstMessageDeliverySession(input: {
  readonly worktreeId: number;
  readonly attempt: number;
  readonly chatExternalId: string;
  readonly clientRequestId: string;
  readonly move: TurnSessionRebound;
}): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockCloudWorktree(tx, input.worktreeId, null);
    const row = await tx.cloudWorktree.findUnique({
      where: { id: input.worktreeId },
      select: { firstMessage: true, purgedAt: true, revision: true },
    });
    if (row === null || row.purgedAt !== null) {
      throw new CloudWorktreeFirstMessageDeliveryError(
        'first-message-session-changed',
        UNDELIVERABLE_MESSAGE,
      );
    }
    const message = readCloudWorktreeFirstMessage(row.firstMessage);
    if (
      message === null ||
      message.origin === undefined ||
      message.status !== 'sending' ||
      message.attempts !== input.attempt ||
      message.clientRequestId !== input.clientRequestId ||
      message.coreAgentSessionId !== input.move.fromSessionId
    ) {
      throw new CloudWorktreeFirstMessageDeliveryError(
        'first-message-session-changed',
        UNDELIVERABLE_MESSAGE,
      );
    }
    try {
      await moveCloudTurnProvenanceSession(tx, {
        chatExternalId: input.chatExternalId,
        clientRequestId: input.clientRequestId,
        fromSessionId: input.move.fromSessionId,
        toSessionId: input.move.toSessionId,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === 'The turn request no longer matches this session.'
      ) {
        throw new CloudWorktreeFirstMessageDeliveryError(
          'first-message-provenance-session-mismatch',
          UNDELIVERABLE_MESSAGE,
        );
      }
      throw error;
    }
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: input.worktreeId, revision: row.revision },
      data: {
        firstMessage: cloudWorktreeFirstMessageJson({
          ...message,
          coreAgentSessionId: input.move.toSessionId,
        }),
        revision: { increment: 1 },
      },
    });
    if (updated.count !== 1) {
      throw new CloudWorktreeFirstMessageDeliveryError(
        'first-message-session-changed',
        UNDELIVERABLE_MESSAGE,
      );
    }
  });
}

/**
 * Takes the message for a post: `held` (or a `sending` an earlier attempt
 * left) → `sending`, only on a live READY worktree. Null when there is
 * nothing to post. `uncertain` when an earlier attempt may have reached Core.
 */
async function claimFirstMessageDelivery(
  worktreeId: number,
  coreAgentSessionId: string,
): Promise<{
  readonly message: CloudWorktreeFirstMessage;
  readonly uncertain: boolean;
} | null> {
  const claimed = await transitionFirstMessage(worktreeId, (message, row) => {
    if (
      (message.status !== 'held' && message.status !== 'sending') ||
      message.text === null ||
      row.archivedAt !== null ||
      row.state !== 'READY' ||
      // Held, not spent, while a combine owns the worktree.
      row.activeCombineId != null
    )
      return null;
    if (message.attempts > 0 && message.coreAgentSessionId === undefined) {
      // An older ambiguous record cannot prove which session may still accept it.
      return {
        ...message,
        status: 'failed',
        error: {
          code: 'first-message-session-unknown',
          message: UNDELIVERABLE_MESSAGE,
        },
      };
    }
    return {
      ...message,
      coreAgentSessionId: message.coreAgentSessionId ?? coreAgentSessionId,
      status: 'sending',
      attempts: message.attempts + 1,
    };
  });
  return claimed === null || claimed.after.status !== 'sending'
    ? null
    : {
        message: claimed.after,
        uncertain:
          claimed.before.status === 'sending' || claimed.before.attempts > 0,
      };
}

type DeliveryOutcome =
  | { readonly kind: 'sent'; readonly acceptedMessageId: string }
  | { readonly kind: 'held' }
  | {
      readonly kind: 'failed';
      readonly code: string;
      readonly message: string;
    };

/** Only the attempt that claimed this post can settle its outcome. */
async function settleFirstMessageDelivery(
  worktreeId: number,
  attempt: number,
  outcome: DeliveryOutcome,
): Promise<void> {
  await transitionFirstMessage(worktreeId, (message) => {
    if (message.status !== 'sending' || message.attempts !== attempt)
      return null;
    // A new outcome replaces an earlier attempt's error.
    const rest: CloudWorktreeFirstMessage = {
      text: message.text,
      clientRequestId: message.clientRequestId,
      ...(message.coreAgentSessionId === undefined
        ? {}
        : { coreAgentSessionId: message.coreAgentSessionId }),
      ...(message.fileReferences === undefined
        ? {}
        : { fileReferences: message.fileReferences }),
      ...(message.origin === undefined ? {} : { origin: message.origin }),
      status: message.status,
      attempts: message.attempts,
    };
    switch (outcome.kind) {
      case 'sent':
        return {
          ...rest,
          text: null,
          status: 'sent',
          acceptedMessageId: outcome.acceptedMessageId,
        };
      case 'held':
        return { ...rest, status: 'held' };
      case 'failed':
        return {
          ...rest,
          status: 'failed',
          error: { code: outcome.code, message: outcome.message },
        };
    }
  });
}

/**
 * Stop keeps the message available for Edit, including repeated requests after a
 * lost response. Only explicit Dismiss or lifecycle retirement discards text.
 * Uncertain attempts require confirmed Core cancellation before withdrawal.
 */
export async function withdrawCloudWorktreeFirstMessage(
  worktreeId: number,
  mode: 'stop' | 'dismiss' | 'retire' | 'cancelled',
): Promise<{ readonly text: string | null } | null> {
  const withdrawn = await transitionFirstMessage(worktreeId, (message) => {
    if (
      mode !== 'retire' &&
      message.error?.code === 'first-message-session-unknown'
    )
      return null;
    // A lost Dismiss response must not turn its retry into a session cancel.
    if (
      mode === 'dismiss' &&
      message.status === 'withdrawn' &&
      message.text === null
    )
      return message;
    // Core confirmed cancellation; a held uncertain post must not be retried.
    if (
      mode === 'cancelled' &&
      message.status !== 'failed' &&
      message.status !== 'held'
    )
      return null;
    // A later refusal cannot prove an earlier ambiguous post never reached Core.
    if (
      (mode === 'stop' || mode === 'dismiss') &&
      message.attempts > 0 &&
      (message.status === 'held' ||
        (message.status === 'failed' && message.attempts > 1))
    )
      return null;
    if (
      (mode === 'stop' || mode === 'cancelled') &&
      message.text !== null &&
      (message.status === 'held' ||
        message.status === 'failed' ||
        message.status === 'withdrawn')
    )
      return { ...message, status: 'withdrawn' };
    if (message.status === 'held')
      return {
        ...message,
        status: 'withdrawn',
        ...(mode === 'dismiss' ? { text: null } : {}),
      };
    return (message.status === 'failed' || message.status === 'withdrawn') &&
      message.text !== null
      ? { ...message, status: 'withdrawn', text: null }
      : null;
  });
  return withdrawn === null ? null : { text: withdrawn.before.text };
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

interface CloudWorktreeFirstMessageSendBase {
  readonly ownerUserId: number;
  readonly chatExternalId: string;
  readonly coreAgentSessionId: string;
  readonly text: string;
  readonly clientRequestId: string;
  readonly fileReferences?: readonly WorkspaceFileReference[];
  /** An earlier attempt may have been accepted: ask Core for its copy. */
  readonly uncertain: boolean;
}

export type CloudWorktreeFirstMessageSendInput =
  | (CloudWorktreeFirstMessageSendBase & {
      readonly origin: CloudWorktreeFirstMessageOrigin;
      readonly onSessionContinued: (move: TurnSessionRebound) => Promise<void>;
    })
  | (CloudWorktreeFirstMessageSendBase & {
      readonly origin?: undefined;
      readonly onSessionContinued?: never;
    });

/** Posts the message; resolves with the id of the message Core accepted. */
export type CloudWorktreeFirstMessageSend = (
  input: CloudWorktreeFirstMessageSendInput,
) => Promise<{ readonly acceptedMessageId: string }>;

/**
 * A refusal no retry of the same post can change, as its code; null for a
 * failure a later attempt may clear (Core timeouts, 5xx, busy answers, a
 * dropped request).
 */
function firstMessageRefusal(
  error: unknown,
): { readonly code: string; readonly message: string } | null {
  if (error instanceof CloudWorktreeFirstMessageDeliveryError) {
    return { code: error.code, message: error.message };
  }
  if (
    error instanceof CloudBillingError ||
    error instanceof ModelPolicyDeniedError ||
    error instanceof WorkOwnerRefusedError ||
    error instanceof CloudAutoModelReplayUnavailableError
  ) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof CloudInvalidModelError) {
    return { code: 'model-unavailable', message: error.message };
  }
  if (error instanceof ModelRoutingDigestConflictError) {
    return { code: 'model-routing-conflict', message: error.message };
  }
  if (
    error instanceof CoreApiError &&
    error.status === 409 &&
    error.code === 'AGENT_SESSION_ALREADY_TERMINAL'
  ) {
    return {
      code: 'terminal_chat_state_changed',
      message:
        'This chat ended. Continue it or fork it before sending another message.',
    };
  }
  if (
    error instanceof CloudChatActorInputError ||
    error instanceof CloudChatFileReferenceError ||
    error instanceof CloudNotFoundError
  ) {
    return { code: 'first-message-refused', message: error.message };
  }
  return null;
}

/**
 * Posts a held first message into its worktree's reserved first chat, which
 * the caller has just created or found settled, under the job lease that
 * created it. Answers whether the message still waits (held or sending): a
 * failure a retry may clear puts it back to `held` for the next replay,
 * retry or sweep pass.
 */
export async function deliverCloudWorktreeFirstMessage(input: {
  readonly worktreeId: number;
  readonly ownerUserId: number;
  readonly chatExternalId: string;
  readonly coreAgentSessionId: string;
  readonly send: CloudWorktreeFirstMessageSend;
}): Promise<{ readonly pending: boolean }> {
  const claim = await claimFirstMessageDelivery(
    input.worktreeId,
    input.coreAgentSessionId,
  );
  if (claim !== null) {
    const { message, uncertain } = claim;
    try {
      const sendInput = {
        ownerUserId: input.ownerUserId,
        chatExternalId: input.chatExternalId,
        coreAgentSessionId:
          message.coreAgentSessionId ?? input.coreAgentSessionId,
        text: message.text ?? '',
        clientRequestId: message.clientRequestId,
        ...(message.fileReferences === undefined
          ? {}
          : { fileReferences: message.fileReferences }),
        uncertain,
      };
      const accepted =
        message.origin === undefined
          ? await input.send(sendInput)
          : await input.send({
              ...sendInput,
              origin: message.origin,
              onSessionContinued: (move) =>
                continueFirstMessageDeliverySession({
                  worktreeId: input.worktreeId,
                  attempt: message.attempts,
                  chatExternalId: input.chatExternalId,
                  clientRequestId: message.clientRequestId,
                  move,
                }),
            });
      await settleFirstMessageDelivery(input.worktreeId, message.attempts, {
        kind: 'sent',
        acceptedMessageId: accepted.acceptedMessageId,
      });
    } catch (error) {
      const refusal = firstMessageRefusal(error);
      log.warn('cloud worktree first message not sent', {
        worktreeId: input.worktreeId,
        chatExternalId: input.chatExternalId,
        attempts: message.attempts,
        refusal: refusal?.code ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      if (refusal !== null) {
        await settleFirstMessageDelivery(input.worktreeId, message.attempts, {
          kind: 'failed',
          ...refusal,
        });
      } else if (message.attempts >= MAX_DELIVERY_ATTEMPTS) {
        await settleFirstMessageDelivery(input.worktreeId, message.attempts, {
          kind: 'failed',
          code: 'first-message-undeliverable',
          message: UNDELIVERABLE_MESSAGE,
        });
      } else {
        await settleFirstMessageDelivery(input.worktreeId, message.attempts, {
          kind: 'held',
        });
      }
    }
  }
  // A stale attempt can lose settlement to another post that still owns delivery.
  const row = await prisma.cloudWorktree.findUnique({
    where: { id: input.worktreeId },
    select: { firstMessage: true },
  });
  return { pending: cloudWorktreeFirstMessagePending(row?.firstMessage) };
}

/**
 * The production post: as the chat's owner (the `api` actor, with the brand
 * the chat was created for), through the same send path the messages POST
 * uses for the chat's protocol, as a watcher delivery posts its notice.
 */
export const sendCloudWorktreeFirstMessage: CloudWorktreeFirstMessageSend =
  async (input) => {
    const [user, chat] = await Promise.all([
      getCanopyApiUserById(input.ownerUserId),
      getOwnedChat(input.ownerUserId, input.chatExternalId),
    ]);
    if (user === null || chat === null) {
      throw new CloudNotFoundError('chat not found');
    }
    if (input.origin !== undefined && chat.protocolVersion !== 2) {
      throw new CloudWorktreeFirstMessageDeliveryError(
        'first-message-origin-requires-conversation-v2',
        UNDELIVERABLE_MESSAGE,
      );
    }
    let provenanceSender: ExternalAgentSender | undefined;
    if (input.origin !== undefined) {
      const provenance = await upsertCloudTurnProvenance(prisma, {
        chatExternalId: input.chatExternalId,
        clientRequestId: input.clientRequestId,
        kind: 'CREATE',
        coreSessionId: input.coreAgentSessionId,
        origin: input.origin,
      });
      if (provenance.coreSessionId !== input.coreAgentSessionId) {
        throw new CloudWorktreeFirstMessageDeliveryError(
          'first-message-provenance-session-mismatch',
          UNDELIVERABLE_MESSAGE,
        );
      }
      provenanceSender = provenance.sender;
    }
    if (chat.coreAgentSessionId !== input.coreAgentSessionId) {
      // Absence is not proof a delayed post cannot still land in the old session.
      const originalChat = {
        ...chat,
        coreAgentSessionId: input.coreAgentSessionId,
      };
      if (chat.protocolVersion === 2) {
        const accepted = await acceptedClientRequest(
          originalChat,
          input.clientRequestId,
        );
        if (accepted !== null) {
          if (input.origin !== undefined) {
            await markCloudTurnProvenanceAccepted(prisma, {
              chatExternalId: input.chatExternalId,
              clientRequestId: input.clientRequestId,
              coreTurnId: accepted.receipt.turn.turnId,
            });
          }
          return { acceptedMessageId: accepted.receipt.message.id };
        }
      } else {
        const accepted = (
          await getCoreFacade().listMessages(
            chat.accountId,
            input.coreAgentSessionId,
          )
        ).find(
          (message) =>
            message.role === 'USER' &&
            message.clientRequestId === input.clientRequestId,
        );
        if (accepted !== undefined) {
          return { acceptedMessageId: accepted.id };
        }
      }
      throw new Error(
        'The original first-message session has not confirmed acceptance.',
      );
    }
    const brand =
      (chat.catalogBrand === undefined || chat.catalogBrand === null
        ? null
        : resolveBrandById(chat.catalogBrand)) ?? getDefaultBrand();
    const actor: CloudChatActor = {
      kind: 'api',
      user,
      catalogBrand: brand.id,
      client: {
        surface: ProductActivitySurface.OTHER,
        surfaceSource: ProductActivitySurfaceSource.INFERRED,
        clientVersion: null,
      },
    };
    if (chat.protocolVersion === 2) {
      const access = {
        chat,
        actor: {
          userId: user.id,
          isOwner: true,
          capabilities: ['VIEW', 'PROMPT'],
        },
      } as const;
      if (input.origin !== undefined) {
        if (provenanceSender === undefined) {
          throw new CloudWorktreeFirstMessageDeliveryError(
            'first-message-provenance-session-mismatch',
            UNDELIVERABLE_MESSAGE,
          );
        }
        const accepted = await sendCloudConversationTurnForActor(actor, {
          access,
          clientRequestId: input.clientRequestId,
          content: input.text,
          retryUncertain: input.uncertain,
          expectedCoreSessionId: input.coreAgentSessionId,
          agentSender: provenanceSender,
          onSessionContinued: input.onSessionContinued,
          ...(input.fileReferences === undefined
            ? {}
            : { fileReferences: input.fileReferences }),
        });
        await markCloudTurnProvenanceAccepted(prisma, {
          chatExternalId: input.chatExternalId,
          clientRequestId: input.clientRequestId,
          coreTurnId: accepted.turn.turnId,
        });
        return { acceptedMessageId: accepted.message.id };
      }
      const accepted = await sendCloudConversationTurnForActor(actor, {
        access,
        clientRequestId: input.clientRequestId,
        content: input.text,
        retryUncertain: input.uncertain,
        expectedCoreSessionId: input.coreAgentSessionId,
        ...(input.fileReferences === undefined
          ? {}
          : { fileReferences: input.fileReferences }),
      });
      return { acceptedMessageId: accepted.message.id };
    }
    const sent = await sendCloudChatMessageForActor(actor, {
      chat,
      text: input.text,
      clientRequestId: input.clientRequestId,
      replayHint: input.uncertain,
      expectedCoreSessionId: input.coreAgentSessionId,
      ...(input.fileReferences === undefined
        ? {}
        : { fileReferences: input.fileReferences }),
    });
    return { acceptedMessageId: sent.message.id };
  };
