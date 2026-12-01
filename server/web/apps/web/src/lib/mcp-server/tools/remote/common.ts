import type {
  RemoteSummary,
  RemoteGetResult,
} from '@canopy/protocol/portable-tasks';
import { scopeClosure } from '@/lib/oauth-server/scopes';
import type { ToolServiceOutcome } from '../../define-tool';
import type { ResolvedRemote } from '../../remotes/types';
import type { ServerAuthorizedToolContext } from '../../types';

/**
 * The unknown-outcome advice for a computer reached directly. A direct write
 * is recorded before it is sent and never sent again, so retrying the same
 * key only reports the same unknown outcome: the caller should read the
 * task's state and decide from what it finds.
 */
export const DIRECT_OUTCOME_UNKNOWN_MESSAGE =
  "The computer may have done this, but its answer didn't arrive, so the outcome is unknown. This request isn't sent again. Read the task's current state before you act.";

/** Rewrites an unknown write outcome's advice for a direct remote. */
export function directOutcomeAdvice<Output>(
  remote: ResolvedRemote,
  outcome: ToolServiceOutcome<Output>,
): ToolServiceOutcome<Output> {
  if (outcome.ok || outcome.error.code !== 'host_outcome_unknown') {
    return outcome;
  }
  return {
    ok: false,
    error: {
      ...outcome.error,
      message: DIRECT_OUTCOME_UNKNOWN_MESSAGE,
      retry: 'after_refresh',
    },
  };
}

/** Registry facts have no desktop payload-observation or command-reply time. */
export function remoteRegistryReadMetadata(): Pick<
  RemoteGetResult,
  'source' | 'observationKind' | 'observedAt' | 'repliedAt'
> {
  return {
    source: 'cached',
    observationKind: 'relay_registry',
    observedAt: null,
    repliedAt: null,
  };
}

export function remoteSummary(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): RemoteSummary {
  return {
    remoteId: remote.remoteId,
    ...(context.policy.hosts.exposeNames
      ? { name: remote.name, hostname: remote.hostname }
      : {}),
    appVersion: remote.appVersion,
    connection: remote.connection,
    observedAt: null,
    lastSeenAt: remote.lastSeenAt?.toISOString() ?? null,
    capabilities: [...remote.capabilities],
    writable:
      remote.connection === 'active' &&
      context.grantedScopes.includes('tasks:write') &&
      scopeClosure(context.policy.groups, context.server).includes(
        'tasks:write',
      ),
  };
}
