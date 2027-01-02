import { randomUUID } from 'node:crypto';
import type {
  HelperRouteLease,
  HelperRouteRequest,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  isWorkerHelperProxyLease,
  workerAgentHelperRouteUnavailableReason,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import { helperRouteInvocationOptions } from '../helper-runs/structured-helper-ports';
import { resolveHelperInvocation } from '../ollama/helper-invocation';
import { helperLeaseRoute } from './helper-proxy-ticket';
import { isModelBlockedByStoredPolicy } from './model-policy-state';

const BILLED_ROUTE_LIMIT_MS = 90_000;

export async function answerBilledHelperRoute(
  request: HelperRouteRequest,
  signal: AbortSignal,
): Promise<{
  result: WorkerAgentHostResult;
  lease?: [string, HelperRouteLease];
}> {
  const invocation = await resolveHelperInvocation(request.model, undefined, {
    ...helperRouteInvocationOptions(
      request,
      AbortSignal.any([signal, AbortSignal.timeout(BILLED_ROUTE_LIMIT_MS)]),
    ),
    retainRoutesUntilDisposed: true,
    retainGatewayRoutes: true,
  });
  try {
    const route = helperLeaseRoute(randomUUID(), invocation);
    const reason = workerAgentHelperRouteUnavailableReason(route);
    const refused =
      reason !== null &&
      (!isWorkerHelperProxyLease(route) ||
        route.resolvedModel === undefined ||
        (route.resolvedModel !== request.model &&
          (await isModelBlockedByStoredPolicy(
            route.resolvedModel,
            request.workOwner ?? undefined,
          ))));
    signal.throwIfAborted();
    if (refused) {
      invocation.dispose();
      return { result: { status: 'unavailable', reason } };
    }
    const { dispose, ...lease } = invocation;
    return {
      result: { status: 'route', route },
      lease: [route.leaseId, { ...lease, release: dispose }],
    };
  } catch (error) {
    invocation.dispose();
    throw error;
  }
}
