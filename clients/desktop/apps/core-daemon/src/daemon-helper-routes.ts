import { randomUUID } from 'node:crypto';
import { untilCallAborted } from '@canopy/core-runtime';
import type {
  ConnectorReadDispatchGuard,
  HelperRouteLease,
} from '@canopy/core-runtime/node/agent/helpers';
import {
  AgentHostRequestRefusedError,
  type AgentHostSelfCustodyHandlers,
} from '@canopy/core-runtime/node/agent/host-requests';
import { isNativeClaudeModel } from './agent-host-worker';
import {
  claudeLoginProblemOf,
  custodyRefusalOf,
  type DaemonClaudeLoginChecks,
  type DaemonClaudeTurnCustodyDeps,
  type DaemonClaudeTurnGuard,
} from './agent-self-custody-claude';
import type { DaemonClaudeCustodyRefusal } from './agent-self-custody-refusal';
import { TURN_CREDENTIAL_ATTEST_MS } from './chat-turn-credentials';
import { nativeRouteRevision } from './connector-read-helper-policy';

const MAX_LEASES = 256;
const REFUSED = {
  status: 'failure',
  message: 'This helper has no verified native route.',
} as const;
const RELEASED = 'Its lease was released.';
const CHANGED = 'A setting or the account changed before the start.';
const STOPPED = 'The account no longer allows the running helper.';

export interface DaemonHelperRoutes {
  readonly handlers: Required<
    Pick<
      AgentHostSelfCustodyHandlers,
      'helper.route.resolve' | 'helper.route.release'
    >
  >;
  bind(
    leaseId: string,
    signal: AbortSignal,
  ): Required<Pick<HelperRouteLease, 'beforeDispatch' | 'revoked'>>;
  release(id: string): boolean;
  close(): void;
}

interface Lease {
  readonly workspaceId: string;
  unlink: () => void;
}

function refusalOf(
  error: unknown,
  late: boolean,
): { readonly reason: DaemonClaudeCustodyRefusal; readonly message: string } {
  if (late)
    return {
      reason: 'native_auth',
      message: 'The helper could not be checked in time.',
    };
  if (error instanceof AgentHostRequestRefusedError)
    return { reason: 'route_unsupported', message: error.message };
  if (claudeLoginProblemOf(error)) return custodyRefusalOf(error);
  return {
    reason: 'native_auth',
    message: 'The helper could not be checked.',
  };
}

