import type { DelegationServiceCapabilityCode } from '@canopy/desktop-shared/node/agent/delegation/agent-capability-error';
import {
  isMcpServerNotOfferedRefusal,
  readMcpServerTransportDigestFromDaemon,
  type McpServerTransportDigestRead,
} from '../../lib/daemon-mcp-server-route';

export type PinnedTransportDigestRead =
  | McpServerTransportDigestRead
  | {
      readonly kind: 'unchecked';
      readonly code: DelegationServiceCapabilityCode;
    };

export async function readPinnedTransportDigest(
  serverId: string,
  configId: string,
  signal: AbortSignal | undefined,
): Promise<PinnedTransportDigestRead> {
  try {
    return await readMcpServerTransportDigestFromDaemon(serverId, configId, {
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return {
      kind: 'unchecked',
      code: isMcpServerNotOfferedRefusal(error)
        ? 'service_outdated'
        : 'service_unavailable',
    };
  }
}
