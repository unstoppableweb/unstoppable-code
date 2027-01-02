'use client';

import { WebErrorBanner } from '@/components/web-error-banner';
import {
  BaseBranchPicker,
  baseBranchCatalogueState,
  baseBranchRef,
  defaultBaseBranchTarget,
  usePlanModeHintStore,
  useGitHubStarPromptStore,
  type BaseBranchPickerBranchState,
  type BaseBranchTarget,
} from '@canopy/ui-app';
import {
  baseBranchWorktreeRows,
  DEFAULT_BASE_TARGET,
} from './new-task-base-target';

import {
  ComposerDrawer,
  ProjectlessChatOption,
  Stack,
  Notice,
  NoticeButton,
  TRY_AGAIN_LABEL,
  Surface,
} from '@canopy/ui-shared/components';

import {
  isPlanModeReadOnly,
  isGenuinePlanModeUse,
} from '@canopy/ui-shared/lib/plan-mode-suggestion';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { flushSync } from 'react-dom';
import {
  PICKER_GAP,
  Menu,
  PickerOption,
  PickerTrigger,
  PickerOptionCheck,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
} from '@canopy/ui-shared';
import type {
  RemoteControlChatAgentProviderType,
  RemoteControlChatTabPluginSelections,
  RemoteControlChatThinkingLevel,
  RemoteControlConnectionStatus,
} from '@canopy/protocol/remote-control/shell';
import {
  ChevronDownIcon,
  CoworkWorkspaceIcon,
  MultiRepoIcon,
  SingleRepoWorkspaceIcon,
} from '@canopy/ui-shared/icons';
import {
  Button,
  buildWorkflowChip,
  DialogModal,
  Select,
  SyncedInventoryPausedNotice,
  WorkflowChipDescription,
} from '@canopy/ui-shared/components';
import type { SyncedInventoryPause } from '@/lib/desktop-inventory/synced-inventory-client';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import {
  resolveModelSelectionMetadata,
  type AgentExecutionHarness,
} from '@canopy/protocol/models';
import {
  useBaseBranchCatalogue,
  useOptionalCanopyClient,
  useWorkspaceCapabilities,
} from '@canopy/app-state';
import { isRemoteChannelUnavailable } from '@/lib/canopy-client/remote-channel-unavailable';
import type { SerializedFileReference } from '@canopy/ui-rich/types';
import {
  takeGuestDraft,
  cancelSavedGuestSend,
  claimPendingGuestSend,
  clearGuestDraft,
  peekGuestDraft,
  bindGuestTryItWorkspace,
  peekPendingGuestSend,
  type GuestDraftTryItLaunch,
  type TryItCloudHarnessSupport,
} from '@/lib/guest-draft-store';
import { resolveTryItModelId } from '@canopy/protocol/try-it';
import { useGuestGate } from '@/components/guest-gate';
import { usePendingSendFunding } from '@/components/remote-control/use-pending-send-funding';
import { decideSendFunding } from '@/lib/cloud-client/send-funding';
import {
  FUNDING_PENDING_MESSAGE,
  useSendFundingGate,
  type SendFundingGateSend,
} from '@/components/remote-control/use-send-funding-gate';
import { useCloudComposerWallet } from '@/components/chat/use-cloud-composer-ai-credits-balance';
import { useSelectedDirectComputerClient } from '@/components/chat/direct-remote-control-provider';
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import { DEFAULT_WORKSPACE_NAME } from '@/components/chat/default-workspace-name';
import { isDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import {
  buildInputPayload,
  initializeInputValues,
  PipelineInputField,
  validateInputValues,
  visibleInputDefinitions,
} from '@canopy/ui-app/workflows';
import { supportsWorktreeExecution } from './remote-control-pipeline-scopes';
import { isSharedRemoteControlPipeline } from './pipeline-commands';
import {
  withReturnedSends,
  type ChangeChatDraft,
} from '@/lib/remote-control/returned-sends';
import { ChatInput } from './chat/chat-input';
import {
  carrierModelCatalog,
  coworkReferenceChatFor,
  newTaskChatInputControls,
  newTaskWorktrees,
  referenceChatForTarget,
  resolveNewTaskComposerControls,
  shellModelCatalog,
} from './new-task-composer-controls';
import {
  FirstScreenShellStateContext,
  NewTaskControlsFromFirstScreen,
  type NewTaskControlsBase,
} from './new-task-first-screen-controls';
import {
  COMPOSER_FOOTER_ROW_CLASSNAME,
  ComposerWorkspacePlaceholder,
} from './chat/composer-footer';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  FILES_ONLY_NEW_TASK_MESSAGE,
  FILES_ONLY_PROJECT_LABEL,
  FILES_ONLY_SELECTED_MESSAGE,
  isFilesOnlyProject,
  ONLY_PROJECT_UNAVAILABLE_MESSAGE,
  PROJECT_UNAVAILABLE_LABEL,
  PROJECT_UNAVAILABLE_MESSAGE,
} from '@/lib/remote-control/files-only-computer';
import { cloudModelCatalogOwnerOf } from '@/lib/cloud-client/cloud-model-catalog-owner';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';
import {
  FirstScreenRegion,
  takeFirstScreen,
  useFirstScreen,
} from '@/components/first-screen/first-screen';
import { firstScreenBody } from '@/lib/first-screen/first-screen-payload';
import { cloudWorkspaceSettingsPath } from '@/lib/first-screen/first-screen-paths';
import {
  cloudWorkspaceDefaultsOf,
  fetchCloudWorkspaceDefaults,
} from '@/lib/cloud-client/cloud-workspace-defaults';
import type {
  RemoteControlFileRootEntity,
  RemoteControlPipelineDescriptorEntity,
  RemoteControlSessionShellState,
  RemoteControlWorkspaceEntity,
  RemoteControlWorkspaceLanding,
  RemoteControlWorkspaceProvisioning,
} from './remote-control-types';
import { useBrandOptional } from '@/components/brand-provider';
import {
  ATTACH_WORKFLOW_COPY,
  buildWorkflowMenuItem,
  cloneComposerDraft,
  composerDraftContentEquals,
  EMPTY_COMPOSER_DRAFT,
  orderedWorkspaces,
  workspaceLayout,
  type ComposerDraftHolder,
  type ComposerDraftSnapshot,
} from '@canopy/ui-app';
import { DEFAULT_NEW_TASK_HEADING } from './newTaskHeadings';
import { pickSuggestedPrompts, type SuggestedPrompt } from './suggestedPrompts';
import { SuggestedPromptRows } from './suggested-prompt-rows';
import {
  RemoteControlProgressStatus,
  STARTING_CHAT_MESSAGE,
} from './remote-control-hydration-loading';
import { ComposerHeroLayout } from './composer-hero-layout';
import {
  isWorktreeCreateAlreadyInFlight,
  isWorktreeCreatePending,
  WorktreeCreatePendingError,
} from './new-task-create-errors';
import { NewTaskMcpSignIn } from './new-task-mcp-sign-in';
import { useMcpSignInOnAdd } from './mcp-sign-in-on-add';
import type { AccountMcpBlockedPopupPlan } from './chat/AccountMcpConnection';
import {
  mcpSignInDraftReturn,
  takeMcpSignInDraftFromLocation,
  type McpSignInDraft,
} from '@/lib/mcp-sign-in-draft-store';
import { cloudCapabilityCatalogWorkspaceId } from '@/lib/cloud-client/cloud-capability-catalog';
import { COWORK_HOME_WORKTREE_ID } from '@canopy/protocol/chat-targets';
import { subscribeNewTaskModelRequests } from '@/components/chat/new-task-model-request-store';

const PROVISIONING_MESSAGE = 'Setting up your project';
const PROVISIONING_FULL_MESSAGE =
  'Setting up your project. Your message will send as soon as it is ready.';
export { FUNDING_PENDING_MESSAGE } from '@/components/remote-control/use-send-funding-gate';
export const NEW_TASK_ATTACHMENTS_UNAVAILABLE =
  'Remove the files to start the task, then attach them in its chat.';

import {
  createCloudSubmissionTiming,
  type CloudTurnSubmissionTiming,
} from '@/lib/cloud-client/cloud-turn-latency';

type CommitOutcome = 'accepted' | 'refused' | 'pending';

interface QueuedTaskDraft {
  readonly draftRevision: number | undefined;
  readonly text: string;
  readonly fileReferences: SerializedFileReference[];
  readonly cloudAttachmentFiles?: File[];
  readonly autoSend?: boolean;
  readonly tryItLaunch?: GuestDraftTryItLaunch;
  readonly claimOnFlush?: true;
  cloudTurnTiming?: CloudTurnSubmissionTiming;
}

function QueuedTaskDraftFlusher({
  ready,
  draft,
  onFlush,
}: {
  ready: boolean;
  draft: QueuedTaskDraft | null;
  onFlush: (draft: QueuedTaskDraft) => void;
}): null {
  const onFlushRef = useRef(onFlush);
  useEffect(() => {
    onFlushRef.current = onFlush;
  });
  const flushedRef = useRef<QueuedTaskDraft | null>(null);
  useEffect(() => {
    if (!ready || draft === null || flushedRef.current === draft) return;
    flushedRef.current = draft;
    queueMicrotask(() => onFlushRef.current(draft));
  }, [draft, ready]);
  return null;
}

interface SendTarget {
  readonly accountKey: string | undefined;
  readonly workspaceLocalId: string;
  readonly computer: string | null;
}

let tiedSend: (SendTarget & { readonly savedId?: string }) | null = null;

function compareSendTarget(
  tied: SendTarget | null,
  now: SendTarget,
): 'same' | 'other' | 'unknown' {
  const known = [
    [tied?.accountKey, now.accountKey],
    [tied?.workspaceLocalId, now.workspaceLocalId],
    [tied?.computer, now.computer],
  ].filter(([then]) => then);
  if (known.some(([then, current]) => current && current !== then))
    return 'other';
  return known.every(([, current]) => current) ? 'same' : 'unknown';
}

type OutstandingSend = 'handoff' | 'in-view' | 'funding' | null;

interface FundedSubmitInput {
  text: string;
  fileReferences: SerializedFileReference[];
  cloudAttachmentFiles?: File[];
  cloudTurnTiming?: CloudTurnSubmissionTiming;
  skipFundingGate?: boolean;
}

export interface RemoteControlNewTaskDraft {
  tryItLaunch?: GuestDraftTryItLaunch;
  mode: 'chat' | 'pipeline';
  workspaceLocalId: string;
  baseWorktreeId?: string;
  baseBranch?: string;
  text: string;
  fileReferences: SerializedFileReference[];
  cloudAttachmentFiles?: File[];
  cloudTurnTiming?: CloudTurnSubmissionTiming;
  planMode: boolean;
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
  model?: string;
  providerType?: RemoteControlChatAgentProviderType;
  executionHarness?: AgentExecutionHarness;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  pipelineId?: string;
  pipelineInputs?: Record<string, string>;
  pipelineRevision?: string;
  pipelineDefinitionWorktreeId?: string;
  fileReferenceSourceRoots?: RemoteControlFileRootEntity[];
  fileReferenceSource?: { projectId: string; worktreeId: string };
}

export interface NewTaskWorkspaceRequest extends RemoteControlWorkspaceLanding {
  readonly unlessMissing?: true;
}

interface RemoteControlNewTaskViewProps {
  sessionId: string;
  computerScopeKey?: string | null;
  heading?: string;
  suggestedPrompts?: readonly SuggestedPrompt[];
  resolveSuggestedPromptsForWorkspace?: (
    workspaceLocalId: string,
  ) => Promise<readonly SuggestedPrompt[] | null>;
  suggestedPromptsRevision?: number;
  onSelectedWorkspaceLabelChange?: (label: string | null) => void;
  onSelectedWorkspaceChange?: (workspaceLocalId: string | undefined) => void;
  state: RemoteControlSessionShellState;
  syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  syncPause?: SyncedInventoryPause | null;
  initialWorkspaceLocalId?: string;
  workspaceLanding?: RemoteControlWorkspaceLanding | null;
  workspaceRequest?: NewTaskWorkspaceRequest | null;
  visibleStatus: RemoteControlConnectionStatus;
  isCommandsDisabled: (workspaceLocalId: string | undefined) => boolean;
  submitError?: string;
  retryableSubmission?: RemoteControlNewTaskDraft;
  composerNotice?: ReactNode;
  composerNoticeHandledSubmitError?: string;
  suggestionsReplacement?: ReactNode;
  composerReplacement?: ReactNode;
  onSubmit: (draft: RemoteControlNewTaskDraft) => Promise<void>;
  onRequestWorktreeState: (target: {
    workspaceLocalId: string;
    worktreeLocalId: string;
  }) => Promise<{ commandId: string }>;
  workspaceProvisioning?: RemoteControlWorkspaceProvisioning;
  snapshotPending?: boolean;
  projectsLoading?: boolean;
  continueSection?: ReactNode;
  handoffSendPending?: boolean;
  onRequestAddWorkspace?: () => boolean;
  onDraftPresenceChange?: (hasDraft: boolean) => void;
  draftHolder?: ComposerDraftHolder;
  footnote?: ReactNode;
}

function sortedEligibleWorkspaces(
  state: RemoteControlSessionShellState,
): RemoteControlWorkspaceEntity[] {
  return orderedWorkspaces(state).filter(
    (workspace) => workspace.sharedFrom !== true,
  );
}

const NO_PLUGIN_SELECTIONS: RemoteControlChatTabPluginSelections = {
  collectionIds: [],
  skillRefs: [],
  pluginRefs: [],
};

type RootsRefreshOutcome = 'settled' | 'failed';

interface RootsRefreshWaiter {
  readonly key: string;
  readonly done: Promise<RootsRefreshOutcome>;
  readonly settle: (outcome: RootsRefreshOutcome) => void;
}

function createRootsRefreshWaiter(key: string): RootsRefreshWaiter {
  let settle: (outcome: RootsRefreshOutcome) => void = () => {};
  const done = new Promise<RootsRefreshOutcome>((resolve) => {
    settle = resolve;
  });
  return { key, done, settle };
}

function sourceRootsForReferences(
  roots: RemoteControlFileRootEntity[],
  workspaceLocalId: string,
  fallbackWorktreeLocalId: string,
  references: SerializedFileReference[],
): RemoteControlFileRootEntity[] {
  const workspaceRoots = roots.filter(
    (root) => root.workspaceLocalId === workspaceLocalId,
  );
  const sourceWorktreeIds = new Set<string>();
  for (const reference of references) {
    const absolutePath = reference.absolutePath.replaceAll('\\', '/');
    const matchingRoot = workspaceRoots
      .filter((root) => {
        const rootPath = root.absolutePath
          .replaceAll('\\', '/')
          .replace(/\/$/, '');
        return (
          absolutePath === rootPath || absolutePath.startsWith(`${rootPath}/`)
        );
      })
      .sort((a, b) => b.absolutePath.length - a.absolutePath.length)[0];
    if (matchingRoot?.worktreeLocalId) {
      sourceWorktreeIds.add(matchingRoot.worktreeLocalId);
    }
  }
  if (sourceWorktreeIds.size === 0) {
    sourceWorktreeIds.add(fallbackWorktreeLocalId);
  }
  return workspaceRoots.filter(
    (root) =>
      root.worktreeLocalId !== undefined &&
      sourceWorktreeIds.has(root.worktreeLocalId),
  );
}

