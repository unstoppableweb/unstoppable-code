import { BOT_CONVERSATIONS_COPY } from '@canopy/ui-app/bots';
import { pluginDisplayAuthor, pluginDisplayName } from '@canopy/ui-shared';
import { chatTabLabel } from '@canopy/protocol';
import { describeAgentBaseModel } from '@canopy/protocol/agents';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  getModelDisplayName,
  type ChatSearchCatalogEntry,
  type CoworkWorkEntryMeta,
  type ScheduledActivity,
  type AppAdvisorWatcherSummary,
  type SidebarItem,
  type WorktreeData,
  type WorktreeSummaryData,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_BOT_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { useAppAdvisorStore } from '@/stores/appAdvisorStore';
import type { PipelineInfo } from '@canopy/execution-engine/types/pipeline';
import type { AgentModelDefinition } from '@canopy/execution-engine/types/agent-models';
import type { PluginInfo } from '@canopy/execution-engine/types/plugins';
import type { InstalledSkillInfo } from '@canopy/desktop-shared/types/skills';
import type { SettingsSection } from '@/components/settings/SettingsNav';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import type { SettingsRoute } from '@canopy/protocol/settings';
import { openAccountOrganizationPage } from '@/lib/navigation/settings-destinations';
import type { ChatTab, WorktreeChatState } from '@/stores/chat/types';
import { isCoworkChatTarget } from '@/lib/cowork';
import { useNavigationStore } from '@/stores/navigationStore';
import { useChatStore, navigateToWorktreeChat } from '@/stores/chatStore';
import { useStandaloneChatStore } from '@/stores/standaloneChatStore';
import { openArchivedContainerSurface } from '@/lib/archivedContainerNavigation';
import { openTrackedPlan } from '@/lib/plans/open-tracked-plan';
import { chatTabLabelFor } from '@/lib/panels/tab-display';
import { navigateToLiveChat } from '@/lib/navigation/live-chat-navigation';
import { workspaceColor } from '@canopy/ui-app';
import type { PaletteItem, PaletteProjectBadge } from './paletteItems';
import type { CommandExecutionResult, PaletteCommand } from './paletteCommands';

const CLOSE: CommandExecutionResult = { closePalette: true };

export type WorktreeLabelResolver = (
  worktree: Pick<WorktreeData, 'uuid' | 'displayName' | 'branchName' | 'label'>,
  project: Pick<SidebarItem, 'id' | 'type'>,
) => string;

const resolveStoredWorktreeLabel: WorktreeLabelResolver = (worktree) =>
  worktree.label?.trim() || worktree.branchName;

