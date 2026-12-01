import 'server-only';
import {
  EXTERNAL_AGENT_COMPUTERS_MAX,
  type ExternalAgentComputer,
  type ExternalAgentComputerList,
} from '@canopy/protocol/external-agents';
import type { HostedAdmissionUser } from '@/lib/device-relay/hosted-token';
import { loadHostedAdmissionUser } from '@/lib/mcp-server/remotes/direct/admission-user';
import {
  listHostedPairingLinks,
  rememberHostedDeviceName,
} from '@/lib/mcp-server/remotes/direct/hosted-linkage';
import { retryPendingHostedRemovals } from '@/lib/mcp-server/remotes/direct/hosted-removal';
import type { HostedRemoteRuntime } from '@/lib/mcp-server/remotes/direct/runtime';
import { externalAgentComputersEnabledForBrowserUser } from './access';
import {
  authorizeExternalAgentsRequest,
  externalAgentsDecisionCsrfResponse,
  externalAgentsJsonResponse,
} from './http';
import { resolveExternalAgentsIdentity } from './identity';

export type ComputersAuthorization =
  | { ok: true; user: HostedAdmissionUser }
  | { ok: false; response: Response };

/**
 * Hosted agents and computers (CAN-5985): the session, the External agents
 * gate, the computers gate and, for writes, the exact-origin check, then the
 * account facts hosted admission reads.
 */
export async function authorizeComputersRequest(
  request: Request,
  options: { write: boolean },
): Promise<ComputersAuthorization> {
  const auth = await authorizeExternalAgentsRequest(request);
  if (!auth.ok) return auth;
  const notFound = {
    ok: false as const,
    response: externalAgentsJsonResponse({ error: 'not_found' }, 404),
  };
  if (!(await externalAgentComputersEnabledForBrowserUser(auth.user)))
    return notFound;
  if (options.write) {
    const identity = await resolveExternalAgentsIdentity(request);
    if (identity === null) return notFound;
    const csrf = externalAgentsDecisionCsrfResponse(request, identity.origin);
    if (csrf !== null) return { ok: false, response: csrf };
  }
  const user = await loadHostedAdmissionUser(auth.user.id);
  return user ? { ok: true, user } : notFound;
}

/**
 * Computers as hosted agents see them: fresh relay presence merged with
 * persisted links. A link alone never shows a computer online, and when
 * presence cannot be read every row is shown offline. Pending removals are
 * retried in the background.
 *
 * Portal is retired (CAN-5986): every row is a relay peer or a hosted link.
 */
export async function listHostedComputers(
  user: HostedAdmissionUser,
  runtime: Pick<HostedRemoteRuntime, 'observeComputers' | 'revoker' | 'pool'>,
): Promise<ExternalAgentComputerList> {
  const [links, peers] = await Promise.all([
    listHostedPairingLinks(user.id),
    runtime.observeComputers(user).catch(() => []),
  ]);
  const linksByDevice = new Map(
    links.map((link) => [link.relayDeviceId, link]),
  );
  const computers: ExternalAgentComputer[] = [];
  const seen = new Set<string>();
  for (const peer of peers) {
    seen.add(peer.deviceId);
    const link = linksByDevice.get(peer.deviceId);
    if (link && link.deviceName !== peer.name)
      void rememberHostedDeviceName(user.id, peer.deviceId, peer.name).catch(
        () => undefined,
      );
    computers.push({
      deviceId: peer.deviceId,
      remoteId: link?.remoteId ?? null,
      name: peer.name,
      online: true,
      agents: link
        ? link.removalPending
          ? 'removal_pending'
          : 'connected'
        : 'not_connected',
    });
  }
  for (const link of links) {
    if (seen.has(link.relayDeviceId)) continue;
    computers.push({
      deviceId: link.relayDeviceId,
      remoteId: link.remoteId,
      name: link.deviceName ?? 'Computer',
      online: false,
      agents: link.removalPending ? 'removal_pending' : 'connected',
    });
  }
  if (links.some((link) => link.removalPending && seen.has(link.relayDeviceId)))
    void retryPendingHostedRemovals(user, {
      revoker: runtime.revoker,
      closePooled: runtime.pool.closeTarget,
    }).catch(() => undefined);
  computers.sort((left, right) => left.name.localeCompare(right.name));
  return { computers: computers.slice(0, EXTERNAL_AGENT_COMPUTERS_MAX) };
}
