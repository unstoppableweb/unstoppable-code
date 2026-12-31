/* eslint-disable react-refresh/only-export-components */
import { ChatPluginsSection } from './ChatPluginsSection';
import {
  CloudWorkspaceFilesSection,
  useCloudWorkspaceFilesHeaderChrome,
} from './CloudWorkspaceFilesSection';
import { lazy, Suspense, type JSX, useCallback, useMemo } from 'react';
import type { McpServersSectionItem } from '@canopy/ui-app';
import {
  useOrganizationLayer,
  useOrganizationLayerStore,
} from '@/stores/organizationLayerStore';
import { sharedConnectionRows } from '@/components/mcp/sharedConnectionRows';
import {
  AttachmentIcon,
  CognitionIcon,
  EditBigIcon,
  ChangesIcon,
  GitPullRequestIcon,
  HookIcon,
  McpServerIcon,
  PluginsIcon,
  NoteIcon,
  PipelineIcon,
  PlansIcon,
  ProcessIcon,
  RocketLaunchIcon,
  SummaryIcon,
  TasksIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { CostIcon } from '@canopy/ui-shared/components/cost';
import {
  isActivitySectionVisibleForWorkspaceType,
  type ActivityWorkspaceType,
} from '@canopy/app-state';
import type {
  ActivitySectionId,
  ActivitySurface,
  BackgroundProcess,
  ChatTabPluginSelections,
} from '@canopy/desktop-shared/types';
import {
  useSelectedMcpSignIn,
  type SelectedMcpSignInResult,
} from '@/components/mcp/useSelectedMcpSignIn';
import { useResolvedChatPluginSelections } from '@/hooks/useResolvedChatPluginSelections';
import {
  chatPluginEditingState,
  setChatAuthPreferencesFromEffective,
} from '@/lib/chatPluginEditing';
import { usePanelHostState } from '@/lib/panels/panel-host-context';
import { McpServersPanelCard } from '@/components/mcp/McpServersPanelCard';
import { useActivityStore } from '@/stores/activityStore';
import { useChatStore, useWorktreeChatRenderState } from '@/stores/chatStore';
import {
  AttachmentsSection,
  useAttachmentsHeaderChrome,
} from './AttachmentsSection';
import {
  BackgroundProcessesSection,
  useBackgroundProcessesHeaderChrome,
} from './BackgroundProcessesSection';
import {
  ChangedFilesHostSection,
  useChangedFilesSectionHostModel,
} from './ChangedFilesSection';
import { HooksSection, useHooksHeaderChrome } from './HooksSection';
import { MemorySection } from './MemorySection';
import { NotesSection, useNotesHeaderChrome } from './NotesSection';
import {
  PipelineRunsSection,
  usePipelineRunsHeaderChrome,
} from './PipelineRunsSection';
import { PlansSection, usePlansHeaderChrome } from './PlansSection';
import { PromptsSection, usePromptsHeaderChrome } from './PromptsSection';
import {
  PullRequestSection,
  usePullRequestHeaderChrome,
} from './PullRequestSection';
import { ScriptsSection, useScriptsHeaderChrome } from './ScriptsSection';
import { SummarySection, useSummaryHeaderChrome } from './SummarySection';
import { TodoSection, useTodoHeaderChrome } from './TodoSection';
import { useMcpServersHeaderChrome } from '@/components/mcp/McpServersPanelCard';
import { useDispatchPipelineModal } from './useDispatchPipelineModal';
import { CloudMcpServersSectionBody } from './CloudMcpServersSection';
import { useCloudMcpServersModel } from './cloud-mcp-servers-model';

export interface ActivitySectionRenderProps {
  projectId: string;
  worktreeId: string;
}

export interface ActivitySectionDefinition {
  readonly id: ActivitySectionId;
  readonly title: string;
  readonly icon: JSX.Element;
  readonly render: (props: ActivitySectionRenderProps) => JSX.Element;
}

const EMPTY_PROCESSES: BackgroundProcess[] = [];

const LazyCostActivitySection = lazy(() =>
  import('./cost/CostActivitySection').then((module) => ({
    default: module.CostActivitySection,
  })),
);

export {
  useAttachmentsHeaderChrome,
  useCloudWorkspaceFilesHeaderChrome,
  useBackgroundProcessesHeaderChrome,
  useHooksHeaderChrome,
  useMcpServersHeaderChrome,
  usePipelineRunsHeaderChrome,
  usePlansHeaderChrome,
  usePullRequestHeaderChrome,
  useScriptsHeaderChrome,
  useSummaryHeaderChrome,
  useTodoHeaderChrome,
  useNotesHeaderChrome,
  usePromptsHeaderChrome,
};

function ChangedFilesActivitySection({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): JSX.Element {
  const model = useChangedFilesSectionHostModel({ projectId, worktreeId });
  return <ChangedFilesHostSection model={model} />;
}

function BackgroundProcessesActivitySection({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): JSX.Element {
  const worktreeKey = `${projectId}/${worktreeId}`;
  const processes = useActivityStore(
    (state): BackgroundProcess[] =>
      state.bgProcesses[worktreeKey] ?? EMPTY_PROCESSES,
  );
  return (
    <BackgroundProcessesSection
      projectId={projectId}
      worktreeId={worktreeId}
      processes={processes}
    />
  );
}

function PipelineRunsActivitySection(): JSX.Element {
  const { openDispatchPipelineModal, dispatchPipelineModal } =
    useDispatchPipelineModal();
  return (
    <>
      <PipelineRunsSection onDispatchPipeline={openDispatchPipelineModal} />
      {dispatchPipelineModal}
    </>
  );
}

function ScriptsActivitySection({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): JSX.Element {
  const { onOpenSettingsTab } = usePanelHostState();
  return (
    <ScriptsSection
      projectId={projectId}
      worktreeId={worktreeId}
      onOpenSettings={onOpenSettingsTab}
    />
  );
}

function HooksActivitySection({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): JSX.Element {
  const { onOpenSettingsTab } = usePanelHostState();
  return (
    <HooksSection
      projectId={projectId}
      worktreeId={worktreeId}
      onOpenSettings={onOpenSettingsTab}
    />
  );
}

const EMPTY_MCP_SELECTIONS = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
  mcpServerRefs: [],
};

export function useMcpServersActivityModel({
  projectId,
  worktreeId,
}: ActivitySectionRenderProps): SelectedMcpSignInResult & {
  readonly sharedConnections: readonly McpServersSectionItem[];
} {
  const chatId =
    useWorktreeChatRenderState(
      `${projectId}/${worktreeId}`,
      (state) => state?.activeTabId,
    ) ?? null;
  const mcpSelections = useResolvedChatPluginSelections(
    projectId,
    worktreeId,
    chatId,
  );
  const onSelectionsChange = useCallback(
    async (next: ChatTabPluginSelections): Promise<boolean> => {
      if (!chatId) return false;
      const active =
        useChatStore.getState().worktreeChats[`${projectId}/${worktreeId}`]
          ?.activeTabId;
      if (active !== chatId) return false;
      return setChatAuthPreferencesFromEffective(
        useChatStore.getState,
        { projectId, worktreeId, chatId },
        next,
      );
    },
    [projectId, worktreeId, chatId],
  );
  const organizationLayer = useOrganizationLayer(projectId, worktreeId);
  const sharedConnections = useMemo(
    () => sharedConnectionRows(mcpSelections, organizationLayer),
    [mcpSelections, organizationLayer],
  );
  const signIn = useSelectedMcpSignIn({
    selections:
      mcpSelections ??
      (projectId && worktreeId && chatId ? EMPTY_MCP_SELECTIONS : null),
    ownerKey: `${projectId}/${worktreeId}/${chatId ?? ''}`,
    getSelections: (): ChatTabPluginSelections | null => {
      if (
        !chatId ||
        useChatStore.getState().worktreeChats[`${projectId}/${worktreeId}`]
          ?.activeTabId !== chatId
      )
        return null;
      try {
        return chatPluginEditingState(useChatStore.getState(), {
          projectId,
          worktreeId,
          chatId,
        }).effective;
      } catch {
        return null;
      }
    },
    canChangeRoute: (): boolean => {
      if (!chatId) return false;
      try {
        const { tab } = chatPluginEditingState(useChatStore.getState(), {
          projectId,
          worktreeId,
          chatId,
        });
        return !tab.readOnly && tab.status !== 'streaming';
      } catch {
        return false;
      }
    },
    onSelectionsChange,
  });
  const refreshInventory = signIn.refresh;
  const refresh = useCallback(async (): Promise<void> => {
    await Promise.all([
      refreshInventory(),
      useOrganizationLayerStore.getState().reload(projectId, worktreeId),
    ]);
  }, [refreshInventory, projectId, worktreeId]);
  return { ...signIn, refresh, sharedConnections };
}

export type McpServersActivityModel = ReturnType<
  typeof useMcpServersActivityModel
>;

interface McpServersActivitySectionBodyProps {
  readonly model: McpServersActivityModel;
}

export function McpServersActivitySectionBody({
  model,
}: McpServersActivitySectionBodyProps): JSX.Element {
  return (
    <>
      {model.notice}
      <McpServersPanelCard
        servers={model.servers}
        sharedConnections={model.sharedConnections}
        warnings={model.warnings}
        loading={model.loading}
        error={model.notice === undefined ? model.error : null}
        connectingKey={model.connectingKey}
        proxyUpdatingKey={model.proxyUpdatingKey}
        onConnect={model.onConnect}
        getRowNavigation={model.getRowNavigation}
        getRowSettings={model.getRowSettings}
        renderRowExtra={model.renderRowExtra}
        rowExtraLayout="footer"
        onCancelSignIn={(): void => model.cancelConnect()}
        onRefresh={(): void => {
          void model.refresh();
        }}
        onSetCanopyProxyEnabled={(server, enabled): void => {
          void model.setCanopyProxyEnabled(server, enabled);
        }}
      />
      {model.dialogs}
    </>
  );
}

function LocalMcpServersActivitySection(
  props: ActivitySectionRenderProps,
): JSX.Element {
  const detectedMcp = useMcpServersActivityModel(props);
  return <McpServersActivitySectionBody model={detectedMcp} />;
}

function McpServersActivitySection(
  props: ActivitySectionRenderProps,
): JSX.Element {
  const cloudMcp = useCloudMcpServersModel(props);
  return cloudMcp.active ? (
    <CloudMcpServersSectionBody model={cloudMcp} />
  ) : (
    <LocalMcpServersActivitySection {...props} />
  );
}

export const ACTIVITY_SECTIONS: readonly ActivitySectionDefinition[] = [
  {
    id: 'summary',
    title: 'Summary',
    icon: <SummaryIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <SummarySection {...props} />
    ),
  },
  {
    id: 'changed-files',
    title: 'Changed Files',
    icon: <ChangesIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <ChangedFilesActivitySection {...props} />
    ),
  },
  {
    id: 'pull-request',
    title: 'Pull Request',
    icon: <GitPullRequestIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <PullRequestSection
        projectId={props.projectId}
        worktreeId={props.worktreeId}
      />
    ),
  },
  {
    id: 'background-processes',
    title: 'Agent Background Processes',
    icon: <ProcessIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <BackgroundProcessesActivitySection {...props} />
    ),
  },
  {
    id: 'mcp-servers',
    title: 'MCP Servers',
    icon: <McpServerIcon size="sm" />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <McpServersActivitySection {...props} />
    ),
  },
  {
    id: 'plans',
    title: 'Plans',
    icon: <PlansIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <PlansSection {...props} />
    ),
  },
  {
    id: 'pipeline-runs',
    title: 'Workflow runs',
    icon: <PipelineIcon />,
    render: (): JSX.Element => <PipelineRunsActivitySection />,
  },
  {
    id: 'cost',
    title: 'Cost',
    icon: <CostIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <Suspense fallback={null}>
        <LazyCostActivitySection {...props} />
      </Suspense>
    ),
  },
  {
    id: 'scripts',
    title: 'Scripts',
    icon: <RocketLaunchIcon size="sm" />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <ScriptsActivitySection {...props} />
    ),
  },
  {
    id: 'hooks',
    title: 'Hooks',
    icon: <HookIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <HooksActivitySection {...props} />
    ),
  },
  {
    id: 'todo',
    title: 'Agent Tasks',
    icon: <TasksIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <TodoSection {...props} />
    ),
  },
  {
    id: 'plugins',
    title: 'Plugins',
    icon: <PluginsIcon />,
    render: (props) => <ChatPluginsSection {...props} />,
  },
  {
    id: 'memory',
    title: 'Memory',
    icon: <CognitionIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <MemorySection {...props} />
    ),
  },
  {
    id: 'notes',
    title: 'Notes',
    icon: <NoteIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <NotesSection {...props} />
    ),
  },
  {
    id: 'prompts',
    title: 'Prompts',
    icon: <EditBigIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <PromptsSection {...props} />
    ),
  },
  {
    id: 'attachments',
    title: 'Attachments',
    icon: <AttachmentIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <AttachmentsSection {...props} />
    ),
  },
  {
    id: 'workspace-files',
    title: 'Workspace files',
    icon: <AttachmentIcon />,
    render: (props: ActivitySectionRenderProps): JSX.Element => (
      <CloudWorkspaceFilesSection {...props} />
    ),
  },
];

export function getActivitySectionDefinition(
  sectionId: string,
): ActivitySectionDefinition | undefined {
  return ACTIVITY_SECTIONS.find((section) => section.id === sectionId);
}

export function getActivitySectionsForSurface(
  surface: ActivitySurface,
): readonly ActivitySectionDefinition[] {
  const workspaceType: ActivityWorkspaceType =
    surface === 'cowork' ? 'cowork' : 'single-repo';
  return ACTIVITY_SECTIONS.filter((section) =>
    isActivitySectionVisibleForWorkspaceType(section.id, workspaceType),
  );
}