function firstLine(text: string, max = 80): string {
  const line = text.split('\n', 1)[0]?.trim() ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export interface WorktreeLabelIndex {
  byKey: Map<
    string,
    { workspaceName: string; branchLabel: string; archived?: boolean }
  >;
  byProject: Map<string, string>;
  badges: Map<string, PaletteProjectBadge>;
}

export function projectBadge(project: SidebarItem): PaletteProjectBadge {
  const temporary = project.type === 'multi-repo' && project.temporary === true;
  return {
    kind:
      project.type === 'multi-repo'
        ? 'multi-repo'
        : project.type === 'cowork'
          ? 'cowork'
          : 'single-repo',
    color: workspaceColor({
      localId: project.id,
      color: project.color,
      temporary,
    }),
    temporary,
    ...(project.type === 'single-repo' ? { repoPath: project.repoPath } : {}),
  };
}

export function buildWorktreeLabelIndex(
  projects: readonly SidebarItem[],
  catalogEntries: readonly ChatSearchCatalogEntry[] = [],
  resolveWorktreeLabel: WorktreeLabelResolver = resolveStoredWorktreeLabel,
): WorktreeLabelIndex {
  const byKey = new Map<
    string,
    { workspaceName: string; branchLabel: string; archived?: boolean }
  >();
  const byProject = new Map<string, string>();
  const badges = new Map<string, PaletteProjectBadge>();
  for (const project of projects) {
    byProject.set(project.id, project.name);
    badges.set(project.id, projectBadge(project));
    if (project.type === 'cowork') {
      continue;
    }
    for (const worktree of project.worktrees) {
      byKey.set(`${project.id}/${worktree.uuid}`, {
        workspaceName: project.name,
        branchLabel: resolveWorktreeLabel(worktree, project),
      });
    }
  }
  for (const entry of catalogEntries) {
    if (entry.documentKind !== 'archived-container') continue;
    const workspaceName = byProject.get(entry.projectId) ?? entry.projectId;
    byKey.set(`${entry.projectId}/${entry.worktreeId}`, {
      workspaceName,
      branchLabel: entry.title,
      archived: true,
    });
  }
  return { byKey, byProject, badges };
}

function resolveChatSubtitle(
  index: WorktreeLabelIndex,
  projectId: string,
  worktreeId: string,
  fallback?: string | null,
): string | undefined {
  const info = index.byKey.get(`${projectId}/${worktreeId}`);
  if (info) {
    return `${info.workspaceName} • ${info.branchLabel}`;
  }
  return index.byProject.get(projectId) ?? fallback ?? undefined;
}

export function buildWorktreeItems(
  projects: readonly SidebarItem[],
  summaries: Readonly<Record<string, WorktreeSummaryData>> = {},
  resolveWorktreeLabel: WorktreeLabelResolver = resolveStoredWorktreeLabel,
): PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const project of projects) {
    if (project.type === 'cowork') {
      continue;
    }
    for (const worktree of project.worktrees) {
      if (worktree.hidden) {
        continue;
      }
      const projectId = project.id;
      const worktreeId = worktree.uuid;
      const label = resolveWorktreeLabel(worktree, project);
      const summary = summaries[`${projectId}/${worktreeId}`];
      const summaryDescription = summary?.description.trim();
      items.push({
        id: `worktree:${projectId}/${worktreeId}`,
        kind: 'worktree',
        navigation: { type: 'worktree', projectId, worktreeId },
        title: label,
        subtitle: summaryDescription
          ? `${project.name} • ${summaryDescription}`
          : project.name,
        project: projectBadge(project),
        ...(worktree.branchName && worktree.branchName !== label
          ? { context: worktree.branchName }
          : {}),
        subtitleReplayBlocked: Boolean(summaryDescription),
        titleReplayMasked: true,
        subtitleReplayMasked: true,
        keywords: [
          project.name,
          worktreeId,
          worktree.branchName,
          worktree.label ?? '',
          summary?.title ?? '',
          summary?.description ?? '',
          ...(summary?.highlights ?? []),
          projectId,
        ],
        timestamp: Date.parse(worktree.createdAt) || undefined,
        worktreeStatus: worktree.status === 'done' ? 'done' : 'idle',
        execute: (): CommandExecutionResult => {
          useChatStore.getState().selectWorktree(projectId, worktreeId);
          useNavigationStore.getState().navigate('main');
          return CLOSE;
        },
      });
    }
  }
  return items;
}

function catalogArchiveState(
  entry: ChatSearchCatalogEntry,
): 'archived' | 'deleted' | undefined {
  if (entry.source !== 'archived-container') return undefined;
  return entry.expiresAt === null || entry.expiresAt === undefined
    ? 'archived'
    : 'deleted';
}