export function createDaemonHelperRoutes(
  deps: Pick<
    DaemonClaudeTurnCustodyDeps,
    | 'dataRoot'
    | 'secureDataRoot'
    | 'cloudAccount'
    | 'deviceGatewayOnlyMode'
    | 'onRefused'
  >,
  login: DaemonClaudeLoginChecks,
  reviewer: DaemonClaudeTurnGuard['reviewer'],
): DaemonHelperRoutes {
  const lifetime = new AbortController();
  const active = new Map<string, Lease>();
  const released = new Set<string>();

  const routeRevision = (): string =>
    `${nativeRouteRevision(deps)}|${String(deps.deviceGatewayOnlyMode.generation())}`;

  function report(error: unknown, signal: AbortSignal, late = false): void {
    if (signal.aborted || lifetime.signal.aborted) return;
    const { reason, message } = refusalOf(error, late);
    try {
      deps.onRefused?.(reason, `No helper route: ${message}`);
    } catch {}
  }

  function release(id: string): boolean {
    const lease = active.get(id);
    if (!lease) return released.has(id);
    active.delete(id);
    lease.unlink();
    released.add(id);
    for (const oldest of released) {
      if (released.size <= MAX_LEASES) break;
      released.delete(oldest);
    }
    return true;
  }

  function watch(id: string, signal: AbortSignal): () => void {
    const abort = (): void => {
      release(id);
    };
    signal.addEventListener('abort', abort, { once: true });
    return () => signal.removeEventListener('abort', abort);
  }

  function bounded(signal: AbortSignal): AbortSignal {
    return AbortSignal.any([
      signal,
      lifetime.signal,
      AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
    ]);
  }

  return {
    handlers: {
      'helper.route.resolve': async (request, signal) => {
        const { workspaceId, workOwner, model, routing } = request;
        if (
          !workspaceId ||
          (workOwner !== undefined && workOwner?.kind !== 'personal') ||
          routing.proxyTicket !== undefined ||
          routing.onDeviceOnly ||
          !isNativeClaudeModel(model)
        )
          return REFUSED;
        const check = bounded(signal);
        try {
          check.throwIfAborted();
          await untilCallAborted(login.requireRoute(workspaceId, check), check);
          await untilCallAborted(login.requireLogin(check), check);
          await untilCallAborted(login.requireRoute(workspaceId, check), check);
        } catch (error) {
          report(error, signal, check.aborted);
          return REFUSED;
        }
        if (check.aborted || active.size >= MAX_LEASES) return REFUSED;
        const leaseId = randomUUID();
        active.set(leaseId, { workspaceId, unlink: watch(leaseId, signal) });
        return {
          status: 'route',
          route: {
            leaseId,
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            sdkModel: model,
            resolvedModel: model,
            aiCreditsRouted: false,
          },
        };
      },
      'helper.route.release': ({ leaseId }) =>
        Promise.resolve(release(leaseId) ? { status: 'released' } : REFUSED),
    },
    release,
    bind(id, signal) {
      const lease = active.get(id);
      if (!lease || signal.aborted) {
        release(id);
        throw new AgentHostRequestRefusedError(REFUSED.message);
      }
      lease.unlink();
      lease.unlink = watch(id, signal);
      const stopped = new AbortController();
      const stop = (): void => {
        report(new AgentHostRequestRefusedError(STOPPED), signal);
        release(id);
        stopped.abort(new AgentHostRequestRefusedError(REFUSED.message));
      };
      const beforeDispatch: ConnectorReadDispatchGuard = async () => {
        const check = bounded(signal);
        try {
          check.throwIfAborted();
          if (active.get(id) !== lease)
            throw new AgentHostRequestRefusedError(RELEASED);
          let revision = routeRevision();
          let changed = false;
          let review: (() => Promise<void>) | undefined;
          const ended = new AbortController();
          const unsubscribe = deps.cloudAccount()?.onAccountChanged(() => {
            changed = true;
            void review?.();
          });
          const unlink = lease.unlink;
          lease.unlink = (): void => {
            unlink();
            unsubscribe?.();
            ended.abort();
          };
          const { workspaceId } = lease;
          const verify = async (): ReturnType<
            DaemonClaudeLoginChecks['requireRoute']
          > => {
            await untilCallAborted(login.requireLoginFile(check), check);
            const account = await untilCallAborted(
              login.requireRoute(workspaceId, check),
              check,
            );
            await untilCallAborted(
              login.requirePersonalWork(workspaceId),
              check,
            );
            return account;
          };
          let started = await verify();
          const latest = routeRevision();
          if (latest !== revision) {
            revision = latest;
            started = await verify();
          }
          return () => {
            const late = check.aborted;
            const held = active.get(id) === lease;
            try {
              if (!late && !changed && held && routeRevision() === revision) {
                review = reviewer(started, { revoke: stop }, ended.signal);
                return;
              }
            } catch {}
            report(
              new AgentHostRequestRefusedError(held ? CHANGED : RELEASED),
              signal,
              late,
            );
            throw new AgentHostRequestRefusedError(REFUSED.message);
          };
        } catch (error) {
          report(error, signal, check.aborted);
          throw new AgentHostRequestRefusedError(REFUSED.message);
        }
      };
      return { beforeDispatch, revoked: stopped.signal };
    },
    close() {
      lifetime.abort();
      for (const lease of active.values()) lease.unlink();
      active.clear();
      released.clear();
    },
  };
}
