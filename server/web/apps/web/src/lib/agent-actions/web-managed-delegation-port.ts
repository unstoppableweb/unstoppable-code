// ---------------------------------------------------------------------------
// The managed delegation tools' port on cloud chats (CAN-6301). Every call
// runs the `core.managedDelegation.*` web core operation in process, as the
// chat owner's agent session (`agent-core-session.ts`), so the tools and the
// UI share one implementation and one set of gates. Spawn binds the chat's
// running turn and the tool call's key to that session; nothing an agent
// sends can name them.
// ---------------------------------------------------------------------------

import 'server-only';
import { createHash } from 'node:crypto';
import type {
  AgentManagedDelegationPort,
  AgentDelegationListPage,
} from '@canopy/agent-actions';
import {
  CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS,
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  DELEGATION_NOT_DESCENDANT_ERROR,
  type AgentDelegationError,
  type AgentDelegationErrorCode,
  type AgentDelegationResult,
} from '@canopy/protocol/delegation';
import type { z, ZodType } from 'zod';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  agentActionUuid,
  coreTurnIdOfCall,
  type WebAgentActionCall,
  type WebAgentActionHost,
} from './host-context';

const QUERIES = CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS;
const INSTRUCTIONS = CORE_MANAGED_DELEGATION_INSTRUCTION_DEFINITIONS;

/** The operations' idempotency key and Core's `callKey` limit. */
const KEY_MAX_CHARS = 512;

/** A tool call's key within the operations' limit, the same on a retry. */
function boundedKey(key: string): string {
  return key.length <= KEY_MAX_CHARS
    ? key
    : `agent-action:sha256:${createHash('sha256').update(key, 'utf8').digest('hex')}`;
}

const DELEGATION_ERROR_CODES: Readonly<Record<AgentDelegationErrorCode, true>> =
  {
    invalid_request: true,
    capability_unavailable: true,
    route_unavailable: true,
    auth_required: true,
    interaction_required: true,
    policy_blocked: true,
    capacity_exceeded: true,
    lifetime_limit_reached: true,
    parent_unavailable: true,
    launch_uncertain: true,
    runtime_error: true,
    apply_failed: true,
    terminated_by_parent: true,
  };

const OPERATION_CODE_PREFIX = 'core.managedDelegation.';

/** The delegation code an operation code carries (`core.managedDelegation.policyBlocked`). */
function delegationCodeOf(
  operationCode: string | undefined,
): AgentDelegationErrorCode | undefined {
  if (operationCode?.startsWith(OPERATION_CODE_PREFIX) !== true)
    return undefined;
  const code = operationCode
    .slice(OPERATION_CODE_PREFIX.length)
    .replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
  return Object.keys(DELEGATION_ERROR_CODES).find(
    (known): known is AgentDelegationErrorCode => known === code,
  );
}

/**
 * An operation's refusal as the delegation error the tools return: its
 * delegation code when it carries one, `not_found` as a delegation outside
 * the caller's tree, and anything else (the flag off, the owner's account
 * gone, Core unreachable) as unavailable or a runtime error.
 */
export function delegationErrorOfOperation(
  error: unknown,
): AgentDelegationError {
  if (!(error instanceof WebCoreError))
    return {
      code: 'runtime_error',
      message: 'The delegation tool failed. Try again.',
      retryable: true,
    };
  const { payload } = error;
  const retryable = payload.retry.kind !== 'never';
  const code = delegationCodeOf(payload.code);
  if (code !== undefined) return { code, message: payload.message, retryable };
  switch (payload.kind) {
    case 'not_found':
      return { ...DELEGATION_NOT_DESCENDANT_ERROR };
    case 'capability_unavailable':
      return {
        code: 'capability_unavailable',
        message: payload.message,
        retryable: false,
      };
    case 'invalid_argument':
      return { code: 'invalid_request', message: payload.message, retryable };
    case 'permission_denied':
    case 'unauthenticated':
      return { code: 'policy_blocked', message: payload.message, retryable };
    default:
      return { code: 'runtime_error', message: payload.message, retryable };
  }
}

async function run<T>(
  operation: () => Promise<T>,
): Promise<AgentDelegationResult<T>> {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    return { ok: false, error: delegationErrorOfOperation(error) };
  }
}

/** The calling chat as the operations name it. */
function chatParams(host: WebAgentActionHost): {
  readonly scope: { readonly workspaceId: string; readonly worktreeId: string };
  readonly chatId: string;
} {
  return {
    scope: {
      workspaceId: host.scope.workspaceId,
      worktreeId: host.scope.worktreeId,
    },
    chatId: host.chat.chatId,
  };
}

