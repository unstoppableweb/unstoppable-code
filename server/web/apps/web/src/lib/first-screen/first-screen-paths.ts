import { CLOUD_MODELS_PROVIDER_KEY_PARAM } from '@canopy/protocol/models';

export const CLOUD_WORKSPACES_PATH = '/cloud/workspaces';
export const CLOUD_RETAINED_PATH = '/cloud/retained';
export const PERSONAL_CATALOG_PATH = '/account/projects/personal';
export const CURATED_MCP_SERVERS_PATH = '/cloud/mcp-servers/curated';
export const MCP_CONNECTIONS_PATH = '/cloud/mcp-connections';

export interface CloudModelCatalogScope {
  readonly workspaceId?: string;
  readonly organizationId?: string;
}

export function modelCatalogPath(scope: CloudModelCatalogScope): string {
  const params = new URLSearchParams();
  if (scope.workspaceId !== undefined)
    params.set('workspaceId', scope.workspaceId);
  else if (scope.organizationId !== undefined)
    params.set('organizationId', scope.organizationId);
  params.set(CLOUD_MODELS_PROVIDER_KEY_PARAM, '1');
  return `/cloud/models?${params.toString()}`;
}

export function sharedContainerListPath(
  listing: 'shared-with-me' | 'shared-by-me',
  organizationId: string,
  cursor: string | null = null,
): string {
  const params = new URLSearchParams({ organizationId });
  if (cursor !== null) params.set('cursor', cursor);
  return `/account/shared-containers/${listing}?${params.toString()}`;
}

export function sharedChatListPath(
  listing: 'shared-with-me' | 'shared-by-me',
  organizationId: string,
): string {
  const params = new URLSearchParams({ organizationId });
  return `/core/sharing/chats/${listing}?${params.toString()}`;
}

export function cloudWorkspaceSettingsPath(
  workspaceExternalId: string,
): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/settings`;
}

export function cloudCapabilityCatalogPath(
  workspaceExternalId: string | undefined,
): string {
  return workspaceExternalId === undefined
    ? '/cloud/capabilities/catalog'
    : `/cloud/capabilities/catalog?workspaceId=${encodeURIComponent(workspaceExternalId)}`;
}

export const MARKETPLACE_PAGE_SIZE = 25;

export function marketplaceFirstPagePath(path: string): string {
  return `${path}?${new URLSearchParams({ limit: String(MARKETPLACE_PAGE_SIZE) }).toString()}`;
}

export const SHARED_SKILLS_PATH = '/account/skills/shared';
export const SHARED_PIPELINES_PATH = '/account/pipelines/shared';
export const SHARED_COLLECTIONS_PATH = '/account/collections/shared';
export const SHARED_AGENTS_PATH = '/account/agents/shared';
export const SHARED_PLUGINS_PATH = '/account/plugins/shared';
export const SHARED_PROJECT_TEMPLATES_PATH =
  '/account/project-templates/shared';
export const SHARED_AUTOMATIONS_PATH = '/account/automations/shared';
export const CURATED_AUTOMATIONS_PATH =
  '/account/automation-catalog/automations';
export const CURATED_PIPELINES_PATH = '/account/pipeline-catalog/pipelines';
export const DESKTOP_INVENTORY_PATH = '/account/desktop-inventory';