export function buildArchivedContainerItems(
  catalogEntries: readonly ChatSearchCatalogEntry[],
  index: WorktreeLabelIndex,
): PaletteItem[] {
  return catalogEntries.flatMap((entry) => {
    if (entry.documentKind !== 'archived-container') return [];
    const workspaceName =
      index.byProject.get(entry.projectId) ?? entry.projectId;
    return [
      {
        id: `archive:${entry.projectId}/${entry.worktreeId}`,
        kind: 'archive' as const,
        navigation: {
          type: 'archive' as const,
          projectId: entry.projectId,
          containerId: entry.worktreeId,
        },
        title: entry.title,
        subtitle: entry.description
          ? `${workspaceName} • ${entry.description}`
          : workspaceName,
        project: index.badges.get(entry.projectId),
        subtitleReplayBlocked: Boolean(entry.description),
        titleReplayMasked: true,
        subtitleReplayMasked: true,
        keywords: [
          workspaceName,
          entry.description ?? '',
          entry.projectId,
          entry.worktreeId,
        ],
        timestamp: entry.archivedAt ?? entry.updatedAt,
        archived: true,
        archiveState: catalogArchiveState(entry),
        execute: (): CommandExecutionResult => {
          openArchivedContainerSurface(entry.projectId, entry.worktreeId);
          return CLOSE;
        },
      },
    ];
  });
}

function chatDedupeKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

function isModalOnlyChatProject(projectId: string): boolean {
  return (
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID
  );
}

function openBotChat(projectId: string, chatId: string): void {
  const botId = botIdForProjectId(projectId);
  if (botId === null) return;
  if (botId === APP_ADVISOR_BOT_ID) {
    useNavigationStore.getState().openAppAdvisor({ chatId });
    return;
  }
  useAppAdvisorStore.getState().openBot(botId, { docked: false, chatId });
}

function buildLiveChatItem(
  projectId: string,
  worktreeId: string,
  tab: Pick<
    ChatTab,
    | 'id'
    | 'title'
    | 'customTitle'
    | 'description'
    | 'createdAt'
    | 'lastEventAt'
    | 'providerType'
  >,
  index: WorktreeLabelIndex,
): PaletteItem {
  const chatId = tab.id;
  const timestamp = tab.lastEventAt ?? (Date.parse(tab.createdAt) || undefined);
  return {
    id: `chat:${chatDedupeKey(projectId, worktreeId, chatId)}`,
    kind: 'chat',
    navigation: {
      type: 'chat',
      projectId,
      worktreeId,
      chatId,
      source: 'live',
    },
    title: chatTabLabel({ customTitle: tab.customTitle, title: tab.title }),
    subtitle: resolveChatSubtitle(
      index,
      projectId,
      worktreeId,
      tab.description,
    ),
    project: index.badges.get(projectId),
    context: index.byKey.get(`${projectId}/${worktreeId}`)?.branchLabel,
    titleReplayMasked: true,
    subtitleReplayMasked: true,
    keywords: [
      index.byKey.get(`${projectId}/${worktreeId}`)?.workspaceName ?? '',
      index.byKey.get(`${projectId}/${worktreeId}`)?.branchLabel ?? '',
      tab.description ?? '',
    ],
    timestamp,
    providerType: tab.providerType,
    archived: false,
    execute: async (): Promise<CommandExecutionResult> => {
      if (isBotProjectId(projectId)) {
        openBotChat(projectId, chatId);
        return CLOSE;
      }
      await navigateToWorktreeChat({
        projectId,
        worktreeId,
        chatId,
        openArchivedTranscript: false,
      });
      return CLOSE;
    },
  };
}

function navigateToTrackedPlan(
  projectId: string,
  worktreeId: string,
  planId: string,
): void {
  void openTrackedPlan({ projectId, worktreeId, planId });
}

export async function navigateToChatCatalogEntry(
  entry: ChatSearchCatalogEntry,
): Promise<void> {
  if (entry.source === 'plan') {
    navigateToTrackedPlan(entry.projectId, entry.worktreeId, entry.chatId);
    return;
  }
  if (entry.source === 'archived-container') {
    openArchivedContainerSurface(entry.projectId, entry.worktreeId, {
      chatId: entry.chatId,
    });
    return;
  }
  if (isBotProjectId(entry.projectId)) {
    openBotChat(entry.projectId, entry.chatId);
    return;
  }
  if (entry.source === 'cowork-archive') {
    await useStandaloneChatStore
      .getState()
      .openArchivedChatFromSidebar(entry.projectId, entry.chatId);
    useNavigationStore.getState().navigate('chat');
    return;
  }
  if (entry.source === 'live') {
    await navigateToLiveChat(entry);
    return;
  }
  await navigateToWorktreeChat({
    projectId: entry.projectId,
    worktreeId: entry.worktreeId,
    chatId: entry.chatId,
    openArchivedTranscript: entry.source === 'worktree-archive',
  });
}

