// ---------------------------------------------------------------------------
// Managed delegation operations (CAN-6291, served by CAN-6301; cloud
// delegation contract section 8), registered behind the cloud managed
// delegation rollout flag and served from Core's delegation API through
// `cloud-managed-delegation.ts`. The agent tools on the cloud agent action
// server call these same handlers in process, so agents and the UI share
// one implementation.
//
// Every call needs the parent chat's owner (security addendum, section 7):
// a recipient of a shared chat can't read, start, message or stop its
// delegates. What only a calling agent's own turn can do comes from the
// session's binding, never from params: spawning needs the chat's running
// turn and the tool call's key, and a steering request needs the calling
// delegate's own chat.
// ---------------------------------------------------------------------------

import 'server-only';
import {
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  managedDelegationErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  parseAgentDelegationSpawnRequest,
  type AgentDelegationResult,
  type MessageDelegateRequest,
} from '@canopy/protocol/delegation';
import {
  delegatedChildSession,
  getManagedDelegation,
  listManagedDelegationModels,
  listManagedDelegations,
  messageManagedDelegation,
  readManagedDelegationOutput,
  requestManagedDelegationSteering,
  spawnManagedDelegation,
  stopAllManagedDelegationsUnderFence,
  stopManagedDelegation,
  type ManagedDelegationParent,
} from '@/lib/cloud/cloud-managed-delegation';
import { chatInScope } from '@/lib/web-core/chat';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { withIdempotency } from '@/lib/web-core/idempotency';
import {
  WebCoreError,
  defineWebCoreOperation,
  refuse,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

/** One flag evaluation per request session, shared by every operation. */
const enabled = new WeakMap<WebCoreSession, Promise<boolean>>();

function cloudManagedDelegationEnabled(
  session: WebCoreSession,
): Promise<boolean> {
  let answer = enabled.get(session);
  if (answer === undefined) {
    // Loaded lazily: the flag client is server-only. Fails closed, so a
    // failure never rejects the manifest's availability pass.
    answer = import('@/lib/feature-flags/cloud-managed-delegation')
      .then(({ isCloudManagedDelegationEnabledFor }) =>
        isCloudManagedDelegationEnabledFor(session.user),
      )
      .catch(() => false);
    enabled.set(session, answer);
  }
  return answer;
}

function notAvailable(message: string): WebCoreError {
  return new WebCoreError({
    kind: 'capability_unavailable',
    message,
    retry: { kind: 'never' },
  });
}

/** The value, or the delegation error as the operation's refusal. */
function served<T>(
  result: AgentDelegationResult<T>,
  kind: 'query' | 'instruction',
): T {
  if (result.ok) return result.value;
  throw new WebCoreError(managedDelegationErrorPayload(result.error, kind));
}

/**
 * The parent chat `params` names, when the session's user owns it and it
 * belongs to the task `scope` names; not_found otherwise, so a chat someone
 * else owns, or only shared with the caller, reveals nothing.
 */
async function parentChat(
  session: WebCoreSession,
  params: {
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
    };
    readonly chatId: string;
  },
): Promise<ManagedDelegationParent> {
  const access = await chatInScope(
    session,
    params.scope,
    params.chatId,
    'PROMPT',
  );
  if (!access.actor.isOwner)
    throw refuse('not_found', 'The chat was not found.');
  return { user: session.user, chat: access.chat };
}

/** Whether this session is the chat's own agent, not the UI. */
function isAgent(session: WebCoreSession, chatId: string): boolean {
  return session.auth.kind === 'agent-chat' && session.auth.chatId === chatId;
}

const DEFINITIONS = {
  ...CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  ...CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
};

export const WEB_CORE_MANAGED_DELEGATION_OPERATIONS: Readonly<
  Record<keyof typeof DEFINITIONS, WebCoreDomainOperation>
