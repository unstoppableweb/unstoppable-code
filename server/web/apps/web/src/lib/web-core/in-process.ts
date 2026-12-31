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

const AGENT_CONNECTION_URL = 'http://web-core.internal/mcp';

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

const CLOUD_RUN_URL = 'http://web-core.internal/cloud-run';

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

const CLOUD_HOOK_URL = 'http://web-core.internal/cloud-hook';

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

const CLOUD_SCHEDULE_URL = 'http://web-core.internal/cloud-schedule';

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

export async function callWebCoreOperation<Result extends ZodType>(
  session: WebCoreSession,
  method: string,
  params: unknown,
  result: Result,
): Promise<z.output<Result>> {
  const operation = await servedWebCoreOperation(session, method);
  return result.parse(await operation.handle({ session, params }));
}
