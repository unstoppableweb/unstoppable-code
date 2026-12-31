'use client';

import { useResourceContext } from '@canopy/ui-app/capability';
import { useCallback, useMemo } from 'react';
import { useRemoteControlUnshareState } from './remote-control-shared-unshare-state';
import type { SharedAgentSummary } from '@canopy/protocol/agents';
import type { SharedCollectionSummary } from '@canopy/protocol/collections';
import type { PipelineApiItem } from '@canopy/protocol/pipelines';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import type { SharedSkillSummary } from '@canopy/protocol/skills';
import type { WorkspaceTemplateShareSummary } from '@canopy/protocol/workspace-templates';
import {
  scopeRemoteControlCatalog,
  scopeRemoteControlCatalogFirstScreen,
  fetchRemoteControlSharedAgents,
  fetchRemoteControlSharedCollections,
  fetchRemoteControlSharedPipelines,
  fetchRemoteControlSharedPlugins,
  fetchRemoteControlSharedProjectTemplates,
  fetchRemoteControlSharedSkills,
  sharedCatalogFirstScreens,
  type RemoteControlSharedAuthor,
} from './remote-control-shared-catalogs';
import {
  useRemoteControlCatalog,
  type RemoteControlCatalog,
  type RemoteControlCatalogFetcher,
} from './use-remote-control-catalog';

const SHARED_FIRST_SCREENS = sharedCatalogFirstScreens();

export type RemoteControlSharedKind =
  | 'skill'
  | 'pipeline'
  | 'collection'
  | 'agent'
  | 'plugin'
  | 'blueprint';

export type RemoteControlSharedPaging = Pick<
  RemoteControlCatalog<unknown>,
  'hasMore' | 'loadingMore' | 'loadMore'
>;

export interface RemoteControlMarketplaceShares {
  skills: SharedSkillSummary[];
  pipelines: PipelineApiItem[];
  collections: SharedCollectionSummary[];
  agents: SharedAgentSummary[];
  plugins: SharedPluginSummary[];
  projectTemplates: WorkspaceTemplateShareSummary[];
  agentsAvailable: boolean;
  failedKinds: readonly RemoteControlSharedKind[];
  paging: Readonly<Record<RemoteControlSharedKind, RemoteControlSharedPaging>>;
  retry: () => void;
}

function skillId(item: SharedSkillSummary): string {
  return item.id;
}
function pipelineId(item: PipelineApiItem): string {
  return item.id;
}
function collectionId(item: SharedCollectionSummary): string {
  return item.id;
}
function agentId(item: SharedAgentSummary): string {
  return item.id;
}
function pluginId(item: SharedPluginSummary): string {
  return item.externalId;
}
function projectTemplateId(item: WorkspaceTemplateShareSummary): string {
  return item.externalId;
}

function byAuthor<T>(
  fetch: (
    cursor: string | null,
    signal: AbortSignal | undefined,
    query: string | undefined,
    createdBy?: RemoteControlSharedAuthor,
  ) => ReturnType<RemoteControlCatalogFetcher<T>>,
  createdBy: RemoteControlSharedAuthor | undefined,
): RemoteControlCatalogFetcher<T> {
  if (!createdBy) return fetch;
  return (cursor, signal, query) => fetch(cursor, signal, query, createdBy);
}

function pagingOf(
  catalog: RemoteControlSharedPaging,
): RemoteControlSharedPaging {
  return {
    hasMore: catalog.hasMore,
    loadingMore: catalog.loadingMore,
    loadMore: catalog.loadMore,
  };
}

