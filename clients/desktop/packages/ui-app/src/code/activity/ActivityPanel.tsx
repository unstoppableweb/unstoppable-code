'use client';

import { countActivityPullRequests } from '@canopy/protocol/pull-requests';
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import {
  isActivitySectionId,
  isActivitySectionVisibleForTarget,
  resolveActivitySectionOrder,
  selectWorktreeItems,
  useActivityStore,
  useCapabilities,
  useWorkspaceCapabilities,
  type ActivitySectionId,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import {
  ActivityCardActionContext,
  ActivityCardShowMore,
  ActivityCardText,
  EmptyState,
  Stack,
  HeaderActionButton,
  ProgressBar,
  OverlayScrollArea,
  RailTabBar,
  RefreshButton,
  type CollapsedIconColor,
  type RailTabBarTab,
  type SpaceRole,
} from '@canopy/ui-shared/components';
import {
  formatRelativeTime,
  mcpPanelCardSubtitle,
} from '@canopy/ui-shared/lib';
import type { SessionViewModel } from '@canopy/app-core';
import {
  ChangesIcon,
  CostIcon,
  EyeIcon,
  GitPullRequestIcon,
  HookIcon,
  McpServerIcon,
  PipelineIcon,
  PlanModeIcon,
  ProcessIcon,
  RocketLaunchIcon,
  SummaryIcon,
  TasksIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import type {
  RemoteControlCodeViewerSelection,
  RemoteControlChangedFilesGroup,
  RemoteControlHookDescriptor,
  RemoteControlHookRunProjection,
  RemoteControlMcpServerEntity,
  RemoteControlPlan,
  RemoteControlScriptDescriptor,
  RemoteControlScriptRunProjection,
  RemoteControlTerminalSessionEntity,
  RemoteControlChatTodoProjection,
  RemoteControlWorktreeSummaryEntity,
} from '@canopy/protocol/remote-control/shell';
import type { BackgroundTask } from '@canopy/protocol/background-tasks';
import { BackgroundTasksList } from './BackgroundTasksList';
import {
  backgroundTasksHeaderChrome,
  type BackgroundTasksSectionHostModel,
} from './background-tasks-section';
import { SortableSection } from './SortableSection';
import {
  changedFilesHeaderHasContent,
  changedFilesHeaderSubtitle,
  type ChangedFilesHeaderInput,
} from './changed-files-header';
import {
  ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT,
  ActivityCardStyle,
  ActivityCardView,
  useSectionAlignment,
  VERTICAL_AUTO_SCROLL,
  type ActivityCardRow,
  type ActivityCardRowGroup,
} from './ActivityCardView';
import {
  EnvironmentRows,
  WorkspaceActions,
  useWorktreeActivity,
} from './WorktreeActivity';
import { useActivityCardSettle } from './useActivityCardSettle';
import { FilesTab, type FilesTabRoot } from './FilesTab';
import { SummarySectionBody } from './SummarySectionBody';
import { ActivitySectionSkeleton } from './ActivitySectionSkeleton';
import { remoteControlSummaryToSectionBodyProps } from './remote-control-summary-section-mapper';
import {
  ChangedFilesSection,
  type ChangedFilesSectionProps,
} from './sections/ChangedFilesSection';
import { reviewApprovalRunOwnerOf } from './ReviewApprovalLinkNotice';
import { PullRequestSection } from './sections/PullRequestSection';
import { ItemListSection } from './sections/ItemListSection';
import { PlansSection, type PlansSectionProps } from './sections/PlansSection';
import {
  PipelineRunsSection,
  isActivePipelineStatus,
} from './sections/PipelineRunsSection';
import {
  ScriptsSectionBody,
  type ScriptsSectionBodyProps,
} from './scripts/ScriptsSectionBody';
import { remoteControlScriptsToSectionModel } from './remote-control-scripts-section-mapper';
import {
  HooksSectionBody,
  PauseToggleButton,
  type HooksSectionBodyProps,
} from './hooks/HooksSectionBody';
import { remoteControlHooksToSectionModel } from './remote-control-hooks-section-mapper';
import { TodoSectionBody, type TodoSectionBodyItem } from './TodoSectionBody';
import {
  McpServersSectionBody,
  type McpServersSectionItem,
} from './McpServersSectionBody';

function reviewApprovalRunOwnerOfWorkspace(
  owner:
    | { readonly type: 'personal' }
    | { readonly type: string; readonly organizationId: string }
    | undefined,
): string {
  return reviewApprovalRunOwnerOf(
    owner !== undefined && 'organizationId' in owner
      ? owner.organizationId
      : null,
  );
}

export type ActivityTab = 'activity' | 'files';

const TABS: readonly RailTabBarTab<ActivityTab>[] = [
  { id: 'activity', label: 'Activity', dataTestId: 'activity-tab-activity' },
  { id: 'files', label: 'Files', dataTestId: 'activity-tab-files' },
];

const ACTIVITY_CARD_SETUP_SECTIONS: ReadonlySet<string> = new Set([
  'mcp-servers',
  'scripts',
  'hooks',
  'plugins',
  'memory',
  'notes',
  'prompts',
  'attachments',
  'terminals',
]);

const ACTIVITY_CARD_TITLES: Readonly<Record<string, string>> = {
  'changed-files': 'Changes',
  'pull-request': 'Pull requests',
  'background-processes': 'Background processes',
  'mcp-servers': 'MCP servers',
  todo: 'Agent tasks',
};

interface KeyedRun {
  readonly status: string;
  readonly startedAt?: string;
}

function remoteControlMcpServerToSectionItem(
  server: RemoteControlMcpServerEntity,
): McpServersSectionItem {
  return {
    key: server.localId,
    source: server.source,
    displayName: server.displayName,
    enabled: server.enabled,
    authStatus: server.authStatus,
    authStatusLabel: server.authStatusLabel,
    canRefresh: server.canRefresh,
    canConnect: false,
    configName: server.configName,
    collectionId: server.collectionId,
    bundleId: server.bundleId,
    pluginName: server.pluginName,
  };
}

function latestRunsByKey<Run extends KeyedRun>(
  runs: readonly Run[],
  keyForRun: (run: Run) => string,
): Map<string, Run> {
  const latest = new Map<string, Run>();
  for (const run of runs) {
    const key = keyForRun(run);
    const existing = latest.get(key);
    const runStartedAt = run.startedAt ?? '';
    const existingStartedAt = existing?.startedAt ?? '';
    if (
      !existing ||
      runStartedAt > existingStartedAt ||
      (runStartedAt === existingStartedAt &&
        isActivePipelineStatus(run.status) &&
        !isActivePipelineStatus(existing.status))
    ) {
      latest.set(key, run);
    }
  }
  return latest;
}

function mergeVisibleOrder(
  completeOrder: readonly string[],
  reorderedVisible: readonly string[],
): string[] {
  const visible = new Set(reorderedVisible);
  let visibleIndex = 0;
  return completeOrder.map((key) => {
    if (!visible.has(key)) return key;
    const replacement = reorderedVisible[visibleIndex];
    visibleIndex += 1;
    return replacement ?? key;
  });
}

const EMPTY_BACKGROUND_TASKS: readonly BackgroundTask[] = [];

interface ActivitySectionContext {
  readonly backgroundTasks: readonly BackgroundTask[];
  readonly snapshot: SessionViewModel | null;
  readonly worktreeSummaries?: readonly RemoteControlWorktreeSummaryEntity[];
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly selectedChatId?: string;
  readonly todoItems: readonly TodoSectionBodyItem[];
  readonly hydrating: boolean;
}

interface ActivitySectionDescriptor {
  readonly title: string;
  readonly icon: ReactNode;
  readonly subtitle: (context: ActivitySectionContext) => ReactNode;
  readonly collapsedIconColor: (
    context: ActivitySectionContext,
  ) => CollapsedIconColor;
  readonly hasUsableData: (context: ActivitySectionContext) => boolean;
}

function changedFileCount(context: ActivitySectionContext): number {
  const changed = context.snapshot?.changedFiles[context.worktreeLocalId];
  if (changed?.page) {
    return changed.page.uncommitted.total + changed.page.committed.total;
  }
  return (changed?.uncommitted.length ?? 0) + (changed?.committed.length ?? 0);
}

function changedFilesHeaderInput(
  context: ActivitySectionContext,
): ChangedFilesHeaderInput {
  const changed = context.snapshot?.changedFiles[context.worktreeLocalId];
  return {
    totalCount: changedFileCount(context),
    notices: (changed?.notices ?? []).filter(
      (notice) => notice.kind !== 'truncated' || changed?.page === undefined,
    ),
  };
}

function changedFilesHaveContent(
  changedFiles:
    | {
        readonly uncommitted: readonly unknown[];
        readonly committed: readonly unknown[];
        readonly notices?: readonly unknown[];
        readonly page?: {
          readonly uncommitted: { readonly total: number };
          readonly committed: { readonly total: number };
        };
      }
    | undefined,
): boolean {
  return (
    (changedFiles?.page?.uncommitted.total ??
      changedFiles?.uncommitted.length ??
      0) +
      (changedFiles?.page?.committed.total ??
        changedFiles?.committed.length ??
        0) +
      (changedFiles?.notices?.length ?? 0) >
    0
  );
}

function prPresent(context: ActivitySectionContext): boolean {
  const pr = context.snapshot?.prStatuses[context.worktreeLocalId];
  if (!pr) return false;
  return (
    (pr.number !== undefined && pr.number !== null) ||
    (pr.title !== undefined && pr.title !== '')
  );
}

function prCount(context: ActivitySectionContext): number {
  const pr = context.snapshot?.prStatuses[context.worktreeLocalId];
  if (!pr) return 0;
  if (pr.repos !== undefined && pr.repos.length > 0) {
    return countActivityPullRequests(pr.repos);
  }
  return prPresent(context) ? 1 : 0;
}

function prRefreshFailed(context: ActivitySectionContext): boolean {
  return (
    context.snapshot?.prStatuses[context.worktreeLocalId]?.refreshError !==
    undefined
  );
}

function prCreating(context: ActivitySectionContext): boolean {
  const pr = context.snapshot?.prStatuses[context.worktreeLocalId];
  if (!pr) return false;
  if (pr.creationProgress === null) return false;
  if (pr.creationProgress !== undefined) {
    return (
      pr.creationProgress.currentPhase !== 'done' &&
      pr.creationProgress.currentPhase !== 'error'
    );
  }
  return pr.creationPhase != null;
}

const ACTIVITY_SECTION_DESCRIPTORS: Record<
  ActivitySectionId,
  ActivitySectionDescriptor
> = {
  summary: {
    title: 'Summary',
    icon: <SummaryIcon />,
    subtitle: (context): ReactNode => {
      const summary = selectWorktreeItems(
        context.worktreeSummaries ?? context.snapshot?.worktreeSummaries,
        context.worktreeLocalId,
      )[0];
      if (summary?.generating === true) return 'Generating…';
      if (summary?.generatedAt)
        return `Updated ${formatRelativeTime(summary.generatedAt)}`;
      if (summary) return 'Summary available';
      return 'No summary yet';
    },
    collapsedIconColor: (context): CollapsedIconColor => {
      const summary = selectWorktreeItems(
        context.worktreeSummaries ?? context.snapshot?.worktreeSummaries,
        context.worktreeLocalId,
      )[0];
      return summary ? 'blue' : 'muted';
    },
    hasUsableData: (context): boolean =>
      selectWorktreeItems(
        context.worktreeSummaries ?? context.snapshot?.worktreeSummaries,
        context.worktreeLocalId,
      ).length > 0,
  },
  'changed-files': {
    title: 'Changed files',
    icon: <ChangesIcon />,
    subtitle: (context): ReactNode =>
      changedFilesHeaderSubtitle(changedFilesHeaderInput(context)),
    collapsedIconColor: (context): CollapsedIconColor =>
      changedFileCount(context) > 0 ? 'amber' : 'muted',
    hasUsableData: (context): boolean =>
      changedFilesHeaderHasContent(changedFilesHeaderInput(context)),
  },
  'pull-request': {
    title: 'Pull requests',
    icon: <GitPullRequestIcon />,
    subtitle: (context): ReactNode => {
      if (prCreating(context)) return 'Creating pull request…';
      const count = prCount(context);
      if (count > 0) return `${count} pull request${count === 1 ? '' : 's'}`;
      return prRefreshFailed(context) ? "Couldn't refresh" : 'No pull request';
    },
    collapsedIconColor: (context): CollapsedIconColor =>
      prCreating(context) || prCount(context) > 0 ? 'amber' : 'muted',
    hasUsableData: (context): boolean =>
      prCreating(context) || prCount(context) > 0 || prRefreshFailed(context),
  },
  'background-processes': {
    title: 'Agent background processes',
    icon: <ProcessIcon />,
    subtitle: (context): ReactNode =>
      backgroundTasksHeaderChrome(context.backgroundTasks).subtitle,
    collapsedIconColor: (context): CollapsedIconColor =>
      backgroundTasksHeaderChrome(context.backgroundTasks).collapsedIconColor,
    hasUsableData: (context): boolean => context.backgroundTasks.length > 0,
  },
  'mcp-servers': {
    title: 'MCP servers',
    icon: <McpServerIcon size="sm" />,
    subtitle: (context): ReactNode =>
      mcpPanelCardSubtitle({
        loading: false,
        serverCount: selectWorktreeItems(
          context.snapshot?.mcpServers,
          context.worktreeLocalId,
        ).length,
      }),
    collapsedIconColor: (context): CollapsedIconColor =>
      selectWorktreeItems(context.snapshot?.mcpServers, context.worktreeLocalId)
        .length > 0
        ? 'blue'
        : 'muted',
    hasUsableData: (context): boolean =>
      selectWorktreeItems(context.snapshot?.mcpServers, context.worktreeLocalId)
        .length > 0,
  },
  plans: {
    title: 'Plans',
    icon: <PlanModeIcon />,
    subtitle: (context): ReactNode => {
      const plans = selectWorktreeItems(
        context.snapshot?.plans,
        context.worktreeLocalId,
      );
      if (plans.length === 0) return 'No tracked plans yet';
      const visible = plans.filter((plan) => plan.hidden !== true).length;
      const hidden = plans.length - visible;
      return hidden > 0
        ? `${visible} tracked · ${hidden} hidden`
        : `${visible} tracked`;
    },
    collapsedIconColor: (context): CollapsedIconColor =>
      selectWorktreeItems(context.snapshot?.plans, context.worktreeLocalId)
        .length > 0
        ? 'blue'
        : 'muted',
    hasUsableData: (context): boolean =>
      selectWorktreeItems(context.snapshot?.plans, context.worktreeLocalId)
        .length > 0,
  },
  'pipeline-runs': {
    title: 'Workflow runs',
    icon: <PipelineIcon />,
    subtitle: (context): ReactNode => {
      const runs = selectWorktreeItems(
        context.snapshot?.pipelineRuns,
        context.worktreeLocalId,
      );
      if (runs.length === 0) return 'No workflow runs';
      const active = runs.filter((run) =>
        isActivePipelineStatus(run.status),
      ).length;
      return `${active} active, ${runs.length - active} completed`;
    },
    collapsedIconColor: (context): CollapsedIconColor => {
      const runs = selectWorktreeItems(
        context.snapshot?.pipelineRuns,
        context.worktreeLocalId,
      );
      const active = runs.filter((run) =>
        isActivePipelineStatus(run.status),
      ).length;
      return active > 0 ? 'amber' : runs.length > 0 ? 'blue' : 'muted';
    },
    hasUsableData: (context): boolean =>
      selectWorktreeItems(
        context.snapshot?.pipelineRuns,
        context.worktreeLocalId,
      ).length > 0,
  },
  cost: {
    title: 'Cost',
    icon: <CostIcon />,
    subtitle: (): ReactNode => null,
    collapsedIconColor: (): CollapsedIconColor => 'muted',
    hasUsableData: (): boolean => false,
  },
  scripts: {
    title: 'Scripts',
    icon: <RocketLaunchIcon size="sm" />,
    subtitle: (context): ReactNode => {
      const configured = new Set(
        selectWorktreeItems(
          context.snapshot?.scriptDescriptors,
          context.worktreeLocalId,
        ).map((descriptor) => descriptor.scriptKey),
      ).size;
      return configured > 0 ? `${configured} configured` : 'None configured';
    },
    collapsedIconColor: (context): CollapsedIconColor => {
      const configured = new Set(
        selectWorktreeItems(
          context.snapshot?.scriptDescriptors,
          context.worktreeLocalId,
        ).map((descriptor) => descriptor.scriptKey),
      ).size;
      const running = selectWorktreeItems(
        context.snapshot?.scriptRuns,
        context.worktreeLocalId,
      ).some((run) => isActivePipelineStatus(run.status));
      return running ? 'amber' : configured > 0 ? 'blue' : 'muted';
    },
    hasUsableData: (context): boolean =>
      selectWorktreeItems(
        context.snapshot?.scriptDescriptors,
        context.worktreeLocalId,
      ).length > 0 ||
      selectWorktreeItems(context.snapshot?.scriptRuns, context.worktreeLocalId)
        .length > 0,
  },
  hooks: {
    title: 'Hooks',
    icon: <HookIcon />,
    subtitle: (context): ReactNode => {
      const configured = new Set(
        selectWorktreeItems(
          context.snapshot?.hookDescriptors,
          context.worktreeLocalId,
        ).map((descriptor) => descriptor.hookKey),
      ).size;
      return configured > 0 ? `${configured} configured` : 'None configured';
    },
    collapsedIconColor: (context): CollapsedIconColor => {
      const configured = new Set(
        selectWorktreeItems(
          context.snapshot?.hookDescriptors,
          context.worktreeLocalId,
        ).map((descriptor) => descriptor.hookKey),
      ).size;
      const running = selectWorktreeItems(
        context.snapshot?.hookRuns,
        context.worktreeLocalId,
      ).some((run) => isActivePipelineStatus(run.status));
      return running ? 'amber' : configured > 0 ? 'blue' : 'muted';
    },
    hasUsableData: (context): boolean =>
      selectWorktreeItems(
        context.snapshot?.hookDescriptors,
        context.worktreeLocalId,
      ).length > 0 ||
      selectWorktreeItems(context.snapshot?.hookRuns, context.worktreeLocalId)
        .length > 0,
  },
  terminals: {
    title: 'Terminals',
    icon: <TerminalIcon />,
    subtitle: (context): ReactNode => {
      const count = selectWorktreeItems(
        context.snapshot?.terminalSessions,
        context.worktreeLocalId,
      ).length;
      return count === 0
        ? 'No terminals'
        : `${count} terminal${count === 1 ? '' : 's'}`;
    },
    collapsedIconColor: (context): CollapsedIconColor =>
      selectWorktreeItems(
        context.snapshot?.terminalSessions,
        context.worktreeLocalId,
      ).length > 0
        ? 'blue'
        : 'muted',
    hasUsableData: (context): boolean =>
      selectWorktreeItems(
        context.snapshot?.terminalSessions,
        context.worktreeLocalId,
      ).length > 0,
  },
  todo: {
    title: 'Agent tasks',
    icon: <TasksIcon />,
    subtitle: (context): ReactNode => {
      const items = context.todoItems;
      if (items.length === 0) return 'No agent tasks';
      const completed = items.filter(
        (item) => item.status === 'completed',
      ).length;
      const percentage = (completed / items.length) * 100;
      return (
        <div className="pt-1 flex items-center gap-2">
          <ProgressBar
            value={percentage}
            size="compact"
            className="flex-1"
            label={`${completed} of ${items.length} tasks completed`}
            hideLabel
          />
          <span className="text-2xs fg-secondary">
            {completed}/{items.length}
          </span>
        </div>
      );
    },
    collapsedIconColor: (context): CollapsedIconColor =>
      context.todoItems.length > 0 ? 'amber' : 'muted',
    hasUsableData: (context): boolean => context.todoItems.length > 0,
  },
};

export interface ActivitySectionMenuDescriptor {
  readonly title: string;
  readonly icon: ReactNode;
}

export function getActivitySectionDescriptor(
  id: string,
): ActivitySectionMenuDescriptor | undefined {
  if (!isActivitySectionId(id)) return undefined;
  const descriptor = ACTIVITY_SECTION_DESCRIPTORS[id];
  return { title: descriptor.title, icon: descriptor.icon };
}

export interface ActivityPanelHostActions {
  readonly onOpenCode?: (selection: RemoteControlCodeViewerSelection) => void;
  readonly onRevertFile?: (filePath: string) => void;
  readonly onRunScript?: (
    script: RemoteControlScriptDescriptor,
  ) => void | Promise<void>;
  readonly onCancelScript?: (
    run: RemoteControlScriptRunProjection,
  ) => void | Promise<void>;
  readonly onRunHook?: (hook: RemoteControlHookDescriptor) => void;
  readonly onCancelHook?: (run: RemoteControlHookRunProjection) => void;
  readonly onToggleHookPause?: (hook: RemoteControlHookDescriptor) => void;
  readonly onToggleAllHooksPause?: (paused: boolean) => void;
  readonly onReviewChanges?: () => void;
  readonly onRefreshSummary?: () => void;
  readonly onGetPlan?: PlansSectionProps['onGetPlan'];
  readonly onImplementPlan?: (plan: RemoteControlPlan) => void;
  readonly onRunPlanPipeline?: (plan: RemoteControlPlan) => void;
  readonly onOpenTerminal?: (
    terminal: RemoteControlTerminalSessionEntity,
  ) => void;
  readonly onLoadMoreChangedFiles?: (
    worktreeLocalId: string,
    group: RemoteControlChangedFilesGroup,
  ) => void;
  readonly onListDirectory?: (name: string) => void;
  readonly onSelectFileRoot?: (rootLocalId: string) => void;
}

export interface ScriptsSectionHostModel extends ScriptsSectionBodyProps {
  readonly supplementaryContent?: ReactNode;
}

export interface HooksSectionHostModel extends HooksSectionBodyProps {
  readonly supplementaryContent?: ReactNode;
}

export interface ChangedFilesSectionHostModel extends ChangedFilesSectionProps {
  readonly supplementaryContent?: ReactNode;
}

export interface ActivityPanelProps {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly selectedChatId?: string;
  readonly worktreeSummaries?: readonly RemoteControlWorktreeSummaryEntity[];
  readonly todoLists?: readonly RemoteControlChatTodoProjection[];
  readonly summaryRefreshEnabled?: boolean;
  readonly summaryGenerating?: boolean;
  readonly summaryGenerationFailed?: boolean;
  readonly scriptsSection?: ScriptsSectionHostModel;
  readonly hooksSection?: HooksSectionHostModel;
  readonly changedFilesSection?: ChangedFilesSectionHostModel;
  readonly loadingMoreChangedFiles?: Partial<
    Record<RemoteControlChangedFilesGroup, boolean>
  >;
  readonly backgroundTasksSection?: BackgroundTasksSectionHostModel;
  readonly onSelectFile?: (filePath: string) => void;
  readonly onRevertFile?: (filePath: string) => void;
  readonly fileTreeRootKey?: string;
  readonly fileRootLocalId?: string;
  readonly fileRoots?: readonly FilesTabRoot[];
  readonly activeFileRootLocalId?: string;
  readonly appManagedFileRootsLabel?: string;
  readonly fileTreeDir?: string;
  readonly filesEmptyState?: ReactNode;
  readonly filesStatusBar?: ReactNode;
  readonly filesNotice?: ReactNode;
  readonly filesDownloadNotice?: string;
  readonly onFilesReload?: () => void;
  readonly filesReloading?: boolean;
  readonly hydrating?: boolean;
  readonly filesLoading?: boolean;
  readonly onOpenFile?: (name: string) => void;
  readonly onOpenDirectory?: (name: string) => void;
  readonly onDownloadFile?: (relativePath: string) => void;
  readonly canDownloadFile?: (relativePath: string) => boolean;
  readonly downloadError?: string;
  readonly hostActions?: ActivityPanelHostActions;
  readonly showTerminals?: boolean;
  readonly testIds?: {
    readonly activityTab?: string;
    readonly filesTab?: string;
    readonly filesTree?: string;
    readonly filesRow?: string;
    readonly filesFolderRow?: string;
    readonly changedFileOpen?: string;
  };
  readonly touchTarget?: boolean;
  readonly reviewApprovalBrandName?: string;
  readonly onTabChange?: (tab: ActivityTab) => void;
  readonly sectionOverrides?: Readonly<
    Record<string, ActivityPanelSectionOverride | undefined>
  >;
  readonly extraSections?: readonly ActivityPanelExtraSection[];
  readonly hideTabs?: boolean;
  readonly layout?: 'stack' | 'card';
  readonly cardEmptyTitle?: string;
  readonly cardLayoutKind?: string;
  readonly sectionOrder?: readonly string[];
  readonly onSectionOrderChange?: (order: readonly string[]) => void;
  readonly sectionBodyOnly?: ActivitySectionId;
}

export type ActivitySectionBodyProps = Omit<
  ActivityPanelProps,
  | 'sectionBodyOnly'
  | 'hideTabs'
  | 'layout'
  | 'cardEmptyTitle'
  | 'cardLayoutKind'
  | 'sectionOrder'
  | 'onSectionOrderChange'
> & {
  readonly sectionId: ActivitySectionId;
};

export function ActivitySectionBody({
  sectionId,
  ...props
}: ActivitySectionBodyProps): JSX.Element {
  return <ActivityPanel {...props} sectionBodyOnly={sectionId} />;
}

export interface ActivityPanelSectionOverride {
  readonly body?: ReactNode | (() => ReactNode);
  readonly title?: ReactNode;
  readonly icon?: ReactNode;
  readonly subtitle?: ReactNode;
  readonly subtitleInline?: boolean;
  readonly subtitleGap?: SpaceRole;
  readonly headerAction?: ReactNode;
  readonly collapsedIconColor?: CollapsedIconColor;
  readonly hasContent?: boolean;
  readonly hasAction?: boolean;
  readonly actionCard?: boolean;
  readonly onAction?: () => void;
  readonly actionLabel?: string;
  readonly cardValue?: ReactNode;
  readonly hidden?: boolean;
  readonly defaultCollapsed?: boolean;
  readonly keepBodyMountedWhenCollapsed?: boolean;
  readonly expandRequest?: number;
  readonly dataTestId?: string;
}

export interface ActivityPanelExtraSection {
  readonly hiddenWhileMounted?: boolean;
  readonly actionLabel?: string;
  readonly cardValue?: ReactNode;
  readonly key: string;
  readonly title: ReactNode;
  readonly icon?: ReactNode;
  readonly subtitle?: ReactNode;
  readonly subtitleInline?: boolean;
  readonly subtitleGap?: SpaceRole;
  readonly headerAction?: ReactNode;
  readonly collapsedIconColor?: CollapsedIconColor;
  readonly hasContent?: boolean;
  readonly hasAction?: boolean;
  readonly actionCard?: boolean;
  readonly body: ReactNode | (() => ReactNode);
  readonly defaultCollapsed?: boolean;
  readonly keepBodyMountedWhenCollapsed?: boolean;
  readonly dataTestId?: string;
}

export interface ActivitySectionPresenceInput {
  readonly snapshot: SessionViewModel | null;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly selectedChatId?: string;
  readonly worktreeSummaries?: readonly RemoteControlWorktreeSummaryEntity[];
  readonly todoLists?: readonly RemoteControlChatTodoProjection[];
  readonly activitySectionIds?: readonly string[];
  readonly taskSummary?: boolean;
  readonly hydrating?: boolean;
  readonly costInsightsEnabled?: boolean;
  readonly showTerminals?: boolean;
  readonly summaryGenerating?: boolean;
  readonly summaryRefreshEnabled?: boolean;
  readonly summaryRefreshAvailable?: boolean;
  readonly changedFilesSection?: ChangedFilesSectionHostModel;
  readonly backgroundTasksSection?: BackgroundTasksSectionHostModel;
  readonly scriptsSection?: ScriptsSectionHostModel;
  readonly hooksSection?: HooksSectionHostModel;
  readonly sectionOverrides?: Readonly<
    Record<string, ActivityPanelSectionOverride | undefined>
  >;
  readonly extraSections?: readonly ActivityPanelExtraSection[];
}

function presenceWorkspaceType(
  input: ActivitySectionPresenceInput,
): ActivityWorkspaceType | undefined {
  return input.snapshot?.workspaces.find(
    (candidate) => candidate.localId === input.workspaceLocalId,
  )?.type;
}

function presenceSectionContext(
  input: ActivitySectionPresenceInput,
): ActivitySectionContext {
  const effectiveTodoLists = input.todoLists ?? input.snapshot?.todoLists;
  const todoItems =
    input.selectedChatId === undefined
      ? []
      : (effectiveTodoLists?.find(
          (todo) =>
            todo.workspaceLocalId === input.workspaceLocalId &&
            todo.worktreeLocalId === input.worktreeLocalId &&
            todo.chatId === input.selectedChatId &&
            todo.localId === input.selectedChatId,
        )?.items ?? []);
  return {
    snapshot: input.snapshot,
    backgroundTasks:
      input.backgroundTasksSection?.tasks ?? EMPTY_BACKGROUND_TASKS,
    worktreeSummaries:
      input.worktreeSummaries ?? input.snapshot?.worktreeSummaries,
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
    selectedChatId: input.selectedChatId,
    todoItems,
    hydrating: input.hydrating === true,
  };
}

export function activitySectionPresenceIds(
  input: ActivitySectionPresenceInput,
): string[] {
  const workspace = input.snapshot?.workspaces.find(
    (candidate) => candidate.localId === input.workspaceLocalId,
  );
  return Array.from(
    new Set([
      ...resolveActivitySectionOrder(workspace?.activitySectionOrder),
      ...(input.extraSections ?? []).map((section) => section.key),
      ...Object.keys(input.sectionOverrides ?? {}),
    ]),
  );
}

function sectionPassesGate(
  id: string,
  input: ActivitySectionPresenceInput,
): boolean {
  if (!isActivitySectionId(id)) {
    const isExtra =
      input.extraSections?.some((section) => section.key === id) === true;
    if (!isExtra && input.sectionOverrides?.[id] === undefined) {
      return false;
    }
  }
  if (id === 'cost' && input.costInsightsEnabled !== true) return false;
  if (input.sectionOverrides?.[id]?.hidden === true) return false;
  return isActivitySectionVisibleForTarget(id, presenceWorkspaceType(input), {
    activitySectionIds: input.activitySectionIds,
    taskSummary: input.taskSummary,
  });
}

function sectionRendersWith(
  id: string,
  input: ActivitySectionPresenceInput,
  context: ActivitySectionContext,
): boolean {
  if (!sectionPassesGate(id, input)) return false;
  if (id === 'terminals' && input.showTerminals === true) return true;
  const sectionOverride = input.sectionOverrides?.[id];
  if (sectionOverride?.hasContent !== undefined) {
    return (
      sectionOverride.hasContent ||
      sectionOverride.hasAction === true ||
      sectionOverride.headerAction != null
    );
  }
  const extra = input.extraSections?.find((section) => section.key === id);
  if (extra?.hasContent !== undefined) {
    return (
      extra.hasContent || extra.hasAction === true || extra.headerAction != null
    );
  }
  if (sectionOverride?.headerAction != null || extra?.headerAction != null) {
    return true;
  }
  if (sectionOverride?.body !== undefined || extra !== undefined) return true;
  if (id === 'summary') {
    return (
      input.summaryGenerating === true ||
      (input.summaryRefreshAvailable === true &&
        (input.summaryRefreshEnabled ?? true)) ||
      selectWorktreeItems(context.worktreeSummaries, input.worktreeLocalId)
        .length > 0
    );
  }
  if (id === 'changed-files' && input.changedFilesSection) {
    return changedFilesHaveContent(input.changedFilesSection.changedFiles);
  }
  if (id === 'scripts' && input.scriptsSection) {
    return input.scriptsSection.entries.length > 0;
  }
  if (id === 'hooks' && input.hooksSection) {
    return (
      input.hooksSection.entries.length > 0 ||
      input.hooksSection.unconfiguredWatchers.length > 0
    );
  }
  return isActivitySectionId(id)
    ? ACTIVITY_SECTION_DESCRIPTORS[id].hasUsableData(context)
    : false;
}

function sectionHasContentWith(
  id: string,
  input: ActivitySectionPresenceInput,
  context: ActivitySectionContext,
): boolean {
  if (!sectionPassesGate(id, input)) return false;
  const sectionOverride = input.sectionOverrides?.[id];
  if (sectionOverride?.hasContent !== undefined) {
    return sectionOverride.hasContent;
  }
  const extra = input.extraSections?.find((section) => section.key === id);
  if (extra?.hasContent !== undefined) return extra.hasContent;
  if (sectionOverride?.body !== undefined || extra !== undefined) return true;
  if (id === 'summary') {
    return (
      input.summaryGenerating === true ||
      selectWorktreeItems(context.worktreeSummaries, input.worktreeLocalId)
        .length > 0
    );
  }
  if (id === 'changed-files' && input.changedFilesSection) {
    return changedFilesHaveContent(input.changedFilesSection.changedFiles);
  }
  if (id === 'scripts' && input.scriptsSection) {
    return input.scriptsSection.entries.length > 0;
  }
  if (id === 'hooks' && input.hooksSection) {
    return (
      input.hooksSection.entries.length > 0 ||
      input.hooksSection.unconfiguredWatchers.length > 0
    );
  }
  return isActivitySectionId(id)
    ? ACTIVITY_SECTION_DESCRIPTORS[id].hasUsableData(context)
    : false;
}

export function activityPanelHasContent(
  input: ActivitySectionPresenceInput,
  order?: readonly string[],
): boolean {
  const context = presenceSectionContext(input);
  const ids = order ?? activitySectionPresenceIds(input);
  return ids.some((id) => sectionHasContentWith(id, input, context));
}

function RetainedBodySlot({
  node,
}: {
  readonly node: HTMLElement;
}): JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    host.appendChild(node);
    return (): void => {
      if (node.parentNode === host) host.removeChild(node);
    };
  }, [node]);
  return <div ref={hostRef} className="contents" />;
}

