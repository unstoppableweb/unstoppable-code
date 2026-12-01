// ---------------------------------------------------------------------------
// Agent secret requests in cloud chats over the web core (agent secret
// requests, unit U5).
//
// `core.chat.secretRequest.submit` answers an agent's `RequestSecrets` call:
// the values go straight to Agentic Core's encrypted store for the chat's
// session, never through a question answer, the chat snapshot, events or a
// log. `core.chat.secret.list` and `core.chat.secret.revoke` serve the
// chat's Secrets chip. Each call rechecks the caller's access to the chat
// (a signed-in member who may send in it) and that the feature is on for
// them; the person who answers is the session's user, never a param.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_SECRET_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { CoreApiError } from '@/lib/agentic-core/core-facade';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

const SUBMIT =
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS['core.chat.secretRequest.submit'];
const REVOKE =
  CORE_CHAT_SECRET_INSTRUCTION_DEFINITIONS['core.chat.secret.revoke'];
const LIST = CORE_CHAT_SECRET_QUERY_DEFINITIONS['core.chat.secret.list'];

/**
 * The rollout gate: the operations reach beyond the chat reads that
 * `canopy-cloud-agents` covers, so a person without
 * `canopy-shared-agent-secret-requests` sees none of them. Each call checks
 * the flag again (`chatFor`), for a session that outlives a change. Fails
 * closed.
 */
async function rolledOut(session: WebCoreSession): Promise<boolean> {
  const { isAgentSecretRequestsEnabledFor } =
    await import('@/lib/feature-flags/agent-secret-requests');
  return isAgentSecretRequestsEnabledFor(session.user).catch(() => false);
}

/** A Core outage as a typed refusal the caller may retry; anything else propagates. */
function coreFailure(error: unknown): never {
  if (
    error instanceof CoreApiError &&
    (error.status >= 500 || error.status === 429)
  )
    throw refuse('unavailable', 'Agentic Core is unavailable.', {
      retry: { kind: 'same_request' },
    });
  throw error;
}

/**
 * The chat when the caller may manage its secrets; otherwise the refusal,
 * coded for `family` (`secretRequest` for submit, `secret` for the chip).
 */
async function chatFor(
  session: WebCoreSession,
  chatId: string,
  family: 'secretRequest' | 'secret',
) {
  const { resolveCloudSecretAccess } =
    await import('@/lib/cloud/cloud-chat-secrets');
  const access = await resolveCloudSecretAccess(session.user, chatId);
  switch (access.kind) {
    case 'allowed':
      return access.chat;
    case 'sign-in-required':
      throw refuse('permission_denied', 'Sign in to provide secrets.', {
        code: `core.chat.${family}.signInRequired`,
      });
    case 'unavailable':
      throw refuse(
        'capability_unavailable',
        'Agent secret requests are not available.',
        { code: `core.chat.${family}.unavailable` },
      );
    case 'not-found':
      throw refuse('not_found', 'The chat was not found.', {
        code: `core.chat.${family}.notFound`,
      });
  }
}

const submit = defineWebCoreOperation(
  'core.chat.secretRequest.submit',
  SUBMIT,
  async ({ session, params }) => {
    const chat = await chatFor(session, params.chatId, 'secretRequest');
    if (params.action === 'decline' && params.values !== undefined)
      throw refuse('invalid_argument', 'A decline carries no values.', {
        code: 'core.chat.secretRequest.invalid',
        details: { field: 'values', reason: 'not_allowed_with_decline' },
      });
    const { submitCloudChatSecrets } =
      await import('@/lib/cloud/cloud-chat-secrets');
    const outcome = await submitCloudChatSecrets(
      chat,
      {
        interactionId: params.interactionId,
        submissionId: params.submissionId,
        action: params.action,
        ...(params.values === undefined ? {} : { values: params.values }),
      },
      // The trusted session's person, never one the params name.
      session.user.externalId,
    ).catch(coreFailure);
    switch (outcome.kind) {
      case 'not-found':
        throw refuse('not_found', 'The secret request was not found.', {
          code: 'core.chat.secretRequest.notFound',
        });
      case 'already-resolved':
        throw refuse(
          'failed_precondition',
          'The secret request is no longer waiting.',
          {
            code: 'core.chat.secretRequest.alreadyResolved',
            retry: {
              kind: 'after_refresh',
              resource: 'core.chat.snapshot.get',
            },
          },
        );
      case 'invalid':
        throw refuse('invalid_argument', 'Agentic Core refused a value.', {
          code: 'core.chat.secretRequest.invalid',
          details: { field: outcome.field, reason: outcome.reason },
        });
      case 'settled':
        return {
          chatId: chat.chatId,
          interactionId: outcome.interactionId,
          status: outcome.status,
          secrets: outcome.secrets.map(({ name, state }) => ({ name, state })),
        };
    }
  },
  rolledOut,
  // Values come from an interactive client, never a bare connection.
  { requiresLease: true },
);

const list = defineWebCoreOperation(
  'core.chat.secret.list',
  LIST,
  async ({ session, params }) => {
    const chat = await chatFor(session, params.chatId, 'secret');
    const { listCloudChatSecrets } =
      await import('@/lib/cloud/cloud-chat-secrets');
    const secrets = await listCloudChatSecrets(chat).catch((error) => {
      // A session Core no longer holds: the route's 404, so the chip clears.
      if (error instanceof CoreApiError && error.status === 404)
        throw refuse('not_found', 'The chat session was not found.', {
          code: 'core.chat.secret.notFound',
        });
      return coreFailure(error);
    });
    return {
      chatId: chat.chatId,
      secrets: secrets.map(({ name, createdAt, lastUsedAt, expiresAt }) => ({
        name,
        createdAt,
        lastUsedAt,
        expiresAt,
      })),
    };
  },
  rolledOut,
);

const revoke = defineWebCoreOperation(
  'core.chat.secret.revoke',
  REVOKE,
  async ({ session, params }) => {
    const chat = await chatFor(session, params.chatId, 'secret');
    const { revokeCloudChatSecret } =
      await import('@/lib/cloud/cloud-chat-secrets');
    const revoked = await revokeCloudChatSecret(chat, params.name).catch(
      coreFailure,
    );
    if (!revoked)
      throw refuse('not_found', 'The chat holds no such secret.', {
        code: 'core.chat.secret.notFound',
      });
    return { chatId: chat.chatId, name: params.name, revoked: true as const };
  },
  rolledOut,
);

export const WEB_CORE_CHAT_SECRET_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'core.chat.secretRequest.submit': submit,
  'core.chat.secret.list': list,
  'core.chat.secret.revoke': revoke,
};
