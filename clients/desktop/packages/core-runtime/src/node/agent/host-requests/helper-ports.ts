import {
  workerAgentHelperRouteUnavailableReason,
  isWorkerHelperProxyLease,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';

import type {
  HelperPolicyPreflight,
  HelperRouteHost,
  HelperRouteLease,
} from '../helpers/structured-helper-ports';
import {
  AgentHostRequestRefusedError,
  AgentHostRouteUnavailableError,
  AgentHostVoiceRefusedError,
  type AgentHostRequestBroker,
} from './broker';
import type { AgentHostSelfCustodyHandler } from './self-custody-handlers';

const RELEASE_DEADLINE_MS = 10_000;
const RELEASE_RETRIES = 1;
const RELEASE_RETRY_DELAY_MS = 1_000;
const POLICY_DEADLINE_MS = 30_000;

function unexpected(result: WorkerAgentHostResult): Error {
  return new Error(
    `The desktop owner answered with an unexpected ${result.status} result.`,
  );
}

function ownerFields(request: { workOwner?: WorkOwner | null }): {
  workOwner?: WorkOwner | null;
} {
  return request.workOwner !== undefined
    ? { workOwner: request.workOwner }
    : {};
}

export interface OwnerHelperPorts {
  routes: HelperRouteHost;
  policy: HelperPolicyPreflight;
}

export function createHelperPolicyPreflight(
  answer: (
    ...asked: Parameters<AgentHostSelfCustodyHandler<'helper.policy.check'>>
  ) => Promise<WorkerAgentHostResult>,
): HelperPolicyPreflight {
  return {
    async isBlocked(request, signal): Promise<boolean> {
      const timeout = AbortSignal.timeout(POLICY_DEADLINE_MS);
      const result = await answer(
        {
          kind: 'helper.policy.check',
          model: request.model,
          ...(request.workspaceId !== undefined
            ? { workspaceId: request.workspaceId }
            : {}),
          ...ownerFields(request),
        },
        signal ? AbortSignal.any([timeout, signal]) : timeout,
      );
      if (result.status === 'failure')
        throw new AgentHostRequestRefusedError(result.message);
      if (result.status !== 'policy') throw unexpected(result);
      return result.blocked;
    },
  };
}

export function createOwnerHelperPorts(
  broker: AgentHostRequestBroker,
  local?: {
    bind(
      leaseId: string,
      signal: AbortSignal,
    ): Pick<HelperRouteLease, 'beforeDispatch' | 'revoked'>;
    release(leaseId: string): void;
  },
): OwnerHelperPorts {
  const release = (
    leaseId: string,
    here: boolean,
    retries = RELEASE_RETRIES,
  ): void => {
    broker
      .raise(
        { kind: 'helper.route.release', leaseId },
        AbortSignal.timeout(RELEASE_DEADLINE_MS),
        here ? { bySelf: true } : {},
      )
      .catch(() => {
        if (here) {
          local?.release(leaseId);
          return;
        }
        if (retries <= 0) return;
        setTimeout(
          () => release(leaseId, here, retries - 1),
          RELEASE_RETRY_DELAY_MS,
        ).unref?.();
      });
  };
  return {
    routes: {
      async resolve(request, signal): Promise<HelperRouteLease> {
        const result = await broker.raise(
          {
            kind: 'helper.route.resolve',
            model: request.model,
            ...(request.workspaceId !== undefined
              ? { workspaceId: request.workspaceId }
              : {}),
            ...ownerFields(request),
            routing: request.routing,
            ...(request.voice && { voice: request.voice }),
            ...(request.leaseBilledRoute &&
              !request.routing.onDeviceOnly && { leaseBilledRoute: true }),
          },
          signal,
        );
        if (result.status === 'failure')
          throw result.voiceRefused
            ? new AgentHostVoiceRefusedError(result.message)
            : new AgentHostRequestRefusedError(result.message);
        if (result.status === 'unavailable')
          throw new AgentHostRouteUnavailableError(result.reason);
        if (result.status !== 'route') throw unexpected(result);
        const { leaseId, ...route } = result.route;
        const here = local !== undefined && broker.answeredHere(result);
        const refused = workerAgentHelperRouteUnavailableReason(route);
        const ticket = request.routing.proxyTicket;
        const billedLease =
          refused !== null &&
          !ticket &&
          (request.voice !== undefined || request.leaseBilledRoute === true) &&
          !request.routing.onDeviceOnly &&
          isWorkerHelperProxyLease(result.route);
        if (
          ticket
            ? ticket !== leaseId || !isWorkerHelperProxyLease(result.route)
            : refused !== null && !billedLease
        ) {
          release(leaseId, here);
          if (refused) throw new AgentHostRouteUnavailableError(refused);
          throw new AgentHostRequestRefusedError(
            'The helper proxy lease is unavailable.',
          );
        }
        let released = false;
        return {
          ...route,
          ...(local &&
            here && {
              ...local.bind(leaseId, signal),
              serviceLogin: true as const,
            }),
          ...((ticket || billedLease) &&
            route.accountProxyRouted && {
              async waitForQuotaRecovery(
                _failure: unknown,
                abort?: AbortSignal,
              ): Promise<void> {
                if (released)
                  throw new AgentHostRequestRefusedError(
                    'The helper route was released.',
                  );
                const reply = await broker.raise(
                  { kind: 'helper.route.waitForQuota', leaseId },
                  abort ?? signal,
                );
                if (reply.status !== 'quota.ready') throw unexpected(reply);
              },
            }),
          release: (): void => {
            if (released) return;
            released = true;
            release(leaseId, here);
          },
        };
      },
    },
    policy: createHelperPolicyPreflight((request, signal) =>
      broker.raise(request, signal),
    ),
  };
}