type ChatDocSource = Exclude<ChatSearchCatalogEntry['source'], 'plan'>;

function asChatDocSource(
  source: ChatSearchCatalogEntry['source'],
): ChatDocSource | null {
  return source === 'plan' ? null : source;
}

function buildCatalogChatItem(
  entry: ChatSearchCatalogEntry,
  source: ChatDocSource,
  index: WorktreeLabelIndex,
): PaletteItem {
  return {
    id: `chat:${chatDedupeKey(entry.projectId, entry.worktreeId, entry.chatId)}`,
    kind: 'chat',
    navigation: {
      type: 'chat',
      projectId: entry.projectId,
      worktreeId: entry.worktreeId,
      chatId: entry.chatId,
      source,
    },
    title: entry.title,
    titleReplayMasked: true,
    subtitleReplayMasked: true,
    subtitle: resolveChatSubtitle(
      index,
      entry.projectId,
      entry.worktreeId,
      entry.description,
    ),
    project: index.badges.get(entry.projectId),
    context: index.byKey.get(`${entry.projectId}/${entry.worktreeId}`)
      ?.branchLabel,
    keywords: [entry.description ?? '', entry.providerType ?? ''],
    timestamp: entry.updatedAt,
    providerType: entry.providerType,
    archived: entry.source !== 'live',
    archiveState: catalogArchiveState(entry),
    execute: async (): Promise<CommandExecutionResult> => {
      await navigateToChatCatalogEntry(entry);
      return CLOSE;
    },
  };
}

export interface BotHistory {
  readonly projectId: string;
  readonly entries: readonly CoworkWorkEntryMeta[];
}

function addBotHistory(
  byKey: Map<string, PaletteItem>,
  history: BotHistory,
  worktreeChats: Record<string, WorktreeChatState>,
  index: WorktreeLabelIndex,
): void {
  const { projectId, entries } = history;
  const botId = botIdForProjectId(projectId);
  if (botId === null) return;
  const scopes = new Map(entries.map((entry) => [entry.id, entry]));
  const unread = new Set<string>();
  for (const entry of entries) {
    for (const ref of entry.unreadChats ?? []) {
      const key = chatDedupeKey(projectId, entry.id, ref.chatId);
      unread.add(key);
      if (byKey.has(key)) continue;
      byKey.set(
        key,
        buildLiveChatItem(
          projectId,
          entry.id,
          {
            id: ref.chatId,
            title: ref.title?.trim() || entry.title,
            createdAt: entry.lastMessageAt ?? entry.createdAt,
            providerType: ref.providerType,
          },
          index,
        ),
      );
    }
  }
  for (const [scope, state] of Object.entries(worktreeChats)) {
    if (!scope.startsWith(projectId + '/')) continue;
    const worktreeId = scope.slice(projectId.length + 1);
    if (worktreeId !== BOT_PRIMARY_SCOPE_ID && !scopes.has(worktreeId))
      continue;
    for (const tab of state.tabs) {
      if (tab.kind === 'file') continue;
      const key = chatDedupeKey(projectId, worktreeId, tab.id);
      if (tab.unread) unread.add(key);
      if (tab.unread === false) unread.delete(key);
      const item = buildLiveChatItem(projectId, worktreeId, tab, index);
      const title =
        worktreeId === BOT_PRIMARY_SCOPE_ID
          ? chatTabLabelFor({ [scope]: state }, tab)
          : item.title;
      byKey.set(key, {
        ...item,
        title,
        keywords: [...(item.keywords ?? []), tab.title, item.title],
        timestamp:
          tab.lastEventAt ?? byKey.get(key)?.timestamp ?? item.timestamp,
      });
    }
  }
  const represented = new Set<string>();
  for (const [key, item] of byKey) {
    if (item.navigation.type !== 'chat' || item.navigation.source !== 'live')
      continue;
    const { worktreeId } = item.navigation;
    represented.add(worktreeId);
    const entry = scopes.get(worktreeId);
    if (!entry && !unread.has(key)) continue;
    byKey.set(key, {
      ...item,
      ...(entry
        ? {
            title: entry.chatCount <= 1 ? entry.title : item.title,
            subtitle: entry.chatCount > 1 ? entry.title : item.subtitle,
            keywords: [...(item.keywords ?? []), entry.title, item.title],
          }
        : {}),
      ...(unread.has(key)
        ? { statusBadge: BOT_CONVERSATIONS_COPY.unread }
        : {}),
    });
  }
  for (const entry of entries) {
    if (entry.id === BOT_PRIMARY_SCOPE_ID || represented.has(entry.id))
      continue;
    const id = `entry:${projectId}/${entry.id}`;
    byKey.set(id, {
      id,
      kind: 'chat',
      navigation: { type: 'bot-entry', projectId, worktreeId: entry.id },
      title: entry.title,
      titleReplayMasked: true,
      timestamp: Date.parse(entry.lastMessageAt ?? entry.createdAt),
      execute: () => {
        useAppAdvisorStore
          .getState()
          .openDocked({ botId, workEntryId: entry.id });
        return CLOSE;
      },
    });
  }
}

