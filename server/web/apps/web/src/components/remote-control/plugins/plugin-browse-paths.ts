import type { McpServerType } from '@canopy/protocol/mcp-servers';
import { CURATED_PLUGIN_MARKETPLACE_ID } from '@canopy/protocol/plugins';
import { CLOUD_CURATED_PLUGIN_MARKETPLACE_ID } from '@/lib/capabilities/cloud-capability-ids';

export { accountMcpSettingsPath } from '@canopy/protocol/marketplace';

export function pluginDetailPath(
  marketplaceId: string,
  pluginName: string,
): string {
  return `/portal/plugins/marketplace/${encodeURIComponent(marketplaceId)}/${encodeURIComponent(pluginName)}`;
}

export function cloudPluginDetailPath(
  marketplaceId: string,
  pluginName: string,
): string {
  return pluginDetailPath(
    marketplaceId === CLOUD_CURATED_PLUGIN_MARKETPLACE_ID
      ? CURATED_PLUGIN_MARKETPLACE_ID
      : marketplaceId,
    pluginName,
  );
}

export function skillDetailPath(sourceId: string, skillName: string): string {
  return `/portal/plugins/skills/${encodeURIComponent(`${sourceId}/${skillName}`)}`;
}

export function mcpServerDetailPath(serverId: string): string {
  return `/portal/plugins/mcp/${encodeURIComponent(serverId)}`;
}

export function pipelineDetailPath(pipelineId: string): string {
  return `/portal/plugins/pipelines/${encodeURIComponent(pipelineId)}`;
}

export function collectionDetailPath(collectionId: string): string {
  return `/portal/plugins/collections/${encodeURIComponent(collectionId)}`;
}

export function sharedAutomationDetailPath(automationId: string): string {
  return `/portal/plugins/workflows/${encodeURIComponent(automationId)}`;
}

export function sharedSkillDetailPath(skillId: string): string {
  return `/portal/plugins/skills/shared/${encodeURIComponent(skillId)}`;
}

export function sharedPipelineDetailPath(pipelineId: string): string {
  return `/portal/plugins/pipelines/shared/${encodeURIComponent(pipelineId)}`;
}

export function sharedCollectionDetailPath(collectionId: string): string {
  return `/portal/plugins/collections/shared/${encodeURIComponent(collectionId)}`;
}

export function sharedAgentDetailPath(agentId: string): string {
  return `/portal/plugins/agents/${encodeURIComponent(agentId)}`;
}

export function sharedPluginDetailPath(pluginId: string): string {
  return `/portal/plugins/plugins/shared/${encodeURIComponent(pluginId)}`;
}

export function sharedBlueprintDetailPath(templateId: string): string {
  return `/portal/plugins/project-templates/${encodeURIComponent(templateId)}`;
}

export function curatedAutomationDetailPath(key: string): string {
  return `/portal/plugins/workflows/curated/${encodeURIComponent(key)}`;
}

export function mcpTransportLabel(type: McpServerType): string {
  return type === 'http' ? 'HTTP' : 'Command (stdio)';
}
