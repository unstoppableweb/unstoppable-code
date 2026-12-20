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

/**
 * One lookup for a batch of selections, over the device index the daemon
 * reads once, on first use (CAN-10595). A refused read refuses every call:
 * falling back to the raw server id would publish a worse requirement than
 * the person has. An unusable index lists no servers, so a selection keeps
 * its raw id, as develop's file read did.
 */
export function portableMcpMetadataLookupOnce(
  signal?: AbortSignal,
): PortableMcpMetadataLookup {
  const index = deviceIndexOnce(signal ? { signal } : undefined);
  return async (serverId) => {
    const read = await index();
    return read.state === 'unusable'
      ? undefined
      : portableMcpMetadataFrom(read.index, serverId);
  };
}

/**
 * Project one machine-local MCP selection into public package metadata. Only
 * the curated key or display name crosses the share boundary; config ids,
 * commands, URLs, and credentials never do.
 */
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