export function buildChatItems(
  worktreeChats: Record<string, WorktreeChatState>,
  catalogEntries: readonly ChatSearchCatalogEntry[],
  index: WorktreeLabelIndex,
  history?: BotHistory,
): PaletteItem[] {
  const byKey = new Map<string, PaletteItem>();

  for (const [scopeKey, state] of Object.entries(worktreeChats)) {
    const slash = scopeKey.indexOf('/');
    if (slash < 0) {
      continue;
    }
    const projectId = scopeKey.slice(0, slash);
    const worktreeId = scopeKey.slice(slash + 1);
    if (
      isCoworkChatTarget(projectId) ||
      isModalOnlyChatProject(projectId) ||
      (projectId === APP_ADVISOR_PROJECT_ID &&
        worktreeId === APP_ADVISOR_WORKTREE_ID)
    ) {
      continue;
    }
    for (const tab of state.tabs) {
      if (tab.kind === 'file') {
        continue;
      }
      const key = chatDedupeKey(projectId, worktreeId, tab.id);
      byKey.set(key, buildLiveChatItem(projectId, worktreeId, tab, index));
    }
  }

  for (const entry of catalogEntries) {
    if (isModalOnlyChatProject(entry.projectId)) {
      continue;
    }
    const documentKind =
      entry.documentKind ?? (entry.source === 'plan' ? 'plan' : 'chat');
    if (documentKind !== 'chat') continue;
    const source = asChatDocSource(entry.source);
    if (source === null) {
      continue;
    }
    const key = chatDedupeKey(entry.projectId, entry.worktreeId, entry.chatId);
    if (byKey.has(key)) {
      continue;
    }
    byKey.set(key, buildCatalogChatItem(entry, source, index));
  }

  if (history) addBotHistory(byKey, history, worktreeChats, index);
  return Array.from(byKey.values());
}