export function ActivityPanel({
  workspaceLocalId,
  worktreeLocalId,
  selectedChatId,
  worktreeSummaries,
  todoLists,
  summaryRefreshEnabled,
  summaryGenerating,
  summaryGenerationFailed,
  scriptsSection,
  hooksSection,
  changedFilesSection,
  loadingMoreChangedFiles,
  backgroundTasksSection,
  onSelectFile,
  onRevertFile,
  fileTreeRootKey,
  fileRootLocalId,
  fileRoots,
  activeFileRootLocalId,
  appManagedFileRootsLabel,
  fileTreeDir,
  filesEmptyState,
  filesStatusBar,
  filesNotice,
  filesDownloadNotice,
  onFilesReload,
  filesReloading,
  hydrating,
  filesLoading,
  onOpenFile,
  onOpenDirectory,
  onDownloadFile,
  canDownloadFile,
  downloadError,
  hostActions,
  showTerminals,
  testIds,
  touchTarget,
  reviewApprovalBrandName,
  onTabChange,
  sectionOverrides,
  extraSections = [],
  hideTabs = false,
  layout = 'stack',
  cardEmptyTitle,
  cardLayoutKind = 'default',
  sectionOrder,
  onSectionOrderChange,
  sectionBodyOnly,
}: ActivityPanelProps): JSX.Element {
  const context = useWorktreeActivity(worktreeLocalId);
  const worktree = layout === 'card' ? context : null;
  const [tab, setTab] = useState<ActivityTab>('activity');
  const [customOrder, setCustomOrder] = useState<readonly string[]>([]);
  const [expandedCardKeys, setExpandedCardKeys] = useState<ReadonlySet<string>>(
    () => new Set(worktree ? ['actions', 'pull-request', 'bot-work'] : []),
  );
  const retainedBodyNodesRef = useRef(new Map<string, HTMLElement>());
  const retainedBodyNode = (id: string): HTMLElement | null => {
    if (typeof document === 'undefined') return null;
    const existing = retainedBodyNodesRef.current.get(id);
    if (existing) return existing;
    const node = document.createElement('div');
    node.style.display = 'contents';
    retainedBodyNodesRef.current.set(id, node);
    return node;
  };
  const [cardActionKey, setCardActionKey] = useState<string | null>(null);
  const [actionBodiesMounted, setActionBodiesMounted] = useState(false);
  useEffect(() => {
    if (cardActionKey !== null) setCardActionKey(null);
  }, [cardActionKey]);
  const cardBody = (id: string, body: ReactNode): JSX.Element => (
    <ActivityCardActionContext.Provider
      value={{ runOnMount: cardActionKey === id }}
    >
      {body}
    </ActivityCardActionContext.Provider>
  );
  const toggleCardSection = (key: string): void => {
    setExpandedCardKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const handleTabChange = (nextTab: ActivityTab): void => {
    setTab(nextTab);
    onTabChange?.(nextTab);
  };
  const capabilities = useCapabilities();
  const { activitySectionIds, taskSummary } =
    useWorkspaceCapabilities(workspaceLocalId);
  const snapshot = useActivityStore((state) => state.snapshot);
  const workspace = snapshot?.workspaces.find(
    (candidate) => candidate.localId === workspaceLocalId,
  );
  const worktreeChangedFiles = snapshot?.changedFiles[worktreeLocalId];
  const showChangedFileRepoNames =
    workspace?.type === 'multi-repo' ||
    new Set(
      [
        ...(worktreeChangedFiles?.uncommitted ?? []),
        ...(worktreeChangedFiles?.committed ?? []),
      ].flatMap((file) => (file.repoId === undefined ? [] : [file.repoId])),
    ).size > 1;
  const override = useActivityStore(
    (state) => state.sectionOrderOverrides[workspaceLocalId],
  );
  // eslint-disable-next-line @typescript-eslint/unbound-method -- closure-based zustand action, safe detached.
  const setSectionOrder = useActivityStore((state) => state.setSectionOrder);

  const storedOrder = useMemo<string[]>(() => {
    if (override) {
      return [...override];
    }
    return resolveActivitySectionOrder(workspace?.activitySectionOrder);
  }, [override, workspace]);
  const availableKeys = useMemo(
    () =>
      Array.from(
        new Set([
          ...storedOrder,
          ...extraSections.map((section) => section.key),
        ]),
      ),
    [extraSections, storedOrder],
  );
  const order = useMemo<string[]>(() => {
    if (!sectionOrder) return availableKeys;
    const available = new Set(availableKeys);
    const controlled = sectionOrder.filter((key) => available.has(key));
    const controlledSet = new Set(controlled);
    return [
      ...controlled,
      ...availableKeys.filter((key) => !controlledSet.has(key)),
    ];
  }, [availableKeys, sectionOrder]);
  const terminals = selectWorktreeItems(
    snapshot?.terminalSessions,
    worktreeLocalId,
  );
  const effectiveWorktreeSummaries =
    worktreeSummaries ?? snapshot?.worktreeSummaries;
  const effectiveTodoLists = todoLists ?? snapshot?.todoLists;
  const presenceInput: ActivitySectionPresenceInput = {
    snapshot,
    workspaceLocalId,
    worktreeLocalId,
    selectedChatId,
    worktreeSummaries: effectiveWorktreeSummaries,
    todoLists: effectiveTodoLists,
    activitySectionIds,
    taskSummary,
    hydrating,
    costInsightsEnabled: capabilities.costInsights === true,
    showTerminals,
    summaryGenerating,
    summaryRefreshEnabled,
    summaryRefreshAvailable: hostActions?.onRefreshSummary !== undefined,
    changedFilesSection,
    backgroundTasksSection,
    scriptsSection,
    hooksSection,
    sectionOverrides,
    extraSections,
  };
  const sectionContext: ActivitySectionContext =
    presenceSectionContext(presenceInput);
  const todoItems = sectionContext.todoItems;
  const selectChangedFile =
    hostActions?.onOpenCode ??
    (onSelectFile
      ? (selection: RemoteControlCodeViewerSelection): void =>
          onSelectFile(selection.title)
      : undefined);
  const visibleOrder = order.filter((id) =>
    sectionRendersWith(id, presenceInput, sectionContext),
  );
  const hiddenWhileMounted = visibleOrder.filter(
    (id) =>
      extraSections.find((section) => section.key === id)
        ?.hiddenWhileMounted === true,
  );
  const resolveSectionSubtitle = (id: string): ReactNode => {
    const sectionOverride = sectionOverrides?.[id];
    if (sectionOverride?.subtitle !== undefined)
      return sectionOverride.subtitle;
    const extra = extraSections.find((section) => section.key === id);
    if (extra?.subtitle !== undefined) return extra.subtitle;
    return isActivitySectionId(id)
      ? ACTIVITY_SECTION_DESCRIPTORS[id].subtitle(sectionContext)
      : undefined;
  };
  const cardRowValue = (id: string): ReactNode => {
    const hostValue =
      sectionOverrides?.[id]?.cardValue ??
      extraSections.find((section) => section.key === id)?.cardValue;
    if (hostValue !== undefined) return hostValue;
    if (id === 'todo') {
      if (todoItems.length === 0) return undefined;
      const completed = todoItems.filter(
        (item) => item.status === 'completed',
      ).length;
      return `${completed}/${todoItems.length}`;
    }
    const subtitle = resolveSectionSubtitle(id);
    return typeof subtitle === 'string' && subtitle !== ''
      ? subtitle
      : undefined;
  };
  const cardContentKeys = visibleOrder.filter(
    (id) =>
      !hiddenWhileMounted.includes(id) &&
      sectionHasContentWith(id, presenceInput, sectionContext),
  );
  const cardValueTexts: Record<string, string> = {};
  for (const id of cardContentKeys) {
    const value = cardRowValue(id);
    if (typeof value === 'string') cardValueTexts[id] = value;
  }
  const cardSettle = useActivityCardSettle({
    enabled: layout === 'card',
    taskKey: `${workspaceLocalId}/${worktreeLocalId}/${selectedChatId ?? ''}`,
    kind: cardLayoutKind,
    renderable: visibleOrder,
    contentKeys: cardContentKeys,
    valueTexts: cardValueTexts,
    hydrating: hydrating === true,
  });

  const alignment = useSectionAlignment();
  const sensors = useSensors(
    useSensor(PointerSensor, {
      activationConstraint: ACTIVITY_POINTER_DRAG_ACTIVATION_CONSTRAINT,
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const reorderSections = (activeId: string, overId: string): void => {
    if (
      activeId === overId ||
      !visibleOrder.includes(activeId) ||
      !visibleOrder.includes(overId)
    ) {
      return;
    }
    const oldIndex = visibleOrder.indexOf(activeId);
    const newIndex = visibleOrder.indexOf(overId);
    if (oldIndex < 0 || newIndex < 0) {
      return;
    }
    const nextOrder = mergeVisibleOrder(
      order,
      arrayMove(visibleOrder, oldIndex, newIndex),
    );
    if (onSectionOrderChange) {
      onSectionOrderChange(nextOrder);
      return;
    }
    setSectionOrder(workspaceLocalId, nextOrder);
  };

  const handleDragEnd = ({ active, over }: DragEndEvent): void => {
    if (over) reorderSections(String(active.id), String(over.id));
  };

  const renderSectionBody = (id: ActivitySectionId): ReactNode => {
    if (
      hydrating &&
      !ACTIVITY_SECTION_DESCRIPTORS[id].hasUsableData({
        ...sectionContext,
        hydrating: true,
      })
    ) {
      return <ActivitySectionSkeleton id={id} />;
    }
    switch (id) {
      case 'summary': {
        const projectedSummary = selectWorktreeItems(
          effectiveWorktreeSummaries,
          worktreeLocalId,
        )[0];
        if (!projectedSummary) return null;
        const projectedGenerating = projectedSummary.generating === true;
        return (
          <SummarySectionBody
            {...remoteControlSummaryToSectionBodyProps(projectedSummary)}
            generating={summaryGenerating ?? projectedGenerating}
            refreshEnabled={
              summaryRefreshEnabled ??
              hostActions?.onRefreshSummary !== undefined
            }
            onRefresh={hostActions?.onRefreshSummary}
          />
        );
      }
      case 'changed-files':
        if (changedFilesSection) {
          const { supplementaryContent, ...bodyProps } = changedFilesSection;
          return (
            <>
              <ChangedFilesSection {...bodyProps} />
              {supplementaryContent}
            </>
          );
        }
        {
          const changedFiles = snapshot?.changedFiles[worktreeLocalId];
          const page = changedFiles?.page;
          const hasMore = page
            ? {
                uncommitted: page.uncommitted.nextCursor !== undefined,
                committed: page.committed.nextCursor !== undefined,
              }
            : undefined;
          return (
            <ChangedFilesSection
              changedFiles={changedFiles}
              canRevert={capabilities.fileSystemAccess === 'read-write'}
              workspaceLocalId={workspaceLocalId}
              worktreeLocalId={worktreeLocalId}
              showRepoName={showChangedFileRepoNames}
              hasMore={hasMore}
              loadingMore={loadingMoreChangedFiles}
              onLoadMore={
                hostActions?.onLoadMoreChangedFiles
                  ? (group): void =>
                      hostActions.onLoadMoreChangedFiles?.(
                        worktreeLocalId,
                        group,
                      )
                  : undefined
              }
              onSelectFile={selectChangedFile}
              onRevertFile={
                (hostActions?.onRevertFile ?? onRevertFile)
                  ? (row): void => {
                      const revert = hostActions?.onRevertFile ?? onRevertFile;
                      revert?.(row.filePath);
                    }
                  : undefined
              }
              openDataTestId={testIds?.changedFileOpen}
            />
          );
        }
      case 'pull-request':
        return (
          <PullRequestSection
            prStatus={snapshot?.prStatuses[worktreeLocalId]}
            {...(reviewApprovalBrandName === undefined
              ? {}
              : {
                  reviewApproval: {
                    runOwner: reviewApprovalRunOwnerOfWorkspace(
                      snapshot?.workspaces.find(
                        (workspace) => workspace.localId === workspaceLocalId,
                      )?.owner,
                    ),
                    brandName: reviewApprovalBrandName,
                  },
                })}
          />
        );
      case 'plans':
        return (
          <PlansSection
            key={JSON.stringify([workspaceLocalId, worktreeLocalId])}
            plans={selectWorktreeItems(snapshot?.plans, worktreeLocalId)}
            onGetPlan={hostActions?.onGetPlan}
            onImplementPlan={hostActions?.onImplementPlan}
            onRunPlanPipeline={hostActions?.onRunPlanPipeline}
          />
        );
      case 'pipeline-runs':
        return (
          <PipelineRunsSection
            runs={selectWorktreeItems(snapshot?.pipelineRuns, worktreeLocalId)}
          />
        );
      case 'cost':
        return null;
      case 'scripts': {
        if (scriptsSection) {
          const { supplementaryContent, ...bodyProps } = scriptsSection;
          return (
            <>
              <ScriptsSectionBody
                {...bodyProps}
                separateLaunch={Boolean(worktree)}
              />
              {supplementaryContent}
            </>
          );
        }
        const runs = selectWorktreeItems(snapshot?.scriptRuns, worktreeLocalId);
        const descriptors = selectWorktreeItems(
          snapshot?.scriptDescriptors,
          worktreeLocalId,
        );
        const model = remoteControlScriptsToSectionModel(descriptors, runs);
        const descriptorsByKey = new Map(
          descriptors.map((descriptor) => [descriptor.scriptKey, descriptor]),
        );
        const latestRuns = latestRunsByKey<RemoteControlScriptRunProjection>(
          runs,
          (run) => run.scriptKey,
        );
        return (
          <ScriptsSectionBody
            identityKey={`${workspaceLocalId}/${worktreeLocalId}`}
            separateLaunch={Boolean(worktree)}
            entries={model.entries}
            runs={model.runs}
            onRun={
              hostActions?.onRunScript
                ? (entry): Promise<void> => {
                    const descriptor = descriptorsByKey.get(
                      entry.script.scriptKey,
                    );
                    return Promise.resolve().then((): void | Promise<void> => {
                      if (descriptor !== undefined) {
                        return hostActions.onRunScript?.(descriptor);
                      }
                    });
                  }
                : undefined
            }
            onStop={
              hostActions?.onCancelScript
                ? (scriptKey): void | Promise<void> => {
                    const run = latestRuns.get(scriptKey);
                    if (run !== undefined) {
                      return hostActions.onCancelScript?.(run);
                    }
                  }
                : undefined
            }
            groupWorkspaceLifecycles={false}
          />
        );
      }
      case 'hooks': {
        if (hooksSection) {
          const { supplementaryContent, ...bodyProps } = hooksSection;
          return (
            <>
              {(bodyProps.entries.length > 0 ||
                bodyProps.unconfiguredWatchers.length > 0) && (
                <HooksSectionBody {...bodyProps} />
              )}
              {supplementaryContent}
            </>
          );
        }
        const runs = selectWorktreeItems(snapshot?.hookRuns, worktreeLocalId);
        const descriptors = selectWorktreeItems(
          snapshot?.hookDescriptors,
          worktreeLocalId,
        );
        const model = remoteControlHooksToSectionModel(descriptors, runs);
        const descriptorsByKey = new Map(
          descriptors.map((descriptor) => [descriptor.hookKey, descriptor]),
        );
        const latestRuns = latestRunsByKey<RemoteControlHookRunProjection>(
          runs,
          (run) => run.hookKey,
        );
        return (
          <HooksSectionBody
            identityKey={`${workspaceLocalId}/${worktreeLocalId}`}
            entries={model.entries}
            runs={model.runs}
            unconfiguredWatchers={model.unconfiguredWatchers}
            onRun={
              hostActions?.onRunHook
                ? (entry): Promise<void> => {
                    const descriptor = descriptorsByKey.get(entry.hook.hookKey);
                    return Promise.resolve().then((): void => {
                      if (descriptor !== undefined) {
                        return hostActions.onRunHook?.(descriptor);
                      }
                    });
                  }
                : undefined
            }
            onStop={
              hostActions?.onCancelHook
                ? (hookKey): void => {
                    const run = latestRuns.get(hookKey);
                    if (run !== undefined) {
                      hostActions.onCancelHook?.(run);
                    }
                  }
                : undefined
            }
            onTogglePause={
              hostActions?.onToggleHookPause
                ? (hookKey): void => {
                    const descriptor = descriptorsByKey.get(hookKey);
                    if (descriptor !== undefined) {
                      hostActions.onToggleHookPause?.(descriptor);
                    }
                  }
                : undefined
            }
            renderOutputModal={undefined}
          />
        );
      }
      case 'background-processes': {
        const tasks = backgroundTasksSection?.tasks ?? EMPTY_BACKGROUND_TASKS;
        return (
          <>
            {tasks.length > 0 ? (
              <BackgroundTasksList
                tasks={tasks}
                actions={backgroundTasksSection?.actions}
              />
            ) : (
              <ItemListSection
                dataTestId="activity-background"
                emptyLabel="No background processes."
                items={[]}
              />
            )}
            {backgroundTasksSection?.supplementaryContent}
          </>
        );
      }
      case 'mcp-servers':
        return (
          <McpServersSectionBody
            servers={selectWorktreeItems(
              snapshot?.mcpServers,
              worktreeLocalId,
            ).map(remoteControlMcpServerToSectionItem)}
            warnings={[]}
            loading={false}
            error={null}
            connectingKey={null}
            showProxyToggle={false}
            brandAppName=""
            proxyLogo={null}
            emptyLabel="No MCP servers."
          />
        );
      case 'todo':
        return <TodoSectionBody items={todoItems} resetKey={selectedChatId} />;
      case 'terminals':
        return (
          <ItemListSection
            dataTestId="activity-terminals"
            emptyLabel="No terminals."
            items={terminals.map((terminal) => ({
              key: terminal.localId,
              label: terminal.title ?? terminal.cwd ?? 'Terminal',
              status: terminal.running ? 'running' : 'exited',
              detail: terminal.buffer,
              actionLabel: 'Open',
              onAction: hostActions?.onOpenTerminal
                ? (): void => hostActions.onOpenTerminal?.(terminal)
                : undefined,
            }))}
          />
        );
      default:
        id satisfies never;
        return null;
    }
  };

  const renderBody = (id: string): ReactNode => {
    const overrideBody = sectionOverrides?.[id]?.body;
    if (overrideBody !== undefined) {
      return typeof overrideBody === 'function' ? overrideBody() : overrideBody;
    }
    const extra = extraSections.find((section) => section.key === id);
    if (extra) {
      return typeof extra.body === 'function' ? extra.body() : extra.body;
    }
    return isActivitySectionId(id) ? renderSectionBody(id) : null;
  };

  if (sectionBodyOnly !== undefined) {
    return <>{renderSectionBody(sectionBodyOnly)}</>;
  }

  const defaultHeaderActionFor = (id: string): ReactNode => {
    if (id === 'hooks' && hostActions?.onToggleAllHooksPause) {
      const hooks = selectWorktreeItems(
        snapshot?.hookDescriptors,
        worktreeLocalId,
      );
      if (hooks.length === 0) return undefined;
      const allPaused = hooks.every((hook) => hook.paused === true);
      return (
        <PauseToggleButton
          paused={allPaused}
          onClick={(): void => hostActions.onToggleAllHooksPause?.(!allPaused)}
          label={allPaused ? 'Resume all hooks' : 'Pause all hooks'}
        />
      );
    }
    if (id === 'changed-files' && hostActions?.onReviewChanges) {
      const changedFiles = snapshot?.changedFiles[worktreeLocalId];
      const hasChanges =
        (changedFiles?.uncommitted.length ?? 0) +
          (changedFiles?.committed.length ?? 0) >
        0;
      if (!hasChanges) return undefined;
      return (
        <HeaderActionButton
          iconOnly
          data-testid="review-changes-button"
          aria-label="Review changes"
          onClick={(event): void => {
            event.stopPropagation();
            hostActions.onReviewChanges?.();
          }}
        >
          <EyeIcon size={16} />
        </HeaderActionButton>
      );
    }
    if (id === 'summary' && hostActions?.onRefreshSummary) {
      const summary = selectWorktreeItems(
        effectiveWorktreeSummaries,
        worktreeLocalId,
      )[0];
      const snapshotGenerating = summary?.generating === true;
      const generating = summaryGenerating ?? snapshotGenerating;
      const refreshEnabled = summaryRefreshEnabled ?? true;
      if (layout === 'card') {
        if (!summaryGenerationFailed || generating || !refreshEnabled)
          return undefined;
        return (
          <>
            <ActivityCardText>Couldn't generate the summary.</ActivityCardText>
            <ActivityCardShowMore onClick={hostActions.onRefreshSummary}>
              Try again
            </ActivityCardShowMore>
          </>
        );
      }
      if (!refreshEnabled && !generating) return undefined;
      return (
        <RefreshButton
          onClick={hostActions.onRefreshSummary}
          disabled={!refreshEnabled || generating}
          busy={generating}
          ariaLabel={generating ? 'Refreshing summary' : 'Refresh summary'}
        />
      );
    }
    return undefined;
  };
  const resolveSectionChrome = (
    id: string,
  ): {
    readonly title: ReactNode;
    readonly icon: ReactNode;
    readonly subtitle: ReactNode;
    readonly headerAction: ReactNode;
  } => {
    const extra = extraSections.find((section) => section.key === id);
    const sectionOverride = sectionOverrides?.[id];
    const descriptor = isActivitySectionId(id)
      ? ACTIVITY_SECTION_DESCRIPTORS[id]
      : undefined;
    return {
      title:
        sectionOverride?.title ??
        extra?.title ??
        (isActivitySectionId(id) ? ACTIVITY_SECTION_DESCRIPTORS[id].title : id),
      icon: sectionOverride?.icon ?? extra?.icon ?? descriptor?.icon ?? null,
      subtitle: resolveSectionSubtitle(id),
      headerAction:
        sectionOverride?.headerAction !== undefined
          ? sectionOverride.headerAction
          : extra?.headerAction !== undefined
            ? extra.headerAction
            : defaultHeaderActionFor(id),
    };
  };

  const renderActivityCard = (): JSX.Element => {
    const retainedBodies = new Map<string, HTMLElement>();
    for (const id of visibleOrder) {
      const retained =
        hiddenWhileMounted.includes(id) ||
        (sectionOverrides?.[id]?.keepBodyMountedWhenCollapsed ??
          extraSections.find((section) => section.key === id)
            ?.keepBodyMountedWhenCollapsed) === true;
      const node = retained ? retainedBodyNode(id) : null;
      if (node) retainedBodies.set(id, node);
    }
    const rows: ActivityCardRow[] = visibleOrder
      .filter(
        (id) =>
          !cardSettle.loading &&
          (!hiddenWhileMounted.includes(id) || cardSettle.pending.has(id)),
      )
      .map((id): ActivityCardRow => {
        const chrome = resolveSectionChrome(id);
        const hasContent = sectionHasContentWith(
          id,
          presenceInput,
          sectionContext,
        );
        const waiting = cardSettle.pending.has(id);
        const liveValue = hasContent ? cardRowValue(id) : undefined;
        const value =
          liveValue ?? (waiting ? cardSettle.values[id] : undefined);
        const pending = !hasContent && waiting;
        const block = ACTIVITY_CARD_SETUP_SECTIONS.has(id) ? 'setup' : 'work';
        const group: ActivityCardRowGroup =
          hasContent || pending ? block : 'add';
        const actionTitle =
          hasContent || pending
            ? undefined
            : (sectionOverrides?.[id]?.actionLabel ??
              extraSections.find((section) => section.key === id)?.actionLabel);
        const name = ACTIVITY_CARD_TITLES[id] ?? chrome.title;
        return {
          key: id,
          group,
          block,
          label: typeof name === 'string' ? name : id,
          title: actionTitle ?? name,
          icon: chrome.icon,
          value,
          headerAction:
            hasContent && !waiting ? chrome.headerAction : undefined,
          renderBody: (): ReactNode => {
            const node = retainedBodies.get(id);
            return node ? (
              <RetainedBodySlot node={node} />
            ) : (
              cardBody(id, renderBody(id))
            );
          },
          onActivate: pending
            ? (): void => undefined
            : hasContent
              ? undefined
              : sectionOverrides?.[id]?.onAction,
          pending: waiting && value === undefined && cardSettle.guessed,
          bodyIsAction:
            !hasContent &&
            !pending &&
            (sectionOverrides?.[id]?.actionCard ??
              extraSections.find((section) => section.key === id)
                ?.actionCard) === true,
        };
      });
    if (worktree && !cardSettle.loading) {
      const scripts = rows.find((row) => row.key === 'scripts');
      if (scripts && scripts.group !== 'add')
        rows.splice(rows.indexOf(scripts), 1);
      const pr = rows.find(
        (row) => row.key === 'pull-request' && row.group !== 'add',
      );
      if (pr) rows.splice(rows.indexOf(pr), 1);
      const pullRequests: ActivityCardRow | undefined = pr && {
        ...pr,
        renderBody: () => (
          <>
            {pr.renderBody()}
            {worktree.pullRequestActions}
          </>
        ),
      };
      const changes = rows.find((row) => row.key === 'changed-files');
      if (
        changes &&
        changes.group !== 'add' &&
        !cardSettle.pending.has(changes.key) &&
        worktree.onViewChanges
      ) {
        const body = changes.renderBody;
        rows[rows.indexOf(changes)] = {
          ...changes,
          renderBody: (): JSX.Element => (
            <>
              {body()}
              <ActivityCardShowMore onClick={worktree.onViewChanges}>
                View all changes
              </ActivityCardShowMore>
            </>
          ),
        };
      }
      const environment: ActivityCardRow = {
        key: 'environment',
        label: 'Environment',
        title: 'Environment',
        icon: null,
        value: expandedCardKeys.has('environment') ? null : worktree.branch,
        group: 'work',
        block: 'work',
        renderBody: () => <EnvironmentRows {...worktree} />,
        headerAction: worktree.projectSettings,
      };
      const actions: ActivityCardRow = {
        key: 'actions',
        label: 'Actions',
        title: 'Actions',
        icon: null,
        group: 'work',
        block: 'work',
        headerAction: scripts?.headerAction,
        renderBody: () => (
          <>
            <WorkspaceActions {...worktree} />
            {!pr && worktree.pullRequestActions}
            {scripts && scripts.group !== 'add' ? scripts.renderBody() : null}
          </>
        ),
      };
      rows.unshift(
        ...(worktree.botActivity
          ? worktree.botActivity.work
            ? [worktree.botActivity.work]
            : []
          : [environment]),
        ...(pullRequests ? [pullRequests] : []),
        ...(worktree.actions ||
        worktree.pins?.length ||
        scripts ||
        (!pr && worktree.pullRequestActions)
          ? [actions]
          : []),
      );
      if (customOrder.length) {
        const rank = (row: ActivityCardRow): number => {
          const index = customOrder.indexOf(row.key);
          return index < 0 ? customOrder.length : index;
        };
        rows.sort((a, b) => rank(a) - rank(b));
      }
    }
    const reorderCard = (active: string, over: string): void => {
      if (!worktree) {
        reorderSections(active, over);
        return;
      }
      const keys = rows.map((row) => row.key);
      const from = keys.indexOf(active);
      const to = keys.indexOf(over);
      if (from < 0 || to < 0 || from === to) return;
      const next = arrayMove(keys, from, to);
      setCustomOrder(next);
      const persisted = mergeVisibleOrder(
        order,
        next.filter((id) => visibleOrder.includes(id)),
      );
      if (onSectionOrderChange) onSectionOrderChange(persisted);
      else setSectionOrder(workspaceLocalId, persisted);
    };
    const parked = [...retainedBodies].filter(
      ([id]) => hiddenWhileMounted.includes(id) || !expandedCardKeys.has(id),
    );
    return (
      <div className="min-w-0" data-testid="activity-card-panel">
        <ActivityCardView
          header={worktree?.botActivity?.header}
          rows={rows}
          expandedKeys={expandedCardKeys}
          onToggleExpanded={toggleCardSection}
          onReorder={reorderCard}
          {...(cardEmptyTitle === undefined
            ? {}
            : { emptyTitle: cardEmptyTitle })}
          loading={cardSettle.loading}
          onRunAction={setCardActionKey}
          onMoreOpen={(): void => setActionBodiesMounted(true)}
        />
        {parked.map(([id, node]) => (
          <div key={id} hidden>
            <RetainedBodySlot node={node} />
          </div>
        ))}
        {rows
          .filter(
            (row) =>
              actionBodiesMounted &&
              row.group === 'add' &&
              row.bodyIsAction === true &&
              row.onActivate === undefined &&
              !retainedBodies.has(row.key),
          )
          .map((row) => (
            <div key={row.key} hidden>
              {cardBody(row.key, renderBody(row.key))}
            </div>
          ))}
        {[...retainedBodies].map(([id, node]) =>
          createPortal(
            <ActivityCardStyle>
              {cardBody(id, renderBody(id))}
            </ActivityCardStyle>,
            node,
            id,
          ),
        )}
        {typeof document === 'undefined'
          ? hiddenWhileMounted.map((id) => (
              <div key={id} hidden>
                {renderBody(id)}
              </div>
            ))
          : null}
      </div>
    );
  };

  const renderActivityStack = (): JSX.Element =>
    visibleOrder.length === 0 ? (
      <div className="flex min-h-0 flex-1" data-testid="activity-list-empty">
        <EmptyState title="No activity yet" tone="quiet" titleWeight="normal" />
      </div>
    ) : (
      <OverlayScrollArea
        className="min-h-0 flex-1"
        contentClassName="p-3"
        viewportProps={{ 'data-testid': 'activity-list' }}
      >
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={alignment.onDragStart}
          onDragOver={alignment.onDragOver}
          autoScroll={VERTICAL_AUTO_SCROLL}
          onDragEnd={handleDragEnd}
        >
          <SortableContext
            items={visibleOrder.filter(
              (id) =>
                !extraSections.find((section) => section.key === id)
                  ?.hiddenWhileMounted,
            )}
            strategy={verticalListSortingStrategy}
          >
            <Stack gap="inline">
              {visibleOrder.map((id) => {
                const extra = extraSections.find(
                  (section) => section.key === id,
                );
                const sectionOverride = sectionOverrides?.[id];
                const descriptor = isActivitySectionId(id)
                  ? ACTIVITY_SECTION_DESCRIPTORS[id]
                  : undefined;
                const chrome = resolveSectionChrome(id);
                const hasExpandableContent =
                  sectionOverride?.hasContent ?? extra?.hasContent ?? true;
                return (
                  <SortableSection
                    key={id}
                    id={id}
                    hiddenWhileMounted={extra?.hiddenWhileMounted}
                    title={chrome.title}
                    icon={chrome.icon}
                    subtitle={chrome.subtitle}
                    subtitleInline={
                      sectionOverride?.subtitleInline ?? extra?.subtitleInline
                    }
                    subtitleGap={
                      sectionOverride?.subtitleGap ?? extra?.subtitleGap
                    }
                    headerAction={chrome.headerAction}
                    collapsedIconColor={
                      sectionOverride?.collapsedIconColor ??
                      extra?.collapsedIconColor ??
                      descriptor?.collapsedIconColor(sectionContext) ??
                      'muted'
                    }
                    defaultCollapsed={
                      sectionOverride?.defaultCollapsed ??
                      extra?.defaultCollapsed ??
                      id === 'terminals'
                    }
                    collapsible={hasExpandableContent}
                    keepBodyMountedWhenCollapsed={
                      sectionOverride?.keepBodyMountedWhenCollapsed ??
                      extra?.keepBodyMountedWhenCollapsed
                    }
                    expandRequest={sectionOverride?.expandRequest}
                    actionCard={
                      sectionOverride?.actionCard ?? extra?.actionCard
                    }
                    dataTestId={
                      sectionOverride?.dataTestId ?? extra?.dataTestId
                    }
                  >
                    {renderBody(id)}
                  </SortableSection>
                );
              })}
            </Stack>
          </SortableContext>
        </DndContext>
      </OverlayScrollArea>
    );

  const tabs = testIds
    ? TABS.map((item) => ({
        ...item,
        dataTestId:
          item.id === 'activity'
            ? (testIds.activityTab ?? item.dataTestId)
            : (testIds.filesTab ?? item.dataTestId),
      }))
    : TABS;
  if (layout === 'card') return renderActivityCard();

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="activity-panel">
      {!hideTabs && (
        <RailTabBar
          tabs={tabs}
          activeTab={tab}
          onTabChange={handleTabChange}
          touchTarget={touchTarget}
        />
      )}
      {hideTabs || tab === 'activity' ? (
        renderActivityStack()
      ) : (
        <div className="min-h-0 flex-1">
          <FilesTab
            entries={
              fileTreeRootKey ? (snapshot?.fileTree[fileTreeRootKey] ?? []) : []
            }
            loading={
              filesEmptyState === undefined &&
              filesStatusBar === undefined &&
              (hydrating === true ||
                filesLoading === true ||
                (fileTreeRootKey !== undefined &&
                  snapshot?.fileTree[fileTreeRootKey] === undefined))
            }
            onOpenFile={onOpenFile}
            onOpenDirectory={hostActions?.onListDirectory ?? onOpenDirectory}
            onDownloadFile={onDownloadFile}
            canDownloadFile={canDownloadFile}
            downloadError={downloadError}
            workspaceLocalId={workspaceLocalId}
            worktreeLocalId={worktreeLocalId}
            fileRootLocalId={fileRootLocalId}
            roots={fileRoots}
            activeRootLocalId={activeFileRootLocalId}
            appManagedRootsLabel={appManagedFileRootsLabel}
            onSelectRoot={hostActions?.onSelectFileRoot}
            currentDir={fileTreeDir}
            emptyState={filesEmptyState}
            statusBar={filesStatusBar}
            notice={filesNotice}
            downloadNotice={filesDownloadNotice}
            onReload={onFilesReload}
            reloading={filesReloading}
            truncated={
              fileTreeRootKey === undefined
                ? false
                : snapshot?.fileTreeTruncated?.[fileTreeRootKey] === true
            }
            onSelectFile={hostActions?.onOpenCode}
            dataTestId={testIds?.filesTree}
            rowDataTestId={testIds?.filesRow}
            folderRowDataTestId={testIds?.filesFolderRow}
            touchTarget={touchTarget}
          />
        </div>
      )}
    </div>
  );
}