const NEW_WORKTREE_OPTION = { label: 'New worktree' } as const;
const UNSUPPORTED_BRANCH_BASES: BaseBranchPickerBranchState = {
  kind: 'unsupported',
};

const BASE_BRANCH_REFUSED_COMPUTERS = new Set<string>();

interface RemoteControlNewTaskSelectorOption {
  value: string;
  label: string;
  disabledReason?: string;
}

interface RemoteControlNewTaskSelectorProps {
  ariaLabel: string;
  dataTestId: string;
  disabled: boolean;
  icon: JSX.Element;
  options: ReadonlyArray<RemoteControlNewTaskSelectorOption>;
  value: string;
  onChange: (value: string) => void;
  noProjectValue?: string;
}

function RemoteControlNewTaskSelector({
  ariaLabel,
  dataTestId,
  disabled,
  icon,
  options,
  value,
  onChange,
  noProjectValue,
}: RemoteControlNewTaskSelectorProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const selectedLabel =
    options.find((option) => option.value === value)?.label ?? ariaLabel;

  return (
    <div className="relative min-w-0">
      <PickerTrigger
        ref={triggerRef}
        variant="field"
        size="composer"
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid={dataTestId}
        data-value={value}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        className="max-w-64"
      >
        {icon}
        <span className="min-w-0 flex-1 truncate text-left">
          {selectedLabel}
        </span>
        <ChevronDownIcon
          size="sm"
          aria-hidden="true"
          className="shrink-0 fg-secondary"
        />
      </PickerTrigger>
      <Menu
        id={menuId}
        open={open && !disabled}
        onOpenChange={setOpen}
        anchorRef={triggerRef}
        placement="bottom-left"
        gap={PICKER_GAP}
        heightLimit={288}
        interaction="listbox"
        role="listbox"
        aria-label={`${ariaLabel} options`}
        data-testid={`${dataTestId}-menu`}
        className="w-64"
      >
        {noProjectValue !== undefined && (
          <ProjectlessChatOption
            selected={value === noProjectValue}
            data-testid={`${dataTestId}-option-no-project`}
            onClick={() => {
              onChange(noProjectValue);
              setOpen(false);
            }}
          />
        )}
        {options
          .filter((option) => option.value !== noProjectValue)
          .map((option) => (
            <PickerOption
              key={option.value}
              role="option"
              aria-selected={option.value === value}
              selected={option.value === value}
              data-testid={`${dataTestId}-option`}
              data-value={option.value}
              disabled={option.disabledReason !== undefined}
              onClick={() => onChange(option.value)}
              tone="secondary"
            >
              <PickerOptionContent>
                <PickerOptionLabel>{option.label}</PickerOptionLabel>
                {option.disabledReason && (
                  <PickerOptionDescription>
                    {option.disabledReason}
                  </PickerOptionDescription>
                )}
              </PickerOptionContent>
              <PickerOptionCheck selected={option.value === value} />
            </PickerOption>
          ))}
      </Menu>
    </div>
  );
}

const noopSuggestedPrompt = (): void => undefined;

function NewTaskSuggestedPromptRows({
  resolved,
  generic,
  workspaceLocalId,
  onSelect,
}: {
  readonly resolved: readonly SuggestedPrompt[] | null | undefined;
  readonly generic: readonly SuggestedPrompt[] | undefined;
  readonly workspaceLocalId: string | undefined;
  readonly onSelect: (text: string) => void;
}): JSX.Element | null {
  const picked = useFirstScreen()?.starterPrompts;
  const served =
    picked !== undefined &&
    workspaceLocalId !== undefined &&
    isCloudLocalId(workspaceLocalId) &&
    picked.workspaceExternalId === cloudExternalIdOf(workspaceLocalId)
      ? picked.prompts
      : undefined;
  const prompts =
    resolved !== undefined ? (resolved ?? generic) : (served ?? generic);
  if (!prompts || prompts.length === 0) return null;
  return (
    <SuggestedPromptRows
      prompts={prompts}
      surface="chat"
      onSelect={onSelect}
      testId="remote-control-new-task-suggestions"
    />
  );
}

