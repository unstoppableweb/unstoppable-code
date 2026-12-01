/**
 * Agent secret requests in cloud chats (agent-secret-requests, unit U5): a
 * person's answer to the agent's `RequestSecrets` call, and the chat's
 * secret list and revoke for its Secrets chip. Agentic Core stores the
 * values encrypted for the chat's session; they pass through here once, on
 * the way in, and are never logged, kept or returned. Callers authorize the
 * person first: a signed-in member who may send in the chat.
 */
import 'server-only';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
import { isAgentSecretRequestsEnabledFor } from '@/lib/feature-flags/agent-secret-requests';
import { loggerFor } from '@/lib/logger';
import { isUuid } from '@/lib/uuid';
import { INTERACTION_ALREADY_RESOLVED } from './agent-interaction-wire';
import {
  announcesSecretRequests,
  SECRET_REQUEST_INVALID,
  secretRequestInvalidDetails,
  type CoreSessionSecret,
} from './agent-secret-wire';
import {
  resolveCloudChatAccess,
  type CloudChatAccess,
} from './cloud-chat-access';
import type { OwnedChat } from './cloud-service';

const logger = loggerFor('cloud/chat-secrets');

type ChatSession = Pick<
  OwnedChat,
  'chatId' | 'accountId' | 'coreAgentSessionId'
>;

/**
 * Who may answer a chat's secret requests and manage its secrets: a
 * signed-in person who may send in the chat (`PROMPT`), with the feature on
 * for them. A guest may answer questions but never provide secrets.
 * `not-found` hides a chat the person can't send in, as the question routes
 * do.
 */
export type CloudSecretAccess =
  | { readonly kind: 'allowed'; readonly chat: CloudChatAccess['chat'] }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'sign-in-required' }
  | { readonly kind: 'unavailable' };

export async function resolveCloudSecretAccess(
  user: CurrentAccountUser,
  chatId: string,
): Promise<CloudSecretAccess> {
  if (!isUuid(chatId)) return { kind: 'not-found' };
  const access = await resolveCloudChatAccess(user, chatId);
  if (access?.actor.capabilities.includes('PROMPT') !== true)
    return { kind: 'not-found' };
  if (user.isAnonymous) return { kind: 'sign-in-required' };
  if (!(await isAgentSecretRequestsEnabledFor(user)))
    return { kind: 'unavailable' };
  return { kind: 'allowed', chat: access.chat };
}

/**
 * Whether a send by `actor` announces `secret_requests` to Agentic Core, so
 * the agent may ask for secrets in that turn: a signed-in person whose
 * client announced it (`announcesSecretRequests`), with the feature on for
 * them. A guest, an agent's or a server's send never does: none of them
 * could answer.
 */
export async function senderAnswersSecretRequests(
  actor:
    | {
        readonly kind: 'session';
        readonly user: CurrentAccountUser;
        readonly request: Request;
      }
    | { readonly kind: 'api' },
): Promise<boolean> {
  if (actor.kind !== 'session' || actor.user.isAnonymous) return false;
  if (!announcesSecretRequests(actor.request.headers)) return false;
  return isAgentSecretRequestsEnabledFor(actor.user);
}

export interface CloudSecretSubmission {
  readonly interactionId: string;
  /** Core's idempotency key; a retry sends the same one. */
  readonly submissionId: string;
  readonly action: 'provide' | 'decline';
  /** Provide only: the entered values by name. */
  readonly values?: Readonly<Record<string, string>>;
}

export type CloudSecretSubmitResult =
  | {
      readonly kind: 'settled';
      readonly interactionId: string;
      readonly status: 'submitted' | 'rejected';
      readonly secrets: readonly {
        readonly name: string;
        readonly state: 'provided' | 'skipped' | 'unavailable';
      }[];
    }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'already-resolved' }
  | {
      readonly kind: 'invalid';
      /** The refused field (`values.NAME`, `action`) and Core's reason code. */
      readonly field: string;
      readonly reason: string;
    };

/** Whether `error` is Core's answer with this status and code. */
function isCoreError(error: unknown, status: number, code?: string): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === status &&
    (code === undefined || error.code === code)
  );
}

/** Core's error body `metadata`, where its `SECRET_REQUEST_INVALID` details live. */
function metadataOf(error: CoreApiError): unknown {
  const body = error.body;
  return typeof body === 'object' && body !== null && 'metadata' in body
    ? body.metadata
    : undefined;
}

/**
 * Answers the chat session's secret request as `personUserId`. Core settles
 * it once, storing the values and resuming the agent in one transaction; a
 * retry with the same `submissionId` replays the first answer. A request of
 * another session is `not-found`.
 */
export async function submitCloudChatSecrets(
  chat: ChatSession,
  submission: CloudSecretSubmission,
  personUserId: string,
): Promise<CloudSecretSubmitResult> {
  if (chat.coreAgentSessionId === '') return { kind: 'not-found' };
  let result;
  try {
    result = await getCoreFacade().submitAgentSessionSecrets(
      chat.accountId,
      chat.coreAgentSessionId,
      submission.interactionId,
      {
        submissionId: submission.submissionId,
        action: submission.action,
        ...(submission.action === 'provide' && submission.values !== undefined
          ? { values: submission.values }
          : {}),
        answeredByPerson: { userId: personUserId },
      },
    );
  } catch (error) {
    if (isCoreError(error, 404)) return { kind: 'not-found' };
    if (isCoreError(error, 409, INTERACTION_ALREADY_RESOLVED))
      return { kind: 'already-resolved' };
    if (
      error instanceof CoreApiError &&
      isCoreError(error, 422, SECRET_REQUEST_INVALID)
    ) {
      const details = secretRequestInvalidDetails(metadataOf(error));
      return {
        kind: 'invalid',
        field: details?.field ?? 'body',
        reason: details?.reason ?? 'invalid',
      };
    }
    throw error;
  }
  // Identifiers, the decision and counts only: never a value or its length.
  logger.info('cloud chat secret request answered', {
    chatId: chat.chatId,
    interactionId: result.interactionId,
    action: submission.action,
    provided: result.secrets.filter((secret) => secret.state === 'provided')
      .length,
    requested: result.secrets.length,
  });
  return {
    kind: 'settled',
    interactionId: result.interactionId,
    status: result.status === 'SUBMITTED' ? 'submitted' : 'rejected',
    secrets: result.secrets,
  };
}

/** The chat session's usable secrets; none before it has a session. */
export async function listCloudChatSecrets(
  chat: ChatSession,
): Promise<CoreSessionSecret[]> {
  if (chat.coreAgentSessionId === '') return [];
  return getCoreFacade().listAgentSessionSecrets(
    chat.accountId,
    chat.coreAgentSessionId,
  );
}

/** Revokes one of the chat session's secrets; false for a name it never held. */
export async function revokeCloudChatSecret(
  chat: ChatSession,
  name: string,
): Promise<boolean> {
  if (chat.coreAgentSessionId === '') return false;
  try {
    await getCoreFacade().revokeAgentSessionSecret(
      chat.accountId,
      chat.coreAgentSessionId,
      name,
    );
  } catch (error) {
    // SECRET_NOT_FOUND, or a session Core no longer has.
    if (isCoreError(error, 404)) return false;
    throw error;
  }
  logger.info('cloud chat secret revoked', { chatId: chat.chatId, name });
  return true;
}