export function buildPlanItems(
  catalogEntries: readonly ChatSearchCatalogEntry[],
  index: WorktreeLabelIndex,
): PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const entry of catalogEntries) {
    const documentKind =
      entry.documentKind ?? (entry.source === 'plan' ? 'plan' : 'chat');
    if (documentKind !== 'plan') {
      continue;
    }
    const projectId = entry.projectId;
    const worktreeId = entry.worktreeId;
    const planId = entry.chatId;
    items.push({
      id: `plan:${chatDedupeKey(projectId, worktreeId, planId)}`,
      kind: 'plan',
      navigation: { type: 'plan', projectId, worktreeId, planId },
      title: entry.title,
      subtitle: resolveChatSubtitle(index, projectId, worktreeId),
      subtitleReplayMasked: true,
      keywords: [
        index.byKey.get(`${projectId}/${worktreeId}`)?.workspaceName ?? '',
        index.byKey.get(`${projectId}/${worktreeId}`)?.branchLabel ?? '',
      ],
      timestamp: entry.updatedAt,
      statusBadge: entry.reviewStatus ?? undefined,
      archived: entry.source === 'archived-container',
      archiveState: catalogArchiveState(entry),
      execute: (): CommandExecutionResult => {
        if (entry.source === 'archived-container') {
          openArchivedContainerSurface(projectId, worktreeId, {
            tab: 'plans',
            planId,
          });
        } else {
          navigateToTrackedPlan(projectId, worktreeId, planId);
        }
        return CLOSE;
      },
    });
  }
  return items;
}

export function buildPipelineItems(
  pipelines: readonly PipelineInfo[],
): PaletteItem[] {
  return pipelines.map((pipeline) => ({
    id: `pipeline:${pipeline.id}`,
    kind: 'pipeline',
    navigation: {
      type: 'pipeline',
      pipelineId: pipeline.id,
      filePath: pipeline.filePath,
    },
    title: pipeline.name,
    subtitle: pipeline.description || undefined,
    keywords: [pipeline.source, pipeline.id],
    timestamp: Date.parse(pipeline.updatedAt) || undefined,
    execute: (): CommandExecutionResult => {
      useNavigationStore.getState().openPipelineEdit({
        pipelineId: pipeline.id,
        filePath: pipeline.filePath,
      });
      return CLOSE;
    },
  }));
}

function describeSchedule(activity: ScheduledActivity): string {
  if (activity.schedule.kind === 'cron') {
    return `Scheduled • ${activity.schedule.expression}`;
  }
  return 'One-time schedule';
}

export function buildAutomationItems(
  activities: readonly ScheduledActivity[],
): PaletteItem[] {
  return activities.map((activity) => ({
    id: `automation:${activity.id}`,
    kind: 'automation',
    navigation: { type: 'automation', activityId: activity.id },
    title: activity.name,
    subtitle: describeSchedule(activity),
    keywords: [activity.action.type, activity.enabled ? 'enabled' : 'disabled'],
    timestamp: Date.parse(activity.updatedAt) || undefined,
    statusBadge: activity.enabled ? undefined : 'OFF',
    execute: (): CommandExecutionResult => {
      useNavigationStore
        .getState()
        .openAutomationEdit({ activityId: activity.id });
      return CLOSE;
    },
  }));
}

export function buildWatcherItems(
  watchers: readonly AppAdvisorWatcherSummary[],
): PaletteItem[] {
  return watchers.map((watcher) => ({
    id: `watcher:${watcher.id}`,
    kind: 'watcher',
    navigation: { type: 'watcher', watcherId: watcher.id },
    title: watcher.label,
    subtitle:
      watcher.followUpInstruction ||
      watcher.destination.chatTitle ||
      watcher.trigger,
    subtitleReplayBlocked: Boolean(watcher.followUpInstruction),
    keywords: [watcher.trigger, watcher.destination.chatTitle ?? ''],
    timestamp: Date.parse(watcher.firedAt ?? watcher.createdAt) || undefined,
    statusBadge: watcher.status === 'delivery_failed' ? 'FAILED' : undefined,
    execute: (): CommandExecutionResult => {
      useNavigationStore.getState().navigate('watchers');
      return CLOSE;
    },
  }));
}

