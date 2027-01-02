import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  isWorkerHelperProxyLease,
  WorkerAgentHelperRouteLeaseSchema,
  type WorkerAgentHelperRouteLease,
} from '@canopy/protocol/canopy-core';
import type { HelperRouteRequest } from '@canopy/core-runtime/node/agent/helpers';
import type { HelperInvocation } from '../ollama/helper-invocation';

interface Ticket {
  request: HelperRouteRequest;
  invocation: HelperInvocation;
  reusable: boolean;
}

export interface HelperProxyTicketOptions {
  readonly reusable?: boolean;
}

const pending = new Map<string, Ticket>();

export async function withHelperProxyTicket<T>(
  request: HelperRouteRequest,
  invocation: HelperInvocation,
  send: (ticket: string) => Promise<T>,
  signal?: AbortSignal,
  options: HelperProxyTicketOptions = {},
): Promise<T> {
  const ticket = randomUUID();
  const { model, workspaceId, workOwner, routing } = request;
  pending.set(ticket, {
    request: { model, workspaceId, workOwner, routing },
    invocation,
    reusable: options.reusable === true,
  });
  let revoked = false;
  const revoke = (): void => {
    if (revoked) return;
    revoked = true;
    pending.delete(ticket);
    invocation.dispose();
  };
  try {
    signal?.addEventListener('abort', revoke, { once: true });
    signal?.throwIfAborted();
    return await send(ticket);
  } finally {
    signal?.removeEventListener('abort', revoke);
    revoke();
  }
}

export function helperLeaseRoute(
  leaseId: string,
  invocation: HelperInvocation,
): WorkerAgentHelperRouteLease {
  const result = WorkerAgentHelperRouteLeaseSchema.safeParse({
    leaseId,
    harness: invocation.harness,
    providerType: invocation.providerType,
    source: invocation.source,
    aiCreditsRouted: invocation.aiCreditsRouted,
    ...(invocation.modelGatewayRouted && { modelGatewayRouted: true }),
    ...(invocation.accountProxyRouted && { accountProxyRouted: true }),
    ...(invocation.sdkModel && { sdkModel: invocation.sdkModel }),
    ...(invocation.resolvedModel && {
      resolvedModel: invocation.resolvedModel,
    }),
    ...(invocation.envOverride && { envOverride: invocation.envOverride }),
    ...(invocation.codexConfig && { codexConfig: invocation.codexConfig }),
  });
  if (!result.success) throw new Error('The helper route cannot be leased.');
  return result.data;
}

export function takeHelperProxyTicket(request: HelperRouteRequest): {
  route: WorkerAgentHelperRouteLease;
  waitForQuotaRecovery: HelperInvocation['waitForQuotaRecovery'];
  release: () => void;
} {
  const { proxyTicket, ...routing } = request.routing;
  const entry = proxyTicket && pending.get(proxyTicket);
  if (
    !entry ||
    !proxyTicket ||
    request.model !== entry.request.model ||
    request.workspaceId !== entry.request.workspaceId ||
    !isDeepStrictEqual(request.workOwner, entry.request.workOwner) ||
    !isDeepStrictEqual(routing, entry.request.routing)
  ) {
    throw new Error('The helper route ticket is unavailable.');
  }
  if (!entry.reusable) pending.delete(proxyTicket);
  const invocation = entry.invocation;
  const route = helperLeaseRoute(proxyTicket, invocation);
  if (!isWorkerHelperProxyLease(route))
    throw new Error('The helper route cannot be leased.');
  return {
    route,
    waitForQuotaRecovery: invocation.waitForQuotaRecovery,
    release: entry.reusable ? () => undefined : invocation.dispose,
  };
}
