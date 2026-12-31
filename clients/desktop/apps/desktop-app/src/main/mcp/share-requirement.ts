import type { PipelinePackageEnvironmentRequirement } from '@canopy/protocol/pipelines';
import type {
  McpServerRef,
  McpServersIndexFile,
} from '@canopy/execution-engine/types/mcp-servers';
import { deviceIndexOnce } from '../lib/daemon-mcp-server-route';

interface PortableMcpMetadata {
  name: string;
  curatedKey?: string;
}

type PortableMcpMetadataLookup = (
  serverId: string,
) => Promise<PortableMcpMetadata | undefined>;

function portableMcpMetadataFrom(
  index: McpServersIndexFile,
  serverId: string,
): PortableMcpMetadata | undefined {
  const entry = index.servers.find((candidate) => candidate.id === serverId);
  return entry
    ? {
        name: entry.name,
        ...(entry.curatedKey ? { curatedKey: entry.curatedKey } : {}),
      }
    : undefined;
}

export function portableMcpMetadataLookupOnce(): PortableMcpMetadataLookup {
  const index = deviceIndexOnce();
  return async (serverId) => {
    const read = await index();
    return read.state === 'unusable'
      ? undefined
      : portableMcpMetadataFrom(read.index, serverId);
  };
}

export async function mcpSelectionToEnvironmentRequirement(
  selection: McpServerRef,
  lookup: PortableMcpMetadataLookup,
): Promise<PipelinePackageEnvironmentRequirement> {
  const metadata = await lookup(selection.serverId);
  const displayName =
    metadata?.curatedKey ?? metadata?.name ?? selection.serverId;
  const setupName = metadata?.name ?? displayName;
  return {
    id: `mcp:${metadata?.curatedKey ?? selection.serverId}`,
    kind: 'mcp',
    displayName,
    required: true,
    affectedSteps: [],
    setupHint: `Connect ${setupName} in Settings.`,
  };
}

export async function mcpSelectionToPortableIdentity(
  selection: McpServerRef,
  lookup: PortableMcpMetadataLookup,
): Promise<{ name: string; catalogId?: string }> {
  const metadata = await lookup(selection.serverId);
  return {
    name: metadata?.name ?? selection.serverId,
    ...(metadata?.curatedKey ? { catalogId: metadata.curatedKey } : {}),
  };
}