/** What the port runs on; tests replace it. */
export interface WebManagedDelegationPortDeps {
  readonly session: (host: WebAgentActionHost) => Promise<WebCoreSession>;
  readonly call: <Result extends ZodType>(
    session: WebCoreSession,
    method: string,
    params: unknown,
    result: Result,
  ) => Promise<z.output<Result>>;
}

// Loaded lazily, as the other web core ports load them: the web core's
// handlers load the whole server graph.
const DEFAULT_DEPS: WebManagedDelegationPortDeps = {
  session: async (host) =>
    (await import('./agent-core-session')).webAgentCoreSession(host),
  call: async (session, method, params, result) =>
    (await import('@/lib/web-core/in-process')).callWebCoreOperation(
      session,
      method,
      params,
      result,
    ),
};

/** The cloud managed delegation port over the web core operations. */
export function createWebManagedDelegationPort(
  deps: WebManagedDelegationPortDeps = DEFAULT_DEPS,
): AgentManagedDelegationPort<WebAgentActionHost> {
  const { session, call: callWebCoreOperation } = deps;
  return {
    spawn: async (call, request, key) => {
      const parentTurnId = coreTurnIdOfCall(call);
      if (parentTurnId === null)
        return {
          ok: false,
          error: {
            code: 'parent_unavailable',
            message:
              'The running turn could not be identified, so no delegate was started. Try the same call again.',
            retryable: true,
          },
        };
      const callKey = boundedKey(key);
      return run(async () => {
        const base = await session(call.host);
        const bound: WebCoreSession = {
          ...base,
          auth: {
            kind: 'agent-chat',
            chatId: call.host.chat.chatId,
            delegationCall: { parentTurnId, callKey },
          },
        };
        return callWebCoreOperation(
          bound,
          'core.managedDelegation.spawn',
          {
            ...chatParams(call.host),
            ...request,
            _meta: { idempotencyKey: callKey },
          },
          INSTRUCTIONS['core.managedDelegation.spawn'].result,
        );
      });
    },
    output: (call, request) =>
      run(async () =>
        callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.output.read',
          { ...chatParams(call.host), ...request },
          QUERIES['core.managedDelegation.output.read'].result,
        ),
      ),
    inspect: (call, delegationId) =>
      run(async () =>
        callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.get',
          { ...chatParams(call.host), delegationId },
          QUERIES['core.managedDelegation.get'].result,
        ),
      ),
    list: (call, filter) =>
      run(async (): Promise<AgentDelegationListPage> => {
        const page = await callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.list',
          { ...chatParams(call.host), ...filter },
          QUERIES['core.managedDelegation.list'].result,
        );
        return {
          delegations: page.items,
          ...(page.nextCursor === null ? {} : { nextCursor: page.nextCursor }),
        };
      }),
    models: (call) =>
      run(async () => {
        const discovery = await callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.models.list',
          chatParams(call.host),
          QUERIES['core.managedDelegation.models.list'].result,
        );
        return {
          models: discovery.models,
          ...(discovery.recommendedModelId === undefined
            ? {}
            : { recommendedModelId: discovery.recommendedModelId }),
          truncated: discovery.truncated,
        };
      }),
    stop: (call, delegationId, key) =>
      run(async () =>
        callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.stop',
          {
            ...chatParams(call.host),
            delegationId,
            _meta: { idempotencyKey: boundedKey(key) },
          },
          INSTRUCTIONS['core.managedDelegation.stop'].result,
        ),
      ),
    message: (call, request, key) =>
      run(async () =>
        callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.message',
          {
            ...chatParams(call.host),
            delegationId: request.delegationId,
            operation: request.operation,
            ...(request.operation === 'interrupt'
              ? {}
              : {
                  message: request.message,
                  ...(request.ifBusy === undefined
                    ? {}
                    : { ifBusy: request.ifBusy }),
                }),
            // The same call always names the same run.
            operationId: agentActionUuid(`delegation-message:${key}`),
            _meta: { idempotencyKey: boundedKey(key) },
          },
          INSTRUCTIONS['core.managedDelegation.message'].result,
        ),
      ),
    requestSteering: (call, request, key) =>
      run(async () =>
        callWebCoreOperation(
          await session(call.host),
          'core.managedDelegation.steering.request',
          {
            message: request.message,
            _meta: { idempotencyKey: boundedKey(key) },
          },
          INSTRUCTIONS['core.managedDelegation.steering.request'].result,
        ),
      ),
  };
}
