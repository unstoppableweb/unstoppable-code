import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  startTransition,
  type JSX,
  type ReactNode,
} from 'react';
import { useAutomationScope } from '@/hooks/useAutomationScope';
import type {
  ChatSearchCatalogEntry,
  ChatSearchResult,
} from '@canopy/desktop-shared/types';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import {
  SearchPalette,
  parseSearchPaletteQuery,
  type SearchPaletteActivation,
  type SearchPaletteScopeId,
} from '@canopy/ui-app/search-palette';
import { ProjectIcon } from '@/components/shared/ProjectIcon';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useShallow } from 'zustand/shallow';
import { useWorkspaceContextStore } from '@/stores/workspaceContextStore';
import { useChatStore } from '@/stores/chatStore';
import { activeChatSelection } from '@/stores/chat/active-chat-selection';
import { useProjectsStore } from '@/stores/projectsStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useAppAdvisorWatchersStore } from '@/stores/appAdvisorWatchersStore';
import { useAgentsStore } from '@/stores/agentsStore';
import { useActivityStore } from '@/stores/activityStore';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useBranchDisplayStore } from '@/stores/branchDisplayStore';
import { getWorktreeBranchDisplayName } from '@/lib/worktreeDisplayName';
import {
  makeWorktreePanelKey,
  usePanelLayoutViewModel,
} from '@/stores/panelLayoutStore';
import { usePipelineList } from '@/hooks/usePipelineList';
import { useMarketplaceList } from '@/hooks/useMarketplaceList';
import { useJiraEnabled } from '@/hooks/useIssueTrackerOffers';
import { useSkillList } from '@/hooks/useSkillList';
import { getVisibleNavItems } from '@/components/settings/SettingsNav';
import { useHostedSettingsAvailable } from '@/components/settings/hosted/hosted-settings-availability';
import { useIsPageAvailable } from '@/lib/navigation/page-availability';
import { useOrchestratorName } from '@canopy/ui-app/orchestrator/OrchestratorName';
import { visibleAccountNavItems } from '@canopy/ui-app/settings/navigation';
import {
  buildBaseCommands,
  buildContextSwitchCommands,
  buildOrganizationPageCommands,
  buildPanelCommands,
  buildProjectCommands,
  comparePaletteCommands,
} from './paletteCommands';
import {
  buildAccountOrganizationPageItems,
  buildAgentItems,
  buildArchivedContainerItems,
  buildAutomationItems,
  buildChatContentItems,
  buildChatItems,
  buildCommandItems,
  buildPipelineItems,
  buildPlanItems,
  buildPluginItems,
  buildSettingItems,
  buildSkillItems,
  buildWatcherItems,
  buildWorktreeItems,
  buildWorktreeLabelIndex,
  type AccountOrganizationPageEntry,
  type BotHistory,
  type SettingsSectionEntry,
  type WorktreeLabelResolver,
} from './paletteProviders';
import type { PaletteItem } from './paletteItems';
import { usePaletteAccountFacts } from './usePaletteAccountFacts';
import { shownTaskProjectId } from '@/lib/panels/paired-computer-support';
import { useContextScopedWorkspaces } from '@/hooks/useContextScopedWorkspaces';
import {
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import { useAppAdvisorSidebarEntries } from '@/components/app-advisor/AppAdvisorSidebarEntries';
import { trackBotScopes } from '@/lib/bots/bot-chats-tracked';
import { BOT_HISTORY_SEARCH_PLACEHOLDER } from '@/lib/bots/bot-history';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { useLabsExperimentEnabled } from '@/stores/labsExperimentsStore';
import { PROMPT_STASH_EXPERIMENT_ID } from '@canopy/desktop-shared/lib/labs-experiments';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import { usePromptStashShortcut } from '@/lib/promptStashShortcut';

interface CommandPaletteProps {
  initialQuery: string;
  historyProjectId?: string | null;
  onClose: () => void;
}

const TIER2_DEBOUNCE_MS = 200;
const TIER2_MIN_QUERY_LENGTH = 2;

export function CommandPalette(props: CommandPaletteProps): JSX.Element {
  const projectId = props.historyProjectId;
  const botId = projectId ? botIdForProjectId(projectId) : null;
  return botId && projectId ? (
    <BotHistoryPalette {...props} botId={botId} projectId={projectId} />
  ) : (
    <Palette {...props} />
  );
}

function BotHistoryPalette({
  botId,
  projectId,
  ...props
}: CommandPaletteProps & {
  readonly botId: BotId;
  readonly projectId: string;
}): JSX.Element {
  const entries = useAppAdvisorSidebarEntries(false, botId, true, false);
  useEffect(() => {
    return trackBotScopes([
      `${projectId}/${BOT_PRIMARY_SCOPE_ID}`,
      ...entries
        .filter((entry) => entry.chatCount > 1)
        .map((entry) => `${projectId}/${entry.id}`),
    ]);
  }, [projectId, entries]);
  const history = useMemo(() => ({ projectId, entries }), [projectId, entries]);
  return <Palette {...props} botHistory={history} />;
}

function Palette({
  initialQuery,
  historyProjectId = null,
  botHistory,
  onClose,
}: CommandPaletteProps & { readonly botHistory?: BotHistory }): JSX.Element {
  const [query, setQuery] = useState(initialQuery);
  const [scope, setScope] = useState<SearchPaletteScopeId>('all');
  const [catalogEntries, setCatalogEntries] = useState<
    ChatSearchCatalogEntry[]
  >([]);
  const [contentResults, setContentResults] = useState<ChatSearchResult[]>([]);
  const [catalogRefreshNonce, setCatalogRefreshNonce] = useState(0);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const queryTokenRef = useRef(0);
  const queryRef = useRef(query);
  const queryRevisionRef = useRef(0);
  if (queryRef.current !== query) {
    queryRef.current = query;
    queryRevisionRef.current += 1;
  }

  const {
    workspaces: projects,
    linkedPersonalWorkspaceIds,
    isInContext: isInWorkspaceContext,
  } = useContextScopedWorkspaces();
  const isInContext = useCallback(
    (workspaceId: string): boolean =>
      historyProjectId === null
        ? isInWorkspaceContext(workspaceId)
        : workspaceId === historyProjectId,
    [historyProjectId, isInWorkspaceContext],
  );
  const linkedPersonalWorkspaceKey = linkedPersonalWorkspaceIds.join('\n');
  const repoBranches = useProjectsStore((state) => state.repoBranches);
  const allWorktreeChats = useChatStore((state) => state.worktreeChats);
  const worktreeChats = useMemo(
    () =>
      Object.fromEntries(
        Object.entries(allWorktreeChats).filter(([key]) =>
          isInContext(key.slice(0, key.indexOf('/'))),
        ),
      ),
    [allWorktreeChats, isInContext],
  );
  const scopedCatalogEntries = useMemo(
    () => catalogEntries.filter((entry) => isInContext(entry.projectId)),
    [catalogEntries, isInContext],
  );
  const scopedContentResults = useMemo(
    () => contentResults.filter((entry) => isInContext(entry.projectId)),
    [contentResults, isInContext],
  );
  const selectedWorktree = useChatStore((state) => state.selectedWorktree);
  const shownWorktree = useChatStore(activeChatSelection);
  const shownProjectId = useChatStore(shownTaskProjectId);
  const allActivities = useAutomationsStore((state) => state.activities);
  const allWatchers = useAppAdvisorWatchersStore((state) => state.watchers);
  const automationScope = useAutomationScope();
  const activities = useMemo(
    () => allActivities.filter(automationScope.inContext),
    [allActivities, automationScope],
  );
  const watchers = useMemo(
    () => allWatchers.filter(automationScope.watcherInContext),
    [allWatchers, automationScope],
  );
  const agents = useAgentsStore((state) => state.agents);
  const worktreeSummaries = useActivityStore(
    (state) => state.worktreeSummaries,
  );
  const getBranchDisplayName = useBranchDisplayStore(
    (state) => state.getDisplayName,
  );
  const branchMappingsVersion = useBranchDisplayStore(
    (state) => state.mappingsVersion,
  );
  const agentsAvailable = useIsPageAvailable('plugins');
  const auditPageAvailable = useIsPageAvailable('audit');
  const statisticsPageAvailable = useIsPageAvailable('statistics');
  const promptStashOn = useLabsExperimentEnabled(PROMPT_STASH_EXPERIMENT_ID);
  const promptStashChord = usePromptStashShortcut();
  const orgProjectsEnabled = useCanopyOrgProjectsEnabled();
  const workspaceContext = useWorkspaceContextStore(
    useShallow((store) => ({
      context: store.state.context,
      organizations: store.state.organizations,
      setContext: store.setContext,
      hydrated: store.hydrated,
    })),
  );
  const workspaceContextKey =
    workspaceContext.context.kind === 'personal'
      ? 'personal'
      : `org:${workspaceContext.context.organizationId}`;
  const { pipelines } = usePipelineList();
  const { cache: marketplaceCache } = useMarketplaceList();
  const { skills } = useSkillList();

  const panelWorktreeKey =
    shownWorktree && !isCoworkChatTarget(shownWorktree.projectId)
      ? makeWorktreePanelKey(shownWorktree.projectId, shownWorktree.worktreeId)
      : null;
  const panelViewModel = usePanelLayoutViewModel(panelWorktreeKey);

  useEffect(() => {
    void useAutomationsStore.getState().hydrate();
    void useAppAdvisorWatchersStore.getState().hydrate();
    if (agentsAvailable) {
      void useAgentsStore.getState().load();
    }
  }, [agentsAvailable]);

  useEffect(() => {
    let cancelled = false;
    const request =
      linkedPersonalWorkspaceIds.length > 0
        ? window.api.chatSearch.catalog({
            linkedPersonalWorkspaceIds: [...linkedPersonalWorkspaceIds],
          })
        : window.api.chatSearch.catalog();
    void request
      .then((response) => {
        if (!cancelled) {
          setCatalogEntries(response.entries);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCatalogEntries([]);
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    catalogRefreshNonce,
    workspaceContextKey,
    linkedPersonalWorkspaceKey,
    linkedPersonalWorkspaceIds,
  ]);

  useEffect(() => {
    if (typeof window.api.chatSearch.onUpdated !== 'function') {
      return undefined;
    }
    let handle: number | undefined;
    const unsubscribe = window.api.chatSearch.onUpdated(() => {
      const stableQuery = queryRef.current;
      const stableQueryRevision = queryRevisionRef.current;
      if (handle !== undefined) {
        window.clearTimeout(handle);
      }
      handle = window.setTimeout(() => {
        setCatalogRefreshNonce((nonce) => nonce + 1);
        if (
          queryRef.current === stableQuery &&
          queryRevisionRef.current === stableQueryRevision
        ) {
          setRefreshNonce((nonce) => nonce + 1);
        }
      }, TIER2_DEBOUNCE_MS);
    });
    return (): void => {
      if (handle !== undefined) {
        window.clearTimeout(handle);
      }
      unsubscribe();
    };
  }, []);

  const hostedLayout = useHostedSettingsAvailable();
  const accountFacts = usePaletteAccountFacts(hostedLayout);
  const billingEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key),
  );
  const digestsEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key),
  );

  const orchestratorName = useOrchestratorName();
  const commands = useMemo(() => {
    const baseCommands = buildBaseCommands(
      selectedWorktree,
      shownProjectId,
      orchestratorName,
    );
    const projectCommands = buildProjectCommands(projects);
    const panelCommands = buildPanelCommands(shownWorktree, panelViewModel);
    const contextCommands = buildContextSwitchCommands(
      orgProjectsEnabled,
      workspaceContext,
      workspaceContext.setContext,
    );
    const organizationPageCommands = buildOrganizationPageCommands(
      hostedLayout && workspaceContext.hydrated,
      workspaceContext,
      accountFacts.personalOrganizationId,
      digestsEnabled,
    );
    return [
      ...baseCommands,
      ...projectCommands,
      ...panelCommands,
      ...contextCommands,
      ...organizationPageCommands,
    ].sort(comparePaletteCommands);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    auditPageAvailable,
    statisticsPageAvailable,
    promptStashOn,
    promptStashChord,
    projects,
    selectedWorktree,
    shownWorktree,
    shownProjectId,
    panelViewModel,
    orgProjectsEnabled,
    workspaceContext,
    hostedLayout,
    accountFacts.personalOrganizationId,
    digestsEnabled,
    orchestratorName,
  ]);

  const jiraEnabled = useJiraEnabled();
  const botsOn = useLabsExperimentEnabled(BOTS_EXPERIMENT_ID);
  const settingSections = useMemo(() => {
    const sections: SettingsSectionEntry[] = getVisibleNavItems(
      window.platform,
      true,
      false,
      { hostedLayout, jiraEnabled, botsOn },
    ).map((item) => ({
      key: item.key,
      label: item.label,
    }));
    if (hostedLayout) {
      sections.push({ key: 'notifications', label: 'Notifications' });
    }
    return sections;
  }, [hostedLayout, jiraEnabled, botsOn]);

  const accountPageEntries = useMemo((): AccountOrganizationPageEntry[] => {
    if (!hostedLayout) return [];
    const sectionLabels = new Set(
      settingSections.map((section) => section.label.toLowerCase()),
    );
    const accountPages: AccountOrganizationPageEntry[] = visibleAccountNavItems(
      {
        billingEnabled,
        digestsEnabled,
        integrationsEnabled: true,
        gitEnabled: true,
      },
    ).flatMap((item) =>
      item.key === 'externalAgents'
        ? []
        : [{ route: { scope: 'account', page: item.key }, label: item.label }],
    );
    const organizationsPage: AccountOrganizationPageEntry = {
      route: { scope: 'organizations' },
      label: 'Organizations',
    };
    return [...accountPages, organizationsPage].filter(
      (entry) => !sectionLabels.has(entry.label.toLowerCase()),
    );
  }, [hostedLayout, settingSections, billingEnabled, digestsEnabled]);

  const resolveWorktreeLabel = useCallback<WorktreeLabelResolver>(
    (worktree, project): string => {
      if (worktree.label?.trim()) {
        return worktree.label.trim();
      }
      const worktreeRepoBranches =
        repoBranches[`${project.id}/${worktree.uuid}`];
      const uniqueBranches =
        worktreeRepoBranches && worktreeRepoBranches.length > 0
          ? new Set(worktreeRepoBranches.map((repoBranch) => repoBranch.branch))
          : null;
      const hasMultipleBranches =
        uniqueBranches !== null && uniqueBranches.size > 1;
      const rawBranch =
        project.type === 'multi-repo' &&
        uniqueBranches !== null &&
        worktreeRepoBranches
          ? hasMultipleBranches
            ? 'Multiple branches'
            : worktreeRepoBranches[0].branch
          : worktree.branchName;
      return getWorktreeBranchDisplayName({
        rawBranch,
        worktreeName: worktreeNameOf(worktree),
        hasMultipleBranches,
        getBranchDisplayName,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getBranchDisplayName, branchMappingsVersion, repoBranches],
  );

  const labelIndex = useMemo(
    () =>
      buildWorktreeLabelIndex(
        projects,
        scopedCatalogEntries,
        resolveWorktreeLabel,
      ),
    [projects, scopedCatalogEntries, resolveWorktreeLabel],
  );

  const plugins = useMemo(
    () => marketplaceCache?.marketplaces.flatMap((m) => m.plugins) ?? [],
    [marketplaceCache],
  );

  const items = useMemo<PaletteItem[]>(
    () =>
      historyProjectId !== null
        ? [
            ...buildChatItems(
              worktreeChats,
              scopedCatalogEntries,
              labelIndex,
              botHistory,
            ),
            ...buildArchivedContainerItems(scopedCatalogEntries, labelIndex),
            ...buildPlanItems(scopedCatalogEntries, labelIndex),
          ]
        : [
            ...buildChatItems(worktreeChats, scopedCatalogEntries, labelIndex),
            ...buildWorktreeItems(
              projects,
              worktreeSummaries,
              resolveWorktreeLabel,
            ),
            ...buildArchivedContainerItems(scopedCatalogEntries, labelIndex),
            ...buildPlanItems(scopedCatalogEntries, labelIndex),
            ...buildPipelineItems(pipelines),
            ...buildAutomationItems(activities),
            ...buildWatcherItems(watchers),
            ...(agentsAvailable ? buildAgentItems(agents) : []),
            ...buildPluginItems(plugins),
            ...buildSkillItems(skills),
            ...buildSettingItems(settingSections),
            ...buildAccountOrganizationPageItems(accountPageEntries),
            ...buildCommandItems(commands),
          ],
    [
      historyProjectId,
      botHistory,
      worktreeChats,
      scopedCatalogEntries,
      labelIndex,
      projects,
      worktreeSummaries,
      resolveWorktreeLabel,
      pipelines,
      activities,
      watchers,
      agentsAvailable,
      agents,
      plugins,
      skills,
      settingSections,
      accountPageEntries,
      commands,
    ],
  );

  useEffect(() => {
    const { commandsOnly, query: parsed } = parseSearchPaletteQuery(query);
    if (commandsOnly || parsed.length < TIER2_MIN_QUERY_LENGTH) {
      queryTokenRef.current += 1;
      setContentResults([]);
      return;
    }
    const token = (queryTokenRef.current += 1);
    setContentResults([]);
    const handle = window.setTimeout(() => {
      void window.api.chatSearch
        .query({
          query: parsed,
          ...(historyProjectId === null ? {} : { projectId: historyProjectId }),
          ...(linkedPersonalWorkspaceIds.length > 0
            ? {
                linkedPersonalWorkspaceIds: [...linkedPersonalWorkspaceIds],
              }
            : {}),
        })
        .then((response) => {
          if (token === queryTokenRef.current) {
            setContentResults(response.results);
          }
        })
        .catch(() => {
          if (token === queryTokenRef.current) {
            setContentResults([]);
          }
        });
    }, TIER2_DEBOUNCE_MS);
    return (): void => {
      window.clearTimeout(handle);
    };
  }, [
    query,
    workspaceContextKey,
    linkedPersonalWorkspaceKey,
    linkedPersonalWorkspaceIds,
    historyProjectId,
  ]);

  useEffect(() => {
    if (refreshNonce === 0) return;
    const { commandsOnly, query: parsed } = parseSearchPaletteQuery(
      queryRef.current,
    );
    if (commandsOnly || parsed.length < TIER2_MIN_QUERY_LENGTH) return;
    const stableQuery = queryRef.current;
    const token = (queryTokenRef.current += 1);
    void window.api.chatSearch
      .query({
        query: parsed,
        ...(historyProjectId === null ? {} : { projectId: historyProjectId }),
        ...(linkedPersonalWorkspaceIds.length > 0
          ? { linkedPersonalWorkspaceIds: [...linkedPersonalWorkspaceIds] }
          : {}),
      })
      .then((response) => {
        if (
          token === queryTokenRef.current &&
          queryRef.current === stableQuery
        ) {
          startTransition(() => setContentResults(response.results));
        }
      })
      .catch(() => {});
  }, [
    refreshNonce,
    workspaceContextKey,
    linkedPersonalWorkspaceKey,
    linkedPersonalWorkspaceIds,
    historyProjectId,
  ]);

  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);

  const buildContentItems = useCallback(
    (titleRowIds: ReadonlySet<string>): readonly PaletteItem[] =>
      buildChatContentItems(scopedContentResults, labelIndex, titleRowIds),
    [scopedContentResults, labelIndex],
  );

  const activateItem = useCallback(
    (
      item: PaletteItem,
    ): Promise<SearchPaletteActivation> | SearchPaletteActivation =>
      item.execute(),
    [],
  );

  return (
    <SearchPalette
      query={query}
      onQueryChange={setQuery}
      scope={scope}
      onScopeChange={setScope}
      items={items}
      buildContentItems={buildContentItems}
      onActivate={activateItem}
      onClose={onClose}
      renderProjectBadge={renderProjectBadge}
      rowTestId={rowTestId}
      {...(historyProjectId === null
        ? {}
        : { placeholder: BOT_HISTORY_SEARCH_PLACEHOLDER })}
    />
  );
}

function renderProjectBadge(item: PaletteItem): ReactNode {
  return item.project ? (
    <ProjectIcon
      kind={item.project.kind}
      color={item.project.color}
      temporary={item.project.temporary}
      repoPath={item.project.repoPath}
    />
  ) : null;
}

function rowTestId(item: PaletteItem): string | undefined {
  return item.kind === 'command' &&
    (item.navigation.commandKey === 'open-cost-panel' ||
      item.navigation.commandKey === 'open-session-breakdown')
    ? `command-palette-command-${item.navigation.commandKey}`
    : undefined;
}