export function RemoteControlNewTaskView({
  sessionId,
  computerScopeKey = null,
  heading = DEFAULT_NEW_TASK_HEADING,
  suggestedPrompts,
  resolveSuggestedPromptsForWorkspace,
  suggestedPromptsRevision = 0,
  onSelectedWorkspaceLabelChange,
  onSelectedWorkspaceChange,
  state,
  syncedPipelines = [],
  syncPause = null,
  initialWorkspaceLocalId,
  workspaceLanding = null,
  workspaceRequest = null,
  visibleStatus,
  isCommandsDisabled,
  submitError,
  retryableSubmission,
  composerNotice,
  composerNoticeHandledSubmitError,
  suggestionsReplacement,
  composerReplacement,
  onSubmit,
  onRequestWorktreeState,
  workspaceProvisioning,
  snapshotPending = false,
  projectsLoading = false,
  continueSection,
  handoffSendPending = false,
  onRequestAddWorkspace,
  onDraftPresenceChange,
  draftHolder,
  footnote,
}: RemoteControlNewTaskViewProps): JSX.Element {
  const planModeHintStore = usePlanModeHintStore();
  const gitHubStarPromptStore = useGitHubStarPromptStore();
  const guestGate = useGuestGate();
  const brandDisplayName = useBrandOptional()?.displayName ?? 'the desktop app';
  const canopyClient = useOptionalCanopyClient();
  const listedWorkspaces = useMemo(
    () => sortedEligibleWorkspaces(state),
    [state],
  );
  const filesOnlyIds = new Set(
    listedWorkspaces
      .map(({ localId }) => localId)
      .filter((localId) => isFilesOnlyProject(canopyClient, localId)),
  );
  const workspaces = listedWorkspaces.filter(
    (workspace) => !filesOnlyIds.has(workspace.localId),
  );
  const waitsForProjects =
    (snapshotPending || projectsLoading) && workspaces.length === 0;
  const initialWorkspace =
    listedWorkspaces.find(
      (workspace) => workspace.localId === initialWorkspaceLocalId,
    ) ?? workspaces[0];
  const [workspaceLocalId, setWorkspaceLocalId] = useState(
    initialWorkspace?.localId ?? '',
  );
  const sameIdWorkspace = state.workspaces.find(
    (workspace) =>
      workspace.localId === workspaceLocalId && workspace.sharedFrom !== true,
  );
  const [lastListed, setLastListed] = useState<{
    readonly workspace: RemoteControlWorkspaceEntity;
    readonly computer: string | null;
  } | null>(null);
  const lastSelected =
    lastListed?.workspace.localId === workspaceLocalId ? lastListed : null;
  const draftComputer = lastSelected?.computer ?? computerScopeKey;
  const onOtherComputer =
    sameIdWorkspace !== undefined &&
    !isCloudLocalId(workspaceLocalId) &&
    computerScopeKey !== null &&
    draftComputer !== computerScopeKey;
  const listedWorkspace = onOtherComputer ? undefined : sameIdWorkspace;
  if (
    listedWorkspace &&
    (listedWorkspace !== lastSelected?.workspace ||
      draftComputer !== lastSelected.computer)
  )
    setLastListed({ workspace: listedWorkspace, computer: draftComputer });
  const missingWorkspace =
    listedWorkspace === undefined && !isCloudLocalId(workspaceLocalId)
      ? lastSelected?.workspace
      : undefined;
  const projectMissing = missingWorkspace !== undefined;
  const unlistedWorkspace = listedWorkspaces.some(
    (workspace) => workspace.localId === listedWorkspace?.localId,
  )
    ? undefined
    : (listedWorkspace ?? missingWorkspace);
  const [pickedWorkspaceLocalId, setPickedWorkspaceLocalId] = useState<
    string | null
  >(null);
  const direct = useSelectedDirectComputerClient();
  const [pickedDeviceId, setPickedDeviceId] = useState<string | null>(null);
  const pickedComputer = direct.state?.computers.find(
    ({ deviceId }) => deviceId === pickedDeviceId,
  );
  const stillPaired = pickedComputer
    ? pickedComputer.paired === 'paired'
    : direct.state?.connection !== 'connected';
  const [baseTarget, setBaseTarget] =
    useState<BaseBranchTarget>(DEFAULT_BASE_TARGET);
  const baseWorktreeId =
    baseTarget.kind === 'worktree' ? baseTarget.worktreeId : '';
  const [composerDraft, setComposerDraftState] = useState(() =>
    cloneComposerDraft(draftHolder?.read() ?? { text: '', fileReferences: [] }),
  );
  const composerDraftRef = useRef(composerDraft);
  const composerText = composerDraft.text;
  const composerFileReferences = composerDraft.fileReferences;
  const automaticRestoreAllowedRef = useRef(
    draftHolder === undefined || draftHolder.revision() === 0,
  );
  const publishComposerDraft = useCallback(
    (draft: ComposerDraftSnapshot): void => {
      const snapshot = cloneComposerDraft(draft);
      composerDraftRef.current = snapshot;
      draftHolder?.update(snapshot);
      setComposerDraftState(snapshot);
    },
    [draftHolder],
  );
  const setComposerDraft = useCallback(
    (draft: ComposerDraftSnapshot): void => {
      if (!composerDraftContentEquals(composerDraftRef.current, draft))
        automaticRestoreAllowedRef.current = false;
      publishComposerDraft(draft);
    },
    [publishComposerDraft],
  );
  const setComposerText = useCallback(
    (text: string): void => {
      setComposerDraft({ text, fileReferences: composerFileReferences });
    },
    [composerFileReferences, setComposerDraft],
  );
  const [promptSeed, setPromptSeed] = useState(0);
  const [queuedDraft, setQueuedDraft] = useState<QueuedTaskDraft | null>(null);
  const [sendOutstanding, setSendOutstanding] = useState<OutstandingSend>(
    handoffSendPending ? 'handoff' : null,
  );
  const [boundDraftHolder, setBoundDraftHolder] = useState(draftHolder);
  if (boundDraftHolder !== draftHolder) {
    setBoundDraftHolder(draftHolder);
    const ownerDraft = cloneComposerDraft(
      draftHolder?.read() ?? { text: '', fileReferences: [] },
    );
    setComposerDraftState(ownerDraft);
    setPromptSeed((current): number => current + 1);
  }

  const shownDraftHolderRef = useRef(draftHolder);
  useLayoutEffect(() => {
    shownDraftHolderRef.current = draftHolder;
    automaticRestoreAllowedRef.current =
      draftHolder === undefined || draftHolder.revision() === 0;
    composerDraftRef.current = cloneComposerDraft(
      draftHolder?.read() ?? composerDraft,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftHolder]);

  const handleSuggestedPrompt = useCallback(
    (text: string): void => {
      setComposerDraft({ text, fileReferences: [] });
      setPromptSeed((current): number => current + 1);
    },
    [setComposerDraft],
  );

  const [selectedModel, setSelectedModel] = useState<string | undefined>();
  const [selectedHarness, setSelectedHarness] =
    useState<AgentExecutionHarness>();
  const sendOnModelRef = useRef<string | null>(null);
  useEffect(() => {
    sendOnModelRef.current = null;
  }, [workspaceLocalId]);
  useEffect(
    () =>
      subscribeNewTaskModelRequests((request) => {
        sendOnModelRef.current = request.send === true ? request.modelId : null;
        setSelectedModel(request.modelId);
        setSelectedHarness(request.harness);
      }),
    [],
  );

  const [preferCloudWorkspace, setPreferCloudWorkspace] = useState(false);
  const [tryItWorkspaceLocalId, setTryItWorkspaceLocalId] = useState<
    string | undefined
  >();
  const [pluginSelections, setPluginSelections] = useState<
    RemoteControlChatTabPluginSelections | undefined
  >();
  const tryItOwnerRef = useRef<string | undefined>(undefined);
  const tryItLaunchRef = useRef<GuestDraftTryItLaunch | undefined>(undefined);
  const [tryItHarnessSupport, setTryItHarnessSupport] = useState<
    TryItCloudHarnessSupport | undefined
  >();
  const guestDraftRestoreAttemptedRef = useRef(false);
  const cloudWallet = useCloudComposerWallet();
  const fundingGate = useSendFundingGate({
    surface: 'new_task',
    slot: 'new-task',
    enabled: cloudWallet !== null && guestGate.accountKey !== undefined,
    accountKey: guestGate.accountKey,
    walletIdentity: cloudWallet?.identityKey ?? null,
    providerApiKeys: canopyClient?.capabilities.providerApiKeys === true,
  });
  const [tied, setTied] = useState<SendTarget | null>(null);
  const target: SendTarget = {
    accountKey: guestGate.accountKey,
    workspaceLocalId,
    computer: isCloudLocalId(workspaceLocalId) ? null : computerScopeKey,
  };
  const targetNow = compareSendTarget(tied, target);
  const fundingProjectId = workspaceLocalId || (tied?.workspaceLocalId ?? '');
  const targetNowRef = useRef(targetNow);
  const workspaceLocalIdRef = useRef(fundingProjectId);
  const submitRef = useRef<
    ((input: FundedSubmitInput) => Promise<void>) | null
  >(null);
  const tryItFundingGateRef = useRef(fundingGate.gate);
  const cloudWalletRef = useRef(cloudWallet);
  useEffect(() => {
    targetNowRef.current = targetNow;
    workspaceLocalIdRef.current = fundingProjectId;
    tryItFundingGateRef.current = fundingGate.gate;
    cloudWalletRef.current = cloudWallet;
  });
  const modelFundingRef =
    useRef<SendFundingGateSend['modelFunding']>(undefined);
  const fundingGateSendFor = useCallback(
    (
      draft: { text: string; fileReferences: SerializedFileReference[] },
      targetLocalId: string | undefined,
    ): SendFundingGateSend => {
      const held = cloneComposerDraft(draft);
      return {
        workspaceLocalId: targetLocalId,
        personal:
          targetLocalId !== undefined &&
          cloudWallet?.isPersonalWorkspace(targetLocalId) === true,
        modelId: selectedModel ?? null,
        modelFunding: modelFundingRef.current,
        isStillCurrent: () =>
          (workspaceLocalIdRef.current || undefined) === targetLocalId &&
          composerDraftContentEquals(composerDraftRef.current, held),
        dispatch: () => {
          if (targetNowRef.current === 'unknown') return;
          void submitRef.current?.({
            text: held.text,
            fileReferences: [...held.fileReferences],
            skipFundingGate: true,
          });
        },
      };
    },
    [cloudWallet, selectedModel],
  );
  const fundingDraftRef = useRef<QueuedTaskDraft | null>(null);
  const savedSendRef = useRef<{ readonly id?: string } | null>(null);
  const [fundingPending, setFundingPending] = useState(false);
  const pendingFunding = usePendingSendFunding({
    pending: fundingPending,
    accountKey: guestGate.accountKey,
    workspaceLocalId: fundingProjectId || undefined,
    claim: () => claimPendingGuestSend(CHAT_SHELL_SESSION_ID),
    onFunded: ({ claimed }) => {
      const queued = fundingDraftRef.current;
      fundingDraftRef.current = null;
      if (queued === null) return;
      if (
        draftHolder !== undefined &&
        draftHolder.revision() !== queued.draftRevision
      ) {
        if (!claimed) claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
        setSendOutstanding(null);
        return;
      }
      if (claimed) clearGuestDraft(CHAT_SHELL_SESSION_ID);
      setQueuedDraft(claimed ? queued : { ...queued, claimOnFlush: true });
      setSendOutstanding('handoff');
    },
    needsProvider: (funding) =>
      decideSendFunding({
        read: funding,
        wallet: null,
        send: {
          modelId: selectedModel ?? null,
          modelFunding: modelFundingRef.current,
        },
        providerApiKeys: canopyClient?.capabilities.providerApiKeys === true,
      }).kind === 'needs_provider',
    onNeedsProvider: () => {
      const held = fundingDraftRef.current;
      fundingDraftRef.current = null;
      setSendOutstanding(null);
      if (held === null) return;
      fundingGate.adopt(
        {
          ...fundingGateSendFor(
            { text: held.text, fileReferences: held.fileReferences },
            workspaceLocalIdRef.current || undefined,
          ),
          surface: 'handoff',
        },
        { status: 'choose-provider' },
      );
    },
    onAbandon: (reason, funding) => {
      const abandoned = fundingDraftRef.current;
      fundingDraftRef.current = null;
      setSendOutstanding(null);
      if (
        abandoned !== null &&
        (reason === 'fetch_failed' ||
          reason === 'checkout_closed' ||
          reason === 'cannot_purchase')
      )
        fundingGate.adopt(
          {
            ...fundingGateSendFor(
              {
                text: abandoned.text,
                fileReferences: abandoned.fileReferences,
              },
              workspaceLocalIdRef.current || undefined,
            ),
            surface: 'handoff',
          },
          {
            status:
              reason === 'fetch_failed'
                ? 'failed'
                : reason === 'cannot_purchase'
                  ? 'unavailable'
                  : funding.paid === true
                    ? 'waiting'
                    : 'closed',
            ...(funding.organizationId === undefined
              ? {}
              : { organizationId: funding.organizationId }),
          },
        );
    },
  });
  useLayoutEffect(() => {
    if (guestDraftRestoreAttemptedRef.current) return;
    if (
      !guestGate.accountKey &&
      peekPendingGuestSend(CHAT_SHELL_SESSION_ID)?.tryItRequestId
    )
      return;
    guestDraftRestoreAttemptedRef.current = true;
    const draft = takeGuestDraft(
      CHAT_SHELL_SESSION_ID,
      { kind: 'new-task' },
      { accountKey: guestGate.accountKey },
    );
    /* eslint-disable react-hooks/set-state-in-effect */
    if (!draft || draft.autoSend !== true) {
      setSendOutstanding(null);
    }
    if (!draft) return;
    const savedSend = draft.awaitFunding === true && draft.autoSend === true;
    const waitsOnFunding = savedSend && handoffSendPending;
    const holderHoldsThisDraft =
      waitsOnFunding &&
      draftHolder !== undefined &&
      composerDraftContentEquals(draftHolder.read(), draft);
    if (!automaticRestoreAllowedRef.current && !holderHoldsThisDraft) {
      if (savedSend) claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
      setSendOutstanding(null);
      return;
    }
    tryItOwnerRef.current = draft.tryItLaunch?.accountKey;
    tryItLaunchRef.current = draft.tryItLaunch;
    setTryItHarnessSupport(draft.tryItLaunch?.harnessSupport);
    if (draft.modelId !== undefined) {
      setSelectedModel(draft.modelId);
    }
    if (draft.pluginSelections !== undefined) {
      setPluginSelections(draft.pluginSelections);
    }
    if (draft.destination === 'cloud') {
      setPreferCloudWorkspace(true);
      setTryItWorkspaceLocalId(draft.tryItLaunch?.workspaceLocalId);
    }
    publishComposerDraft(draft);
    if (savedSend && !waitsOnFunding) {
      claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
      setSendOutstanding(null);
      return;
    }
    if (waitsOnFunding) {
      savedSendRef.current = { id: draft.savedId };
      if (tiedSend?.savedId === draft.savedId) setTied(tiedSend);
      fundingDraftRef.current = {
        draftRevision: draftHolder?.revision(),
        text: draft.text,
        fileReferences: [...draft.fileReferences],
        autoSend: true,
      };
      setSendOutstanding('funding');
      setFundingPending(true);
      return;
    }
    if (
      draft.tryItLaunch?.intent === 'stage-draft' &&
      draft.autoSend !== true
    ) {
      const queued: QueuedTaskDraft = {
        draftRevision: draftHolder?.revision(),
        text: draft.text,
        fileReferences: [...draft.fileReferences],
        autoSend: true,
        tryItLaunch: draft.tryItLaunch,
      };
      const held = cloneComposerDraft(draft);
      const target = draft.tryItLaunch.workspaceLocalId;
      setSendOutstanding('handoff');
      void tryItFundingGateRef
        .current({
          workspaceLocalId: target,
          personal:
            target !== undefined &&
            cloudWalletRef.current?.isPersonalWorkspace(target) === true,
          modelId: draft.modelId ?? null,
          surface: 'try_it',
          isStillCurrent: () =>
            composerDraftContentEquals(composerDraftRef.current, held),
          dispatch: () => {
            setQueuedDraft(queued);
            setSendOutstanding('handoff');
          },
        })
        .then((verdict) => {
          if (verdict === 'send') setQueuedDraft(queued);
          else setSendOutstanding(null);
        });
      return;
    }
    if (
      draft.autoSend === true ||
      draft.tryItLaunch?.intent === 'stage-draft'
    ) {
      setQueuedDraft({
        draftRevision: draftHolder?.revision(),
        text: draft.text,
        fileReferences: [...draft.fileReferences],
        autoSend: true,
        ...(draft.tryItLaunch ? { tryItLaunch: draft.tryItLaunch } : {}),
      });
      setSendOutstanding('handoff');
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [
    draftHolder,
    publishComposerDraft,
    guestGate.accountKey,
    handoffSendPending,
  ]);
  const hasDraft =
    composerText.trim().length > 0 ||
    composerFileReferences.length > 0 ||
    queuedDraft !== null;
  const onDraftPresenceChangeRef = useRef(onDraftPresenceChange);
  useEffect(() => {
    onDraftPresenceChangeRef.current = onDraftPresenceChange;
  }, [onDraftPresenceChange]);
  const reportedDraftPresenceRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (reportedDraftPresenceRef.current === hasDraft) return;
    reportedDraftPresenceRef.current = hasDraft;
    onDraftPresenceChangeRef.current?.(hasDraft);
  }, [hasDraft]);
  useEffect(
    () => () => {
      if (reportedDraftPresenceRef.current === true) {
        onDraftPresenceChangeRef.current?.(false);
      }
    },
    [],
  );
  const [mode, setMode] = useState<'chat' | 'pipeline'>('chat');
  const mcpSignInDraftRef = useRef<McpSignInDraft>({
    text: '',
    fileReferences: [],
  });
  const changePluginSelections = useCallback(
    (next: RemoteControlChatTabPluginSelections): void => {
      mcpSignInDraftRef.current = {
        ...mcpSignInDraftRef.current,
        pluginSelections: next,
      };
      setPluginSelections(next);
    },
    [],
  );
  const [attachmentsStaged, setAttachmentsStaged] = useState(false);
  const saveDraftForMcpSignIn = useCallback((): AccountMcpBlockedPopupPlan => {
    return (
      mcpSignInDraftReturn(mcpSignInDraftRef.current, {
        attachmentsStaged,
      }) ?? 'stay'
    );
  }, [attachmentsStaged]);
  const [restoredWorkspaceLocalId, setRestoredWorkspaceLocalId] = useState<
    string | null
  >(null);
  const mcpDraftRestoreAttemptedRef = useRef(false);
  useEffect(() => {
    if (mcpDraftRestoreAttemptedRef.current) return;
    mcpDraftRestoreAttemptedRef.current = true;
    const draft = takeMcpSignInDraftFromLocation();
    if (draft === null || !automaticRestoreAllowedRef.current) return;
    /* eslint-disable react-hooks/set-state-in-effect */
    if (draft.workspaceLocalId !== undefined)
      setRestoredWorkspaceLocalId(draft.workspaceLocalId);
    publishComposerDraft(draft);
    if (draft.pluginSelections !== undefined)
      setPluginSelections(draft.pluginSelections);
    if (draft.modelId !== undefined) setSelectedModel(draft.modelId);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [publishComposerDraft]);
  const [pipelineDraft, setPipelineDraft] = useState<{
    text: string;
    fileReferences: SerializedFileReference[];
  } | null>(null);
  const [selectedPipelineId, setSelectedPipelineId] = useState('');
  const [pickedWorkflow, setPickedWorkflow] = useState<{
    workspaceLocalId: string;
    id: string;
    origin: string;
    inputs: Record<string, string> | undefined;
    rowLocalId: string;
    fingerprint: string;
  } | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const workflowChipDescriptionId = useId();
  const [pipelineInputValues, setPipelineInputValues] = useState<
    Record<string, string>
  >({});
  const [pipelineInputErrors, setPipelineInputErrors] = useState<
    Record<string, string>
  >({});
  const [planModeOverride, setPlanModeOverride] = useState<boolean>();
  const [thinkingLevelOverride, setThinkingLevelOverride] =
    useState<ThinkingLevel>();
  const [fastModeOverride, setFastModeOverride] = useState<boolean>();
  const selectManualModel = (
    model: string | undefined,
    harness?: AgentExecutionHarness,
  ): void => {
    sendOnModelRef.current = null;
    setSelectedModel(model);
    setSelectedHarness(harness);
    setFastModeOverride(undefined);
  };
  const [controlHydration, setControlHydration] = useState<{
    key: string;
    commandId: string | null;
  } | null>(null);
  const [controlHydrationError, setControlHydrationError] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [controlHydrationAttempt, setControlHydrationAttempt] = useState(0);
  const requestedHydrationKey = useRef<string | null>(null);
  const rootsRefresh = useRef<RootsRefreshWaiter | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedWorkspaceLocalId, setSubmittedWorkspaceLocalId] =
    useState('');
  const retryWorkspaceLocalId =
    retryableSubmission?.workspaceLocalId ?? submittedWorkspaceLocalId;
  const retryBlocked = filesOnlyIds.has(retryWorkspaceLocalId);
  const hasComposerNotice = Boolean(composerNotice);
  const retrySubmission = useRef<{
    submission: RemoteControlNewTaskDraft;
    submittedPlanMode: boolean;
    input: {
      text: string;
      fileReferences: SerializedFileReference[];
      cloudAttachmentFiles?: File[];
      cloudTurnTiming?: CloudTurnSubmissionTiming;
    };
    pipelineId?: string;
    pipelineInputs?: Record<string, string>;
  } | null>(null);

  const handledSubmitErrorRef = useRef(composerNoticeHandledSubmitError);
  useEffect(() => {
    handledSubmitErrorRef.current = composerNoticeHandledSubmitError;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError((current) =>
      current === composerNoticeHandledSubmitError ? null : current,
    );
  }, [composerNoticeHandledSubmitError]);
  useEffect(() => {
    if (!submitError) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSubmitting(false);
    setError(
      submitError === handledSubmitErrorRef.current ? null : submitError,
    );
  }, [submitError]);
  useEffect(() => {
    if (!hasComposerNotice) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError(null);
  }, [hasComposerNotice]);

  const resetTargetDraft = useCallback(
    (
      nextBaseTarget: BaseBranchTarget = DEFAULT_BASE_TARGET,
      preserveComposer = false,
      keepError = false,
    ): void => {
      sendOnModelRef.current = null;
      setBaseTarget(nextBaseTarget);
      if (!preserveComposer) {
        setComposerDraft({ text: '', fileReferences: [] });
      }
      setSelectedModel(undefined);
      setSelectedHarness(undefined);
      setPluginSelections(undefined);
      setPipelineDraft(null);
      setSelectedPipelineId('');
      if (!preserveComposer) setPickedWorkflow(null);
      setPipelineInputValues({});
      setPipelineInputErrors({});
      setPlanModeOverride(undefined);
      setThinkingLevelOverride(undefined);
      setFastModeOverride(undefined);
      setControlHydration(null);
      setControlHydrationError(null);
      requestedHydrationKey.current = null;
      setControlHydrationAttempt((value) => value + 1);
      rootsRefresh.current?.settle('failed');
      rootsRefresh.current = null;
      if (!keepError) setError(null);
    },
    [setBaseTarget, setComposerDraft],
  );

  const switchWorkspace = useCallback(
    (next: string): void => {
      setWorkspaceLocalId(next);
      setLastListed(null);
      if (onOtherComputer) setPromptSeed((current): number => current + 1);
    },
    [onOtherComputer],
  );
  const keepsProject =
    hasDraft ||
    sendOutstanding !== null ||
    attachmentsStaged ||
    selectedModel !== undefined ||
    pluginSelections !== undefined ||
    thinkingLevelOverride !== undefined ||
    fastModeOverride !== undefined ||
    planModeOverride !== undefined ||
    baseTarget.kind !== 'default' ||
    mode === 'pipeline' ||
    attachOpen ||
    workspaceLanding?.localId === workspaceLocalId;
  const projectExists = (listedWorkspace ?? missingWorkspace) !== undefined;
  const staysOnProject =
    projectExists &&
    (keepsProject || pickedWorkspaceLocalId === workspaceLocalId);
  const defaultWorkspace =
    workspaces.find(({ localId }) => localId === initialWorkspaceLocalId) ??
    workspaces[0];
  const projectGone = lastSelected !== null && !projectExists;
  const replacementLocalId = keepsProject
    ? initialWorkspaceLocalId
    : defaultWorkspace?.localId;
  const lastInitialWorkspaceLocalId = useRef(initialWorkspaceLocalId);
  const lastLandingRequestId = useRef(workspaceLanding?.requestId);
  const lastWorkspaceRequestId = useRef(workspaceRequest?.requestId);
  useEffect(() => {
    const previous = lastInitialWorkspaceLocalId.current;
    lastInitialWorkspaceLocalId.current = initialWorkspaceLocalId;
    const landing =
      workspaceLanding !== null &&
      workspaceLanding.requestId !== lastLandingRequestId.current
        ? workspaceLanding
        : null;
    lastLandingRequestId.current = workspaceLanding?.requestId;
    const request =
      workspaceRequest !== null &&
      workspaceRequest.requestId !== lastWorkspaceRequestId.current &&
      !(projectMissing && workspaceRequest.unlessMissing)
        ? workspaceRequest
        : null;
    lastWorkspaceRequestId.current = workspaceRequest?.requestId;
    const wanted =
      request?.localId ??
      (projectGone ? replacementLocalId : undefined) ??
      (initialWorkspaceLocalId === previous || staysOnProject
        ? undefined
        : initialWorkspaceLocalId);
    const next =
      landing?.localId ??
      (isFilesOnlyProject(canopyClient, wanted) ? undefined : wanted);
    if (!next || (next === workspaceLocalId && !onOtherComputer)) {
      return;
    }
    switchWorkspace(next);
    resetTargetDraft(DEFAULT_BASE_TARGET, true);
  }, [
    canopyClient,
    initialWorkspaceLocalId,
    onOtherComputer,
    projectGone,
    projectMissing,
    replacementLocalId,
    staysOnProject,
    switchWorkspace,
    workspaceLanding,
    workspaceRequest,
    resetTargetDraft,
    workspaceLocalId,
  ]);

  if (
    restoredWorkspaceLocalId !== null &&
    workspaces.some(
      (workspace) => workspace.localId === restoredWorkspaceLocalId,
    )
  ) {
    setRestoredWorkspaceLocalId(null);
    if (workspaceLocalId !== restoredWorkspaceLocalId) {
      setWorkspaceLocalId(restoredWorkspaceLocalId);
      setBaseTarget(DEFAULT_BASE_TARGET);
    }
  }
  if (preferCloudWorkspace) {
    const cloudWorkspace = workspaces.find(
      (workspace) =>
        isCloudLocalId(workspace.localId) &&
        (!tryItWorkspaceLocalId || workspace.localId === tryItWorkspaceLocalId),
    );
    if (cloudWorkspace) {
      setPreferCloudWorkspace(false);
      if (workspaceLocalId !== cloudWorkspace.localId) {
        setWorkspaceLocalId(cloudWorkspace.localId);
        setBaseTarget(DEFAULT_BASE_TARGET);
      }
    }
  }
  const mayUseFilesOnly = keepsProject || waitsForProjects;
  const selectedWorkspace =
    listedWorkspace ??
    missingWorkspace ??
    (workspaceLocalId ? undefined : defaultWorkspace) ??
    (mayUseFilesOnly
      ? listedWorkspaces.find(({ localId }) => filesOnlyIds.has(localId))
      : undefined);
  const presentLocalId = projectMissing
    ? undefined
    : selectedWorkspace?.localId;
  const filesOnlySelected = isFilesOnlyProject(canopyClient, presentLocalId);
  const projectBlocked = filesOnlySelected || projectMissing;
  const hostCommandsDisabled = isCommandsDisabled(presentLocalId);
  const commandsDisabled = hostCommandsDisabled || projectBlocked;
  const onlyFilesOnly = workspaces.length === 0 && !waitsForProjects;
  const pickMayReturn =
    projectMissing &&
    pickedWorkspaceLocalId === workspaceLocalId &&
    pickedDeviceId !== null &&
    pickedDeviceId === direct.selection?.deviceId &&
    stillPaired &&
    state.overviewReadAt === undefined &&
    filesOnlyIds.size === 0;
  const leavesUnlisted =
    unlistedWorkspace !== undefined &&
    !keepsProject &&
    !pickMayReturn &&
    (onOtherComputer || workspaceLocalId !== initialWorkspaceLocalId);
  if (leavesUnlisted) {
    setLastListed(null);
    if (error !== null) setError(null);
  }
  if (
    (filesOnlySelected && !mayUseFilesOnly) ||
    (leavesUnlisted && !onOtherComputer)
  )
    setWorkspaceLocalId((current) =>
      current === workspaceLocalId
        ? (workspaces.find(({ localId }) => localId === initialWorkspaceLocalId)
            ?.localId ?? '')
        : current,
    );
  if (selectedWorkspace && !workspaceLocalId) {
    setWorkspaceLocalId(selectedWorkspace.localId);
    setBaseTarget(DEFAULT_BASE_TARGET);
  }
  const firstScreen = useFirstScreen();
  const [firstScreenProject] = useState(() => {
    const localId = selectedWorkspace?.localId;
    if (localId === undefined || !isCloudLocalId(localId)) return null;
    const externalId = cloudExternalIdOf(localId);
    const prompts = firstScreen?.starterPrompts;
    const settings = firstScreenBody(
      firstScreen?.peek(cloudWorkspaceSettingsPath(externalId)),
    );
    return {
      prompts:
        prompts?.workspaceExternalId === externalId
          ? prompts.prompts
          : undefined,
      defaults:
        settings === undefined ? undefined : cloudWorkspaceDefaultsOf(settings),
      localId,
    };
  });
  const [resolvedSuggestedPrompts, setResolvedSuggestedPrompts] = useState<{
    workspaceLocalId: string;
    revision: number;
    prompts: readonly SuggestedPrompt[] | null;
  } | null>(() =>
    firstScreenProject?.prompts === undefined
      ? null
      : {
          workspaceLocalId: firstScreenProject.localId,
          revision: suggestedPromptsRevision,
          prompts: firstScreenProject.prompts,
        },
  );
  const selectedWorkspaceLocalId = projectBlocked
    ? undefined
    : selectedWorkspace?.localId;
  const pendingPromptsRead = useRef(
    firstScreen?.pending === true && firstScreenProject?.prompts === undefined
      ? firstScreen
      : null,
  );
  const heldPromptsKey =
    resolvedSuggestedPrompts === null
      ? null
      : `${resolvedSuggestedPrompts.workspaceLocalId}\0${String(resolvedSuggestedPrompts.revision)}`;
  useEffect(() => {
    if (!selectedWorkspaceLocalId || !resolveSuggestedPromptsForWorkspace) {
      return;
    }
    if (
      heldPromptsKey ===
      `${selectedWorkspaceLocalId}\0${String(suggestedPromptsRevision)}`
    ) {
      return;
    }
    let cancelled = false;
    const pending = pendingPromptsRead.current;
    pendingPromptsRead.current = null;
    const externalId = isCloudLocalId(selectedWorkspaceLocalId)
      ? cloudExternalIdOf(selectedWorkspaceLocalId)
      : undefined;
    const served =
      pending === null
        ? Promise.resolve(undefined)
        : pending.ready.then(() => {
            const picked = pending.starterPrompts;
            return picked !== undefined &&
              picked.workspaceExternalId === externalId
              ? picked.prompts
              : undefined;
          });
    void served
      .then((picked) =>
        picked === undefined
          ? resolveSuggestedPromptsForWorkspace(selectedWorkspaceLocalId).then(
              (prompts) =>
                prompts === null ? null : pickSuggestedPrompts(prompts),
            )
          : picked,
      )
      .then((prompts) => {
        if (!cancelled) {
          setResolvedSuggestedPrompts({
            workspaceLocalId: selectedWorkspaceLocalId,
            revision: suggestedPromptsRevision,
            prompts,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedSuggestedPrompts({
            workspaceLocalId: selectedWorkspaceLocalId,
            revision: suggestedPromptsRevision,
            prompts: null,
          });
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    heldPromptsKey,
    resolveSuggestedPromptsForWorkspace,
    selectedWorkspaceLocalId,
    suggestedPromptsRevision,
  ]);
  const [cloudWorkspaceDefaults, setCloudWorkspaceDefaults] = useState<{
    workspaceLocalId: string;
    revision: number;
    selections: RemoteControlChatTabPluginSelections | null;
    defaultModelDefinitionId?: string | null;
  } | null>(() =>
    firstScreenProject?.defaults === undefined ||
    firstScreenProject.defaults === null
      ? null
      : {
          workspaceLocalId: firstScreenProject.localId,
          revision: suggestedPromptsRevision,
          selections: firstScreenProject.defaults.defaultPluginSelections,
          defaultModelDefinitionId:
            firstScreenProject.defaults.defaultModelDefinitionId,
        },
  );
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const webCoreRef = useRef(webCore);
  useLayoutEffect(() => {
    webCoreRef.current = webCore;
  }, [webCore]);
  const cloudDefaultsWorkspaceLocalId =
    selectedWorkspaceLocalId !== undefined &&
    isCloudLocalId(selectedWorkspaceLocalId)
      ? selectedWorkspaceLocalId
      : undefined;
  const firstScreenShell = useContext(FirstScreenShellStateContext);
  const setNewTaskModelOwner = firstScreenShell?.setNewTaskModelOwner;
  const {
    workspaceId: catalogWorkspaceId,
    organizationId: catalogOrganizationId,
  } = cloudModelCatalogOwnerOf(
    cloudDefaultsWorkspaceLocalId,
    selectedWorkspace?.sharedFrom === true ? selectedWorkspace : null,
  );
  useLayoutEffect(() => {
    if (!setNewTaskModelOwner || cloudDefaultsWorkspaceLocalId === undefined)
      return;
    setNewTaskModelOwner({
      ...(catalogWorkspaceId !== undefined && {
        workspaceId: catalogWorkspaceId,
      }),
      ...(catalogOrganizationId !== undefined && {
        organizationId: catalogOrganizationId,
      }),
    });
    return () => setNewTaskModelOwner(null);
  }, [
    cloudDefaultsWorkspaceLocalId,
    catalogWorkspaceId,
    catalogOrganizationId,
    setNewTaskModelOwner,
  ]);
  const pendingDefaultsRead = useRef(
    firstScreen?.pending === true && firstScreenProject?.defaults === undefined
      ? firstScreen
      : null,
  );
  const heldDefaultsKey =
    cloudWorkspaceDefaults === null
      ? null
      : `${cloudWorkspaceDefaults.workspaceLocalId}\0${String(cloudWorkspaceDefaults.revision)}`;
  useEffect(() => {
    if (cloudDefaultsWorkspaceLocalId === undefined) return;
    if (
      heldDefaultsKey ===
      `${cloudDefaultsWorkspaceLocalId}\0${String(suggestedPromptsRevision)}`
    ) {
      return;
    }
    let cancelled = false;
    const pending = pendingDefaultsRead.current;
    pendingDefaultsRead.current = null;
    const externalId = cloudExternalIdOf(cloudDefaultsWorkspaceLocalId);
    void takeFirstScreen(pending, cloudWorkspaceSettingsPath(externalId))
      .then((served) =>
        fetchCloudWorkspaceDefaults(externalId, served, webCoreRef.current),
      )
      .then((defaults) => {
        if (cancelled) return;
        setCloudWorkspaceDefaults({
          workspaceLocalId: cloudDefaultsWorkspaceLocalId,
          revision: suggestedPromptsRevision,
          selections: defaults?.defaultPluginSelections ?? null,
          defaultModelDefinitionId: defaults?.defaultModelDefinitionId,
        });
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    cloudDefaultsWorkspaceLocalId,
    heldDefaultsKey,
    suggestedPromptsRevision,
  ]);
  const cloudDefaultPluginSelections =
    cloudDefaultsWorkspaceLocalId !== undefined &&
    cloudWorkspaceDefaults?.workspaceLocalId ===
      cloudDefaultsWorkspaceLocalId &&
    cloudWorkspaceDefaults.revision === suggestedPromptsRevision
      ? (cloudWorkspaceDefaults.selections ?? undefined)
      : undefined;
  const projectDefaultModel =
    cloudWorkspaceDefaults !== null &&
    cloudWorkspaceDefaults.workspaceLocalId === selectedWorkspaceLocalId &&
    cloudWorkspaceDefaults.revision === suggestedPromptsRevision &&
    cloudWorkspaceDefaults.defaultModelDefinitionId !== undefined
      ? (cloudWorkspaceDefaults.defaultModelDefinitionId ?? undefined)
      : (selectedWorkspace?.defaultModelDefinitionId ?? undefined);
  const resolvedPromptsForSelection =
    selectedWorkspaceLocalId !== undefined &&
    resolvedSuggestedPrompts?.workspaceLocalId === selectedWorkspaceLocalId &&
    resolvedSuggestedPrompts.revision === suggestedPromptsRevision
      ? resolvedSuggestedPrompts.prompts
      : undefined;
  const isCowork = selectedWorkspace
    ? workspaceLayout(selectedWorkspace) === 'flat'
    : false;
  const targetCapabilities = useWorkspaceCapabilities(
    selectedWorkspace?.localId ?? '',
  );
  const hasWorktreeCreationAffordances =
    !isCowork &&
    (targetCapabilities.workspaceCreation === 'remote-clone' ||
      targetCapabilities.workspaceCreation === 'full');
  const baseBranchComputerKey = computerScopeKey ?? sessionId;
  const baseBranchesEnabled =
    hasWorktreeCreationAffordances &&
    targetCapabilities.worktreeBaseBranch === true &&
    !projectMissing &&
    selectedWorkspace?.type === 'single-repo' &&
    !BASE_BRANCH_REFUSED_COMPUTERS.has(baseBranchComputerKey);
  const baseBranchCatalogue = useBaseBranchCatalogue({
    workspaceId: selectedWorkspace?.localId ?? null,
    enabled: baseBranchesEnabled,
  });
  const [baseBranchReadComputerKey, setBaseBranchReadComputerKey] = useState(
    baseBranchComputerKey,
  );
  if (
    baseBranchCatalogue.status === 'loading' &&
    baseBranchReadComputerKey !== baseBranchComputerKey
  ) {
    setBaseBranchReadComputerKey(baseBranchComputerKey);
  }
  const baseBranchReadRefused =
    baseBranchReadComputerKey === baseBranchComputerKey &&
    baseBranchCatalogue.status === 'error' &&
    isRemoteChannelUnavailable(baseBranchCatalogue.error);
  useEffect(() => {
    if (baseBranchReadRefused)
      BASE_BRANCH_REFUSED_COMPUTERS.add(baseBranchComputerKey);
  }, [baseBranchComputerKey, baseBranchReadRefused]);
  const currentBaseBranchCatalogue =
    baseBranchCatalogue.catalogueWorkspaceId === selectedWorkspace?.localId
      ? baseBranchCatalogue.catalogue
      : null;
  const branchBasesOffered =
    baseBranchesEnabled &&
    !baseBranchReadRefused &&
    currentBaseBranchCatalogue?.supported !== false;
  const baseBranchState: BaseBranchPickerBranchState = branchBasesOffered
    ? baseBranchCatalogueState({
        status:
          currentBaseBranchCatalogue === null &&
          baseBranchCatalogue.status !== 'error'
            ? 'loading'
            : baseBranchCatalogue.status,
        catalogue: currentBaseBranchCatalogue,
        exact: true,
      })
    : UNSUPPORTED_BRANCH_BASES;
  const derivedDefault =
    branchBasesOffered && currentBaseBranchCatalogue !== null
      ? defaultBaseBranchTarget(currentBaseBranchCatalogue)
      : null;
  const catalogueDefault = derivedDefault?.observed ? derivedDefault : null;
  const effectiveBaseTarget: BaseBranchTarget =
    baseTarget.kind === 'default' && catalogueDefault !== null
      ? {
          kind: 'branch',
          branchName: catalogueDefault.branchName,
          isRemote: catalogueDefault.isRemote,
        }
      : baseTarget;
  const coworkReferenceChat =
    isCowork && selectedWorkspace
      ? coworkReferenceChatFor(state, selectedWorkspace.localId)
      : undefined;

  const selectedWorkspaceName =
    selectedWorkspace === undefined ? null : selectedWorkspace.name;
  useEffect(() => {
    if (!onSelectedWorkspaceLabelChange) return;
    onSelectedWorkspaceLabelChange(selectedWorkspaceName);
    return (): void => {
      onSelectedWorkspaceLabelChange(null);
    };
  }, [onSelectedWorkspaceLabelChange, selectedWorkspaceName]);
  const shownWorkspaceLocalId = selectedWorkspace?.localId;
  useEffect(() => {
    onSelectedWorkspaceChange?.(shownWorkspaceLocalId);
    return (): void => onSelectedWorkspaceChange?.(undefined);
  }, [onSelectedWorkspaceChange, shownWorkspaceLocalId]);

  const worktrees = newTaskWorktrees(state, selectedWorkspace?.localId);
  const editorCatalogWorktreeId = baseWorktreeId || worktrees[0]?.localId;
  const baseWorktreeRows = baseBranchWorktreeRows(worktrees);
  const renderBaseBranchPicker = (testIdPrefix: string): JSX.Element => (
    <BaseBranchPicker
      value={effectiveBaseTarget}
      onChange={(next) => resetTargetDraft(next, true)}
      worktrees={baseWorktreeRows}
      branches={baseBranchState}
      onOpen={branchBasesOffered ? baseBranchCatalogue.refresh : undefined}
      onRetryBranches={
        branchBasesOffered ? baseBranchCatalogue.refresh : undefined
      }
      defaultOption={
        catalogueDefault === null ? NEW_WORKTREE_OPTION : undefined
      }
      disabled={submitting}
      testIdPrefix={testIdPrefix}
      triggerVariant="field"
      className="relative min-w-0"
    />
  );
  const hydrationKey =
    selectedWorkspaceLocalId && editorCatalogWorktreeId
      ? `${selectedWorkspaceLocalId}:${editorCatalogWorktreeId}`
      : null;
  const referenceChat = selectedWorkspace
    ? referenceChatForTarget(
        state,
        selectedWorkspace.localId,
        editorCatalogWorktreeId,
      )
    : undefined;
  const controlsWorktree = worktrees.find(
    (worktree) => worktree.localId === editorCatalogWorktreeId,
  );
  const matchingHydrationCommandId =
    controlHydration?.key === hydrationKey ? controlHydration.commandId : null;
  const matchingHydrationFailed =
    matchingHydrationCommandId !== null &&
    state.failedCommandErrors[matchingHydrationCommandId] !== undefined;
  useEffect(() => {
    if (projectMissing) {
      requestedHydrationKey.current = null;
      setControlHydration(null);
    }
    if (
      !selectedWorkspace ||
      !editorCatalogWorktreeId ||
      !hydrationKey ||
      commandsDisabled ||
      matchingHydrationFailed ||
      requestedHydrationKey.current === hydrationKey
    ) {
      return;
    }
    requestedHydrationKey.current = hydrationKey;
    rootsRefresh.current?.settle('failed');
    const waiter = createRootsRefreshWaiter(hydrationKey);
    rootsRefresh.current = waiter;
    setControlHydrationError(null);
    setControlHydration({ key: hydrationKey, commandId: null });
    void onRequestWorktreeState({
      workspaceLocalId: selectedWorkspace.localId,
      worktreeLocalId: editorCatalogWorktreeId,
    })
      .then(({ commandId }) => {
        if (rootsRefresh.current !== waiter) return;
        setControlHydration((current) =>
          current?.key === hydrationKey
            ? { key: hydrationKey, commandId }
            : current,
        );
      })
      .catch((requestError: unknown) => {
        waiter.settle('failed');
        if (rootsRefresh.current !== waiter) return;
        requestedHydrationKey.current = null;
        setControlHydration((current) =>
          current?.key === hydrationKey ? null : current,
        );
        setControlHydrationError({
          key: hydrationKey,
          message:
            requestError instanceof Error
              ? requestError.message
              : 'Unable to load task controls.',
        });
      });
  }, [
    commandsDisabled,
    controlHydrationAttempt,
    editorCatalogWorktreeId,
    hydrationKey,
    matchingHydrationFailed,
    onRequestWorktreeState,
    projectMissing,
    selectedWorkspace,
  ]);
  const hydrationCommandId =
    controlHydration?.key === hydrationKey ? controlHydration.commandId : null;
  const streamedHydrationError = hydrationCommandId
    ? state.failedCommandErrors[hydrationCommandId]
    : undefined;
  useEffect(() => {
    if (!hydrationKey || !hydrationCommandId || !streamedHydrationError) return;
    queueMicrotask(() => {
      if (requestedHydrationKey.current !== hydrationKey) return;
      if (rootsRefresh.current?.key === hydrationKey)
        rootsRefresh.current.settle('failed');
      setControlHydrationError({
        key: hydrationKey,
        message: streamedHydrationError,
      });
    });
  }, [hydrationCommandId, hydrationKey, streamedHydrationError]);
  useEffect(() => {
    if (!hydrationKey || !hydrationCommandId) return;
    if (!state.completedCommandIds.includes(hydrationCommandId)) return;
    if (rootsRefresh.current?.key === hydrationKey)
      rootsRefresh.current.settle('settled');
    queueMicrotask(() => {
      setControlHydration((current) =>
        current?.key === hydrationKey &&
        current.commandId === hydrationCommandId
          ? null
          : current,
      );
    });
  }, [hydrationCommandId, hydrationKey, state.completedCommandIds]);
  const hydrationPending =
    controlHydration?.key === hydrationKey &&
    (controlHydration.commandId === null ||
      !state.completedCommandIds.includes(controlHydration.commandId));
  const hydrationRefreshesRootsOnly =
    selectedWorkspace !== undefined &&
    isCloudLocalId(selectedWorkspace.localId);
  const catalogPending =
    cloudDefaultsWorkspaceLocalId !== undefined &&
    firstScreenShell?.catalogLanded(cloudDefaultsWorkspaceLocalId) === false;
  const controlsError =
    controlHydrationError?.key === hydrationKey
      ? controlHydrationError.message
      : null;
  const controlsHydrating =
    (hydrationPending &&
      !hydrationRefreshesRootsOnly &&
      controlsError === null) ||
    catalogPending;
  const rootsRefreshing = hydrationPending && hydrationRefreshesRootsOnly;
  const latestFileRoots = useRef(state.fileRoots);
  useLayoutEffect(() => {
    latestFileRoots.current = state.fileRoots;
  }, [state.fileRoots]);
  useEffect(() => {
    const waiters = rootsRefresh;
    const requestedKey = requestedHydrationKey;
    return (): void => {
      waiters.current?.settle('failed');
      waiters.current = null;
      requestedKey.current = null;
    };
  }, []);
  const footerStatusVisible = Boolean(
    sendOutstanding || submitting || controlsHydrating || fundingGate.checking,
  );
  const targetIsCloud =
    selectedWorkspace === undefined
      ? workspaceProvisioning !== undefined || snapshotPending
      : isCloudLocalId(selectedWorkspace.localId);
  const attachmentsUnavailable = attachmentsStaged && !targetIsCloud;
  const composerSessionId = targetIsCloud ? sessionId : undefined;
  const globalStandaloneChats = state.standaloneChats;
  const globalChatSummaries = state.chatSummaries;
  const globalAvailableModels = state.availableModels;
  const globalProviderAvailability = state.providerAvailability;
  const carrierCatalog = useMemo(
    () =>
      carrierModelCatalog(
        {
          standaloneChats: globalStandaloneChats,
          chatSummaries: globalChatSummaries,
        },
        targetIsCloud,
      ),
    [globalStandaloneChats, globalChatSummaries, targetIsCloud],
  );
  const shellCatalog = useMemo(
    () =>
      shellModelCatalog({
        availableModels: globalAvailableModels,
        providerAvailability: globalProviderAvailability,
      }),
    [globalAvailableModels, globalProviderAvailability],
  );
  const provisionDeclined = workspaceProvisioning?.status === 'declined';
  const provisionFailed = workspaceProvisioning?.status === 'error';
  const handBackDraft = useCallback(
    (
      draft: {
        readonly text: string;
        readonly fileReferences: readonly SerializedFileReference[];
      },
      expectedRevision: number | undefined,
    ): void => {
      if (draftHolder?.revision() === expectedRevision) setComposerDraft(draft);
      setSendOutstanding(null);
    },
    [draftHolder, setComposerDraft],
  );
  const handedBackRef = useRef<QueuedTaskDraft | null>(null);
  const changeDraftRef = useRef<ChangeChatDraft>(null);
  const returnQueuedDraft = useCallback(
    (queued: QueuedTaskDraft): void => {
      if (queued.autoSend) {
        handBackDraft(queued, queued.draftRevision);
        return;
      }
      const above = (newer: ComposerDraftSnapshot): ComposerDraftSnapshot =>
        withReturnedSends(queued, newer.text.trim() ? [newer] : []);
      if (draftHolder && shownDraftHolderRef.current !== draftHolder)
        draftHolder.update(above(draftHolder.read()));
      else if (!changeDraftRef.current?.(above)) {
        const box = composerDraftRef.current;
        const joined = above(box);
        if (box.text !== '')
          flushSync(() => setComposerDraft(EMPTY_COMPOSER_DRAFT));
        setComposerDraft(joined);
      }
      setSendOutstanding(null);
    },
    [draftHolder, handBackDraft, setComposerDraft],
  );
  const showsAddProjectScreen =
    selectedWorkspace === undefined &&
    workspaceProvisioning === undefined &&
    !snapshotPending;
  if (
    fundingPending &&
    listedWorkspace &&
    !preferCloudWorkspace &&
    targetNow === 'same' &&
    tied?.computer !== target.computer
  )
    setTied(target);
  useEffect(() => {
    if (tied?.accountKey && !guestGate.isGuest)
      tiedSend = { ...tied, savedId: savedSendRef.current?.id };
  }, [guestGate.isGuest, tied]);
  useEffect(() => {
    if (
      (!controlsError &&
        !(targetNow === 'other' && queuedDraft?.autoSend) &&
        (!projectBlocked || preferCloudWorkspace) &&
        !provisionDeclined &&
        !provisionFailed &&
        !showsAddProjectScreen) ||
      queuedDraft === null
    ) {
      return;
    }
    queueMicrotask(() => {
      if (handedBackRef.current === queuedDraft) return;
      handedBackRef.current = queuedDraft;
      setQueuedDraft(null);
      if (
        queuedDraft.claimOnFlush &&
        peekGuestDraft(CHAT_SHELL_SESSION_ID)?.savedId ===
          savedSendRef.current?.id
      )
        claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
      returnQueuedDraft(queuedDraft);
    });
  }, [
    controlsError,
    preferCloudWorkspace,
    projectBlocked,
    provisionDeclined,
    provisionFailed,
    queuedDraft,
    returnQueuedDraft,
    showsAddProjectScreen,
    targetNow,
  ]);
  const releaseFundingHold = fundingGate.release;
  useEffect(() => {
    if (
      (!projectBlocked && !projectGone && targetNow !== 'other') ||
      preferCloudWorkspace
    )
      return;
    releaseFundingHold();
    if (savedSendRef.current !== null)
      cancelSavedGuestSend(CHAT_SHELL_SESSION_ID, savedSendRef.current.id);
    if (fundingDraftRef.current === null) return;
    fundingDraftRef.current = null;
    queueMicrotask(() => {
      setFundingPending(false);
      setSendOutstanding(null);
    });
  }, [
    fundingPending,
    preferCloudWorkspace,
    projectBlocked,
    projectGone,
    releaseFundingHold,
    targetNow,
  ]);
  const controlsBase: NewTaskControlsBase = {
    projectDefaultModel,
    isGuest: false,
    isCowork,
    targetIsCloud,
    cloudWorkspace: isCloudLocalId(selectedWorkspace?.localId ?? ''),
    hasWorktreeCreationAffordances,
    ...(selectedModel === undefined ? {} : { selectedModel }),
    ...(selectedHarness === undefined ? {} : { selectedHarness }),
    ...(thinkingLevelOverride === undefined ? {} : { thinkingLevelOverride }),
    ...(planModeOverride === undefined ? {} : { planModeOverride }),
    ...(fastModeOverride === undefined ? {} : { fastModeOverride }),
    ...(pluginSelections === undefined ? {} : { pluginSelections }),
    cloudDefaults: cloudDefaultsWorkspaceLocalId !== undefined,
    ...(cloudDefaultPluginSelections === undefined
      ? {}
      : { cloudDefaultPluginSelections }),
  };
  const controlsInput = {
    ...controlsBase,
    catalogPending,
    ...(referenceChat === undefined ? {} : { referenceChat }),
    ...(coworkReferenceChat === undefined ? {} : { coworkReferenceChat }),
    ...(controlsWorktree === undefined ? {} : { controlsWorktree }),
    carrierCatalog,
    shellCatalog,
  };
  const defaultControls = resolveNewTaskComposerControls(controlsInput);
  const tryItModel =
    tryItHarnessSupport && selectedModel === undefined
      ? resolveTryItModelId({
          models: defaultControls.availableModels ?? [],
          currentModelId: defaultControls.effectiveModel,
          currentExecutionHarness: resolveModelSelectionMetadata({
            catalog: defaultControls.availableModels,
            selection: defaultControls.effectiveModel,
          }).executionHarness,
          support: tryItHarnessSupport,
        })
      : undefined;
  const newTaskControls =
    tryItModel === undefined
      ? defaultControls
      : resolveNewTaskComposerControls({
          ...controlsInput,
          selectedModel: tryItModel,
        });
  const {
    availableModels,
    providerAvailability,
    planMode,
    thinkingLevel,
    effectiveModel,
    cloudFastModeSupported,
    providerType,
    submittedThinkingLevel,
    executionHarness,
    fastMode,
    effectivePluginSelections,
    submittedPluginSelections,
  } = newTaskControls;
  const effectiveModelFunding = availableModels?.find(
    (option) => option.id === effectiveModel,
  )?.funding;
  useEffect(() => {
    modelFundingRef.current = effectiveModelFunding;
  });
  useEffect(() => {
    mcpSignInDraftRef.current = {
      text: composerText,
      fileReferences: composerFileReferences,
      ...(pluginSelections === undefined ? {} : { pluginSelections }),
      ...(selectedModel === undefined ? {} : { modelId: selectedModel }),
      ...(selectedWorkspace === undefined
        ? {}
        : { workspaceLocalId: selectedWorkspace.localId }),
    };
  });
  const mcpSignInEnabled =
    cloudDefaultsWorkspaceLocalId !== undefined && !isCowork;
  const mcpSignInWorkspaceId = cloudCapabilityCatalogWorkspaceId(
    selectedWorkspace?.localId,
  );
  const mcpSignIn = useMcpSignInOnAdd({
    enabled: mcpSignInEnabled,
    scope: sessionId,
    ...(mcpSignInWorkspaceId === undefined
      ? {}
      : { workspaceId: mcpSignInWorkspaceId }),
    blockedPopupReturn: saveDraftForMcpSignIn,
  });
  const pipelineIdentity = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string =>
    [
      pipeline.workspaceLocalId ?? '',
      pipeline.worktreeLocalId ?? '',
      pipeline.pipelineId ?? pipeline.localId,
    ].join('\0');
  const livePipelineIdentities = new Set(state.pipelines.map(pipelineIdentity));
  const taskReadyPipelines = [
    ...state.pipelines,
    ...syncedPipelines.filter(
      (pipeline) => !livePipelineIdentities.has(pipelineIdentity(pipeline)),
    ),
  ]
    .filter(
      (pipeline) =>
        pipeline.workspaceLocalId === selectedWorkspace?.localId &&
        pipeline.worktreeLocalId === editorCatalogWorktreeId &&
        pipeline.triggerTypes?.includes('task_ready') === true &&
        !isSharedRemoteControlPipeline(pipeline) &&
        supportsWorktreeExecution(pipeline.scopes),
    )
    .filter(
      (pipeline, index, all) =>
        all.findIndex(
          (candidate) =>
            pipelineIdentity(candidate) === pipelineIdentity(pipeline),
        ) === index,
    );
  const shownSyncPause = taskReadyPipelines.some(
    (pipeline) => !livePipelineIdentities.has(pipelineIdentity(pipeline)),
  )
    ? syncPause
    : null;
  const selectedPipeline = taskReadyPipelines.find(
    (pipeline) => pipeline.localId === selectedPipelineId,
  );
  const workflowPickId = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string => pipeline.pipelineId ?? pipeline.localId;
  const workflowFingerprint = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string =>
    JSON.stringify([
      pipeline.name,
      pipeline.source,
      pipeline.triggerTypes,
      pipeline.scopes,
      pipeline.taskReadyInputs,
      pipeline.revision,
    ]);
  const workflowPickOrigin = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string => pipeline.origin ?? 'project';
  const pickedPipeline =
    pickedWorkflow === null ||
    pickedWorkflow.workspaceLocalId !== selectedWorkspace?.localId
      ? undefined
      : taskReadyPipelines.find(
          (pipeline) =>
            workflowPickId(pipeline) === pickedWorkflow.id &&
            workflowPickOrigin(pipeline) === pickedWorkflow.origin,
        );
  const selectMode = (next: 'chat' | 'pipeline'): void => {
    if (next === 'chat') setPickedWorkflow(null);
    setMode(next);
  };
  const openAttachWorkflow = (): void => {
    const pipeline = pickedPipeline ?? taskReadyPipelines[0];
    setSelectedPipelineId(pipeline?.localId ?? '');
    setPipelineInputValues({
      ...initializeInputValues(
        visibleInputDefinitions(pipeline?.taskReadyInputs),
      ),
      ...(pickedPipeline === undefined ? {} : pickedWorkflow?.inputs),
    });
    setPipelineInputErrors({});
    setAttachOpen(true);
  };
  const missingMessage =
    workspaces.length > 0
      ? PROJECT_UNAVAILABLE_MESSAGE
      : ONLY_PROJECT_UNAVAILABLE_MESSAGE;
  const filesOnlyMessage = waitsForProjects
    ? `${FILES_ONLY_PROJECT_LABEL}.`
    : onlyFilesOnly
      ? FILES_ONLY_NEW_TASK_MESSAGE
      : FILES_ONLY_SELECTED_MESSAGE;
  const closeWorkflowDialog = (): void => {
    setPipelineDraft(null);
    setAttachOpen(false);
  };
  const workflowMenuItems = hasWorktreeCreationAffordances
    ? [
        buildWorkflowMenuItem({
          attachedName: pickedPipeline?.name ?? null,
          onOpen: openAttachWorkflow,
          disabled: submitting,
          dataTestId: 'portal-new-task-workflow',
        }),
      ]
    : undefined;
  const workflowChip =
    hasWorktreeCreationAffordances && mode === 'pipeline'
      ? buildWorkflowChip({
          workflowName: pickedPipeline?.name ?? null,
          disabled: submitting,
          onDisable: (): void => selectMode('chat'),
          descriptionId: workflowChipDescriptionId,
          dataTestId: 'remote-control-new-task-workflow-chip',
        })
      : undefined;
  const selectedPipelineExecutionId =
    selectedPipeline?.pipelineId ?? selectedPipeline?.localId;
  const selectedInputDefinitions = visibleInputDefinitions(
    selectedPipeline?.taskReadyInputs,
  );
  const selectedPipelineNeedsPairedDesktop =
    selectedPipeline !== undefined &&
    !livePipelineIdentities.has(pipelineIdentity(selectedPipeline)) &&
    Object.values(selectedInputDefinitions).some(
      (definition) =>
        definition.required === true &&
        definition.type === 'choice' &&
        (definition.options ?? []).length === 0,
    );

  const commit = async (
    input: {
      text: string;
      fileReferences: SerializedFileReference[];
      cloudAttachmentFiles?: File[];
      cloudTurnTiming?: CloudTurnSubmissionTiming;
    },
    pipelineId?: string,
    pipelineInputs?: Record<string, string>,
    retrying = false,
    submittedRevision = draftHolder?.revision(),
    pipelineRevision?: string,
    pipelineDefinitionWorktreeId?: string,
  ): Promise<CommitOutcome> => {
    if (tryItOwnerRef.current && tryItOwnerRef.current !== guestGate.accountKey)
      return 'refused';
    const text = input.text.trim();
    const sourceWorktreeId = isCowork
      ? COWORK_HOME_WORKTREE_ID
      : editorCatalogWorktreeId;
    if (
      !selectedWorkspace ||
      preferCloudWorkspace ||
      (!text &&
        (input.cloudAttachmentFiles?.length ?? 0) === 0 &&
        input.fileReferences.length === 0) ||
      commandsDisabled ||
      (!retrying && (submitting || controlsHydrating || controlsError))
    ) {
      return 'refused';
    }
    let cloudTurnTiming =
      input.cloudTurnTiming ??
      (isCloudLocalId(selectedWorkspace.localId)
        ? createCloudSubmissionTiming('new_task')
        : undefined);
    const launch = tryItLaunchRef.current;
    let boundLaunch: GuestDraftTryItLaunch | undefined;
    if (launch) {
      try {
        boundLaunch = bindGuestTryItWorkspace(
          CHAT_SHELL_SESSION_ID,
          launch,
          selectedWorkspace.localId,
        );
        tryItLaunchRef.current = boundLaunch;
      } catch (error) {
        setError(
          error instanceof Error
            ? error.message
            : 'Your saved chat could not be restored. Try again.',
        );
        return 'refused';
      }
      if (cloudTurnTiming)
        cloudTurnTiming = { ...cloudTurnTiming, requestId: launch.requestId };
    }
    setSubmitting(true);
    setSendOutstanding((current) => current ?? 'in-view');
    setError(null);
    const submittedPlanMode =
      retrying && retrySubmission.current
        ? retrySubmission.current.submittedPlanMode
        : isGenuinePlanModeUse({
            planMode,
            planAvailable: hasWorktreeCreationAffordances,
            planReadOnly: isPlanModeReadOnly(providerType),
            pipelineMode: mode === 'pipeline',
          });
    let fileRoots = state.fileRoots;
    if (rootsRefreshing) {
      const outcome = await (rootsRefresh.current?.done ?? 'settled');
      if (outcome === 'failed') {
        setSubmitting(false);
        return 'refused';
      }
      fileRoots = latestFileRoots.current;
    }
    try {
      const submission: RemoteControlNewTaskDraft =
        retrying && retrySubmission.current
          ? retrySubmission.current.submission
          : {
              ...(boundLaunch ? { tryItLaunch: boundLaunch } : {}),
              ...(cloudTurnTiming === undefined ? {} : { cloudTurnTiming }),
              mode: hasWorktreeCreationAffordances ? mode : 'chat',
              workspaceLocalId: selectedWorkspace.localId,
              ...(hasWorktreeCreationAffordances && baseWorktreeId
                ? { baseWorktreeId }
                : {}),
              ...(hasWorktreeCreationAffordances &&
              effectiveBaseTarget.kind === 'branch'
                ? { baseBranch: baseBranchRef(effectiveBaseTarget) }
                : {}),
              text,
              fileReferences: input.fileReferences,
              ...(input.cloudAttachmentFiles?.length
                ? { cloudAttachmentFiles: input.cloudAttachmentFiles }
                : {}),
              planMode,
              ...(submittedThinkingLevel !== undefined
                ? { thinkingLevel: submittedThinkingLevel }
                : {}),
              ...((cloudFastModeSupported || providerType === 'codex') &&
              (!isCowork || fastModeOverride !== undefined)
                ? { fastMode }
                : {}),
              ...(effectiveModel ? { model: effectiveModel } : {}),
              ...(providerType ? { providerType } : {}),
              ...(executionHarness ? { executionHarness } : {}),
              ...(submittedPluginSelections
                ? { pluginSelections: submittedPluginSelections }
                : {}),
              ...(pipelineId ? { pipelineId } : {}),
              ...(pipelineInputs ? { pipelineInputs } : {}),
              ...(pipelineId && pipelineRevision ? { pipelineRevision } : {}),
              ...(pipelineId && pipelineDefinitionWorktreeId
                ? { pipelineDefinitionWorktreeId }
                : {}),
              ...(input.fileReferences.length > 0 && sourceWorktreeId
                ? {
                    ...(!isCloudLocalId(selectedWorkspace.localId)
                      ? {
                          fileReferenceSource: {
                            projectId: selectedWorkspace.localId,
                            worktreeId: sourceWorktreeId,
                          },
                        }
                      : {}),
                    ...(isCloudLocalId(selectedWorkspace.localId) &&
                    editorCatalogWorktreeId
                      ? {
                          fileReferenceSourceRoots: sourceRootsForReferences(
                            fileRoots,
                            selectedWorkspace.localId,
                            editorCatalogWorktreeId,
                            input.fileReferences,
                          ),
                        }
                      : {}),
                  }
                : {}),
            };
      setSubmittedWorkspaceLocalId(submission.workspaceLocalId);
      retrySubmission.current = {
        submission,
        submittedPlanMode,
        input: { ...input, cloudTurnTiming },
        ...(pipelineId ? { pipelineId } : {}),
        ...(pipelineInputs ? { pipelineInputs } : {}),
      };
      await onSubmit(submission);
    } catch (submitError) {
      setSubmitting(false);
      if (isWorktreeCreatePending(submitError)) {
        if (!retrying) handBackDraft(input, submittedRevision);
        return 'pending';
      }
      if (isWorktreeCreateAlreadyInFlight(submitError)) return 'accepted';
      if (
        submitError instanceof Error &&
        submitError.message === composerNoticeHandledSubmitError
      ) {
        setError(null);
        return 'refused';
      }
      setError(
        submitError instanceof Error
          ? submitError.message
          : 'Unable to create the task. Try again.',
      );
      return 'refused';
    }
    const liveDraft = draftHolder?.read() ?? composerDraft;
    if (
      draftHolder?.revision() === submittedRevision &&
      composerDraftContentEquals(liveDraft, input)
    ) {
      setComposerDraft({ text: '', fileReferences: [] });
    }
    if (submittedPlanMode) void planModeHintStore?.getState().markTried();
    if (!pipelineId) void gitHubStarPromptStore?.getState().noteTurnSent();
    return 'accepted';
  };

  const submit = async (input?: FundedSubmitInput): Promise<void> => {
    const text = input?.text ?? composerText;
    if (
      !selectedWorkspace ||
      preferCloudWorkspace ||
      (!text.trim() &&
        (input?.cloudAttachmentFiles?.length ?? 0) === 0 &&
        (input?.fileReferences?.length ?? composerFileReferences.length) ===
          0) ||
      submitting ||
      commandsDisabled ||
      controlsHydrating ||
      controlsError
    ) {
      return;
    }
    const draft = {
      text,
      fileReferences: input?.fileReferences ?? composerFileReferences,
      ...(input?.cloudAttachmentFiles?.length
        ? { cloudAttachmentFiles: input.cloudAttachmentFiles }
        : {}),
    };
    if (mode === 'pipeline' && hasWorktreeCreationAffordances) {
      if (pickedPipeline !== undefined && pickedWorkflow !== null) {
        const definitions = visibleInputDefinitions(
          pickedPipeline.taskReadyInputs,
        );
        const values = {
          ...initializeInputValues(definitions),
          ...pickedWorkflow.inputs,
        };
        const revision = pickedPipeline.revision;
        const isProjectWorkflow =
          workflowPickOrigin(pickedPipeline) === 'project';
        const revisionHoldsForRun =
          revision !== undefined &&
          (!isProjectWorkflow || baseWorktreeId !== '');
        const definitionWorktreeId = isProjectWorkflow
          ? pickedPipeline.worktreeLocalId
          : undefined;
        if (
          revisionHoldsForRun &&
          pickedWorkflow.rowLocalId === pickedPipeline.localId &&
          pickedWorkflow.fingerprint === workflowFingerprint(pickedPipeline) &&
          Object.keys(validateInputValues(definitions, values)).length === 0
        ) {
          const submittedRevision = draftHolder?.revision();
          const outcome = await commit(
            draft,
            pickedPipeline.pipelineId ?? pickedPipeline.localId,
            pickedWorkflow.inputs,
            false,
            submittedRevision,
            revision,
            definitionWorktreeId,
          );
          if (outcome === 'accepted') selectMode('chat');
          if (outcome === 'refused') {
            setPickedWorkflow((current) =>
              current === pickedWorkflow
                ? { ...current, fingerprint: '' }
                : current,
            );
            handBackDraft(draft, submittedRevision);
            if (draft.cloudAttachmentFiles?.length)
              throw new Error(
                'The task was not sent. Your draft is preserved.',
              );
          }
          if (outcome === 'pending' && draft.cloudAttachmentFiles?.length) {
            throw new WorktreeCreatePendingError();
          }
          return;
        }
        setSelectedPipelineId(pickedPipeline.localId);
        setPipelineInputValues(values);
        setPipelineInputErrors({});
        setPipelineDraft(draft);
        return;
      }
      const pipeline =
        pickedWorkflow === null ? taskReadyPipelines[0] : pickedPipeline;
      setSelectedPipelineId(pipeline?.localId ?? '');
      setPipelineInputValues(
        initializeInputValues(
          visibleInputDefinitions(pipeline?.taskReadyInputs),
        ),
      );
      setPipelineInputErrors({});
      setPipelineDraft(draft);
      return;
    }
    if (
      input?.skipFundingGate !== true &&
      isCloudLocalId(selectedWorkspace.localId) &&
      !draft.cloudAttachmentFiles?.length
    ) {
      const verdict = await fundingGate.gate(
        fundingGateSendFor(
          { text: draft.text, fileReferences: draft.fileReferences },
          selectedWorkspace.localId,
        ),
      );
      if (verdict !== 'send') return;
    }
    const submittedRevision = draftHolder?.revision();
    const outcome = await commit(draft);
    if (outcome === 'pending' && draft.cloudAttachmentFiles?.length) {
      throw new WorktreeCreatePendingError();
    }
    if (outcome === 'refused') {
      handBackDraft(draft, submittedRevision);
      if (draft.cloudAttachmentFiles?.length)
        throw new Error('The task was not sent. Your draft is preserved.');
    }
  };

  useEffect(() => {
    submitRef.current = submit;
  });
  useEffect(() => {
    if (sendOnModelRef.current === null) return;
    if (sendOnModelRef.current !== selectedModel || controlsHydrating) return;
    sendOnModelRef.current = null;
    const draft = composerDraftRef.current;
    void submitRef.current?.({
      text: draft.text,
      fileReferences: [...draft.fileReferences],
    });
  }, [controlsHydrating, selectedModel]);

  const suggestedPromptRows = !showsAddProjectScreen ? (
    <NewTaskSuggestedPromptRows
      resolved={resolvedPromptsForSelection}
      generic={suggestedPrompts}
      workspaceLocalId={selectedWorkspaceLocalId}
      onSelect={handleSuggestedPrompt}
    />
  ) : null;
  const heroActionsPlaceholder =
    suggestedPromptRows !== null &&
    suggestedPrompts !== undefined &&
    suggestedPrompts.length > 0 ? (
      <div inert aria-hidden="true">
        <SuggestedPromptRows
          prompts={suggestedPrompts}
          surface="chat"
          onSelect={noopSuggestedPrompt}
          testId="remote-control-new-task-suggestions-placeholder"
        />
      </div>
    ) : null;
  const heroSuggestions =
    suggestionsReplacement !== undefined && !showsAddProjectScreen ? (
      suggestionsReplacement
    ) : (
      <FirstScreenRegion fallback={heroActionsPlaceholder}>
        {suggestedPromptRows}
      </FirstScreenRegion>
    );
  if (!selectedWorkspace) {
    if (showsAddProjectScreen) {
      return (
        <Surface
          as="section"
          variant="tinted-panel"
          className="relative flex min-h-0 min-w-0 flex-1 overflow-auto"
          data-testid="remote-control-new-task"
        >
          <div className="relative mx-auto flex w-full max-w-3xl flex-col items-center gap-6 self-start p-6">
            <Surface variant="subtle">
              <div className="flex flex-col items-center gap-3 px-4 py-3">
                <p className="text-center text-s fg-secondary">
                  {workspaces.length === 0 && filesOnlyIds.size > 0
                    ? FILES_ONLY_NEW_TASK_MESSAGE
                    : 'Add a project before creating a task'}
                </p>
                {onRequestAddWorkspace ? (
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="remote-control-new-task-empty-add-workspace"
                    onClick={(): void => {
                      onRequestAddWorkspace();
                    }}
                  >
                    Add a project
                  </Button>
                ) : null}
              </div>
            </Surface>
          </div>
        </Surface>
      );
    }

    return (
      <>
        <ComposerHeroLayout
          testId="remote-control-new-task"
          headingTestId="remote-control-new-task-heading"
          heading={heading}
          footnote={footnote}
          heroActions={heroSuggestions}
          composerNotice={composerNotice}
          composerReplacement={composerReplacement}
          composer={
            <ChatInput
              key={`waiting:${promptSeed}`}
              githubStarPromptEnabled={false}
              composerText={composerText}
              setComposerText={setComposerText}
              commandsDisabled={false}
              sendBlocked={provisionDeclined || sendOutstanding !== null}
              autoFocus
              turnInFlight={false}
              visibleStatus={visibleStatus}
              onSend={(input): void => {
                const text = input?.text ?? composerText;
                if (
                  !text.trim() &&
                  (input?.cloudAttachmentFiles?.length ?? 0) === 0 &&
                  (input?.fileReferences?.length ??
                    composerFileReferences.length) === 0
                )
                  return;
                setComposerDraft({ text: '', fileReferences: [] });
                setQueuedDraft({
                  draftRevision: draftHolder?.revision(),
                  cloudTurnTiming: createCloudSubmissionTiming('new_task'),
                  text,
                  fileReferences:
                    input?.fileReferences ?? composerFileReferences,
                  ...(input?.cloudAttachmentFiles?.length
                    ? { cloudAttachmentFiles: input.cloudAttachmentFiles }
                    : {}),
                });
                setSendOutstanding('in-view');
              }}
              onStop={() => {}}
              sessionId={composerSessionId}
              initialText={composerText}
              initialFileReferences={composerFileReferences}
              onDraftChange={setComposerDraft}
              changeDraftRef={changeDraftRef}
              onPendingAttachmentsChange={setAttachmentsStaged}
              model={effectiveModel}
              capturedHarness={executionHarness}
              modelHarnessLocked={false}
              availableModels={availableModels}
              providerAvailability={providerAvailability}
              onSelectModel={selectManualModel}
              chatControlsVisible
              canUsePlanMode={false}
              planMode={false}
              thinkingLevel={thinkingLevel}
              allowThinkingDefault
              thinkingDefaultSelected={thinkingLevelOverride === undefined}
              onCycleThinking={(next): void => {
                setThinkingLevelOverride(next === 'default' ? undefined : next);
              }}
              footerSlot={
                <div className={COMPOSER_FOOTER_ROW_CLASSNAME}>
                  <ComposerWorkspacePlaceholder
                    label={snapshotPending ? '' : DEFAULT_WORKSPACE_NAME}
                    testId="remote-control-new-task-workspace-pending"
                  />
                </div>
              }
              footerStatus={
                sendOutstanding && !provisionDeclined && !provisionFailed ? (
                  <RemoteControlProgressStatus
                    testId="remote-control-new-task-provisioning"
                    align="end"
                    title={
                      sendOutstanding === 'in-view' && !snapshotPending
                        ? PROVISIONING_FULL_MESSAGE
                        : undefined
                    }
                  >
                    {sendOutstanding === 'funding' &&
                    pendingFunding.status === 'checkout'
                      ? FUNDING_PENDING_MESSAGE
                      : sendOutstanding === 'in-view' && !snapshotPending
                        ? PROVISIONING_MESSAGE
                        : STARTING_CHAT_MESSAGE}
                  </RemoteControlProgressStatus>
                ) : null
              }
            />
          }
          status={
            <>
              {provisionDeclined ? (
                <div
                  className="flex flex-col items-center gap-3"
                  data-testid="remote-control-new-task-provision-declined"
                  role="status"
                >
                  <p className="text-center text-s fg-secondary">
                    Add a project to get started.
                  </p>
                  {onRequestAddWorkspace ? (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid="remote-control-new-task-provision-declined-add-workspace"
                      onClick={(): void => {
                        onRequestAddWorkspace();
                      }}
                    >
                      Add a project
                    </Button>
                  ) : null}
                </div>
              ) : provisionFailed ? (
                <Notice
                  className="w-full"
                  errorSource="remote-control-new-task-provision-error"
                  intent="destructive"
                  data-testid="remote-control-new-task-provision-error"
                  actions={
                    <>
                      {onRequestAddWorkspace ? (
                        <NoticeButton
                          data-testid="remote-control-new-task-provision-add-workspace"
                          onClick={(): void => {
                            onRequestAddWorkspace();
                          }}
                        >
                          Add a project
                        </NoticeButton>
                      ) : null}
                      <NoticeButton
                        variant="primary"
                        data-testid="remote-control-new-task-provision-retry"
                        onClick={workspaceProvisioning.onRetry}
                      >
                        Try again
                      </NoticeButton>
                    </>
                  }
                >
                  Your project couldn&apos;t be set up.
                </Notice>
              ) : null}
            </>
          }
        />
      </>
    );
  }

  const WorkspaceGlyph =
    selectedWorkspace.type === 'cowork'
      ? CoworkWorkspaceIcon
      : selectedWorkspace.type === 'multi-repo'
        ? MultiRepoIcon
        : SingleRepoWorkspaceIcon;

  const cloudDestinationNotice =
    preferCloudWorkspace && !snapshotPending ? (
      <Notice
        errorSource="try-it-cloud-workspace-required"
        intent="destructive"
        data-testid="try-it-cloud-workspace-required"
        actions={
          <NoticeButton onClick={(): void => window.location.reload()}>
            Try again
          </NoticeButton>
        }
      >
        A cloud project is required to open this chat. Your prompt is saved.
      </Notice>
    ) : null;

  const pickerValue = onOtherComputer
    ? `missing:${selectedWorkspace.localId}`
    : selectedWorkspace.localId;
  const workspacePicker = (
    <RemoteControlNewTaskSelector
      ariaLabel="Workspace"
      dataTestId="remote-control-new-task-workspace"
      disabled={submitting}
      icon={<WorkspaceGlyph className="h-5 w-5 shrink-0 fg-accent" />}
      value={pickerValue}
      noProjectValue={
        (!projectMissing || onOtherComputer) &&
        isDefaultCoworkWorkspaceId(selectedWorkspace.localId) &&
        isCowork &&
        targetCapabilities.standaloneChatCreate === true
          ? selectedWorkspace.localId
          : undefined
      }
      options={[
        ...(unlistedWorkspace
          ? [
              {
                value: pickerValue,
                label: unlistedWorkspace.name,
                ...(projectMissing
                  ? { disabledReason: PROJECT_UNAVAILABLE_LABEL }
                  : {}),
              },
            ]
          : []),
        ...listedWorkspaces.map((workspace) => ({
          value: workspace.localId,
          label: workspace.name,
          ...(filesOnlyIds.has(workspace.localId)
            ? { disabledReason: FILES_ONLY_PROJECT_LABEL }
            : {}),
        })),
      ]}
      onChange={(nextWorkspaceLocalId) => {
        switchWorkspace(nextWorkspaceLocalId);
        setPickedWorkspaceLocalId(nextWorkspaceLocalId);
        setPickedDeviceId(direct.selection?.deviceId ?? null);
        const keepError =
          filesOnlySelected && retryWorkspaceLocalId !== '' && !retryBlocked;
        resetTargetDraft(DEFAULT_BASE_TARGET, true, keepError);
      }}
    />
  );

  return (
    <>
      <ComposerHeroLayout
        testId="remote-control-new-task"
        headingTestId="remote-control-new-task-heading"
        heading={heading}
        footnote={footnote}
        heroActions={
          <Stack gap="hero">
            {continueSection}
            {heroSuggestions}
          </Stack>
        }
        composerAccessory={
          <>
            {cloudDestinationNotice}
            {isCloudLocalId(selectedWorkspace.localId) &&
            !isCowork &&
            !submitting &&
            sendOutstanding === null ? (
              <NewTaskMcpSignIn
                enabled
                scope={sessionId}
                workspaceId={cloudCapabilityCatalogWorkspaceId(
                  selectedWorkspace.localId,
                )}
                selections={effectivePluginSelections ?? NO_PLUGIN_SELECTIONS}
                blockedPopupReturn={saveDraftForMcpSignIn}
              />
            ) : null}
          </>
        }
        overlay={
          <>
            <QueuedTaskDraftFlusher
              ready={
                !commandsDisabled &&
                !submitting &&
                !controlsHydrating &&
                !controlsError &&
                !preferCloudWorkspace &&
                (targetNow === 'same' || !queuedDraft?.autoSend)
              }
              draft={queuedDraft}
              onFlush={(draft): void => {
                setQueuedDraft(null);
                if (draft.claimOnFlush === true) {
                  if (!claimPendingGuestSend(CHAT_SHELL_SESSION_ID)) {
                    setSendOutstanding(null);
                    return;
                  }
                  clearGuestDraft(CHAT_SHELL_SESSION_ID);
                }
                const send = (): void => {
                  const earlierTry = retrySubmission.current;
                  void commit(
                    draft,
                    undefined,
                    undefined,
                    false,
                    draft.draftRevision,
                  ).then((outcome) => {
                    if (outcome !== 'refused') return;
                    if (retrySubmission.current === earlierTry)
                      returnQueuedDraft(draft);
                    else handBackDraft(draft, draft.draftRevision);
                  });
                };
                const gateTarget = selectedWorkspace?.localId;
                if (
                  draft.autoSend === true ||
                  draft.tryItLaunch !== undefined ||
                  (draft.cloudAttachmentFiles?.length ?? 0) > 0 ||
                  gateTarget === undefined ||
                  !isCloudLocalId(gateTarget)
                ) {
                  send();
                  return;
                }
                const held = fundingGateSendFor(draft, gateTarget);
                let handedBack = false;
                void fundingGate
                  .gate({
                    ...held,
                    isStillCurrent: () =>
                      handedBack
                        ? held.isStillCurrent()
                        : (workspaceLocalIdRef.current || undefined) ===
                          gateTarget,
                  })
                  .then((verdict) => {
                    const boxEdited =
                      draftHolder !== undefined &&
                      draftHolder.revision() !== draft.draftRevision;
                    if (verdict === 'send' || boxEdited) {
                      if (verdict === 'held') fundingGate.release();
                      send();
                      return;
                    }
                    handedBack = true;
                    returnQueuedDraft(draft);
                  });
              }}
            />
            {workflowChip && (
              <WorkflowChipDescription
                id={workflowChipDescriptionId}
                workflowName={pickedPipeline?.name ?? null}
              />
            )}
            {(pipelineDraft || attachOpen) && (
              <DialogModal
                onClose={closeWorkflowDialog}
                title={
                  attachOpen ? ATTACH_WORKFLOW_COPY.title : 'Run task workflow'
                }
                subtitle={
                  attachOpen
                    ? ATTACH_WORKFLOW_COPY.subtitle
                    : 'Select a workflow with a task_ready trigger'
                }
                titleId="portal-new-task-pipeline-title"
                dataTestId="remote-control-new-task-pipeline-dialog"
                maxWidth="lg"
                footer={
                  <>
                    <Button
                      variant="secondary"
                      size="compact"
                      onClick={closeWorkflowDialog}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="primary"
                      size="compact"
                      data-testid="remote-control-new-task-pipeline-run"
                      disabled={
                        !selectedPipelineExecutionId ||
                        selectedPipelineNeedsPairedDesktop ||
                        (!attachOpen &&
                          (commandsDisabled ||
                            controlsHydrating ||
                            Boolean(controlsError)))
                      }
                      onClick={() => {
                        const inputErrors = validateInputValues(
                          selectedInputDefinitions,
                          pipelineInputValues,
                        );
                        if (Object.keys(inputErrors).length > 0) {
                          setPipelineInputErrors(inputErrors);
                          return;
                        }
                        const inputs = buildInputPayload(
                          selectedInputDefinitions,
                          pipelineInputValues,
                        );
                        if (attachOpen) {
                          if (
                            selectedPipeline !== undefined &&
                            selectedWorkspace !== undefined
                          ) {
                            setPickedWorkflow({
                              workspaceLocalId: selectedWorkspace.localId,
                              id: workflowPickId(selectedPipeline),
                              origin: workflowPickOrigin(selectedPipeline),
                              inputs,
                              rowLocalId: selectedPipeline.localId,
                              fingerprint:
                                workflowFingerprint(selectedPipeline),
                            });
                            setMode('pipeline');
                          }
                          setAttachOpen(false);
                          return;
                        }
                        const draft = pipelineDraft;
                        setPipelineDraft(null);
                        if (draft === null) return;
                        const reviewedAttached =
                          pickedPipeline !== undefined &&
                          pickedPipeline.localId === selectedPipelineId;
                        const reviewedProject =
                          selectedPipeline !== undefined &&
                          workflowPickOrigin(selectedPipeline) === 'project';
                        const bindsReviewedCopy =
                          !reviewedProject || baseWorktreeId !== '';
                        const reviewedRevision = bindsReviewedCopy
                          ? selectedPipeline?.revision
                          : undefined;
                        void commit(
                          draft,
                          selectedPipelineExecutionId,
                          inputs,
                          false,
                          draftHolder?.revision(),
                          reviewedRevision,
                          reviewedRevision !== undefined && reviewedProject
                            ? selectedPipeline.worktreeLocalId
                            : undefined,
                        ).then((outcome) => {
                          if (outcome === 'accepted' && reviewedAttached)
                            selectMode('chat');
                        });
                      }}
                    >
                      {attachOpen
                        ? ATTACH_WORKFLOW_COPY.insertLabel
                        : 'Run workflow'}
                    </Button>
                  </>
                }
              >
                {shownSyncPause ? (
                  <SyncedInventoryPausedNotice
                    deviceName={shownSyncPause.deviceName}
                  />
                ) : null}
                {taskReadyPipelines.length > 0 ? (
                  <Select
                    aria-label="Task workflow"
                    data-testid="remote-control-new-task-pipeline-select"
                    options={taskReadyPipelines.map((pipeline) => ({
                      value: pipeline.localId,
                      label: pipeline.name,
                    }))}
                    value={selectedPipelineId}
                    onValueChange={(nextPipelineId) => {
                      const pipeline = taskReadyPipelines.find(
                        (candidate) => candidate.localId === nextPipelineId,
                      );
                      setSelectedPipelineId(nextPipelineId);
                      setPipelineInputValues(
                        initializeInputValues(
                          visibleInputDefinitions(pipeline?.taskReadyInputs),
                        ),
                      );
                      setPipelineInputErrors({});
                    }}
                  />
                ) : (
                  <Surface variant="base" corner="16" padding="compact">
                    <p className="text-s fg-secondary">
                      No workflows with task_ready trigger found
                    </p>
                  </Surface>
                )}
                {Object.keys(selectedInputDefinitions).length > 0 && (
                  <div
                    className="flex flex-col gap-3"
                    data-testid="remote-control-new-task-pipeline-inputs"
                  >
                    {Object.entries(selectedInputDefinitions).map(
                      ([name, definition]) => (
                        <PipelineInputField
                          key={name}
                          name={name}
                          definition={definition}
                          value={pipelineInputValues[name] ?? ''}
                          error={pipelineInputErrors[name]}
                          onChange={(value) => {
                            setPipelineInputValues((current) => ({
                              ...current,
                              [name]: value,
                            }));
                            setPipelineInputErrors((current) => {
                              if (!current[name]) return current;
                              const next = { ...current };
                              delete next[name];
                              return next;
                            });
                          }}
                        />
                      ),
                    )}
                  </div>
                )}
                {projectBlocked && !attachOpen && (
                  <Notice intent="neutral" role="none">
                    {projectMissing ? missingMessage : filesOnlyMessage}
                  </Notice>
                )}
                {selectedPipelineNeedsPairedDesktop && (
                  <Notice
                    intent="neutral"
                    role="none"
                    data-testid="remote-control-new-task-pipeline-needs-desktop"
                  >
                    This workflow asks for a choice only your computer has. Open{' '}
                    {brandDisplayName} there to start it.
                  </Notice>
                )}
              </DialogModal>
            )}
          </>
        }
        composerNotice={
          projectMissing ? (
            <Notice composerRank="paired-connection" intent="neutral">
              {missingMessage}
            </Notice>
          ) : filesOnlySelected ? (
            <Notice
              composerRank="files-only-computer"
              intent="neutral"
              actions={
                onlyFilesOnly && onRequestAddWorkspace ? (
                  <NoticeButton
                    data-testid="remote-control-new-task-files-only-add-workspace"
                    onClick={(): void => {
                      onRequestAddWorkspace();
                    }}
                  >
                    Add a project
                  </NoticeButton>
                ) : undefined
              }
            >
              {filesOnlyMessage}
            </Notice>
          ) : (
            composerNotice
          )
        }
        composerReplacement={targetIsCloud ? composerReplacement : undefined}
        composer={
          <div>
            <ChatInput
              githubStarPromptEnabled={false}
              beforeComposer={(composerTip) => (
                <ComposerDrawer
                  edge="top"
                  data-testid="new-task-composer-drawer"
                >
                  {composerTip}
                </ComposerDrawer>
              )}
              key={`${selectedWorkspace.localId}:${promptSeed}`}
              composerText={composerText}
              setComposerText={setComposerText}
              commandsDisabled={
                commandsDisabled || submitting || fundingGate.checking
              }
              editorDisabled={
                hostCommandsDisabled || submitting || fundingGate.checking
              }
              sendBlocked={
                controlsHydrating ||
                !!controlsError ||
                sendOutstanding !== null ||
                fundingGate.checking ||
                attachmentsUnavailable
              }
              autoFocus
              turnInFlight={false}
              visibleStatus={visibleStatus}
              onSend={submit}
              attachmentsEnabled={
                mode === 'chat' &&
                targetCapabilities.chatAttachments === true &&
                (!isCowork || targetCapabilities.standaloneChatCreate === true)
              }
              deferAttachmentUploads
              onStop={() => {}}
              sessionId={composerSessionId}
              initialText={composerText}
              initialFileReferences={composerFileReferences}
              onDraftChange={setComposerDraft}
              changeDraftRef={changeDraftRef}
              onPendingAttachmentsChange={setAttachmentsStaged}
              workspaceLocalId={selectedWorkspace.localId}
              computer={
                isCloudLocalId(selectedWorkspace.localId) ? null : draftComputer
              }
              worktreeLocalId={
                isCowork ? COWORK_HOME_WORKTREE_ID : editorCatalogWorktreeId
              }
              multiRepo={selectedWorkspace.type === 'multi-repo'}
              {...newTaskChatInputControls(
                newTaskControls,
                isCloudLocalId(selectedWorkspace.localId),
              )}
              capturedHarness={executionHarness}
              modelHarnessLocked={false}
              controlsFromFirstScreen={
                isCloudLocalId(selectedWorkspace.localId)
                  ? (render): ReactNode => (
                      <NewTaskControlsFromFirstScreen
                        base={controlsBase}
                        workspaceLocalId={selectedWorkspace.localId}
                        baseWorktreeId={baseWorktreeId}
                        ownCatalog={
                          (newTaskControls.availableModels?.length ?? 0) > 0
                        }
                        render={render}
                      />
                    )
                  : undefined
              }
              onSelectModel={selectManualModel}
              inheritWorkspacePluginSelections={pluginSelections === undefined}
              onChangePluginSelections={
                isCowork ? undefined : changePluginSelections
              }
              {...(mcpSignInEnabled
                ? { onPluginSelectionsApplied: mcpSignIn.onApplied }
                : {})}
              chatControlsVisible={
                !hasWorktreeCreationAffordances || mode === 'chat'
              }
              {...(workflowMenuItems
                ? { extraPlusItems: workflowMenuItems }
                : {})}
              {...(workflowChip ? { workflowChip } : {})}
              canUsePlanMode={hasWorktreeCreationAffordances}
              planHintPipelineMode={mode === 'pipeline'}
              planHintReadOnly={isPlanModeReadOnly(providerType)}
              onPlanModeChange={(next): void => {
                setPlanModeOverride(next);
              }}
              onCycleThinking={(next): void => {
                setThinkingLevelOverride(next === 'default' ? undefined : next);
              }}
              allowThinkingDefault
              thinkingDefaultSelected={thinkingLevelOverride === undefined}
              onFastModeChange={setFastModeOverride}
              footerSlot={
                <div className={COMPOSER_FOOTER_ROW_CLASSNAME}>
                  {workspacePicker}

                  {hasWorktreeCreationAffordances &&
                    renderBaseBranchPicker('remote-control-new-task-branch')}
                </div>
              }
              phoneFooterSlot={
                projectBlocked ? (
                  workspaces.length > 0 && workspacePicker
                ) : hasWorktreeCreationAffordances ? (
                  <div
                    className={`${COMPOSER_FOOTER_ROW_CLASSNAME}${
                      footerStatusVisible ? ' pointer-events-none' : ''
                    }`}
                    data-phone-footer-inert={
                      footerStatusVisible ? 'true' : 'false'
                    }
                  >
                    {renderBaseBranchPicker(
                      'remote-control-new-task-branch-phone',
                    )}
                  </div>
                ) : undefined
              }
              footerStatus={
                fundingGate.footerMessage !== null &&
                !sendOutstanding &&
                !submitting ? (
                  <p
                    className="flex min-w-0 items-center justify-end gap-2 text-right text-s fg-secondary"
                    data-testid="remote-control-new-task-funding-hold"
                    role="status"
                    aria-live="polite"
                  >
                    {fundingGate.footerMessage}
                  </p>
                ) : footerStatusVisible ? (
                  <RemoteControlProgressStatus
                    testId={
                      sendOutstanding || submitting || fundingGate.checking
                        ? 'remote-control-new-task-submitting'
                        : 'remote-control-new-task-controls-hydrating'
                    }
                    align="end"
                  >
                    {sendOutstanding === 'funding' &&
                    pendingFunding.status === 'checkout'
                      ? FUNDING_PENDING_MESSAGE
                      : sendOutstanding || submitting || fundingGate.checking
                        ? STARTING_CHAT_MESSAGE
                        : 'Loading task controls…'}
                  </RemoteControlProgressStatus>
                ) : null
              }
            />
          </div>
        }
        status={
          <>
            {attachmentsUnavailable && (
              <Notice
                intent="neutral"
                data-testid="remote-control-new-task-attachments-unavailable"
              >
                {NEW_TASK_ATTACHMENTS_UNAVAILABLE}
              </Notice>
            )}
            {controlsError && !submitting && (
              <WebErrorBanner
                errorSource="remote-control-new-task-controls-error"
                testId="remote-control-new-task-controls-error"
                className="w-full"
                secondaryAction={
                  <NoticeButton
                    data-testid="remote-control-new-task-controls-retry"
                    onClick={() => {
                      requestedHydrationKey.current = null;
                      setControlHydration(null);
                      setControlHydrationError(null);
                      setControlHydrationAttempt((value) => value + 1);
                    }}
                  >
                    {TRY_AGAIN_LABEL}
                  </NoticeButton>
                }
                error="Couldn't load task controls."
                details={controlsError}
                blockMessageFromReplay
              />
            )}
            {error && (
              <WebErrorBanner
                errorSource="remote-control-new-task-submit-error"
                testId="remote-control-new-task-submit-error"
                className="w-full"
                secondaryAction={
                  <NoticeButton
                    data-testid="remote-control-new-task-submit-retry"
                    disabled={commandsDisabled || retryBlocked}
                    onClick={() => {
                      if (retryableSubmission !== undefined) {
                        retrySubmission.current = {
                          submission: retryableSubmission,
                          submittedPlanMode: isGenuinePlanModeUse({
                            planMode: retryableSubmission.planMode,
                            planAvailable: hasWorktreeCreationAffordances,
                            planReadOnly: isPlanModeReadOnly(
                              retryableSubmission.providerType,
                            ),
                            pipelineMode:
                              retryableSubmission.mode === 'pipeline',
                          }),
                          input: retryableSubmission,
                          pipelineId: retryableSubmission.pipelineId,
                          pipelineInputs: retryableSubmission.pipelineInputs,
                        };
                      }
                      const retry = retrySubmission.current;
                      if (!retry) return;
                      const retryStillMatchesDraft = composerDraftContentEquals(
                        draftHolder?.read() ?? composerDraft,
                        retry.input,
                      );
                      const submittedRevision = draftHolder?.revision();
                      void commit(
                        retry.input,
                        retry.pipelineId,
                        retry.pipelineInputs,
                        true,
                      ).then((outcome) => {
                        if (outcome === 'refused' || outcome === 'pending') {
                          if (retryStillMatchesDraft)
                            handBackDraft(retry.input, submittedRevision);
                          else setSendOutstanding(null);
                        }
                      });
                    }}
                  >
                    {TRY_AGAIN_LABEL}
                  </NoticeButton>
                }
                error="Couldn't start the task."
                details={error}
                blockMessageFromReplay
              />
            )}
          </>
        }
      />
    </>
  );
}
