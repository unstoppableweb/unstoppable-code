import 'server-only';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';
import { CoreApiError, getCoreFacade } from '@/lib/agentic-core/core-facade';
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

export type CloudSecretAccess =
  | { readonly kind: 'allowed'; readonly chat: CloudChatAccess['chat'] }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'sign-in-required' };

export async function resolveCloudSecretAccess(
  user: CurrentAccountUser,
  chatId: string,
): Promise<CloudSecretAccess> {
  if (!isUuid(chatId)) return { kind: 'not-found' };
  const access = await resolveCloudChatAccess(user, chatId);
  if (access?.actor.capabilities.includes('PROMPT') !== true)
    return { kind: 'not-found' };
  if (user.isAnonymous) return { kind: 'sign-in-required' };
  return { kind: 'allowed', chat: access.chat };
}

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
  return announcesSecretRequests(actor.request.headers);
}

export interface CloudSecretSubmission {
  readonly interactionId: string;
  readonly submissionId: string;
  readonly action: 'provide' | 'decline';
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
      readonly field: string;
      readonly reason: string;
    };

function isCoreError(error: unknown, status: number, code?: string): boolean {
  return (
    error instanceof CoreApiError &&
    error.status === status &&
    (code === undefined || error.code === code)
  );
}

function metadataOf(error: CoreApiError): unknown {
  const body = error.body;
  return typeof body === 'object' && body !== null && 'metadata' in body
    ? body.metadata
    : undefined;
}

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

export async function listCloudChatSecrets(
  chat: ChatSession,
): Promise<CoreSessionSecret[]> {
  if (chat.coreAgentSessionId === '') return [];
  return getCoreFacade().listAgentSessionSecrets(
    chat.accountId,
    chat.coreAgentSessionId,
  );
}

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
    if (isCoreError(error, 404)) return false;
    throw error;
  }
  logger.info('cloud chat secret revoked', { chatId: chat.chatId, name });
  return true;
}
