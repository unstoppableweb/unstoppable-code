import {
  workerAgentHelperRouteUnavailableReason,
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
  type AgentHostRequestBroker,
} from './broker';

/*
 * The structured helper ports a core daemon answers through its owner
 * (CAN-9909): the stored-policy check and route resolution run in Electron
 * main, which holds the signed-in account, credentials and billing state.
 * The route that comes back carries only the SDK model, harness, Codex
 * provider block and Ollama or E2E-mock env; releasing it asks the owner to
 * drop the gateway routes it holds. An account-proxy, model-gateway or AI
 * Credits route never runs here (CAN-9909 QR-4): the owner answers
 * `unavailable`, and a route answer still flagged that way is released at
 * once and refused the same way.
 */

/** How long a route release may wait for the owner. */
const RELEASE_DEADLINE_MS = 10_000;
/** A failed release is raised again this many times, after this pause. */
const RELEASE_RETRIES = 1;
const RELEASE_RETRY_DELAY_MS = 1_000;
/**
 * How long a policy check may wait for the owner; combined with any caller
 * signal when supplied (helpers pass no signal and start deadlines after).
 */
const POLICY_DEADLINE_MS = 30_000;

function unexpected(result: WorkerAgentHostResult): Error {
  return new Error(
    `The desktop owner answered with an unexpected ${result.status} result.`,
  );
}

/** Absent keeps the owner the host resolves; `null` overrides it to none. */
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

export function createOwnerHelperPorts(
  broker: AgentHostRequestBroker,
): OwnerHelperPorts {
  // Best effort, retried once after a short pause (no owner, or the pending
  // cap): an owner that never hears the release drops the lease's routes
  // when its subscription ends. Electron main releases every lease it holds
  // then, including on a reconnect; a helper still running on that route
  // fails rather than keeping it (B2: leases do not survive a reconnect).
  const release = (leaseId: string, retries = RELEASE_RETRIES): void => {
    broker
      .raise(
        { kind: 'helper.route.release', leaseId },
        AbortSignal.timeout(RELEASE_DEADLINE_MS),
      )
      .catch(() => {
        if (retries <= 0) return;
        setTimeout(
          () => release(leaseId, retries - 1),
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
          },
          signal,
        );
        if (result.status === 'failure')
          throw new AgentHostRequestRefusedError(result.message);
        if (result.status === 'unavailable')
          throw new AgentHostRouteUnavailableError(result.reason);
        if (result.status !== 'route') throw unexpected(result);
        const { leaseId, ...route } = result.route;
        const refused = workerAgentHelperRouteUnavailableReason(route);
        if (refused !== null) {
          release(leaseId);
          throw new AgentHostRouteUnavailableError(refused);
        }
        let released = false;
        return {
          ...route,
          release: (): void => {
            if (released) return;
            released = true;
            release(leaseId);
          },
        };
      },
    },
    policy: {
      async isBlocked(request, signal): Promise<boolean> {
        const timeout = AbortSignal.timeout(POLICY_DEADLINE_MS);
        const result = await broker.raise(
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
    },
  };
}