export function buildAgentItems(
  agents: readonly AgentModelDefinition[],
): PaletteItem[] {
  return agents.map((agent) => ({
    id: `agent:${agent.id}`,
    kind: 'agent',
    navigation: { type: 'agent', agentId: agent.id },
    title: agent.name,
    subtitle:
      firstLine(agent.instructions) ||
      describeAgentBaseModel(agent.baseModel, getModelDisplayName),
    subtitleReplayBlocked: Boolean(firstLine(agent.instructions)),
    keywords: [agent.baseModel],
    timestamp: Date.parse(agent.updatedAt) || undefined,
    execute: (): CommandExecutionResult => {
      useNavigationStore
        .getState()
        .openAgentReveal({ agentId: agent.id, mode: 'edit' });
      return CLOSE;
    },
  }));
}

export function buildPluginItems(
  plugins: readonly PluginInfo[],
): PaletteItem[] {
  return plugins.map((plugin) => ({
    id: `plugin:${plugin.marketplaceId}:${plugin.name.toLowerCase()}`,
    kind: 'plugin',
    navigation: {
      type: 'plugin',
      marketplaceId: plugin.marketplaceId,
      pluginName: plugin.name,
    },
    title: pluginDisplayName(plugin),
    subtitle: plugin.description || undefined,
    keywords: [
      plugin.category ?? '',
      pluginDisplayAuthor(plugin.marketplaceId, plugin) ?? '',
      plugin.author ?? '',
      plugin.marketplaceId,
    ],
    execute: (): CommandExecutionResult => {
      useNavigationStore.getState().openPluginsNavigation({
        kind: 'marketplace-source',
        target: 'detail',
        sourceId: plugin.marketplaceId,
        pluginKey: plugin.name,
      });
      return CLOSE;
    },
  }));
}

export function buildSkillItems(
  skills: readonly InstalledSkillInfo[],
): PaletteItem[] {
  return skills.map((skill) => {
    const sourceId = skill.sourceId;
    const skillName = skill.name;
    return {
      id: `skill:${sourceId}:${skillName}`,
      kind: 'skill',
      navigation: { type: 'skill', sourceId, skillName },
      title: skillName,
      subtitle: skill.description || undefined,
      keywords: [skill.source, skill.custom ? 'custom' : ''],
      timestamp: Date.parse(skill.updatedAt) || undefined,
      execute: (): CommandExecutionResult => {
        useNavigationStore.getState().openSkillViewer({ sourceId, skillName });
        return CLOSE;
      },
    };
  });
}

export interface SettingsSectionEntry {
  key: SettingsSection;
  label: string;
}

export function buildSettingItems(
  sections: readonly SettingsSectionEntry[],
): PaletteItem[] {
  return sections.map((section) => ({
    id: `setting:${section.key}`,
    kind: 'setting',
    navigation: { type: 'setting', section: section.key },
    title: section.label,
    subtitle: 'Settings',
    keywords: ['settings', section.key],
    execute: (): CommandExecutionResult => {
      useNavigationStore.getState().openSettings(section.key);
      return CLOSE;
    },
  }));
}

export interface AccountOrganizationPageEntry {
  route: SettingsRoute;
  label: string;
}

export function buildAccountOrganizationPageItems(
  entries: readonly AccountOrganizationPageEntry[],
): PaletteItem[] {
  return entries.map((entry) => {
    const path = settingsRouteToPath(entry.route);
    return {
      id: `setting-route:${path}`,
      kind: 'setting',
      navigation: { type: 'setting-route', path },
      title: entry.label,
      subtitle: 'Settings',
      keywords: ['settings', 'account', entry.label],
      execute: (): CommandExecutionResult => {
        openAccountOrganizationPage(entry.route);
        return CLOSE;
      },
    };
  });
}

export function buildCommandItems(
  commands: readonly PaletteCommand[],
): PaletteItem[] {
  return commands.map((command) => ({
    id: `command:${command.commandKey}`,
    kind: 'command',
    navigation: { type: 'command', commandKey: command.commandKey },
    title: command.title,
    subtitle: command.subtitle,
    titleReplayMasked: command.namesProject,
    subtitleReplayMasked: command.namesProject,
    keywords: [command.category, ...command.keywords],
    shortcut: command.shortcut,
    execute: command.execute,
  }));
}

