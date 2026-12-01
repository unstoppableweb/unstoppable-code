import { toolError, type ToolError } from './tool-errors';
import type {
  HostKind,
  ServerAuthorizedToolContext,
  ToolDefinition,
} from './types';
import {
  listRoutedRemotes,
  resolveRoutedRemoteByHostCode,
} from './remotes/hosted-routing';
import type { ResolvedRemote } from './remotes/types';

export const MANAGED_HOST_ID = 'linux-managed';

export type ResolvedHost =
  | { kind: 'managed'; host: 'linux-managed' }
  | { kind: 'connected'; host: string; remote: ResolvedRemote };

/** A `host_list` row. */
export type ListedHost = ResolvedHost;

type ListedConnectedHost = Exclude<ListedHost, { kind: 'managed' }>;

export type HostResolution =
  | { ok: true; value: ResolvedHost }
  | { ok: false; error: ToolError };

function safeHostName(host: string): string {
  return Array.from(host.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim())
    .slice(0, 64)
    .join('');
}

function hostNotFound(host: string): HostResolution {
  return {
    ok: false,
    error: toolError('not_found', `No host named ${safeHostName(host)}.`),
  };
}

function compareHostCode(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function lastSeenAt(host: ListedConnectedHost): Date | null {
  return host.remote.lastSeenAt;
}

/** One global order, so a cursor bound to host code never skips or repeats. */
function compareLastSeenAtDescending(
  left: ListedConnectedHost,
  right: ListedConnectedHost,
): number {
  const leftSeen = lastSeenAt(left);
  const rightSeen = lastSeenAt(right);
  if (leftSeen === null) {
    return rightSeen === null ? compareHostCode(left.host, right.host) : 1;
  }
  if (rightSeen === null) return -1;

  const lastSeenDifference = rightSeen.getTime() - leftSeen.getTime();
  return lastSeenDifference === 0
    ? compareHostCode(left.host, right.host)
    : lastSeenDifference;
}

export async function resolveHost(
  context: ServerAuthorizedToolContext,
  host: string,
): Promise<HostResolution> {
  if (host === MANAGED_HOST_ID) {
    return context.policy.hosts.managed
      ? { ok: true, value: { kind: 'managed', host: MANAGED_HOST_ID } }
      : hostNotFound(host);
  }

  const result = await resolveRoutedRemoteByHostCode(context, host);
  if (result.ok) {
    return {
      ok: true,
      value: {
        kind: 'connected',
        host: result.remote.hostCode,
        remote: result.remote,
      },
    };
  }
  // A typed direct refusal (pairing, plan, capacity) names its remedy; an
  // unknown, foreign or deselected host stays one uniform not-found.
  return result.error.code === 'not_found'
    ? hostNotFound(host)
    : { ok: false, error: result.error };
}

export async function listHosts(
  context: ServerAuthorizedToolContext,
): Promise<readonly ListedHost[]> {
  const hosts: ListedHost[] = [];
  // Discovery follows the rollout gate every route of that host kind needs.
  if (
    context.policy.hosts.managed &&
    context.openFeatureGates.has('cloud:agents')
  ) {
    hosts.push({ kind: 'managed', host: MANAGED_HOST_ID });
  }

  const connectedPolicy = context.policy.hosts.connected;
  if (
    !context.openFeatureGates.has('remote:control') ||
    (connectedPolicy.mode === 'selected' &&
      connectedPolicy.remoteIds.length === 0)
  ) {
    return hosts;
  }

  const connected: ListedConnectedHost[] = (
    await listRoutedRemotes(context)
  ).map((remote) => ({ kind: 'connected', host: remote.hostCode, remote }));
  hosts.push(...connected.sort(compareLastSeenAtDescending));
  return hosts;
}

export function hostSupportError(
  tool: Pick<ToolDefinition, 'hostSupport'>,
  kind: HostKind,
): ToolError | null {
  if (tool.hostSupport === null || tool.hostSupport[kind]) return null;

  const message =
    kind === 'managed'
      ? `${tool.hostSupport.action} is unavailable for linux-managed hosts.`
      : `${tool.hostSupport.action} is only available for linux-managed hosts.`;
  return toolError('host_unsupported', message);
}

export function needsUpdateError(action: string): ToolError {
  const [firstCodePoint, ...remainingCodePoints] = Array.from(action);
  const normalizedAction =
    firstCodePoint === undefined
      ? ''
      : `${firstCodePoint.toLowerCase()}${remainingCodePoints.join('')}`;
  return toolError(
    'capability_missing',
    `This host needs an update before ${normalizedAction} works.`,
  );
}