export function useRemoteControlMarketplaceShares({
  enabled,
  agentsEnabled,
  query,
  createdBy,
}: {
  enabled: boolean;
  agentsEnabled: boolean;
  query: string;
  createdBy?: RemoteControlSharedAuthor;
}): RemoteControlMarketplaceShares {
  const { context, personalOrganizationId } = useResourceContext();
  const removed = useRemoteControlUnshareState();
  const fetchers = useMemo(
    () => ({
      skills: scopeRemoteControlCatalog(
        byAuthor(fetchRemoteControlSharedSkills, createdBy),
        context,
        personalOrganizationId,
      ),
      pipelines: scopeRemoteControlCatalog(
        byAuthor(fetchRemoteControlSharedPipelines, createdBy),
        context,
        personalOrganizationId,
      ),
      collections: scopeRemoteControlCatalog(
        byAuthor(fetchRemoteControlSharedCollections, createdBy),
        context,
        personalOrganizationId,
      ),
      agents: scopeRemoteControlCatalog(
        byAuthor(fetchRemoteControlSharedAgents, createdBy),
        context,
        personalOrganizationId,
      ),
      plugins: scopeRemoteControlCatalog(
        byAuthor(fetchRemoteControlSharedPlugins, createdBy),
        context,
        personalOrganizationId,
      ),
      templates: scopeRemoteControlCatalog(
        byAuthor(fetchRemoteControlSharedProjectTemplates, createdBy),
        context,
        personalOrganizationId,
      ),
    }),
    [context, createdBy, personalOrganizationId],
  );
  const firstScreens = useMemo(
    () => ({
      skills: scopeRemoteControlCatalogFirstScreen(
        SHARED_FIRST_SCREENS.skills,
        context,
        personalOrganizationId,
      ),
      pipelines: scopeRemoteControlCatalogFirstScreen(
        SHARED_FIRST_SCREENS.pipelines,
        context,
        personalOrganizationId,
      ),
      collections: scopeRemoteControlCatalogFirstScreen(
        SHARED_FIRST_SCREENS.collections,
        context,
        personalOrganizationId,
      ),
      agents: scopeRemoteControlCatalogFirstScreen(
        SHARED_FIRST_SCREENS.agents,
        context,
        personalOrganizationId,
      ),
      plugins: scopeRemoteControlCatalogFirstScreen(
        SHARED_FIRST_SCREENS.plugins,
        context,
        personalOrganizationId,
      ),
      templates: scopeRemoteControlCatalogFirstScreen(
        SHARED_FIRST_SCREENS.templates,
        context,
        personalOrganizationId,
      ),
    }),
    [context, personalOrganizationId],
  );
  const skills = useRemoteControlCatalog({
    enabled,
    query,
    fetchPage: fetchers.skills,
    ...(createdBy ? {} : { firstScreen: firstScreens.skills }),
    idOf: skillId,
  });
  const pipelines = useRemoteControlCatalog({
    enabled,
    query,
    fetchPage: fetchers.pipelines,
    ...(createdBy ? {} : { firstScreen: firstScreens.pipelines }),
    idOf: pipelineId,
  });
  const collections = useRemoteControlCatalog({
    enabled,
    query,
    fetchPage: fetchers.collections,
    ...(createdBy ? {} : { firstScreen: firstScreens.collections }),
    idOf: collectionId,
  });
  const agents = useRemoteControlCatalog({
    enabled: enabled && agentsEnabled,
    query,
    fetchPage: fetchers.agents,
    ...(createdBy ? {} : { firstScreen: firstScreens.agents }),
    idOf: agentId,
  });
  const plugins = useRemoteControlCatalog({
    enabled,
    fetchPage: fetchers.plugins,
    ...(createdBy ? {} : { firstScreen: firstScreens.plugins }),
    idOf: pluginId,
  });
  const projectTemplates = useRemoteControlCatalog({
    enabled,
    fetchPage: fetchers.templates,
    ...(createdBy ? {} : { firstScreen: firstScreens.templates }),
    idOf: projectTemplateId,
  });

  const failedKinds = useMemo((): readonly RemoteControlSharedKind[] => {
    const failed: RemoteControlSharedKind[] = [];
    if (skills.failed) failed.push('skill');
    if (pipelines.failed) failed.push('pipeline');
    if (collections.failed) failed.push('collection');
    if (agents.failed) failed.push('agent');
    if (plugins.failed) failed.push('plugin');
    if (projectTemplates.failed) failed.push('blueprint');
    return failed;
  }, [
    agents.failed,
    collections.failed,
    pipelines.failed,
    plugins.failed,
    projectTemplates.failed,
    skills.failed,
  ]);

  const retrySkills = skills.retry;
  const retryPipelines = pipelines.retry;
  const retryCollections = collections.retry;
  const retryAgents = agents.retry;
  const retryPlugins = plugins.retry;
  const retryProjectTemplates = projectTemplates.retry;
  const retry = useCallback((): void => {
    for (const kind of failedKinds) {
      if (kind === 'skill') retrySkills();
      else if (kind === 'pipeline') retryPipelines();
      else if (kind === 'collection') retryCollections();
      else if (kind === 'agent') retryAgents();
      else if (kind === 'plugin') retryPlugins();
      else retryProjectTemplates();
    }
  }, [
    failedKinds,
    retryAgents,
    retryCollections,
    retryPipelines,
    retryPlugins,
    retryProjectTemplates,
    retrySkills,
  ]);

  const paging = useMemo(
    (): Readonly<
      Record<RemoteControlSharedKind, RemoteControlSharedPaging>
    > => ({
      skill: pagingOf(skills),
      pipeline: pagingOf(pipelines),
      collection: pagingOf(collections),
      agent: pagingOf(agents),
      plugin: pagingOf(plugins),
      blueprint: pagingOf(projectTemplates),
    }),
    [agents, collections, pipelines, plugins, projectTemplates, skills],
  );

  return useMemo(
    () => ({
      skills: skills.items.filter((row) => !removed.has('skill', row.id)),
      pipelines: pipelines.items,
      collections: collections.items.filter(
        (row) => !removed.has('collection', row.id),
      ),
      agents: agents.items.filter((row) => !removed.has('agent', row.id)),
      plugins: plugins.items.filter(
        (row) => !removed.has('plugin', row.externalId),
      ),
      projectTemplates: projectTemplates.items,
      agentsAvailable: enabled && agentsEnabled && !agents.unavailable,
      failedKinds,
      paging,
      retry,
    }),
    [
      removed,
      agents.items,
      agents.unavailable,
      agentsEnabled,
      enabled,
      collections.items,
      failedKinds,
      paging,
      pipelines.items,
      plugins.items,
      projectTemplates.items,
      retry,
      skills.items,
    ],
  );
}