export function buildChatContentItems(
  results: readonly (ChatSearchCatalogEntry & {
    snippet: string;
    matchRanges: readonly { start: number; end: number }[];
  })[],
  index: WorktreeLabelIndex,
  existingTitleRowIds: ReadonlySet<string>,
): PaletteItem[] {
  const items: PaletteItem[] = [];
  for (const result of results) {
    if (isModalOnlyChatProject(result.projectId)) {
      continue;
    }
    const key = chatDedupeKey(
      result.projectId,
      result.worktreeId,
      result.chatId,
    );
    const documentKind =
      result.documentKind ?? (result.source === 'plan' ? 'plan' : 'chat');
    const titleRowId =
      documentKind === 'plan'
        ? `plan:${key}`
        : documentKind === 'archived-container'
          ? `archive:${result.projectId}/${result.worktreeId}`
          : `chat:${key}`;
    if (existingTitleRowIds.has(titleRowId)) {
      continue;
    }
    const workspaceLine = resolveChatSubtitle(
      index,
      result.projectId,
      result.worktreeId,
      result.description,
    );
    if (documentKind === 'archived-container') {
      items.push({
        id: `archive-content:${result.projectId}/${result.worktreeId}`,
        kind: 'chat-content',
        navigation: {
          type: 'chat-content',
          projectId: result.projectId,
          worktreeId: result.worktreeId,
          chatId: result.chatId,
          source: 'archived-container',
        },
        title: result.title,
        titleReplayMasked: true,
        subtitle: result.snippet,
        subtitleMatchRanges: result.matchRanges,
        timestamp: result.archivedAt ?? result.updatedAt,
        archived: true,
        archiveState: catalogArchiveState(result),
        execute: (): CommandExecutionResult => {
          openArchivedContainerSurface(result.projectId, result.worktreeId);
          return CLOSE;
        },
      });
      continue;
    }
    if (documentKind === 'plan') {
      const projectId = result.projectId;
      const worktreeId = result.worktreeId;
      const planId = result.chatId;
      items.push({
        id: `plan-content:${key}`,
        kind: 'plan',
        navigation: { type: 'plan', projectId, worktreeId, planId },
        title: result.title,
        subtitle: result.snippet,
        subtitleMatchRanges: result.matchRanges,
        keywords: workspaceLine ? [workspaceLine] : [],
        timestamp: result.updatedAt,
        statusBadge: result.reviewStatus ?? undefined,
        archived: result.source === 'archived-container',
        archiveState: catalogArchiveState(result),
        execute: (): CommandExecutionResult => {
          if (result.source === 'archived-container') {
            openArchivedContainerSurface(projectId, worktreeId, {
              tab: 'plans',
              planId,
            });
          } else {
            navigateToTrackedPlan(projectId, worktreeId, planId);
          }
          return CLOSE;
        },
      });
      continue;
    }
    const source = asChatDocSource(result.source);
    if (source === null) {
      continue;
    }
    items.push({
      id: `chat-content:${key}`,
      kind: 'chat-content',
      navigation: {
        type: 'chat-content',
        projectId: result.projectId,
        worktreeId: result.worktreeId,
        chatId: result.chatId,
        source,
      },
      title: result.title,
      titleReplayMasked: true,
      subtitle: result.snippet,
      subtitleMatchRanges: result.matchRanges,
      keywords: workspaceLine ? [workspaceLine] : [],
      timestamp: result.updatedAt,
      providerType: result.providerType,
      archived: result.source !== 'live',
      archiveState: catalogArchiveState(result),
      execute: async (): Promise<CommandExecutionResult> => {
        await navigateToChatCatalogEntry(result);
        return CLOSE;
      },
    });
  }
  return items;
}