> = {
  'core.managedDelegation.get': defineWebCoreOperation(
    'core.managedDelegation.get',
    DEFINITIONS['core.managedDelegation.get'],
    async ({ session, params }) => {
      const parent = await parentChat(session, params);
      return served(
        await getManagedDelegation(parent, params.delegationId),
        'query',
      );
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.list': defineWebCoreOperation(
    'core.managedDelegation.list',
    DEFINITIONS['core.managedDelegation.list'],
    async ({ session, params }) => {
      const parent = await parentChat(session, params);
      const page = served(
        await listManagedDelegations(parent, {
          ...(params.underDelegationId === undefined
            ? {}
            : { underDelegationId: params.underDelegationId }),
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        }),
        'query',
      );
      return { items: page.delegations, nextCursor: page.nextCursor ?? null };
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.models.list': defineWebCoreOperation(
    'core.managedDelegation.models.list',
    DEFINITIONS['core.managedDelegation.models.list'],
    async ({ session, params }) => {
      // Delegates take no explicit capabilities in cloud chats yet, so
      // there is nothing to list for `includeCapabilities`.
      const parent = await parentChat(session, params);
      return served(await listManagedDelegationModels(parent), 'query');
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.output.read': defineWebCoreOperation(
    'core.managedDelegation.output.read',
    DEFINITIONS['core.managedDelegation.output.read'],
    async ({ session, params }) => {
      const parent = await parentChat(session, params);
      return served(
        await readManagedDelegationOutput(parent, {
          delegationId: params.delegationId,
          ...(params.resultIndex === undefined
            ? {}
            : { resultIndex: params.resultIndex }),
          ...(params.offset === undefined ? {} : { offset: params.offset }),
          ...(params.limit === undefined ? {} : { limit: params.limit }),
        }),
        'query',
      );
    },
    cloudManagedDelegationEnabled,
  ),
  // Core keeps the workspace lifetime count and has no route that reads it.
  'core.managedDelegation.lifetime.get': defineWebCoreOperation(
    'core.managedDelegation.lifetime.get',
    DEFINITIONS['core.managedDelegation.lifetime.get'],
    () =>
      Promise.reject(
        notAvailable(
          'The delegation lifetime count isn’t available in cloud chats yet.',
        ),
      ),
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.spawn': defineWebCoreOperation(
    'core.managedDelegation.spawn',
    DEFINITIONS['core.managedDelegation.spawn'],
    async ({ session, params }) => {
      const parent = await parentChat(session, params);
      // Only the chat's own agent starts delegates, in its running turn.
      const call =
        session.auth.kind === 'agent-chat' &&
        session.auth.chatId === parent.chat.chatId
          ? session.auth.delegationCall
          : undefined;
      if (call === undefined)
        throw notAvailable('Only a chat’s own agent can start a delegate.');
      // The spawn request's own fields, parsed again by their authority.
      const fields = Object.fromEntries(
        Object.entries(params).filter(
          ([field]) =>
            field !== 'scope' && field !== 'chatId' && field !== '_meta',
        ),
      );
      const request = served(
        parseAgentDelegationSpawnRequest(fields),
        'instruction',
      );
      return withIdempotency(
        session,
        {
          name: 'core.managedDelegation.spawn',
          result: DEFINITIONS['core.managedDelegation.spawn'].result,
        },
        params._meta.idempotencyKey,
        params,
        async () =>
          served(
            await spawnManagedDelegation(parent, {
              request,
              parentTurnId: call.parentTurnId,
              callKey: call.callKey,
            }),
            'instruction',
          ),
      );
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.message': defineWebCoreOperation(
    'core.managedDelegation.message',
    DEFINITIONS['core.managedDelegation.message'],
    async ({ session, params }) => {
      const parent = await parentChat(session, params);
      const { delegationId, operation, message, ifBusy } = params;
      const request: MessageDelegateRequest =
        operation === 'interrupt' || message === undefined
          ? { delegationId, operation: 'interrupt' }
          : {
              delegationId,
              operation,
              message,
              ...(ifBusy === undefined ? {} : { ifBusy }),
            };
      return withIdempotency(
        session,
        {
          name: 'core.managedDelegation.message',
          result: DEFINITIONS['core.managedDelegation.message'].result,
        },
        params._meta.idempotencyKey,
        params,
        async () =>
          served(
            await messageManagedDelegation(
              parent,
              request,
              params.operationId,
              isAgent(session, parent.chat.chatId) ? 'agent' : 'user',
            ),
            'instruction',
          ),
      );
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.stop': defineWebCoreOperation(
    'core.managedDelegation.stop',
    DEFINITIONS['core.managedDelegation.stop'],
    async ({ session, params }) => {
      // Cloud delegations carry no run generation, so a guarded stop cannot
      // be enforced here; refuse it rather than stop an unintended run.
      if (params.expectedRunGeneration !== undefined)
        throw refuse(
          'invalid_argument',
          'A run-generation guarded stop is not supported for cloud delegations.',
        );
      const parent = await parentChat(session, params);
      return withIdempotency(
        session,
        {
          name: 'core.managedDelegation.stop',
          result: DEFINITIONS['core.managedDelegation.stop'].result,
        },
        params._meta.idempotencyKey,
        params,
        async () =>
          served(
            await stopManagedDelegation(
              parent,
              params.delegationId,
              isAgent(session, parent.chat.chatId) ? 'parent' : 'user',
            ),
            'instruction',
          ),
      );
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.stopAll': defineWebCoreOperation(
    'core.managedDelegation.stopAll',
    DEFINITIONS['core.managedDelegation.stopAll'],
    async ({ session, params }) => {
      const parent = await parentChat(session, params);
      return withIdempotency(
        session,
        {
          name: 'core.managedDelegation.stopAll',
          result: DEFINITIONS['core.managedDelegation.stopAll'].result,
        },
        params._meta.idempotencyKey,
        params,
        async () =>
          served(
            await stopAllManagedDelegationsUnderFence(parent),
            'instruction',
          ),
      );
    },
    cloudManagedDelegationEnabled,
  ),
  'core.managedDelegation.steering.request': defineWebCoreOperation(
    'core.managedDelegation.steering.request',
    DEFINITIONS['core.managedDelegation.steering.request'],
    async ({ session, params }) => {
      // The caller is the delegate: its own chat from the binding.
      if (session.auth.kind !== 'agent-chat')
        throw notAvailable('Only a delegate can ask for steering.');
      const childChatId = session.auth.chatId;
      const child = await delegatedChildSession(session.user, childChatId);
      if (child === null)
        throw notAvailable('Only a delegate can ask for steering.');
      return withIdempotency(
        session,
        {
          name: 'core.managedDelegation.steering.request',
          result: DEFINITIONS['core.managedDelegation.steering.request'].result,
        },
        params._meta.idempotencyKey,
        params,
        async () =>
          served(
            await requestManagedDelegationSteering(
              child,
              params.message,
              params._meta.idempotencyKey,
            ),
            'instruction',
          ),
      );
    },
    cloudManagedDelegationEnabled,
  ),
  // Isolated cloud delegates arrive in phase A3.
  'core.managedDelegation.workspace.manage': defineWebCoreOperation(
    'core.managedDelegation.workspace.manage',
    DEFINITIONS['core.managedDelegation.workspace.manage'],
    () =>
      Promise.reject(
        notAvailable('Delegates share this chat’s workspace in cloud chats.'),
      ),
    cloudManagedDelegationEnabled,
  ),
};
