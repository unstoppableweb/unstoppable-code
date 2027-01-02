export type UnifiedEntryKind =
  | 'plugin'
  | 'app'
  | 'skill'
  | 'pipeline'
  | 'collection'
  | 'automation'
  | 'blueprint'
  | 'agent';

export type UnifiedEntryOrigin =
  | 'curated'
  | 'marketplace'
  | 'installed-standalone'
  | 'custom'
  | 'built-in'
  | 'project'
  | 'shared';

export type UnifiedEntryState = 'installed' | 'available' | 'needs-auth';

export interface UnifiedLocalAgentInput {
  id: string;
  name: string;
  description: string;
  baseModelLabel: string;
  pluginCount: number;
  updatedAt: string;
  available: boolean;
  sharedRemoteId?: string;
}

export function localAgentEntryId(agentId: string): string {
  return `agent:local:${agentId}`;
}

export type UnifiedEntryRef =
  | {
      type: 'public-share';
      shareKind:
        | 'skill'
        | 'plugin'
        | 'pipeline'
        | 'agent'
        | 'blueprint'
        | 'automation'
        | 'collection';
      externalId: string;
      sharePath: string;
    }
  | { type: 'curated-plugin'; key: string }
  | { type: 'curated-pipeline'; key: string }
  | { type: 'marketplace-plugin'; marketplaceId: string; pluginName: string }
  | {
      type: 'plugin-skill';
      marketplaceId: string;
      pluginName: string;
      skillName: string;
    }
  | { type: 'curated-mcp'; key: string }
  | {
      type: 'local-mcp';
      serverId: string;
      configId?: string;
      curatedKey?: string;
    }
  | { type: 'mcp-server'; serverId: string; configId: string }
  | { type: 'skill'; sourceId: string; skillName: string }
  | { type: 'shared-skill'; skillId: string }
  | {
      type: 'pipeline';
      pipelineId: string;
      source: 'bundled' | 'user' | 'project' | 'shared';
      filePath?: string;
      remoteId?: string;
    }
  | { type: 'local-collection'; collectionId: string }
  | { type: 'shared-collection'; collectionId: string }
  | { type: 'local-agent'; agentId: string }
  | { type: 'shared-agent'; agentId: string }
  | { type: 'shared-plugin'; pluginId: string }
  | { type: 'shared-blueprint'; blueprintId: string }
  | { type: 'automation'; activityId: string }
  | { type: 'shared-automation'; automationId: string }
  | { type: 'curated-automation'; key: string }
  | {
      type: 'provider-connector';
      displayName: string;
      curatedKey?: string;
    }
  | { type: 'claude-code-mcp'; serverName: string; curatedKey?: string };
