/**
 * The backend-relative paths of the reads a first screen answers, built the
 * way the browser builds them, so a server read and the browser request it
 * stands in for share one key. Browser-safe.
 */

import { CLOUD_MODELS_PROVIDER_KEY_PARAM } from '@canopy/protocol/models';

export const CLOUD_WORKSPACES_PATH = '/cloud/workspaces';
export const CLOUD_RETAINED_PATH = '/cloud/retained';
export const PERSONAL_CATALOG_PATH = '/account/projects/personal';
export const CURATED_MCP_SERVERS_PATH = '/cloud/mcp-servers/curated';
export const MCP_CONNECTIONS_PATH = '/cloud/mcp-connections';

/** The owner a cloud model catalog is scoped to (CAN-3464). */
export interface CloudModelCatalogScope {
  readonly workspaceId?: string;
  readonly organizationId?: string;
}

/**
 * The catalog read for one owner scope. This bundle shows `byok/` own-key
 * rows (`funding: 'provider-key'`), so it opts in to them; the server adds
 * them only while the provider-keys flag is on and a usable key is saved.
 * The opt-in is part of the path, so a first-screen read and the browser
 * request it stands in for share one key, and never a response without it.
 */
export function modelCatalogPath(scope: CloudModelCatalogScope): string {
  const params = new URLSearchParams();
  if (scope.workspaceId !== undefined)
    params.set('workspaceId', scope.workspaceId);
  else if (scope.organizationId !== undefined)
    params.set('organizationId', scope.organizationId);
  params.set(CLOUD_MODELS_PROVIDER_KEY_PARAM, '1');
  return `/cloud/models?${params.toString()}`;
}

/** One page of a shared-container listing. */
export function sharedContainerListPath(
  listing: 'shared-with-me' | 'shared-by-me',
  organizationId: string,
  cursor: string | null = null,
): string {
  const params = new URLSearchParams({ organizationId });
  if (cursor !== null) params.set('cursor', cursor);
  return `/account/shared-containers/${listing}?${params.toString()}`;
}

/** One cloud project's settings. */
export function cloudWorkspaceSettingsPath(
  workspaceExternalId: string,
): string {
  return `/cloud/workspaces/${encodeURIComponent(workspaceExternalId)}/settings`;
}

/** The capability catalog scoped to one owned cloud project. */
export function cloudCapabilityCatalogPath(
  workspaceExternalId: string | undefined,
): string {
  return workspaceExternalId === undefined
    ? '/cloud/capabilities/catalog'
    : `/cloud/capabilities/catalog?workspaceId=${encodeURIComponent(workspaceExternalId)}`;
}

/** The page size the Marketplace's cloud lists request. */
export const MARKETPLACE_PAGE_SIZE = 25;

/** A Marketplace cloud list's first page, unsearched. */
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
/** The synced desktop inventory read (CAN-6037). */
export const DESKTOP_INVENTORY_PATH = '/account/desktop-inventory';
