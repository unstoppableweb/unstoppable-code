import { useBotIdentityDirectory } from '@canopy/ui-shared/components';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SourceLoadError } from '@/lib/summarizeLoadErrors';
import type {
  CanopyCloudAccountPublicState,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { AutomationActionNameResolver } from '@canopy/desktop-shared/lib/automations';
import type { SharedAutomationSummary } from '@canopy/protocol/automations';
import type {
  CustomizeInventoryState,
  UnifiedLocalAutomationInput,
} from '@canopy/ui-app/capability';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type {
  CollectionIndexEntry,
  SharedCollectionSummary,
} from '@canopy/desktop-shared/types/collections';
import type { SharedSkillSummary } from '@canopy/desktop-shared/types/skills';
import type {
  AgentModelDefinition,
  SharedAgentSummary,
} from '@canopy/execution-engine/types/agent-models';
import type { UnifiedLocalAgentInput } from '@canopy/protocol/unified-entry';
import { marketplaceLocalAgentInputs } from '@/lib/marketplaceAgents';
import { useAgentsStore } from '@/stores/agentsStore';
import type { SharedPluginSummary } from '@canopy/protocol/plugins';
import type { WorkspaceTemplateShareSummary } from '@canopy/protocol/workspace-templates';
import { isCanopyCloudConnected } from '@/lib/canopy-cloud';
import { toMarketplaceLocalAutomations } from '@/lib/marketplaceAutomations';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { useAutomationScope } from './useAutomationScope';
import { useCollectionList } from './useCollectionList';
import {
  usePipelineList,
  type PipelineEnabledOptions,
  type PipelineEnabledResult,
} from './usePipelineList';
import { useSharedCollectionList } from './useSharedCollectionList';
import { useSharedSkillList } from './useSharedSkillList';

import {
  useCuratedAutomations,
  type CuratedAutomationsController,
} from './useCuratedAutomations';
import { useCuratedPipelines } from './useCuratedPipelines';
import { useSharedAutomationList } from './useSharedAutomationList';
import { useSharedMarketplaceShares } from './useSharedMarketplaceShares';
import type { CuratedPipelineListQuery } from '@canopy/protocol/pipeline-catalog';
import type { MarketplaceUnshareKind } from '@canopy/ui-shared/lib';
import { AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT } from '@/lib/share-links';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';

export interface CapabilityMarketplaceInventory {
  removeSharedResource: (kind: MarketplaceUnshareKind, id: string) => void;
  ownershipAccountReady: boolean;
  viewerId: string | null;
  skillCloudAccount: CanopyCloudAccountPublicState | null;
  ownedSharesLoading: boolean;
  refreshOwnedShares: () => void;
  installedInventory: CustomizeInventoryState;
  pipelines: PipelineInfo[];
  curated: ReturnType<typeof useCuratedPipelines>;
  curatedReady: boolean;
  loadMoreSharedPipelines: () => Promise<void>;
  sharedPipelineNextCursor: string | null;
  sharedPipelinesLoadingMore: boolean;
  localCollections: CollectionIndexEntry[];
  sharedSkills: SharedSkillSummary[];
  sharedCollections: SharedCollectionSummary[];
  localAutomations: UnifiedLocalAutomationInput[];
  automationActivities: ScheduledActivity[];
  sharedAutomations: SharedAutomationSummary[];
  curatedAutomations: CuratedAutomationsController;
  loadMoreSharedAutomations: () => Promise<void>;
  sharedAutomationNextCursor: string | null;
  sharedAutomationsLoadingMore: boolean;
  localAgents: UnifiedLocalAgentInput[];
  localAgentDefinitions: AgentModelDefinition[];
  localAgentsLoading: boolean;
  localAgentsLoaded: boolean;
  localAgentsError: string | null;
  refreshLocalAgents: () => Promise<void>;
  sharedAgents: SharedAgentSummary[];
  refreshSharedAgents: () => void;
  sharedPlugins: SharedPluginSummary[];
  ownSharedPlugins: SharedPluginSummary[];
  sharedBlueprints: WorkspaceTemplateShareSummary[];
  loading: boolean;
  error: string | null;
  loadErrors: SourceLoadError[];
  refreshLocalCollections: () => Promise<void>;
  refreshPipelines: () => Promise<void>;
  disabledPipelineIds: ReadonlySet<string>;
  setPipelineEnabled: (
    id: string,
    enabled: boolean,
    options?: PipelineEnabledOptions,
  ) => Promise<PipelineEnabledResult>;
  deletePipeline: (
    id: string,
    options?: { callerShowsFailure?: () => boolean },
  ) => Promise<boolean>;
  deleteSharedPipeline: (
    remoteId: string,
    options?: { callerShowsFailure?: () => boolean },
  ) => Promise<boolean>;
  refreshSharedSkills: () => Promise<void>;
  refreshSharedCollections: () => Promise<void>;
}

type AutomationMarketplaceSourceKind = 'shared' | 'curated';

function automationSourceKey(
  sourceKind: AutomationMarketplaceSourceKind,
  remoteId: string,
): string {
  return `${sourceKind}:${remoteId}`;
}

interface InstalledAutomationSource {
  sourceKind: AutomationMarketplaceSourceKind;
  remoteId: string;
}

function installedAutomationSources(
  automations: readonly UnifiedLocalAutomationInput[],
): InstalledAutomationSource[] {
  const sources = new Map<string, InstalledAutomationSource>();
  for (const automation of automations) {
    const installedFrom = automation.installedFrom;
    if (!installedFrom) continue;
    const sourceKind = installedFrom.sourceKind ?? 'shared';
    if (sourceKind === 'public') continue;
    const source = { sourceKind, remoteId: installedFrom.remoteId };
    sources.set(
      automationSourceKey(sourceKind, installedFrom.remoteId),
      source,
    );
  }
  return Array.from(sources.values());
}

function canLoadCapability(
  account: CanopyCloudAccountPublicState | null,
  capability: string,
): boolean {
  return (
    account !== null &&
    isCanopyCloudConnected(account) &&
    account.capabilities.includes(capability)
  );
}

export function useCapabilityMarketplaceInventory(
  query: string,
  options: Omit<CuratedPipelineListQuery, 'q' | 'cursor' | 'limit'> & {
    curatedEnabled?: boolean;
    curatedAutomationsEnabled?: boolean;
    sharedAgentsEnabled?: boolean;
    localAgentsEnabled?: boolean;
    sharedPluginsEnabled?: boolean;
    sharedBlueprintsEnabled?: boolean;
    ownedAutomationSharesEnabled?: boolean;
    ownedAgentSharesEnabled?: boolean;
    completeSharedCatalogs?: boolean;
  } = {},
): CapabilityMarketplaceInventory {
  const {
    pipelines,
    refresh: refreshLocalPipelines,
    loading: pipelinesLoading,
    error: pipelinesError,
    setSharedFilters,
    loadMoreShared,
    refreshSharedList,
    disabledPipelineIds,
    setPipelineEnabled,
    deletePipeline,
    deleteSharedPipeline,
    shared: {
      rows: sharedPipelineRows,
      nextCursor: sharedPipelineNextCursor,
      loadingMore: sharedPipelinesLoadingMore,
      cloudAccount: pipelineCloudAccount,
      cloudLoading: pipelineCloudLoading,
      loading: sharedPipelinesLoading,
      loaded: sharedPipelinesLoaded,
      error: sharedPipelinesError,
    },
  } = usePipelineList();
  const {
    collections: localCollections,
    loading: collectionsLoading,
    error: collectionsError,
    refresh: refreshLocalCollections,
  } = useCollectionList();
  const {
    skills: sharedSkillRows,
    cloudAccount: skillCloudAccount,
    cloudLoading: skillCloudLoading,
    loading: sharedSkillsLoading,
    loadingMore: sharedSkillsLoadingMore,
    nextCursor: sharedSkillNextCursor,
    loadMoreShared: loadMoreSharedSkills,
    loaded: sharedSkillsLoaded,
    error: sharedSkillsError,
    setFilters: setSharedSkillFilters,
    refreshShared: refreshSharedSkills,
  } = useSharedSkillList();
  const {
    collections: sharedCollectionRows,
    cloudAccount: collectionCloudAccount,
    cloudLoading: collectionCloudLoading,
    loading: sharedCollectionsLoading,
    loadingMore: sharedCollectionsLoadingMore,
    nextCursor: sharedCollectionNextCursor,
    loadMoreShared: loadMoreSharedCollections,
    loaded: sharedCollectionsLoaded,
    error: sharedCollectionsError,
    setFilters: setSharedCollectionFilters,
    refreshShared: refreshSharedCollections,
  } = useSharedCollectionList();

  const {
    automations: sharedAutomationRows,
    cloudAccount: automationCloudAccount,
    cloudLoading: automationCloudLoading,
    loading: sharedAutomationsLoading,
    loadingMore: sharedAutomationsLoadingMore,
    loaded: sharedAutomationsLoaded,
    nextCursor: sharedAutomationNextCursor,
    error: sharedAutomationsError,
    setFilters: setSharedAutomationFilters,
    refreshShared: refreshSharedAutomations,
    loadMoreShared: loadMoreSharedAutomations,
  } = useSharedAutomationList();

  const automationActivities = useAutomationsStore((state) => state.activities);
  const automationRecentRuns = useAutomationsStore((state) => state.recentRuns);
  const automationsLoading = useAutomationsStore(
    (state) => !state.hydrated && state.error === null,
  );
  const automationsError = useAutomationsStore((state) => state.error);
  useEffect(() => {
    const store = useAutomationsStore.getState();
    const unsubscribe = store.subscribeBridge();
    if (!store.hydrated && !store.loading) {
      void store.hydrate();
    }
    return unsubscribe;
  }, []);
  const automationScope = useAutomationScope();
  const botDirectory = useBotIdentityDirectory();
  const projects = useProjectsStore((state) => state.projects);
  const chatProjects = useStandaloneChatStore((state) => state.chatProjects);
  const baseLocalAutomations = useMemo(() => {
    const nameResolver: AutomationActionNameResolver = {
      standaloneChatProjectName: (chatProjectId): string | undefined =>
        chatProjects.find((project) => project.id === chatProjectId)?.name,
      workspaceName: (workspaceId): string | undefined => {
        const project = projects.find((entry) => entry.id === workspaceId);
        return project ? getWorkspaceDisplayName(project) : undefined;
      },
      botName: (botId): string | undefined => botDirectory?.get(botId)?.name,
    };
    return toMarketplaceLocalAutomations(
      automationActivities.filter(automationScope.inContext),
      nameResolver,
      { recentRuns: automationRecentRuns },
    );
  }, [
    automationActivities,
    automationRecentRuns,
    automationScope,
    botDirectory,
    chatProjects,
    projects,
  ]);
  const viewerId = isCanopyCloudConnected(automationCloudAccount)
    ? (automationCloudAccount?.account?.id ?? null)
    : null;
  const [removedShares, setRemovedShares] = useState<{
    accountId: string | null;
    keys: ReadonlySet<string>;
  }>({ accountId: null, keys: new Set() });
  const removeSharedResource = useCallback(
    (kind: MarketplaceUnshareKind, id: string): void => {
      setRemovedShares((previous) => ({
        accountId: viewerId,
        keys: new Set([
          ...(previous.accountId === viewerId ? Array.from(previous.keys) : []),
          `${kind}:${id}`,
        ]),
      }));
    },
    [viewerId],
  );
  const shareWasRemoved = useCallback(
    (kind: MarketplaceUnshareKind, id: string): boolean =>
      removedShares.accountId === viewerId &&
      removedShares.keys.has(`${kind}:${id}`),
    [viewerId, removedShares],
  );
  const contextGeneration = useWorkspaceContextStore(
    (state) => state.appliedGeneration,
  );
  const ownedEnabled =
    options.ownedAutomationSharesEnabled === true &&
    viewerId !== null &&
    canLoadCapability(automationCloudAccount, 'automations-crud-v1');
  const ownedScope = JSON.stringify([
    ownedEnabled,
    viewerId,
    query.trim(),
    contextGeneration,
    automationCloudAccount?.updatedAt,
    automationScope.context,
  ]);
  const [ownedRead, setOwnedRead] = useState<{
    scope: string;
    rows: SharedAutomationSummary[];
    loading: boolean;
    error: string | null;
  }>({ scope: '', rows: [], loading: false, error: null });
  const [ownedRefresh, setOwnedRefresh] = useState(0);
  const refreshOwnedShares = useCallback((): void => {
    setOwnedRefresh((value) => value + 1);
  }, []);
  useEffect(() => {
    if (!ownedEnabled) return undefined;
    window.addEventListener(
      AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT,
      refreshOwnedShares,
    );
    return (): void =>
      window.removeEventListener(
        AUTOMATION_PUBLIC_SHARE_CHANGED_EVENT,
        refreshOwnedShares,
      );
  }, [ownedEnabled, refreshOwnedShares]);
  useEffect(() => {
    let cancelled = false;
    if (!ownedEnabled) return undefined;
    setOwnedRead((previous) => ({
      scope: ownedScope,
      rows: previous.scope === ownedScope ? previous.rows : [],
      loading: true,
      error: null,
    }));
    void (async (): Promise<void> => {
      const rows = new Map<string, SharedAutomationSummary>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      try {
        do {
          const response = await window.api.automations.listShared({
            createdBy: 'me',
            query: query.trim() || undefined,
            limit: 25,
            ...(cursor ? { cursor } : {}),
          });
          if (cancelled) return;
          for (const row of response.automations) rows.set(row.id, row);
          cursor = response.nextCursor ?? undefined;
          if (cursor && seenCursors.has(cursor))
            throw new Error('Couldn’t load more shared workflows. Try again.');
          if (cursor) seenCursors.add(cursor);
        } while (cursor);
        setOwnedRead({
          scope: ownedScope,
          rows: Array.from(rows.values()),
          loading: false,
          error: null,
        });
      } catch (error: unknown) {
        if (!cancelled)
          setOwnedRead({
            scope: ownedScope,
            rows: Array.from(rows.values()),
            loading: false,
            error: error instanceof Error ? error.message : String(error),
          });
      }
    })();
    return (): void => {
      cancelled = true;
    };
  }, [ownedEnabled, ownedScope, ownedRefresh, query]);
  const ownedRows = useMemo(
    () =>
      ownedEnabled && ownedRead.scope === ownedScope ? ownedRead.rows : [],
    [ownedEnabled, ownedRead, ownedScope],
  );
  const ownedSharesLoading =
    automationCloudLoading ||
    (ownedEnabled && (ownedRead.scope !== ownedScope || ownedRead.loading));
  const sharedAutomations = useMemo(
    () =>
      Array.from(
        new Map(
          [
            ...sharedAutomationRows.filter(
              (row) => row.shareScope !== 'private',
            ),
            ...ownedRows.filter(
              (row) =>
                row.createdBy?.id === viewerId &&
                (row.shareScope !== 'private' || !!row.publicShare),
            ),
          ].map((row) => [row.id, row]),
        ).values(),
      ).filter(automationScope.shareInContext),
    [sharedAutomationRows, ownedRows, viewerId, automationScope],
  );

  const localAgentsEnabled = options.localAgentsEnabled === true;
  const agentDefinitions = useAgentsStore((state) => state.agents);
  const agentsLoading = useAgentsStore((state) => state.loading);
  const agentsLoaded = useAgentsStore((state) => state.loaded);
  const agentsError = useAgentsStore((state) => state.error);
  const agentInventoryGeneration = useAgentsStore(
    (state) => state.inventoryGeneration,
  );
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const loadAgents = useAgentsStore((state) => state.load);
  const subscribeAgents = useAgentsStore((state) => state.subscribe);
  useEffect(() => {
    if (!localAgentsEnabled) return undefined;
    void loadAgents();
    return subscribeAgents();
  }, [loadAgents, localAgentsEnabled, subscribeAgents]);
  const localAgentContextCurrent =
    !orgProjectsEnabled || agentInventoryGeneration === contextGeneration;
  const localAgentDefinitions = useMemo(
    () =>
      localAgentsEnabled && localAgentContextCurrent ? agentDefinitions : [],
    [agentDefinitions, localAgentsEnabled, localAgentContextCurrent],
  );
  const localAgents = useMemo(
    () => marketplaceLocalAgentInputs(localAgentDefinitions),
    [localAgentDefinitions],
  );

  const sharedMarketplaceShares = useSharedMarketplaceShares({
    account: automationCloudAccount,
    agents: options.sharedAgentsEnabled === true,
    plugins: options.sharedPluginsEnabled === true,
    templates: options.sharedBlueprintsEnabled === true,
    query,
  });
  const ownedAgentShares = useSharedMarketplaceShares({
    account: automationCloudAccount,
    agents:
      options.sharedAgentsEnabled === true &&
      options.ownedAgentSharesEnabled === true &&
      viewerId !== null,
    plugins: false,
    query,
    createdBy: 'me',
  });
  const sharedAgents = useMemo(
    () =>
      Array.from(
        new Map(
          [
            ...sharedMarketplaceShares.sharedAgents,
            ...ownedAgentShares.sharedAgents,
          ].map((agent) => [agent.id, agent]),
        ).values(),
      ).filter(
        (agent) =>
          agent.shareScope !== 'private' &&
          automationScope.shareInContext(agent),
      ),
    [
      automationScope,
      sharedMarketplaceShares.sharedAgents,
      ownedAgentShares.sharedAgents,
    ],
  );
  const sharedPlugins = useMemo(
    () =>
      sharedMarketplaceShares.sharedPlugins.filter(
        (plugin) =>
          (plugin.shareScope === 'team' ||
            plugin.shareScope === 'organization') &&
          automationScope.shareInContext(plugin),
      ),
    [automationScope, sharedMarketplaceShares.sharedPlugins],
  );
  const sharedBlueprints = useMemo(
    () =>
      sharedMarketplaceShares.sharedBlueprints.filter(
        (template) =>
          template.audience !== 'PUBLIC' &&
          automationScope.shareInContext({
            owner: template.owner,
          }),
      ),
    [automationScope, sharedMarketplaceShares.sharedBlueprints],
  );

  const curatedAutomations = useCuratedAutomations({
    q: query,
    enabled:
      options.curatedAutomationsEnabled !== false &&
      canLoadCapability(automationCloudAccount, 'automation-catalog-v1'),
  });

  const [resolvedAutomationSourceHashes, setResolvedAutomationSourceHashes] =
    useState<ReadonlyMap<string, string>>(() => new Map());
  const automationSources = installedAutomationSources(baseLocalAutomations);
  const automationSourcesRef = useRef(automationSources);
  automationSourcesRef.current = automationSources;
  const automationSourcesKey = JSON.stringify(automationSources);
  const canLoadSharedAutomations = canLoadCapability(
    automationCloudAccount,
    'automations-crud-v1',
  );
  const canLoadCuratedAutomations = canLoadCapability(
    automationCloudAccount,
    'automation-catalog-v1',
  );
  const automationCloudAccountId = automationCloudAccount?.account?.id;

  useEffect(() => {
    let cancelled = false;
    const resolved = new Map<string, string>();
    const requests: Promise<void>[] = [];
    setResolvedAutomationSourceHashes(new Map());

    for (const source of automationSourcesRef.current) {
      const key = automationSourceKey(source.sourceKind, source.remoteId);
      if (source.sourceKind === 'shared' && !canLoadSharedAutomations) {
        continue;
      }
      if (source.sourceKind === 'curated' && !canLoadCuratedAutomations) {
        continue;
      }
      requests.push(
        (source.sourceKind === 'curated'
          ? window.api.automations.getCurated(source.remoteId)
          : window.api.automations.getShared(source.remoteId)
        )
          .then((detail) => {
            resolved.set(key, detail.contentHash);
          })
          .catch(() => undefined),
      );
    }

    void Promise.all(requests).then(() => {
      if (!cancelled) setResolvedAutomationSourceHashes(resolved);
    });
    return (): void => {
      cancelled = true;
    };
  }, [
    automationCloudAccountId,
    automationSourcesKey,
    canLoadCuratedAutomations,
    canLoadSharedAutomations,
  ]);

  const contextLocalAutomations = useMemo(
    () =>
      baseLocalAutomations.map((automation) => {
        const installedFrom = automation.installedFrom;
        if (!installedFrom) return automation;
        const sourceKind = installedFrom.sourceKind ?? 'shared';
        if (sourceKind === 'public') return automation;
        const key = automationSourceKey(sourceKind, installedFrom.remoteId);
        const sourceContentHash = resolvedAutomationSourceHashes.get(key);
        return sourceContentHash
          ? { ...automation, sourceContentHash }
          : automation;
      }),
    [baseLocalAutomations, resolvedAutomationSourceHashes],
  );
  const localAutomations = contextLocalAutomations;

  const curatedReady =
    options.curatedEnabled !== false &&
    isCanopyCloudConnected(pipelineCloudAccount);
  const curated = useCuratedPipelines({
    q: query,
    category: options.category,
    triggerType: options.triggerType,
    scope: options.scope,
    enabled: curatedReady,
    onImported: () => {
      void refreshLocalPipelines();
    },
  });

  const refreshPipelines = useCallback(async (): Promise<void> => {
    await Promise.all([
      refreshLocalPipelines(),
      ...(canLoadCapability(pipelineCloudAccount, 'pipelines-crud-v1')
        ? [refreshSharedList()]
        : []),
    ]);
  }, [pipelineCloudAccount, refreshLocalPipelines, refreshSharedList]);

  const normalizedQuery = query.trim() || undefined;
  useEffect(() => {
    setSharedFilters({ q: normalizedQuery, triggerType: options.triggerType });
    setSharedSkillFilters({ q: normalizedQuery });
    setSharedCollectionFilters({ q: normalizedQuery });
    setSharedAutomationFilters({ q: normalizedQuery });
  }, [
    normalizedQuery,
    options.triggerType,
    setSharedAutomationFilters,
    setSharedCollectionFilters,
    setSharedFilters,
    setSharedSkillFilters,
  ]);

  useEffect(() => {
    if (
      !automationCloudLoading &&
      !sharedAutomationsLoaded &&
      !sharedAutomationsLoading &&
      canLoadCapability(automationCloudAccount, 'automations-crud-v1')
    ) {
      void refreshSharedAutomations();
    }
  }, [
    automationCloudAccount,
    automationCloudLoading,
    refreshSharedAutomations,
    sharedAutomationsLoaded,
    sharedAutomationsLoading,
  ]);

  useEffect(() => {
    if (
      !pipelineCloudLoading &&
      !sharedPipelinesLoaded &&
      !sharedPipelinesLoading &&
      canLoadCapability(pipelineCloudAccount, 'pipelines-crud-v1')
    ) {
      void refreshSharedList();
    }
  }, [
    pipelineCloudAccount,
    pipelineCloudLoading,
    refreshSharedList,
    sharedPipelinesLoaded,
    sharedPipelinesLoading,
  ]);

  useEffect(() => {
    if (
      !skillCloudLoading &&
      !sharedSkillsLoaded &&
      !sharedSkillsLoading &&
      canLoadCapability(skillCloudAccount, 'skills-crud-v1')
    ) {
      void refreshSharedSkills();
    }
  }, [
    refreshSharedSkills,
    sharedSkillsLoaded,
    sharedSkillsLoading,
    skillCloudAccount,
    skillCloudLoading,
  ]);

  useEffect(() => {
    if (
      !collectionCloudLoading &&
      !sharedCollectionsLoaded &&
      !sharedCollectionsLoading &&
      canLoadCapability(collectionCloudAccount, 'collections-crud-v1')
    ) {
      void refreshSharedCollections();
    }
  }, [
    collectionCloudAccount,
    collectionCloudLoading,
    refreshSharedCollections,
    sharedCollectionsLoaded,
    sharedCollectionsLoading,
  ]);

  useEffect(() => {
    if (
      options.completeSharedCatalogs &&
      viewerId &&
      sharedSkillsLoaded &&
      !sharedSkillsLoading &&
      !sharedSkillsLoadingMore &&
      !sharedSkillsError &&
      sharedSkillNextCursor
    )
      void loadMoreSharedSkills();
  }, [
    options.completeSharedCatalogs,
    viewerId,
    sharedSkillsLoaded,
    sharedSkillsLoading,
    sharedSkillsLoadingMore,
    sharedSkillsError,
    sharedSkillNextCursor,
    loadMoreSharedSkills,
  ]);
  useEffect(() => {
    if (
      options.completeSharedCatalogs &&
      viewerId &&
      sharedCollectionsLoaded &&
      !sharedCollectionsLoading &&
      !sharedCollectionsLoadingMore &&
      !sharedCollectionsError &&
      sharedCollectionNextCursor
    )
      void loadMoreSharedCollections();
  }, [
    options.completeSharedCatalogs,
    viewerId,
    sharedCollectionsLoaded,
    sharedCollectionsLoading,
    sharedCollectionsLoadingMore,
    sharedCollectionsError,
    sharedCollectionNextCursor,
    loadMoreSharedCollections,
  ]);

  const loadErrors = (
    [
      [
        'Your shared automations',
        ownedEnabled && ownedRead.scope === ownedScope ? ownedRead.error : null,
      ],
      ['Workflows', pipelinesError],
      ['Shared workflows', sharedPipelinesError, sharedPipelineRows.length > 0],
      ['Collections', collectionsError],
      ['Shared skills', sharedSkillsError],
      ['Shared collections', sharedCollectionsError],
      ['Automations', automationsError],
      ['Shared automations', sharedAutomationsError],
      ['Shared model presets', sharedMarketplaceShares.agentsError],
      ['Your shared model presets', ownedAgentShares.agentsError],
      ['Shared plugins', sharedMarketplaceShares.pluginsError],
      ['Shared project templates', sharedMarketplaceShares.templatesError],
    ] as const
  ).flatMap((entry): SourceLoadError[] => {
    const [source, message] = entry;
    if (!message) return [];
    return entry.length === 3 && entry[2]
      ? [{ source, message, stale: true }]
      : [{ source, message }];
  });

  const marketplacePipelines = useMemo(
    () => [
      ...pipelines.filter((pipeline) => pipeline.source !== 'curated'),
      ...sharedPipelineRows,
    ],
    [pipelines, sharedPipelineRows],
  );
  const visibleSharedSkills = useMemo(
    () => sharedSkillRows.filter((row) => !shareWasRemoved('skill', row.id)),
    [sharedSkillRows, shareWasRemoved],
  );
  const visibleSharedCollections = useMemo(
    () =>
      sharedCollectionRows.filter(
        (row) => !shareWasRemoved('collection', row.id),
      ),
    [sharedCollectionRows, shareWasRemoved],
  );
  const visibleSharedAgents = useMemo(
    () => sharedAgents.filter((row) => !shareWasRemoved('agent', row.id)),
    [sharedAgents, shareWasRemoved],
  );
  const visibleSharedPlugins = useMemo(
    () =>
      sharedPlugins.filter((row) => !shareWasRemoved('plugin', row.externalId)),
    [sharedPlugins, shareWasRemoved],
  );
  const ownSharedPlugins = useMemo(
    () =>
      sharedMarketplaceShares.sharedPlugins.filter(
        (plugin) =>
          plugin.canDelete === true &&
          !shareWasRemoved('plugin', plugin.externalId) &&
          ((plugin.shareScope === 'private' && !!plugin.publicShare) ||
            ((plugin.shareScope === 'team' ||
              plugin.shareScope === 'organization') &&
              automationScope.shareInContext(plugin))),
      ),
    [automationScope, sharedMarketplaceShares.sharedPlugins, shareWasRemoved],
  );

  return {
    removeSharedResource,
    ownershipAccountReady: viewerId !== null,
    viewerId,
    skillCloudAccount,
    ownedSharesLoading,
    refreshOwnedShares,
    installedInventory:
      pipelinesError || collectionsError || automationsError
        ? 'error'
        : pipelinesLoading || collectionsLoading || automationsLoading
          ? 'loading'
          : 'ready',
    pipelines: marketplacePipelines,
    curated,
    curatedReady,
    loadMoreSharedPipelines: loadMoreShared,
    sharedPipelineNextCursor,
    sharedPipelinesLoadingMore,
    localCollections,
    sharedSkills: visibleSharedSkills,
    sharedCollections: visibleSharedCollections,
    localAutomations,
    automationActivities,
    sharedAutomations,
    curatedAutomations,
    loadMoreSharedAutomations,
    sharedAutomationNextCursor,
    sharedAutomationsLoadingMore,
    localAgents,
    localAgentDefinitions,
    localAgentsLoading:
      localAgentsEnabled &&
      (!localAgentContextCurrent || agentsLoading || !agentsLoaded),
    localAgentsLoaded:
      localAgentsEnabled && localAgentContextCurrent && agentsLoaded,
    localAgentsError:
      localAgentsEnabled && localAgentContextCurrent ? agentsError : null,
    refreshLocalAgents: loadAgents,
    refreshSharedAgents: sharedMarketplaceShares.refreshAgents,
    sharedAgents: visibleSharedAgents,
    sharedPlugins: visibleSharedPlugins,
    ownSharedPlugins,
    sharedBlueprints,
    loading:
      (options.completeSharedCatalogs === true &&
        (sharedSkillsLoadingMore || sharedCollectionsLoadingMore)) ||
      ownedSharesLoading ||
      sharedMarketplaceShares.loading ||
      ownedAgentShares.loading ||
      curated.loading ||
      curatedAutomations.loading ||
      automationsLoading ||
      sharedAutomationsLoading ||
      pipelinesLoading ||
      collectionsLoading ||
      sharedPipelinesLoading ||
      sharedSkillsLoading ||
      sharedCollectionsLoading,
    error:
      loadErrors
        .map(({ source, message }) => `${source}: ${message}`)
        .join('\n') || null,
    loadErrors,
    refreshLocalCollections,
    refreshPipelines,
    disabledPipelineIds,
    setPipelineEnabled,
    deletePipeline,
    deleteSharedPipeline,
    refreshSharedSkills,
    refreshSharedCollections,
  };
}
