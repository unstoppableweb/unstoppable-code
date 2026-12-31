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
  /** Redeemable more than once until the owning RPC settles. */
  reusable: boolean;
}

export interface HelperProxyTicketOptions {
  /**
   * One request that runs several helper attempts on the same candidate
   * (commit messages: per repository, with a retry) redeems the same
   * ticket for each. Each redemption must still match the exact request,
   * and the route is released only when `send` settles.
   */
  readonly reusable?: boolean;
}

const pending = new Map<string, Ticket>();

/**
 * The owner retains the exact billing decision until the RPC settles. Only
 * the policy-checked host lookup can consume it. A dropped response, timeout
 * or disconnect revokes the underlying route even if release never arrives.
 */
export async function withHelperProxyTicket<T>(
  request: HelperRouteRequest,
  invocation: HelperInvocation,
  send: (ticket: string) => Promise<T>,
  /** Cancelling revokes the ticket and route at once, before the RPC settles. */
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
  const result = WorkerAgentHelperRouteLeaseSchema.safeParse({
    leaseId: proxyTicket,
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
  if (!result.success || !isWorkerHelperProxyLease(result.data))
    throw new Error('The helper route cannot be leased.');
  return {
    route: result.data,
    waitForQuotaRecovery: invocation.waitForQuotaRecovery,
    // A reusable ticket's route outlives each redemption; the owning
    // `withHelperProxyTicket` disposes it when its RPC settles.
    release: entry.reusable ? () => undefined : invocation.dispose,
  };
}
