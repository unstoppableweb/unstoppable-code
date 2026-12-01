// ---------------------------------------------------------------------------
// In-process calls to web core operations (CAN-6086).
//
// A trusted server caller that acts as a principal without a connection,
// such as a pipeline run writing to its owner's cloud projects, calls the
// same domain handlers `serve` dispatches, behind the same grant and
// availability gates. The caller supplies the principal's session; nothing
// here authenticates it.
// ---------------------------------------------------------------------------

import 'server-only';
import type { z, ZodType } from 'zod';
import {
  loadCurrentAccountUser,
  type CurrentAccountUser,
} from '@/lib/account/auth-gate-service';
import { bindVerifiedSessionUser } from '@/lib/session-user-scope';
import type { WebCoreSession } from '@/lib/web-core/connections';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import { WEB_CORE_HANDLERS, webCoreGrants } from '@/lib/web-core/manifest';
import {
  refuse,
  WebCoreError,
  type WebCoreDomainOperation,
} from '@/lib/web-core/operations';

/** An origin no route serves: handlers read only its bound user and URL. */
const AGENT_CONNECTION_URL = 'http://web-core.internal/mcp';

/**
 * The session the hosted MCP server calls operations with for one agent
 * connection (CAN-6340): its active, signed-up owner and brand, or null when
 * the owner is not one. The connection's own authorization stays with the
 * MCP server; it never opens a web core connection. As for a cloud chat's
 * agent actions (`agent-core-session.ts`), the request is one no route
 * serves, bound to the owner for handlers that read the session user.
 */
export async function agentConnectionWebCoreSession(input: {
  readonly agentConnectionId: number;
  readonly userId: number;
  readonly brandId: string;
}): Promise<WebCoreSession | null> {
  const user = await loadCurrentAccountUser(input.userId);
  if (user === null || user.status !== 'ACTIVE') return null;
  const principalId = webCorePrincipalId(user);
  if (principalId === null) return null;
  const request = new Request(AGENT_CONNECTION_URL);
  bindVerifiedSessionUser(request, user);
  return {
    auth: {
      kind: 'agent-connection',
      agentConnectionId: input.agentConnectionId,
    },
    brandId: input.brandId,
    principalId,
    user,
    request,
  };
}

/** An origin no route serves, for a cloud run's in-process calls. */
const CLOUD_RUN_URL = 'http://web-core.internal/cloud-run';

/**
 * The session a cloud run's host steps call operations with (CAN-6857): the
 * run's person, loaded by the run's own records, never by a step's inputs,
 * with the brand the run serves. The run's owner checks stay with the steps;
 * this only names the principal every operation then checks as it checks any
 * caller. As for an agent connection, the request is one no route serves,
 * bound to the person for handlers that read the session user.
 */
export function cloudRunWebCoreSession(input: {
  readonly executionId: string;
  readonly user: CurrentAccountUser;
  readonly brandId: string;
}): WebCoreSession | null {
  const { user } = input;
  if (user.status !== 'ACTIVE') return null;
  const principalId = webCorePrincipalId(user);
  if (principalId === null) return null;
  const request = new Request(CLOUD_RUN_URL);
  bindVerifiedSessionUser(request, user);
  return {
    auth: { kind: 'cloud-run', executionId: input.executionId },
    brandId: input.brandId,
    principalId,
    user,
    request,
  };
}

/** An origin no route serves, for a cloud worktree hook's start. */
const CLOUD_HOOK_URL = 'http://web-core.internal/cloud-hook';

/**
 * The session a cloud worktree's hook starts its workflow with (CAN-6882):
 * the project's person, loaded from the project's own records, never from
 * the event that fired it, with the brand the hooks serve. The run service
 * checks the run owner and the rollout flag for it as for any caller.
 */
export function cloudHookWebCoreSession(input: {
  readonly firingId: string;
  readonly user: CurrentAccountUser;
  readonly brandId: string;
}): WebCoreSession | null {
  const { user } = input;
  if (user.status !== 'ACTIVE') return null;
  const principalId = webCorePrincipalId(user);
  if (principalId === null) return null;
  const request = new Request(CLOUD_HOOK_URL);
  bindVerifiedSessionUser(request, user);
  return {
    auth: { kind: 'cloud-hook', firingId: input.firingId },
    brandId: input.brandId,
    principalId,
    user,
    request,
  };
}

/** An origin no route serves, for a cloud workflow schedule's start. */
const CLOUD_SCHEDULE_URL = 'http://web-core.internal/cloud-schedule';

/**
 * The session a cloud workflow schedule starts its workflow with (CAN-6914):
 * the schedule's person, loaded from the schedule's own record, with the
 * brand the scheduler serves. The run service checks the run owner and the
 * rollout flag for it as for any caller.
 */
export function cloudScheduleWebCoreSession(input: {
  readonly firingId: string;
  readonly user: CurrentAccountUser;
  readonly brandId: string;
}): WebCoreSession | null {
  const { user } = input;
  if (user.status !== 'ACTIVE') return null;
  const principalId = webCorePrincipalId(user);
  if (principalId === null) return null;
  const request = new Request(CLOUD_SCHEDULE_URL);
  bindVerifiedSessionUser(request, user);
  return {
    auth: { kind: 'cloud-schedule', firingId: input.firingId },
    brandId: input.brandId,
    principalId,
    user,
    request,
  };
}

/**
 * The served operation `method`, once the dispatcher's gates pass for
 * `session`: refused unless the principal's grants reach it and it is
 * available to the session. A refusal throws a `WebCoreError`.
 */
export async function servedWebCoreOperation(
  session: WebCoreSession,
  method: string,
): Promise<WebCoreDomainOperation> {
  const operation = Object.hasOwn(WEB_CORE_HANDLERS, method)
    ? WEB_CORE_HANDLERS[method]
    : undefined;
  if (operation === undefined)
    throw refuse('capability_unavailable', `${method} is not served.`);
  const grants = webCoreGrants(session.principalId, session.auth);
  if (!operation.definition.requiredGrants.every((grant) => grants.has(grant)))
    throw refuse('permission_denied', `Not allowed to call ${method}.`);
  if (operation.refusal !== undefined)
    throw new WebCoreError(operation.refusal);
  if (operation.available && !(await operation.available(session)))
    throw refuse('capability_unavailable', `${method} is unavailable.`);
  return operation;
}

/**
 * Runs `method` for `session` behind the dispatcher's gates. The handler
 * validates `params`; its answer is read through `result`, the operation's
 * own result schema. A refusal throws the handler's `WebCoreError`.
 */
export async function callWebCoreOperation<Result extends ZodType>(
  session: WebCoreSession,
  method: string,
  params: unknown,
  result: Result,
): Promise<z.output<Result>> {
  const operation = await servedWebCoreOperation(session, method);
  return result.parse(await operation.handle({ session, params }));
}
