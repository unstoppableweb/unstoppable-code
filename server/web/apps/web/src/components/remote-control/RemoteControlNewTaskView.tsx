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
import {
  PICKER_GAP,
  Menu,
  PickerOption,
  PickerTrigger,
  PickerOptionCheck,
  PickerOptionContent,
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
  claimPendingGuestSend,
  clearGuestDraft,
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
import { CHAT_SHELL_SESSION_ID } from '@/components/chat/chat-session-key';
import { WebCoreCloudChatsContext } from '@/components/chat/web-core-cloud-chat-thread';
import { DEFAULT_WORKSPACE_NAME } from '@/components/chat/default-workspace-name';
import {
  DEFAULT_COWORK_WORKSPACE_NAME,
  isDefaultCoworkWorkspaceId,
} from '@canopy/protocol/ui-labels';
import {
  buildInputPayload,
  initializeInputValues,
  PipelineInputField,
  validateInputValues,
  visibleInputDefinitions,
} from '@canopy/ui-app/workflows';
import { supportsWorktreeExecution } from './remote-control-pipeline-scopes';
import { isSharedRemoteControlPipeline } from './pipeline-commands';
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
  NewTaskControlsFromFirstScreen,
  type NewTaskControlsBase,
} from './new-task-first-screen-controls';
import {
  COMPOSER_FOOTER_ROW_CLASSNAME,
  ComposerWorkspacePlaceholder,
} from './chat/composer-footer';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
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

/**
 * The trimmed provisioning row, sized for the composer's single-line footer
 * band. The reassurance the longer sentence carried moves to the row's `title`
 * below, where it costs no layout.
 */
const PROVISIONING_MESSAGE = 'Setting up your project';
const PROVISIONING_FULL_MESSAGE =
  'Setting up your project. Your message will send as soon as it is ready.';
/**
 * A prompt saved before sign-in waits on checkout (CAN-4769), as does any
 * held New Task send (CAN-7493). Recorded exception to provider choice
 * (CAN-6860): the new-task funding flow keeps its purchase, since there is no
 * chat yet to move to another provider.
 */
export { FUNDING_PENDING_MESSAGE } from '@/components/remote-control/use-send-funding-gate';

import {
  createCloudSubmissionTiming,
  type CloudTurnSubmissionTiming,
} from '@/lib/cloud-client/cloud-turn-latency';

/**
 * Whether a commit took ownership of the draft it was handed.
 *
 * `accepted` — the create is running, or an equivalent one already is, so the
 * text must NOT come back to the composer: re-presenting a message that is on
 * its way reads as unsent and invites a second send, which is a duplicate chat.
 * `refused` — nothing was submitted, by guard or by failure. The draft is
 * still the user's and the only honest place for it is back in the box.
 * `pending` — creation has no confirmed delivery yet. The shell owns the
 * notice, and the composer must retain the draft and staged originals.
 */
type CommitOutcome = 'accepted' | 'refused' | 'pending';

/** A send held while the workspace was still provisioning. */
interface QueuedTaskDraft {
  /** Owner generation captured when this queue accepts the send. */
  readonly draftRevision: number | undefined;
  readonly text: string;
  readonly fileReferences: SerializedFileReference[];
  readonly cloudAttachmentFiles?: File[];
  /**
   * The send happened on the PRE-SESSION composer, before this view existed
   * (`guest-chat-entry`, handed over through the guest draft store).
   *
   * Progress copy is selected by this flag rather than by which branch is
   * rendering, because the two are answering different questions. The branch
   * knows what the app is doing; the flag knows what the PERSON is waiting on.
   * Someone who pressed send on the previous screen is waiting on their send
   * and must read one continuous string across the navigation; someone who
   * typed into this view while a provision was already running really is
   * waiting on the workspace.
   */
  readonly autoSend?: boolean;
  /** The detail-page Try it launch this send settles (CAN-4359). */
  readonly tryItLaunch?: GuestDraftTryItLaunch;
  /**
   * A send saved before sign-in whose stored auto-send flag is still
   * unclaimed (CAN-4769). The flush claims it, so a remount before then
   * resumes the send and of two tabs only one sends.
   */
  readonly claimOnFlush?: true;
  /** Browser-only timing context; never sent to Core or persisted with a draft. */
  cloudTurnTiming?: CloudTurnSubmissionTiming;
}

/**
 * Replays a send that was made before the workspace existed.
 *
 * Both conditions in {@link ready} matter: the host's `commit` early-returns
 * while controls are hydrating, so replaying on the workspace's arrival alone
 * would silently drop the draft.
 *
 * It is its own component so the latest-ref for the host's per-render `commit`
 * lives here rather than in `RemoteControlNewTaskView`, where a ref threaded through
 * the render body costs that component its memoization.
 */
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
  // ONE flush per draft object, and the ref is the only thing that can promise
  // it. The flush is deferred to a microtask, so between arming it and the host
  // clearing the queue there is a window in which this effect can run again —
  // a `ready` flap, or React's development-mode double-invoked mount — and arm
  // a second microtask carrying the same draft.
  //
  // The second send is not harmless. It reaches `onSubmit` while the first
  // create is still open, which throws "already in flight"; `commit` catches
  // that, correctly reports 'accepted', and clears `submitting` on its way out
  // — so the progress row died for the remaining second of a create that was
  // still running, and the surface fell back to a pristine empty composer.
  // `sendOutstanding` now survives that, but a duplicate create is still a
  // duplicate create.
  const flushedRef = useRef<QueuedTaskDraft | null>(null);
  useEffect(() => {
    if (!ready || draft === null || flushedRef.current === draft) return;
    flushedRef.current = draft;
    // Deferred so the host's `setQueuedDraft(null)` does not cascade a render
    // synchronously from inside this effect.
    queueMicrotask(() => onFlushRef.current(draft));
  }, [draft, ready]);
  return null;
}

/**
 * Where an outstanding send came from, because the two read differently to the
 * person waiting.
 *
 * `handoff` was typed on the pre-session composer and carried across an auth
 * navigation — they are waiting on their CHAT, and have been since before this
 * document existed. `in-view` was typed here while a provision was already
 * running — they really are waiting on the workspace, and saying so is the
 * honest copy. `funding` was saved before sign-in and waits on a funded
 * balance; checkout is open for it (CAN-4769).
 *
 * Kept separate from `queuedDraft` because the queue empties a microtask before
 * `commit` runs, and the copy must not change (or vanish) at that boundary.
 */
type OutstandingSend = 'handoff' | 'in-view' | 'funding' | null;

/** A New Task submit; a held send the gate released skips the gate. */
interface FundedSubmitInput {
  text: string;
  fileReferences: SerializedFileReference[];
  cloudAttachmentFiles?: File[];
  /** Browser-only timing context; never sent to Core or persisted with a draft. */
  cloudTurnTiming?: CloudTurnSubmissionTiming;
  /** The funding gate already released this send (CAN-7493). */
  skipFundingGate?: boolean;
}

export interface RemoteControlNewTaskDraft {
  tryItLaunch?: GuestDraftTryItLaunch;
  mode: 'chat' | 'pipeline';
  workspaceLocalId: string;
  baseWorktreeId?: string;
  /** Exclusive with `baseWorktreeId`; encoded with the shared branch codec. */
  baseBranch?: string;
  text: string;
  fileReferences: SerializedFileReference[];
  /** Browser-local files uploaded after the cloud task provisions its session. */
  cloudAttachmentFiles?: File[];
  /** Browser-only timing context; never sent to Core or persisted with a draft. */
  cloudTurnTiming?: CloudTurnSubmissionTiming;
  planMode: boolean;
  /**
   * Omitted when the user left the thinking chip untouched on a cowork
   * destination, so the desktop chat default applies (mirrors the standalone
   * composer's touched-only contract). Always present for code destinations.
   */
  thinkingLevel?: RemoteControlChatThinkingLevel;
  fastMode?: boolean;
  model?: string;
  modelSelectionMode?: 'auto';
  providerType?: RemoteControlChatAgentProviderType;
  executionHarness?: AgentExecutionHarness;
  pluginSelections?: RemoteControlChatTabPluginSelections;
  pipelineId?: string;
  pipelineInputs?: Record<string, string>;
  /**
   * The revision of the workflow an attached Send was checked against; the
   * desktop refuses the run if it resolves another (CAN-7513).
   */
  pipelineRevision?: string;
  /**
   * The worktree whose copy of a project workflow was checked; the desktop
   * runs that copy in the new worktree (CAN-7513).
   */
  pipelineDefinitionWorktreeId?: string;
  fileReferenceSourceRoots?: RemoteControlFileRootEntity[];
  fileReferenceSource?: { projectId: string; worktreeId: string };
}

interface RemoteControlNewTaskViewProps {
  sessionId: string;
  /**
   * The account and directly controlled computer (the shell's
   * `recoveryScopeKey`). A computer that refuses the base-branch read is
   * remembered under it until the page reloads; null falls back to
   * `sessionId`.
   */
  computerScopeKey?: string | null;
  /**
   * Rotating composer heading, chosen once per page load on the SERVER and
   * threaded down (see `newTaskHeadings.ts` for why it cannot be picked here).
   * Optional so hosts and tests that do not care get a stable default.
   */
  heading?: string;
  /**
   * Suggested-prompt rows for the phone entry screen, chosen once per page
   * load on the SERVER and threaded down for the same reason {@link heading}
   * is. Optional, so hosts and tests that do not care render none.
   */
  suggestedPrompts?: readonly SuggestedPrompt[];
  /** Resolves project-owned or seeded suggestions after workspace selection. */
  resolveSuggestedPromptsForWorkspace?: (
    workspaceLocalId: string,
  ) => Promise<readonly SuggestedPrompt[] | null>;
  /** Bump after settings save to re-read the selected workspace's prompts. */
  suggestedPromptsRevision?: number;
  /**
   * Reports the CURRENTLY SELECTED destination's display name upward, so the
   * host can carry it as this surface's context label (the phone top bar does,
   * per D3/D5, now that the composer drops the workspace pill at that width).
   *
   * Lifted rather than read by the host because the selection lives here: the
   * host only knows which workspace the task was opened against, while the
   * visitor can switch destinations inside the composer. `null` means there is
   * no settled destination yet (the provisioning branch), which the host reads
   * as "render no label" rather than as a name.
   */
  onSelectedWorkspaceLabelChange?: (label: string | null) => void;
  state: RemoteControlSessionShellState;
  /**
   * Synced desktop-inventory pipeline descriptors (CAN-2830), merged under
   * the live cached ones so the pipeline picker is populated when no desktop
   * is currently paired (CAN-2865). Live rows win on `localId` collision.
   *
   * A synced descriptor is deliberately value-free: `sanitizePipelineSummaryForSync`
   * strips every input `default` and `options` before the document leaves the
   * machine. So a synced-only pipeline whose required `choice` input has no
   * options cannot be dispatched from a reduced form without inventing the
   * repository's values. That case says so and blocks, rather than guessing.
   */
  syncedPipelines?: readonly RemoteControlPipelineDescriptorEntity[];
  /**
   * Set while the synced computer has paused syncing (CAN-7262); the picker
   * shows the notice only when a listed workflow came from the synced list.
   */
  syncPause?: SyncedInventoryPause | null;
  initialWorkspaceLocalId?: string;
  /**
   * The shell's latest landing (REG-3091): a new request moves the composer
   * to its project even when `initialWorkspaceLocalId` is already that one,
   * e.g. after the destination picker chose another.
   */
  workspaceLanding?: RemoteControlWorkspaceLanding | null;
  visibleStatus: RemoteControlConnectionStatus;
  commandsDisabled: boolean;
  submitError?: string;
  /** Shell-owned submission when a cloud create error remounts this view. */
  retryableSubmission?: RemoteControlNewTaskDraft;
  /** Host-owned notice rendered immediately above the composer. */
  composerNotice?: ReactNode;
  /** Submit error already represented by the host-owned composer notice. */
  composerNoticeHandledSubmitError?: string;
  /** Host-owned content shown under the composer instead of the suggested prompts. */
  suggestionsReplacement?: ReactNode;
  /**
   * Host-owned content shown in the composer's place (the billing setup
   * gate). The draft stays in this view's state, so the composer remounts
   * with it when the replacement clears.
   */
  composerReplacement?: ReactNode;
  onSubmit: (draft: RemoteControlNewTaskDraft) => Promise<void>;
  onRequestWorktreeState: (target: {
    workspaceLocalId: string;
    worktreeLocalId: string;
  }) => Promise<{ commandId: string }>;
  /**
   * Status of the host's background first-workspace provision. When present,
   * the no-workspace branch below stops being a dead end and becomes the
   * waiting state: the real heading and composer render immediately, the send
   * is queued rather than dropped, and a failure offers a retry.
   */
  workspaceProvisioning?: RemoteControlWorkspaceProvisioning;
  /**
   * The host's first snapshot has not landed, so it cannot yet say whether
   * this user has projects (or is a first run). The hero renders its final
   * frame anyway, from the server HTML on: the waiting branch's heading and
   * composer, with the server-picked suggestions below and no claim about a
   * project. A send is held, as in the waiting state, and goes once a
   * workspace is selected; the getting-started panel and the project's own
   * prompts fill in when the snapshot settles, in place.
   */
  snapshotPending?: boolean;
  /**
   * The shared Continue section (CAN-4958): chats waiting for an answer and
   * unread results, above the getting-started rows. Shown only on the
   * established-user surface, never while the snapshot is pending or while
   * the workspace is still being provisioned.
   */
  continueSection?: ReactNode;
  /**
   * This document was entered BY a send: the pre-session composer accepted one
   * and navigated here (see `guest-draft-store`). Server-derived, so it is true
   * on the very first render.
   *
   * The draft itself cannot be: it lives in `localStorage`, and reading that
   * during the first client render is a hydration mismatch, so the restore
   * below is a mount effect and the frame before it ran had nothing to say.
   * That frame is the far side's first paint — the first thing the visitor sees
   * after their send — and it showed no progress at all. Seeding the latch from
   * a server-consistent prop closes it without moving the read.
   *
   * Deliberately NOT `workspaceProvisioning === 'pending'`: a returning user's
   * background provision is also pending, and narrating that to someone who
   * has not sent anything invents a wait out of work they never asked for.
   */
  handoffSendPending?: boolean;
  /**
   * Opens the host's add-workspace modal. With the sidebar hidden on the
   * composer-first surface, this is the only remaining manual route to create
   * a workspace, so the provision-failed state links to it.
   */
  onRequestAddWorkspace?: () => boolean;
  /**
   * Reports whether the composer is holding anything the user would lose if
   * this view were unmounted — typed text, mention pills, or a send that was
   * accepted and is waiting on a workspace.
   *
   * The composer-first surface is a CONDITIONAL render in the shell, so any
   * state change that flips it off destroys this component and everything in
   * it. The shell uses this to defer exactly one such flip (the settle-latch
   * re-open when a sleeping paired desktop wakes) until there is nothing left
   * to lose.
   */
  onDraftPresenceChange?: (hasDraft: boolean) => void;
  /**
   * The shell-owned draft this view edits (CAN-3794). It outlives the view, so
   * closing New Task to open a chat and coming back restores the unsent text
   * and mention pills. Omitted, the draft lives and dies with this view.
   */
  draftHolder?: ComposerDraftHolder;
  /**
   * Rendered in the band `ComposerHeroLayout` reserves below the composer.
   *
   * Supplied by the host only on the FIRST-RUN surface, where this view is the
   * whole page and the sidebar that normally carries the product's chrome is
   * suppressed. An established user opening New Task already has that chrome
   * on screen and gets nothing here, which is why this is a prop rather than
   * something the view decides for itself.
   *
   * The band is reserved whether or not this renders, so passing it changes
   * what is painted and never the composer's centring rectangle.
   */
  footnote?: ReactNode;
}

/**
 * Every synced workspace is a New Task destination: code workspaces receive a
 * new worktree + chat, cowork workspaces receive a new standalone chat
 * (CAN-1989).
 */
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

/** One worktree-state request's outcome, for a send that has to wait on it. */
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
// Worktree bases only: a cloud project, a workspace other than a single
// repository, or a computer that does not serve `worktree.baseBranches`
// (CAN-7437).
const UNSUPPORTED_BRANCH_BASES: BaseBranchPickerBranchState = {
  kind: 'unsupported',
};

/**
 * Computers (by {@link RemoteControlNewTaskViewProps.computerScopeKey}) that
 * refused the base-branch read as older hosts. Held until the page reloads so
 * the view stops asking them, and the Branches tab does not flash on every
 * workspace select.
 */
const BASE_BRANCH_REFUSED_COMPUTERS = new Set<string>();

interface RemoteControlNewTaskSelectorOption {
  value: string;
  label: string;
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
              onClick={() => onChange(option.value)}
              tone="secondary"
            >
              <PickerOptionContent>
                <PickerOptionLabel>{option.label}</PickerOptionLabel>
              </PickerOptionContent>
              <PickerOptionCheck selected={option.value === value} />
            </PickerOption>
          ))}
      </Menu>
    </div>
  );
}

/**
 * Browser counterpart of the desktop New Task / Home surface. Opening this
 * surface is deliberately side-effect free: a worktree is created only after
 * the user submits the composer.
 */

const noopSuggestedPrompt = (): void => undefined;

/**
 * The suggested prompts under the New Task composer: the project's own once
 * they are resolved (`resolved`, `null` for none), else, in a first-screen
 * data region, the ones the server picked for the opened project, else the
 * generic rows the server picked. The rows are on screen from the first paint,
 * and resolving only replaces their text (when the project has starter
 * prompts) instead of the rows appearing from nothing once it answers.
 */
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
  state,
  syncedPipelines = [],
  syncPause = null,
  initialWorkspaceLocalId,
  workspaceLanding = null,
  visibleStatus,
  commandsDisabled,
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
  const workspaces = useMemo(() => sortedEligibleWorkspaces(state), [state]);
  const initialWorkspace =
    workspaces.find(
      (workspace) => workspace.localId === initialWorkspaceLocalId,
    ) ?? workspaces[0];
  const [workspaceLocalId, setWorkspaceLocalId] = useState(
    initialWorkspace?.localId ?? '',
  );
  const [baseTarget, setBaseTarget] =
    useState<BaseBranchTarget>(DEFAULT_BASE_TARGET);
  const baseWorktreeId =
    baseTarget.kind === 'worktree' ? baseTarget.worktreeId : '';
  // One snapshot, written synchronously to the surviving owner before a
  // navigation can discard this view. Empty text/references is a saved draft.
  const [composerDraft, setComposerDraftState] = useState(() =>
    cloneComposerDraft(draftHolder?.read() ?? { text: '', fileReferences: [] }),
  );
  const composerDraftRef = useRef(composerDraft);
  const composerText = composerDraft.text;
  const composerFileReferences = composerDraft.fileReferences;
  // Automatic handbacks belong to the initial empty owner. A retained draft,
  // including an intentional clear, or an explicit edit/replacement wins.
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
  // Legacy ChatInput hosts accept text separately; the live editor below uses
  // onDraftChange so text and pills reach this owner in one operation.
  const setComposerText = useCallback(
    (text: string): void => {
      setComposerDraft({ text, fileReferences: composerFileReferences });
    },
    [composerFileReferences, setComposerDraft],
  );
  // Phone-only entry affordances. The tier is read rather than passed so this
  // surface and the hero it renders into cannot disagree about the boundary.
  // Bumped on every suggestion tap. `ChatInput` reads `initialText` exactly
  // once, at editor mount, so seeding the draft state alone would update what
  // this component holds while leaving the visible editor empty; the remount
  // is what makes the seeded text appear, and it re-runs `autoFocus` so the
  // caret lands at the end of it. The workspace branch already keys its
  // composer, so the seed is composed into that key rather than replacing it.
  const [promptSeed, setPromptSeed] = useState(0);
  /**
   * A send made before the workspace existed. Held rather than dropped, and
   * flushed once the workspace lands AND control hydration clears — `commit`
   * early-returns on `controlsHydrating`, so submitting on the workspace's
   * arrival alone would silently discard the draft.
   */
  const [queuedDraft, setQueuedDraft] = useState<QueuedTaskDraft | null>(null);
  /**
   * A send this surface owes the user an outcome for.
   *
   * Distinct from `queuedDraft` and from `submitting`, and it has to be: those
   * two are stages, and the user is living through ONE wait that spans all of
   * them. The queue empties the instant the flusher hands the draft to
   * `commit`; `submitting` is cleared by the already-in-flight catch. Either
   * gap put a pristine, empty, fully-enabled composer on screen while the chat
   * was still being created — the surface saying "nothing is happening, your
   * turn" in the middle of the one action the visitor had taken.
   *
   * So the latch is monotonic across the wait: raised where the send starts,
   * lowered ONLY where the message comes back to the user (`handBackDraft`),
   * which is exactly the set of endings where the wait is genuinely over
   * without a chat. A successful commit does not lower it — the chat surface
   * replacing this one is what ends that wait.
   */
  const [sendOutstanding, setSendOutstanding] = useState<OutstandingSend>(
    handoffSendPending ? 'handoff' : null,
  );
  // A new owner (another session) handed to a still-mounted view: show that
  // owner's draft, never carry the previous owner's text into it. The seed
  // bump remounts `ChatInput`, whose `initialText` is a mount-time seed.
  const [boundDraftHolder, setBoundDraftHolder] = useState(draftHolder);
  if (boundDraftHolder !== draftHolder) {
    setBoundDraftHolder(draftHolder);
    const ownerDraft = cloneComposerDraft(
      draftHolder?.read() ?? { text: '', fileReferences: [] },
    );
    setComposerDraftState(ownerDraft);
    setPromptSeed((current): number => current + 1);
  }

  useLayoutEffect(() => {
    automaticRestoreAllowedRef.current =
      draftHolder === undefined || draftHolder.revision() === 0;
    composerDraftRef.current = cloneComposerDraft(
      draftHolder?.read() ?? composerDraft,
    );
    // Identity changes reseed the view above; user mutations publish immediately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftHolder]);

  const handleSuggestedPrompt = useCallback(
    (text: string): void => {
      // An explicit replacement removes the obsolete pill metadata atomically.
      setComposerDraft({ text, fileReferences: [] });
      setPromptSeed((current): number => current + 1);
    },
    [setComposerDraft],
  );

  // Declared above the restore effect below, which seeds it from a draft the
  // pre-session composer carried across the navigation.
  const [selectedModel, setSelectedModel] = useState<string | undefined>();
  const [selectedHarness, setSelectedHarness] =
    useState<AgentExecutionHarness>();
  const [modelSelectionMode, setModelSelectionMode] = useState<
    'auto' | 'manual'
  >('manual');
  // A model another surface asked for (the first-visit card, after a key
  // connects): applied once, as a manual pick.
  // The model a requested send waits for, sent once the pick has rendered.
  const sendOnModelRef = useRef<string | null>(null);
  useEffect(
    () =>
      subscribeNewTaskModelRequests((request) => {
        if (request.send === true) sendOnModelRef.current = request.modelId;
        setSelectedModel(request.modelId);
        setSelectedHarness(request.harness);
        setModelSelectionMode('manual');
      }),
    [],
  );

  // Restore a draft the guest stashed on their way to sign in (see
  // `guest-draft-store`). Deliberately a one-shot mount effect and NOT a
  // `useState` lazy initializer: `/chat` is server-rendered, so seeding
  // rendered composer content from `localStorage` during the first client
  // render is a hydration mismatch. The read also clears the entry, so this
  // can only fire once.
  // A Try it send waits for a cloud workspace instead of the paired default.
  const [preferCloudWorkspace, setPreferCloudWorkspace] = useState(false);
  const [tryItWorkspaceLocalId, setTryItWorkspaceLocalId] = useState<
    string | undefined
  >();
  const [pluginSelections, setPluginSelections] = useState<
    RemoteControlChatTabPluginSelections | undefined
  >();
  const tryItOwnerRef = useRef<string | undefined>(undefined);
  const tryItLaunchRef = useRef<GuestDraftTryItLaunch | undefined>(undefined);
  // A Try it capability's supported harnesses; see `tryItModel` below.
  const [tryItHarnessSupport, setTryItHarnessSupport] = useState<
    TryItCloudHarnessSupport | undefined
  >();
  const guestDraftRestoreAttemptedRef = useRef(false);
  // CAN-7493: one funding gate for a signed-in New Task send to a cloud
  // workspace. Legacy anonymous sessions and paired desktops never gate.
  const cloudWallet = useCloudComposerWallet();
  const canopyClient = useOptionalCanopyClient();
  const fundingGate = useSendFundingGate({
    surface: 'new_task',
    slot: 'new-task',
    enabled:
      cloudWallet !== null &&
      !guestGate.isGuest &&
      guestGate.accountKey !== undefined,
    accountKey: guestGate.accountKey,
    walletIdentity: cloudWallet?.identityKey ?? null,
    providerApiKeys: canopyClient?.capabilities.providerApiKeys === true,
  });
  // Latest values for a held send's checks and its dispatch, which run after
  // the render that made them.
  const workspaceLocalIdRef = useRef(workspaceLocalId);
  const submitRef = useRef<
    ((input: FundedSubmitInput) => Promise<void>) | null
  >(null);
  // Read by the one-shot restore effect below, which must not re-run when
  // these change.
  const tryItFundingGateRef = useRef(fundingGate.gate);
  const cloudWalletRef = useRef(cloudWallet);
  useEffect(() => {
    workspaceLocalIdRef.current = workspaceLocalId;
    tryItFundingGateRef.current = fundingGate.gate;
    cloudWalletRef.current = cloudWallet;
  });
  /** A held send of `draft`: current while the box and target are unchanged. */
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
  // CAN-4769: a send saved before sign-in waits here until the account is
  // funded. Queued only from `onFunded`, so a closed checkout sends nothing.
  const fundingDraftRef = useRef<QueuedTaskDraft | null>(null);
  const [fundingPending, setFundingPending] = useState(false);
  const pendingFunding = usePendingSendFunding({
    pending: fundingPending,
    accountKey: guestGate.accountKey,
    workspaceLocalId: workspaceLocalId || undefined,
    claim: () => claimPendingGuestSend(CHAT_SHELL_SESSION_ID),
    onFunded: ({ claimed }) => {
      const queued = fundingDraftRef.current;
      fundingDraftRef.current = null;
      if (queued === null) return;
      // Only Send is held during checkout, so the composer can change under
      // it. An edited composer is the user's to send; the stash stays
      // editable, as it does after a closed checkout.
      if (
        draftHolder !== undefined &&
        draftHolder.revision() !== queued.draftRevision
      ) {
        if (!claimed) claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
        setSendOutstanding(null);
        return;
      }
      // Claimed before checkout: the stash only kept the text for a reload,
      // and the send is now queued, so drop it. Unclaimed: the flush claims.
      if (claimed) clearGuestDraft(CHAT_SHELL_SESSION_ID);
      setQueuedDraft(claimed ? queued : { ...queued, claimOnFlush: true });
      setSendOutstanding('handoff');
    },
    // CAN-7502: a 0-credit draft a key or gateway could fund waits on the
    // gate's choose-provider hold, not checkout.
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
      // The prompt stays in the composer, held until a provider is chosen.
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
      // The prompt stays in the composer and the stash stays in storage.
      const abandoned = fundingDraftRef.current;
      fundingDraftRef.current = null;
      setSendOutstanding(null);
      // CAN-7493: a failed read, a closed checkout, a paid checkout whose
      // credits have not landed, or an owner the viewer can't buy for
      // explains itself beside the restored draft and stays re-armable,
      // through the same hold a New Task send gets. Another tab's claim needs
      // no notice.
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
  // A layout effect, so the restored text is on screen in the first frame the
  // browser paints. A guest's send arrives here (`?hs=1`) with the message in
  // this stash; read after paint, the composer stood empty under "Starting
  // your chat" for a frame or more, the sent message gone mid-send.
  useLayoutEffect(() => {
    // React Strict Mode replays mount effects in development while preserving
    // component state. The first pass consumes the destructive localStorage
    // read; without this guard the replay sees no draft and clears the
    // server-seeded outstanding-send latch for one painted frame.
    if (guestDraftRestoreAttemptedRef.current) return;
    if (
      !guestGate.accountKey &&
      peekPendingGuestSend(CHAT_SHELL_SESSION_ID)?.tryItRequestId
    )
      return;
    guestDraftRestoreAttemptedRef.current = true;
    // Scoped to this composer, so a draft addressed to a specific chat is
    // left in storage for that chat's panel instead of being consumed and
    // dropped here — sign-in returns to `/chat`, which lands on New Task, so
    // this effect always runs first.
    const draft = takeGuestDraft(
      CHAT_SHELL_SESSION_ID,
      { kind: 'new-task' },
      { accountKey: guestGate.accountKey },
    );
    // Reading `localStorage` is exactly the external-system synchronization
    // effects are for, and the read is one-shot (it clears the entry), so
    // nothing below can cascade.
    /* eslint-disable react-hooks/set-state-in-effect */
    if (!draft || draft.autoSend !== true) {
      // `handoffSendPending` seeded the latch from a server-derived flag, which
      // is a PROMISE that a draft is coming. Storage can be blocked and the
      // entry can have aged out, and a latch raised over nothing would narrate
      // a wait that never ends. This is the one read that can settle it.
      setSendOutstanding(null);
    }
    if (!draft) return;
    // A send saved before sign-in (CAN-4769) keeps its auto-send flag in
    // storage until claimed, so every path that does not wait on funding
    // claims it here; only the funding path below defers the claim.
    const savedSend = draft.awaitFunding === true && draft.autoSend === true;
    // Only the sign-in navigation that carries the send marker (`hs=1`)
    // resumes it. The saved prompt has no owner and lasts 24 hours, so any
    // other `/chat` load (a later visit, another account on this browser)
    // restores it as editable text instead of sending it unasked.
    const waitsOnFunding = savedSend && handoffSendPending;
    // For a signed-in account the shell can remount this view during the
    // handoff, and the surviving holder then carries the prompt the first
    // mount seeded. That is not an edit, so the unclaimed send still resumes.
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
    // A detail-page Try it (CAN-4359) selects its capability for this send,
    // and starts a cloud chat even when a paired desktop is the default.
    if (draft.pluginSelections !== undefined) {
      setPluginSelections(draft.pluginSelections);
    }
    if (draft.destination === 'cloud') {
      setPreferCloudWorkspace(true);
      setTryItWorkspaceLocalId(draft.tryItLaunch?.workspaceLocalId);
    }
    // BOTH paths seed the composer; only the auto-send path also queues.
    publishComposerDraft(draft);
    if (savedSend && !waitsOnFunding) {
      // No send marker: the prompt is back in the composer and Send is the
      // user's. Claimed so a later load cannot send it either.
      claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
      setSendOutstanding(null);
      return;
    }
    // A send saved before sign-in (CAN-4769) queues only once the account is
    // funded. Legacy anonymous sessions keep today's path and the 402 notice.
    if (waitsOnFunding && !guestGate.isGuest) {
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
    if (waitsOnFunding) {
      // A legacy anonymous session sends now and buys through the 402 notice.
      // Another tab that claimed it first already owns the send.
      const claimed = claimPendingGuestSend(CHAT_SHELL_SESSION_ID);
      clearGuestDraft(CHAT_SHELL_SESSION_ID);
      if (!claimed) {
        setSendOutstanding(null);
        return;
      }
    }
    if (
      draft.tryItLaunch?.intent === 'stage-draft' &&
      draft.autoSend !== true &&
      !guestGate.isGuest
    ) {
      // CAN-7493 (P1.8): a signed-in Try it stages a create whose first
      // message the server holds at 0 credits, so it meets the funding gate
      // before the create is queued. Held, the prompt stays in the composer
      // (published above) and the create resumes once funded. This one-shot
      // effect is guarded above, so a re-render can't start a second gate.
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
      // The guest already pressed send on the pre-session composer, so the far
      // side SENDS it — leaving it only in the box would hand them their own
      // message and ask them to press send a second time.
      setQueuedDraft({
        draftRevision: draftHolder?.revision(),
        text: draft.text,
        fileReferences: [...draft.fileReferences],
        autoSend: true,
        ...(draft.tryItLaunch ? { tryItLaunch: draft.tryItLaunch } : {}),
      });
      // ...and it stays in the box while that happens, which this path used to
      // refuse on exactly the press-send-twice grounds above. It cannot happen:
      // `sendBlocked` is held for as long as the send is outstanding, and the
      // row below says what is going on.
      //
      // What refusing actually cost was continuity. This is a DIFFERENT
      // DOCUMENT from the one the guest typed into, and that one showed their
      // message for as long as it was sending. Arriving here to an empty
      // composer is the message disappearing mid-send, from a page they have no
      // way back to.
      setSendOutstanding('handoff');
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [
    draftHolder,
    publishComposerDraft,
    guestGate.accountKey,
    guestGate.isGuest,
    handoffSendPending,
  ]);
  // Reported UP, because the shell owns the conditional render that would
  // destroy all three of these. Latest-ref on the callback so a caller that
  // passes an inline function does not re-run this on every render, and a ref
  // on the last reported value so only real transitions cross the boundary.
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
  // Unmounting for any OTHER reason must not leave the shell believing a draft
  // is still held — that would pin the deferred flip open forever.
  useEffect(
    () => () => {
      if (reportedDraftPresenceRef.current === true) {
        onDraftPresenceChangeRef.current?.(false);
      }
    },
    [],
  );
  const [mode, setMode] = useState<'chat' | 'pipeline'>('chat');
  // The draft as it stands for a sign-in whose popup the browser blocks
  // (REG-3030): sign-in then continues in this tab, so the draft is saved and
  // restored from `/chat?draft=<id>` below. Refreshed after every commit, and
  // by a selection change the same click is about to sign in for.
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
  // Attachments the composer holds live only in this page, so a blocked
  // sign-in popup keeps the tab while there are any (REG-3030).
  const attachmentsStagedRef = useRef(false);
  const trackStagedAttachments = useCallback((staged: boolean): void => {
    attachmentsStagedRef.current = staged;
  }, []);
  const saveDraftForMcpSignIn = useCallback((): AccountMcpBlockedPopupPlan => {
    // Not saved (staged attachments, or storage refused it): this tab
    // stays, and the row waits on its Reopen link.
    return (
      mcpSignInDraftReturn(mcpSignInDraftRef.current, {
        attachmentsStaged: attachmentsStagedRef.current,
      }) ?? 'stay'
    );
  }, []);
  // A workspace a restored draft names, adopted once the list carries it.
  const [restoredWorkspaceLocalId, setRestoredWorkspaceLocalId] = useState<
    string | null
  >(null);
  // Restore the draft a blocked sign-in popup saved on its way out, once, and
  // scrub its id from the URL. A one-shot mount effect for the same reason as
  // the guest restore above: `/chat` is server-rendered.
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
    if (draft.modelSelectionMode !== undefined)
      setModelSelectionMode(draft.modelSelectionMode);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [publishComposerDraft]);
  const [pipelineDraft, setPipelineDraft] = useState<{
    text: string;
    fileReferences: SerializedFileReference[];
  } | null>(null);
  const [selectedPipelineId, setSelectedPipelineId] = useState('');
  // The workflow attached from the + menu's Attach a workflow dialog
  // (CAN-7513), with the inputs it was inserted with: Send runs it. Kept with
  // its workspace and origin: another project can list a different workflow
  // under the same id, and so can a bundled workflow a saved one shadowed
  // until it was deleted.
  const [pickedWorkflow, setPickedWorkflow] = useState<{
    workspaceLocalId: string;
    id: string;
    origin: string;
    inputs: Record<string, string> | undefined;
    /** The catalog row inserted, which a change of base checkout replaces. */
    rowLocalId: string;
    /** {@link workflowFingerprint} at Insert. */
    fingerprint: string;
  } | null>(null);
  // The workflow dialog opened from + › Workflow: Insert attaches.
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
  const hasComposerNotice = Boolean(composerNotice);
  const retrySubmission = useRef<{
    submission: RemoteControlNewTaskDraft;
    submittedPlanMode: boolean;
    input: {
      text: string;
      fileReferences: SerializedFileReference[];
      cloudAttachmentFiles?: File[];
      /** Browser-only timing context; never sent to Core or persisted with a draft. */
      cloudTurnTiming?: CloudTurnSubmissionTiming;
    };
    pipelineId?: string;
    pipelineInputs?: Record<string, string>;
  } | null>(null);

  useEffect(() => {
    if (!submitError) return;
    // A deferred setup failure can arrive after the submit promise timed out.
    // Keep the preserved draft actionable in this still-mounted composer.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSubmitting(false);
    setError(
      submitError === composerNoticeHandledSubmitError ? null : submitError,
    );
  }, [composerNoticeHandledSubmitError, submitError]);
  useEffect(() => {
    if (!hasComposerNotice) return;
    // A typed host notice replaces the generic submit error for this refusal.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError(null);
  }, [hasComposerNotice]);

  const resetTargetDraft = useCallback(
    (
      nextBaseTarget: BaseBranchTarget = DEFAULT_BASE_TARGET,
      preserveComposer = false,
    ): void => {
      setBaseTarget(nextBaseTarget);
      if (!preserveComposer) {
        setComposerDraft({ text: '', fileReferences: [] });
      }
      setSelectedModel(undefined);
      setSelectedHarness(undefined);
      setModelSelectionMode('manual');
      setPluginSelections(undefined);
      setPipelineDraft(null);
      setSelectedPipelineId('');
      // A branch change keeps the + menu's pick; Send rechecks it against
      // the catalog. A full reset drops it.
      if (!preserveComposer) setPickedWorkflow(null);
      setPipelineInputValues({});
      setPipelineInputErrors({});
      setPlanModeOverride(undefined);
      setThinkingLevelOverride(undefined);
      setFastModeOverride(undefined);
      setControlHydration(null);
      setControlHydrationError(null);
      requestedHydrationKey.current = null;
      // A branch or default base can keep the hydration key (it hydrates from
      // the first worktree), so re-arm the request effect explicitly.
      setControlHydrationAttempt((value) => value + 1);
      rootsRefresh.current?.settle('failed');
      rootsRefresh.current = null;
      setError(null);
    },
    [setBaseTarget, setComposerDraft],
  );

  // The shell can retarget a MOUNTED composer: selecting another cowork
  // workspace header swaps `initialWorkspaceLocalId` without a remount
  // (CAN-1986), so seeding-only would leave submits filing chats under the
  // previous workspace. Mirror the picker's destination switch — adopt the
  // new workspace, keep the typed draft, reset target-scoped state. Runs in
  // an effect (not render) because resetTargetDraft clears a hydration ref.
  // A new shell landing (REG-3091) retargets it too, even onto the target it
  // already has, after the picker chose another; one made before this
  // composer mounted is already its seed.
  const lastInitialWorkspaceLocalId = useRef(initialWorkspaceLocalId);
  const lastLandingRequestId = useRef(workspaceLanding?.requestId);
  useEffect(() => {
    const previous = lastInitialWorkspaceLocalId.current;
    lastInitialWorkspaceLocalId.current = initialWorkspaceLocalId;
    const landing =
      workspaceLanding !== null &&
      workspaceLanding.requestId !== lastLandingRequestId.current
        ? workspaceLanding
        : null;
    lastLandingRequestId.current = workspaceLanding?.requestId;
    const next =
      landing?.localId ??
      (initialWorkspaceLocalId === previous
        ? undefined
        : initialWorkspaceLocalId);
    if (!next || next === workspaceLocalId) {
      return;
    }
    setWorkspaceLocalId(next);
    resetTargetDraft(DEFAULT_BASE_TARGET, true);
  }, [
    initialWorkspaceLocalId,
    workspaceLanding,
    resetTargetDraft,
    workspaceLocalId,
  ]);

  if (
    restoredWorkspaceLocalId !== null &&
    workspaces.some(
      (workspace) => workspace.localId === restoredWorkspaceLocalId,
    )
  ) {
    // Not `resetTargetDraft`: the restored plugins and model belong to it.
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
      // Not `resetTargetDraft`: the restored plugins and model belong to it.
      setPreferCloudWorkspace(false);
      if (workspaceLocalId !== cloudWorkspace.localId) {
        setWorkspaceLocalId(cloudWorkspace.localId);
        setBaseTarget(DEFAULT_BASE_TARGET);
      }
    }
  }
  const selectedWorkspace =
    workspaces.find((workspace) => workspace.localId === workspaceLocalId) ??
    (workspaceLocalId ? undefined : workspaces[0]);
  if (selectedWorkspace && workspaceLocalId !== selectedWorkspace.localId) {
    setWorkspaceLocalId(selectedWorkspace.localId);
    setBaseTarget(DEFAULT_BASE_TARGET);
  }
  const firstScreen = useFirstScreen();
  // The project the page opened on, as the server read it: its picked starter
  // prompts and default plugins seed the state below, so they render from the
  // first paint. The reads skip only what that state still holds.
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
    // Guest reads skip the workspace settings, so a sign-in on this mount
    // must not reuse the guest answer.
    isGuest: boolean;
    prompts: readonly SuggestedPrompt[] | null;
  } | null>(() =>
    firstScreenProject?.prompts === undefined
      ? null
      : {
          workspaceLocalId: firstScreenProject.localId,
          revision: suggestedPromptsRevision,
          isGuest: guestGate.isGuest,
          prompts: firstScreenProject.prompts,
        },
  );
  const selectedWorkspaceLocalId = selectedWorkspace?.localId;
  // The first screen's reads, still on their way at mount: the opened
  // project's prompts are the ones the server picked for the rows it streamed
  // in, not a fresh pick from the same pool.
  const pendingPromptsRead = useRef(
    firstScreen?.pending === true && firstScreenProject?.prompts === undefined
      ? firstScreen
      : null,
  );
  const heldPromptsKey =
    resolvedSuggestedPrompts === null
      ? null
      : `${resolvedSuggestedPrompts.workspaceLocalId}\0${String(resolvedSuggestedPrompts.revision)}\0${String(resolvedSuggestedPrompts.isGuest)}`;
  useEffect(() => {
    if (!selectedWorkspaceLocalId || !resolveSuggestedPromptsForWorkspace) {
      return;
    }
    if (
      heldPromptsKey ===
      `${selectedWorkspaceLocalId}\0${String(suggestedPromptsRevision)}\0${String(guestGate.isGuest)}`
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
            isGuest: guestGate.isGuest,
            // A project's set is a POOL, not a display list: the curated
            // Blueprints seed ten and this surface shows three. The generic
            // pool arrives already picked (the server calls the same
            // function), so picking here is what puts both sources on one
            // rule. Picking inside the resolve, rather than at render, keeps
            // the shown three stable across re-renders and re-rolls them only
            // when the workspace or the revision changes.
            //
            // `[]` survives as `[]`: an explicit opt-out must stay
            // distinguishable from `null` (fall back to the generic pool)
            // downstream.
            prompts,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedSuggestedPrompts({
            workspaceLocalId: selectedWorkspaceLocalId,
            revision: suggestedPromptsRevision,
            isGuest: guestGate.isGuest,
            prompts: null,
          });
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [
    guestGate.isGuest,
    heldPromptsKey,
    resolveSuggestedPromptsForWorkspace,
    selectedWorkspaceLocalId,
    suggestedPromptsRevision,
  ]);
  // A cloud task starts from its project's default plugins, not from the
  // latest chat's (REG-3011). They are read for the picker only: an untouched
  // selection is left out of the create so the server applies the stored
  // defaults and reports any server in them that is not connected.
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
  // The project defaults read over the web core when it is connected
  // (CAN-6093). Read when a read starts: the connection is published after
  // the first render, and rerunning the read would drop the first screen's.
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const webCoreRef = useRef(webCore);
  useLayoutEffect(() => {
    webCoreRef.current = webCore;
  }, [webCore]);
  const cloudDefaultsWorkspaceLocalId =
    !guestGate.isGuest &&
    selectedWorkspaceLocalId !== undefined &&
    isCloudLocalId(selectedWorkspaceLocalId)
      ? selectedWorkspaceLocalId
      : undefined;
  // The first screen's reads, when they were still on their way at mount and
  // held no defaults: the first defaults read waits for them. The opened
  // project may only become known as they land (its rows arrive with them);
  // they answer only the project the server read settings for.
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
  // A FLAT destination creates a standalone chat, so every worktree-, branch-
  // and pipeline-only control below is bypassed for it (CAN-1989). Keyed to
  // layout, not `type`: a cloud workspace classifies as `cowork` but creates a
  // worktree-shaped row, so it keeps the full code-workspace composer
  // (REG-2819).
  const isCowork = selectedWorkspace
    ? workspaceLayout(selectedWorkspace) === 'flat'
    : false;
  const targetCapabilities = useWorkspaceCapabilities(
    selectedWorkspace?.localId ?? '',
  );
  // Cloud cowork is tree-shaped so its task chats keep the shared worktree
  // shell, but it explicitly denies code-workspace creation affordances. The
  // cloud `worktree.create` command remains its task-creation transport.
  const hasWorktreeCreationAffordances =
    !isCowork &&
    (targetCapabilities.workspaceCreation === 'remote-clone' ||
      targetCapabilities.workspaceCreation === 'full');
  // New Task's branch bases come from the controlled computer, for a single
  // repository only, as on desktop Home (CAN-7437). `type` is optional, so an
  // absent one keeps worktree bases only.
  const baseBranchComputerKey = computerScopeKey ?? sessionId;
  const baseBranchesEnabled =
    hasWorktreeCreationAffordances &&
    targetCapabilities.worktreeBaseBranch === true &&
    selectedWorkspace?.type === 'single-repo' &&
    !BASE_BRANCH_REFUSED_COMPUTERS.has(baseBranchComputerKey);
  const baseBranchCatalogue = useBaseBranchCatalogue({
    workspaceId: selectedWorkspace?.localId ?? null,
    enabled: baseBranchesEnabled,
  });
  // The computer the hook's current read was made for. Switching computers
  // does not remount this view, so a refusal the hook still holds from the
  // previous computer must not be counted against the new one. This relies on
  // a computer switch changing the workspace id (desktop ids are UUIDs), so
  // the hook re-reads and commits a `loading` render first.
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
  // The hook re-keys in an effect, so for one render its catalogue can still
  // be the previous workspace's: never show or submit that one.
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
  // An untouched picker starts from the computer's default branch once its
  // ref is observed, encoded like a pick. Until then it offers "New worktree"
  // and sends no base, so the computer chooses.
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

  /**
   * Publishes the destination name to the host (see
   * {@link RemoteControlNewTaskViewProps.onSelectedWorkspaceLabelChange}).
   *
   * In an effect rather than during render because it writes to a parent's
   * state, and reported as `null` on unmount so a top bar that outlives this
   * view cannot keep showing a label for a surface that is gone.
   *
   * A guest's destination is Chats, as on the composer pill this label stands
   * in for at phone width, never the provisioned project's name (CAN-2989).
   */
  const selectedWorkspaceName =
    selectedWorkspace === undefined
      ? null
      : guestGate.isGuest
        ? DEFAULT_COWORK_WORKSPACE_NAME
        : selectedWorkspace.name;
  useEffect(() => {
    if (!onSelectedWorkspaceLabelChange) return;
    onSelectedWorkspaceLabelChange(selectedWorkspaceName);
    return (): void => {
      onSelectedWorkspaceLabelChange(null);
    };
  }, [onSelectedWorkspaceLabelChange, selectedWorkspaceName]);

  const worktrees = newTaskWorktrees(state, selectedWorkspace?.localId);
  // A not-yet-created worktree has no editor inventory of its own. Query the
  // chosen base (or the first existing worktree) so `/` commands and `@` file
  // mentions are still available in the draft composer, matching desktop.
  // This is a hydration-only concern: only an EXPLICITLY chosen branch target
  // (`baseWorktreeId`) is submitted as the creation base. The first-worktree
  // fallback must never leak into the create payload — it silently branched
  // new tasks off an unrelated task's branch instead of the default branch.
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
    selectedWorkspace && editorCatalogWorktreeId
      ? `${selectedWorkspace.localId}:${editorCatalogWorktreeId}`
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
    // One request per target and explicit attempt. Completion is terminal even
    // when the response has no target-specific control projection: the catalog
    // fallbacks below are still usable, and immediately reissuing here creates
    // an unbounded Loading task controls loop. Retry explicitly clears the key.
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
        // A newer request for the same key (an effect replay, a retry) owns
        // the hydration state now; this one's outcome must not touch it.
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
  // Latch completion instead of re-deriving it from `completedCommandIds`
  // membership: both shell legs keep only the latest 50 completed ids, so a
  // later eviction would resurrect the hydrating state while the request
  // effect above (keyed on `requestedHydrationKey`) refuses to re-issue.
  useEffect(() => {
    if (!hydrationKey || !hydrationCommandId) return;
    if (!state.completedCommandIds.includes(hydrationCommandId)) return;
    // After the commit that carries the request's roots, so a send waiting on
    // it reads them from `latestFileRoots`.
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
  // A cloud target's worktree request only refreshes its sandbox file root's
  // path; its controls come from catalogs it already has. So they show ready
  // at once, and a send made before the refresh settles waits for it in
  // `commit` before mapping file references against the roots.
  const hydrationRefreshesRootsOnly =
    selectedWorkspace !== undefined &&
    isCloudLocalId(selectedWorkspace.localId);
  const controlsHydrating = hydrationPending && !hydrationRefreshesRootsOnly;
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
      // Effects re-run after a teardown without an unmount (Strict Mode,
      // Activity). Forget the request so the re-run issues a new one with a
      // live waiter; otherwise a send would wait on the one failed here.
      requestedKey.current = null;
    };
  }, []);
  const controlsError =
    controlHydrationError?.key === hydrationKey
      ? controlHydrationError.message
      : null;
  /**
   * Whether the settled composer is narrating an in-progress state in its
   * footer band. Shared by the status row and the mode toggle that would
   * otherwise sit under it, so the two can never disagree about the corner.
   */
  // The funding gate's read (CAN-7493) is part of the send's own wait.
  const footerStatusVisible = Boolean(
    sendOutstanding || submitting || controlsHydrating || fundingGate.checking,
  );
  // Consulted for BOTH layouts. A cloud workspace projects as tree-shaped, so
  // gating this on `isCowork` left the first chat in a brand-new workspace
  // with no catalog at all and therefore no model chip.
  // Memoized: `composerText` lives in this component, so an unmemoized call
  // re-spreads both chat lists and re-runs two `find` passes on every
  // keystroke. Keyed on the only slices each projection reads.
  // A workspace being provisioned is cloud-bound before it has a local ID.
  const targetIsCloud =
    selectedWorkspace === undefined
      ? workspaceProvisioning !== undefined || snapshotPending
      : isCloudLocalId(selectedWorkspace.localId);
  // Only a cloud chat's composer is scoped by the shell session.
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
  // A queued draft is only ever flushed once controls hydrate. When hydration
  // FAILS, `ready` never becomes true, so a held draft would sit invisible
  // forever: the "will send as soon as it is ready" copy belongs to the
  // provisioning screen and is gone by now, and the real composer just renders
  // send-blocked. Handing the text back to the editor is the honest outcome —
  // the user can see it, edit it, and resend once the retry clears the error.
  //
  // A DECLINED provision is the same shape of dead end from the other
  // direction: no workspace is coming, so the flusher below never fires and the
  // held text would sit invisible behind a screen that already cleared it from
  // the box on send. Handing it back is the honest outcome there too.
  const provisionDeclined = workspaceProvisioning?.status === 'declined';
  const provisionFailed = workspaceProvisioning?.status === 'error';
  // THE invariant this whole queue exists to hold: a draft leaves the composer
  // only when it has become a real chat. Every other ending — a guard that
  // refused the commit, a create that failed, a provision that dead-ended —
  // puts the text back in the box.
  //
  // No remount required, and deliberately not one: `ChatInput` syncs a
  // non-empty `composerText` into an EMPTY live document (its "parent-owned
  // recovery state" effect), which is the seam this rides. `initialText` alone
  // is a mount-time seed and would never reach the already-mounted editor, and
  // a keyed remount to force it would throw away the caret, the selection, and
  // any newer text typed while the request was in flight — which that same
  // effect is careful to let win.
  const handBackDraft = useCallback(
    (
      draft: {
        readonly text: string;
        readonly fileReferences: readonly SerializedFileReference[];
      },
      expectedRevision: number | undefined,
    ): void => {
      // A queued send or retry can settle after navigation disposed this view.
      // Recover only into the unchanged owner; always release the wait latch.
      if (draftHolder?.revision() === expectedRevision) setComposerDraft(draft);
      // The single place the wait ends without a chat, so the single place the
      // latch comes down. Anything else — a stage boundary, a caught
      // already-in-flight — is the middle of the wait, not the end of it.
      setSendOutstanding(null);
    },
    [draftHolder, setComposerDraft],
  );
  // The composer renders while the first snapshot is in flight, so a send can
  // be queued before it is known whether there is a project. A snapshot that
  // settles with none lands on the composer-less Add a project screen, which
  // is a dead end for the queue like the failures below.
  const showsAddProjectScreen =
    selectedWorkspace === undefined &&
    workspaceProvisioning === undefined &&
    !snapshotPending;
  useEffect(() => {
    if (
      (!controlsError &&
        !provisionDeclined &&
        !provisionFailed &&
        !showsAddProjectScreen) ||
      queuedDraft === null
    ) {
      return;
    }
    // Deferred rather than set synchronously in the effect body, matching the
    // queued-draft flusher below: a cascading render from inside the effect
    // buys nothing here.
    queueMicrotask(() => {
      setQueuedDraft(null);
      handBackDraft(queuedDraft, queuedDraft.draftRevision);
      // Keep the launch and its draft: a refused/uncertain response does
      // not establish that a create or turn was never accepted.
    });
  }, [
    controlsError,
    draftHolder,
    handBackDraft,
    provisionDeclined,
    provisionFailed,
    queuedDraft,
    showsAddProjectScreen,
  ]);
  // The model, effort and plugins controls, and what a send transmits, from
  // the catalogs this destination can borrow, the chats it starts beside and
  // its project's defaults (CAN-3751). The composer's first-screen data region
  // decides them with the same function from the server's reads.
  const controlsBase: NewTaskControlsBase = {
    projectDefaultModel,
    isGuest: guestGate.isGuest,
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
    ...(referenceChat === undefined ? {} : { referenceChat }),
    ...(coworkReferenceChat === undefined ? {} : { coworkReferenceChat }),
    ...(controlsWorktree === undefined ? {} : { controlsWorktree }),
    carrierCatalog,
    shellCatalog,
  };
  const defaultControls = resolveNewTaskComposerControls(controlsInput);
  // A Try it chat (CAN-4359) starts on a harness its capability supports,
  // unless the user picked a model themselves.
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
    modelRoutingSupported,
    cloudFastModeSupported,
    providerType,
    submittedThinkingLevel,
    executionHarness,
    fastMode,
    effectivePluginSelections,
    submittedPluginSelections,
  } = newTaskControls;
  // How the model a send would run on is paid for, read by the funding gate.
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
      modelSelectionMode,
      ...(selectedWorkspace === undefined
        ? {}
        : { workspaceLocalId: selectedWorkspace.localId }),
    };
  });
  // Sign-in on add (REG-3030): the Plugins picker and Getting started start
  // sign-in for what they attach, from the same click; leftovers stay on the
  // strip under the composer.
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
  // Deliberately inline rather than extracted into `pipeline-commands`.
  // Hoisting this into a helper makes the React Compiler bail on the whole
  // component ("existing manual memoization could not be preserved"), which
  // costs far more than the marginally nicer test shape it would buy. The
  // shared-row rule itself is unit-tested through `isSharedRemoteControlPipeline`.
  const taskReadyPipelines = [
    ...state.pipelines,
    // Live first, so the dedupe below keeps the live row for this exact scope.
    ...syncedPipelines.filter(
      (pipeline) => !livePipelineIdentities.has(pipelineIdentity(pipeline)),
    ),
  ]
    .filter(
      (pipeline) =>
        pipeline.workspaceLocalId === selectedWorkspace?.localId &&
        pipeline.worktreeLocalId === editorCatalogWorktreeId &&
        pipeline.triggerTypes?.includes('task_ready') === true &&
        // Shared/cloud rows reach the plan picker only (CAN-3021). This
        // surface is `task_ready`, which they were not opened up for. Tested
        // by id as well as origin, since an origin this build does not
        // recognize is dropped rather than preserved.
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
  // Inline for the same React Compiler reason as above. A live row is
  // current and an empty list has nothing to be out of date, so the paused
  // notice needs a listed row the live cache does not hold (CAN-7262).
  const shownSyncPause = taskReadyPipelines.some(
    (pipeline) => !livePipelineIdentities.has(pipelineIdentity(pipeline)),
  )
    ? syncPause
    : null;
  const selectedPipeline = taskReadyPipelines.find(
    (pipeline) => pipeline.localId === selectedPipelineId,
  );
  // The + menu keys its pick by the workflow's own id, which a change of
  // base worktree keeps, not by the catalog row's local id, which it does not.
  const workflowPickId = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string => pipeline.pipelineId ?? pipeline.localId;
  // What the catalog says about a workflow's run, down to the revision of its
  // steps: a change means the inputs inserted for it are reviewed before it
  // runs.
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
  // Absent on desktops that predate the field: a project workflow.
  const workflowPickOrigin = (
    pipeline: RemoteControlPipelineDescriptorEntity,
  ): string => pipeline.origin ?? 'project';
  // The + menu's pick: the exact definition (id and origin), only while its
  // workspace is the selected one.
  const pickedPipeline =
    pickedWorkflow === null ||
    pickedWorkflow.workspaceLocalId !== selectedWorkspace?.localId
      ? undefined
      : taskReadyPipelines.find(
          (pipeline) =>
            workflowPickId(pipeline) === pickedWorkflow.id &&
            workflowPickOrigin(pipeline) === pickedWorkflow.origin,
        );
  // Chat mode drops the attached workflow.
  const selectMode = (next: 'chat' | 'pipeline'): void => {
    if (next === 'chat') setPickedWorkflow(null);
    setMode(next);
  };
  // Opens Attach a workflow on the attached workflow, or the first listed.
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
  const closeWorkflowDialog = (): void => {
    setPipelineDraft(null);
    setAttachOpen(false);
  };
  // The + menu's Workflow row (CAN-7513), as desktop New task builds it. The
  // web has no workflow editor yet, so its dialog offers no Create a
  // workflow button.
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
  // The attached workflow's chip beside +, as on desktop; it removes it.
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
  /**
   * A synced-only pipeline carries input NAMES but no repository values. A
   * required `choice` with no options has nothing to pick, so dispatch is
   * blocked with an explanation rather than submitted with a fabricated one.
   */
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
      /** Browser-only timing context; never sent to Core or persisted with a draft. */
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
      // Silently refusing here is the worst of the endings: the flusher has
      // already emptied the queue, so without reporting it the draft would
      // vanish with no error and no text — which is exactly how a guest ended
      // up staring at a blank composer. The caller hands it back.
      return 'refused';
    }
    let cloudTurnTiming =
      input.cloudTurnTiming ??
      (isCloudLocalId(selectedWorkspace.localId)
        ? createCloudSubmissionTiming('new_task')
        : undefined);
    // A staged sign-in replacement sends here too, on the user's own Send: its
    // draft carries the pre-minted chat and request IDs the receipt matches.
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
    // Raised alongside `submitting`, not instead of it: `submitting` is cleared
    // by the already-in-flight catch below while the create it collided with is
    // still running, and that gap is what the wait must not be narrated from.
    // Never overwrites an existing provenance — a handoff send that reaches
    // `commit` is still the same wait that started on the other document.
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
              // Pipeline mode is a code-workspace creation concern. Cloud cowork
              // still uses worktree.create as its task transport, but always starts
              // a plain chat.
              mode: hasWorktreeCreationAffordances ? mode : 'chat',
              workspaceLocalId: selectedWorkspace.localId,
              ...(hasWorktreeCreationAffordances && baseWorktreeId
                ? { baseWorktreeId }
                : {}),
              // A derived default exists only while branch bases are offered.
              // An explicit pick is sent even after they stop being offered
              // (a computer downgraded mid-session), so the computer refuses
              // it and the draft is kept instead of silently using another base.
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
              ...(modelSelectionMode === 'auto'
                ? { modelSelectionMode: 'auto' as const }
                : {}),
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
      // A create already running is not this send's failure. The one in flight
      // carries the same draft and owns the outcome — it is what goes on to
      // open the chat — so showing its refusal as an error made the surface
      // flash red mid-wait and then succeed anyway.
      //
      // `submitting` is still cleared: holding it would leave this view wedged
      // in a submit that already returned, which reads downstream as a chat
      // whose composer never becomes live. Only the ERROR is suppressed. A
      // genuine failure of the in-flight create still reaches the composer
      // through `submitError` (the effect above), so nothing is swallowed.
      if (isWorktreeCreatePending(submitError)) {
        // The shell's pending notice replaces the initial progress row, while
        // its in-flight guard continues to protect the retained draft.
        // Retry recovery also checks whether the user changed this input before
        // pressing Retry; its caller owns that content and revision fence.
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
    // Workflow launches don't count, as on desktop Home (CAN-5604).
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
      // An attached workflow runs with the inputs it was inserted with
      // (CAN-7513), and is done once the task is accepted.
      if (pickedPipeline !== undefined && pickedWorkflow !== null) {
        // The one check: the row, its definition and the inserted inputs are
        // still the ones inserted. Otherwise the run dialog opens on the
        // workflow with those inputs, for review.
        const definitions = visibleInputDefinitions(
          pickedPipeline.taskReadyInputs,
        );
        const values = {
          ...initializeInputValues(definitions),
          ...pickedWorkflow.inputs,
        };
        // Only a revision the desktop can check runs without review. A
        // saved or bundled workflow is the same file everywhere. A project
        // workflow runs without review only from a chosen base worktree: the
        // desktop checks that worktree's copy and runs it in the new one.
        // With the default base its row was read from another worktree,
        // which may be on any branch, so Send opens review and Run uses the
        // new worktree's own copy (CAN-7513; listing the project's clone
        // folder instead is CAN-7696).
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
          // A refused send unblocks the composer and hands the draft back,
          // as a chat send does. The workflow stays attached, and the next
          // Send opens it for review: the desktop may have refused it for
          // running another revision than the one checked here.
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
      // A workflow attached from + that is no longer listed is not swapped
      // for another: the dialog opens with none chosen. Only with nothing
      // attached does it start on the first workflow.
      const pipeline =
        // A pick from another workspace is still a pick: none chosen.
        pickedWorkflow === null ? taskReadyPipelines[0] : pickedPipeline;
      // A pick that is no longer listed is kept, not cleared, so cancelling
      // and sending again still opens with none chosen rather than the first
      // workflow. Choosing another, or leaving workflow mode, replaces it.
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
    // CAN-7493: a plain message to a cloud workspace meets the funding gate
    // first. A held send keeps its draft in the box and goes out once funded.
    // A send carrying files not yet uploaded can't be held without losing
    // them, so it skips the gate and keeps the 402 fallback.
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
      // ChatInput settles originals only after onSend resolves. Its catch keeps
      // recovery records without rendering another host-owned transport notice.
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
  // After the effect above, so the send uses the model just picked.
  useEffect(() => {
    if (sendOnModelRef.current === null) return;
    if (sendOnModelRef.current !== selectedModel) return;
    sendOnModelRef.current = null;
    const draft = composerDraftRef.current;
    void submitRef.current?.({
      text: draft.text,
      fileReferences: [...draft.fileReferences],
    });
  }, [selectedModel]);

  // `showsAddProjectScreen` (above) names the one branch below that mounts no
  // composer, shared with the branch itself so the rows gate cannot drift.
  // The rows need a composer to land in. Both hero branches mount one — the
  // settled branch, and the waiting branch a phone guest's auto-send draft
  // lands on. The guest entry that draft came from showed these same rows
  // under its composer, so dropping them here would move the composer by
  // their full height at the instant of the send (176px at 390×844; see
  // `guest-first-run-composer.spec.mjs`). The composer-less "Add a project"
  // screen is the one branch that mounts none, and rows there would have
  // nowhere to go — that is the case this gate exists for, not the wait.
  const suggestedPromptRows = !showsAddProjectScreen ? (
    <NewTaskSuggestedPromptRows
      resolved={resolvedPromptsForSelection}
      generic={suggestedPrompts}
      workspaceLocalId={selectedWorkspaceLocalId}
      onSelect={handleSuggestedPrompt}
    />
  ) : null;
  // Suggested prompts under the composer are a first-screen data
  // region (CAN-3751): the server streams them in with the opened project's
  // prompts. Until then the generic rows stand in, inert.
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
  // Host content in place of the prompts reads no first-screen data, so it
  // renders outside the region: a Suspense fallback must stay inert.
  const heroSuggestions =
    suggestionsReplacement !== undefined && !showsAddProjectScreen ? (
      suggestionsReplacement
    ) : (
      <FirstScreenRegion fallback={heroActionsPlaceholder}>
        {suggestedPromptRows}
      </FirstScreenRegion>
    );
  if (!selectedWorkspace) {
    // Without a host-run provision this stays the original hint: the sidebar
    // is normally present and "+" is the affordance, so there is nothing to
    // wait for. The button is not decoration, though — this branch is also what
    // a failed cloud bootstrap lands on (the error clears `cloudPending`, so
    // the composer-first surface qualifies, while the never-hydrated snapshot
    // leaves the provision effect with nothing to act on). The rail is hidden
    // there, so a hint with no control would be a dead end.
    if (showsAddProjectScreen) {
      return (
        <Surface
          as="section"
          variant="tinted-panel"
          className="relative flex min-h-0 min-w-0 flex-1 overflow-auto"
          data-testid="remote-control-new-task"
        >
          <div className="relative mx-auto flex w-full max-w-3xl flex-col items-center gap-6 self-start p-6">
            <Surface variant="group">
              <div className="flex flex-col items-center gap-3 px-4 py-3">
                <p className="text-center text-s fg-secondary">
                  Add a project before creating a task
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

    // The waiting state. The heading and composer are the real ones and render
    // immediately — `workspaceLocalId` is optional on `ChatInput`, so it mounts
    // without a workspace (mentions and attachments simply do not resolve
    // yet). The draft lives in `composerText`, which feeds `initialText` on the
    // real composer below, so it survives the remount when the workspace lands.
    //
    // Accepted cost of that remount: `initialText`/`initialFileReferences` are
    // mount-time seeds, so the TEXT and its mention pills survive but the caret
    // position, the selection, and any in-flight IME composition do not. Wiring
    // one composer across both branches would mean threading a workspace-less
    // mode through every control the real one renders; the remount is a single
    // frame at the end of a wait the user already spent typing through.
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
              // The waiting branch has no workspace to key on, so the suggestion
              // seed is the only remount trigger here. See `promptSeed`.
              key={`waiting:${promptSeed}`}
              githubStarPromptEnabled={false}
              composerText={composerText}
              setComposerText={setComposerText}
              commandsDisabled={false}
              // A send made while the provision is PENDING (or retryable
              // after an error) is HELD and replayed once the workspace
              // lands, so the user is not made to retype. A DECLINED
              // provision has nothing to hold it for — accepting it would
              // clear the box and then bounce the text straight back out of
              // `queuedDraft`, which reads as the composer eating the
              // message. Refusing at the box is the honest state.
              // Also while a send is outstanding: the message is deliberately
              // still in the box (see the guest-handoff restore), so without this
              // the visitor could send the same text a second time.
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
                // Emptied on accept, exactly as a real send does. The text
                // now lives in `queuedDraft`, so leaving it in the box would
                // read as "nothing happened" for the whole provisioning wait
                // — and `initialText` would then re-seed the real composer
                // with a message that is already on its way.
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
              onPendingAttachmentsChange={trackStagedAttachments}
              model={effectiveModel}
              capturedHarness={executionHarness}
              modelHarnessLocked={false}
              availableModels={availableModels}
              providerAvailability={providerAvailability}
              onSelectModel={(model, harness): void => {
                setSelectedModel(model);
                setSelectedHarness(harness);
                setModelSelectionMode('manual');
                setFastModeOverride(undefined);
              }}
              modelSelectionMode={
                modelSelectionMode === 'auto' ? 'auto' : undefined
              }
              modelRoutingSupported={targetIsCloud}
              onSelectAuto={(): void => setModelSelectionMode('auto')}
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
                // `COMPOSER_FOOTER_ROW_CLASSNAME` rather than a bare auto row:
                // the settled branch renders the same 40px controls, so the
                // shared `min-h-10` makes the composer's own height identical
                // across the branch flip and the `ChatInput` remount it carries.
                <div className={COMPOSER_FOOTER_ROW_CLASSNAME}>
                  {/* The workspace being provisioned, rendered statically at
                        the size and chrome the real picker settles into. This
                        branch used to omit the row entirely, so the pill
                        appeared out of nowhere the moment the project landed
                        — the slot being OCCUPIED throughout is the whole
                        difference. Disabled rather than a live picker: there is
                        exactly one project and it does not exist yet, so a
                        menu here would open onto nothing. */}
                  {/* A guest's chats list under Chats, not in a project, so
                        the pill names the destination the rail shows them
                        (CAN-2989). Signed-in keeps the provisioned project's
                        name. */}
                  <ComposerWorkspacePlaceholder
                    // A guest's destination is fixed. Signed in, before the
                    // snapshot it is not known which project this is, so the
                    // pill holds its place without naming one.
                    label={
                      guestGate.isGuest
                        ? DEFAULT_COWORK_WORKSPACE_NAME
                        : snapshotPending
                          ? ''
                          : DEFAULT_WORKSPACE_NAME
                    }
                    testId={
                      guestGate.isGuest
                        ? 'remote-control-new-task-workspace-guest'
                        : 'remote-control-new-task-workspace-pending'
                    }
                  />
                </div>
              }
              footerStatus={
                // Only WITH a send outstanding. A visitor who has not sent
                // anything has nothing to wait on, so narrating the provision to
                // them invents a wait out of work they never asked for. With one
                // outstanding, the row is the only thing on screen accounting for
                // where their message went, so it must render even on the
                // auto-send path §2 otherwise suppresses.
                //
                // Keyed on the latch and not on `queuedDraft`: the queue empties
                // one microtask before `commit` runs, and reading the stage left
                // a hole in the middle of the wait. The provenance rides on the
                // latch for the same reason — reading it off the drained queue
                // would have swapped the copy at that same boundary.
                //
                // In the footer band and out of flow, so the composer's box is
                // identical with and without it. The `in-view` copy is trimmed to
                // fit a single line there; the reassurance it used to carry
                // ("Your message will send as soon as it is ready.") moves to the
                // row's `title`, since this path clears the box and the visitor
                // has nothing else accounting for their message.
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
            // Terminal states only. Progress moved into the composer's own footer
            // band, where it cannot move the box at all; errors and dead ends
            // stay here, out of flow but allowed to be seen, because they are
            // rare and we want to CTA to them.
            <>
              {provisionDeclined ? (
                // No retry here: the account archived its first workspace, and
                // the service will decline again for the same reason. Adding one
                // by hand is the only route forward, so it is the only control
                // offered.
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
                  // A centred status slot sizes notices to content; the notice body is a
                  // size container, so without `w-full` it collapses to its padding.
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
          // Once the task is being created, its chat's Activity rail owns the
          // sign-ins that are left (REG-3030).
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
          // Neither of these participates in the centred column's flow: the
          // flusher renders nothing, and the pipeline dialog portals itself to
          // the document body. They sit in `overlay` so the hero's centring
          // rectangle is identical whether or not the dialog is open.
          <>
            <QueuedTaskDraftFlusher
              // `submitting` belongs here even though it is not a hydration signal:
              // `commit` early-returns on it, and `onFlush` clears `queuedDraft`
              // BEFORE calling `commit` — so a flush landing mid-submit would drop
              // the held send without a trace, the one outcome this queue exists to
              // prevent.
              ready={
                !commandsDisabled &&
                !submitting &&
                !controlsHydrating &&
                !controlsError &&
                // A Try it send never falls back to a paired desktop.
                !preferCloudWorkspace
              }
              draft={queuedDraft}
              onFlush={(draft): void => {
                // Cleared before the attempt, not after, and that is load-bearing:
                // leaving it queued while `commit` runs would re-arm this effect
                // the moment `ready` flipped back and replay the same send in a
                // loop. The queue is emptied once; `commit` then reports whether
                // it took the draft, and a refusal hands it straight back to the
                // composer so the message is visible and re-sendable instead of
                // gone. This is the guest handoff's own path: their send is
                // flushed from here, so a failure here is the first thing they
                // ever see.
                setQueuedDraft(null);
                if (draft.claimOnFlush === true) {
                  // Another tab, or an earlier mount, already sent it.
                  if (!claimPendingGuestSend(CHAT_SHELL_SESSION_ID)) {
                    setSendOutstanding(null);
                    return;
                  }
                  clearGuestDraft(CHAT_SHELL_SESSION_ID);
                }
                const send = (): void => {
                  void commit(
                    draft,
                    undefined,
                    undefined,
                    false,
                    draft.draftRevision,
                  ).then((outcome) => {
                    if (outcome === 'refused')
                      handBackDraft(draft, draft.draftRevision);
                    // `pending` has no confirmed delivery, so it stays
                    // unsettled and a repeat Try it reopens the chat
                    // instead of resending.
                  });
                };
                // CAN-7493: a plain message typed while the workspace was
                // still being set up meets the funding gate here, once the
                // workspace it bills is known. Handoff, Try it and
                // attachment sends keep their own paths, as in `submit`.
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
                // The box was emptied when the send was queued, so the draft
                // goes back into it only once the gate holds it. Until then
                // only the target can change under the read.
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
                    // Typed into since it was queued: the box is the user's
                    // new draft, so the queued message can't go back into
                    // it. Send it as before, with the 402 as the fallback.
                    const boxEdited =
                      draftHolder !== undefined &&
                      draftHolder.revision() !== draft.draftRevision;
                    if (verdict === 'send' || boxEdited) {
                      if (verdict === 'held') fundingGate.release();
                      send();
                      return;
                    }
                    // Held, or dropped by a target change or another read:
                    // the message goes back into the unchanged box.
                    handedBack = true;
                    handBackDraft(draft, draft.draftRevision);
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
                        selectedPipelineNeedsPairedDesktop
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
                          // Insert: Send runs it with these inputs.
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
                        // An attached workflow reviewed and run is done, as
                        // from Send.
                        const reviewedAttached =
                          pickedPipeline !== undefined &&
                          pickedPipeline.localId === selectedPipelineId;
                        // The copy reviewed is the copy that runs: a row
                        // with a revision binds it, and a project row from a
                        // chosen base worktree names that worktree. With the
                        // default base, a project row was read from another
                        // worktree, so the run uses the new worktree's own
                        // copy, unbound, as before CAN-7513.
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
                  <Surface variant="card" padding="compact">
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
        composerNotice={composerNotice}
        composerReplacement={composerReplacement}
        composer={
          <div>
            <ChatInput
              // The composer's top drawer, as in a chat and on desktop Home:
              // the draft's plan hint and contextual tips.
              githubStarPromptEnabled={false}
              beforeComposer={(composerTip) => (
                <ComposerDrawer
                  edge="top"
                  data-testid="new-task-composer-drawer"
                >
                  {composerTip}
                </ComposerDrawer>
              )}
              // NOT what causes the waiting -> settled remount: the two branches
              // return different subtrees, so `ChatInput` remounts either way. This
              // key is load-bearing for workspace SWITCHING inside this branch,
              // where `initialText`/`initialFileReferences` must re-seed after
              // `resetTargetDraft`. With both branches on `ComposerHeroLayout` the
              // trees are structurally identical and the key becomes the only
              // remount trigger, which is correct.
              key={`${selectedWorkspace.localId}:${promptSeed}`}
              composerText={composerText}
              setComposerText={setComposerText}
              // Control hydration must not lock the editor: the user types
              // immediately while models/plugins/pipelines load, and keeps
              // editing the draft when hydration fails and retry is offered
              // (CAN-1988). Only the send action waits for hydrated controls.
              // The funding gate's read locks the draft like a submit does:
              // an edit under it would drop the send as stale.
              commandsDisabled={
                commandsDisabled || submitting || fundingGate.checking
              }
              sendBlocked={
                controlsHydrating ||
                !!controlsError ||
                sendOutstanding !== null ||
                fundingGate.checking
              }
              autoFocus
              turnInFlight={false}
              visibleStatus={visibleStatus}
              onSend={submit}
              attachmentsEnabled={
                mode === 'chat' &&
                targetCapabilities.chatAttachments === true &&
                // A new Cowork chat must be created before files can bind to
                // it; older desktops announce attachments without that step.
                (!isCowork || targetCapabilities.standaloneChatCreate === true)
              }
              deferAttachmentUploads
              onStop={() => {}}
              sessionId={composerSessionId}
              initialText={composerText}
              initialFileReferences={composerFileReferences}
              onDraftChange={setComposerDraft}
              onPendingAttachmentsChange={trackStagedAttachments}
              workspaceLocalId={selectedWorkspace.localId}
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
              // A cloud project's controls are a first-screen data region
              // (CAN-3751): filled from the server's reads while this view's own
              // state is still on its way.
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
              onSelectModel={(model, harness): void => {
                setSelectedModel(model);
                setSelectedHarness(harness);
                setModelSelectionMode('manual');
                setFastModeOverride(undefined);
              }}
              modelSelectionMode={
                modelSelectionMode === 'auto' ? 'auto' : undefined
              }
              modelRoutingSupported={modelRoutingSupported}
              onSelectAuto={(): void => setModelSelectionMode('auto')}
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
                // Height-matched to the waiting branch's single static pill so
                // the branch flip cannot move the composer. Residual, and
                // deliberately not fixed here: with
                // `hasWorktreeCreationAffordances` true this row carries enough
                // controls to wrap to a second 40px line. That is the signed-in
                // code-workspace case only — the guest cloud provision never
                // sets it — so unifying it would cost more than it buys.
                <div className={COMPOSER_FOOTER_ROW_CLASSNAME}>
                  {guestGate.isGuest ? (
                    // Guest provisioning exposes exactly one workspace. It is
                    // not a project they can see or change, so use the same static
                    // pill as the waiting branch and keep the footer still.
                    <ComposerWorkspacePlaceholder
                      label={DEFAULT_COWORK_WORKSPACE_NAME}
                      testId="remote-control-new-task-workspace-guest"
                    />
                  ) : (
                    <RemoteControlNewTaskSelector
                      ariaLabel="Workspace"
                      dataTestId="remote-control-new-task-workspace"
                      disabled={submitting}
                      icon={
                        <WorkspaceGlyph className="h-5 w-5 shrink-0 fg-accent" />
                      }
                      value={selectedWorkspace.localId}
                      noProjectValue={
                        isDefaultCoworkWorkspaceId(selectedWorkspace.localId) &&
                        isCowork &&
                        targetCapabilities.standaloneChatCreate === true
                          ? selectedWorkspace.localId
                          : undefined
                      }
                      options={workspaces.map((workspace) => ({
                        value: workspace.localId,
                        label: workspace.name,
                      }))}
                      onChange={(nextWorkspaceLocalId) => {
                        setWorkspaceLocalId(nextWorkspaceLocalId);
                        // Preserve the typed draft across destination switches
                        // (including code ↔ cowork); only target-scoped state
                        // (branch, model, plugins, pipeline) resets.
                        resetTargetDraft(DEFAULT_BASE_TARGET, true);
                      }}
                    />
                  )}

                  {hasWorktreeCreationAffordances &&
                    renderBaseBranchPicker('remote-control-new-task-branch')}
                </div>
              }
              phoneFooterSlot={
                // WHAT SURVIVES THE PHONE, and only what has to.
                //
                // The workspace picker is gone: it is the largest object on the
                // screen and the least important control on it, and its label now
                // rides in the top bar instead (D3/D5) with switching still
                // available from the drawer. What stays is the pair a phone would
                // otherwise LOSE outright — the branch target — and only for
                // the signed-in
                // code-workspace case that has them. Cowork and cloud-guest
                // destinations set `hasWorktreeCreationAffordances` false, their
                // footer was only ever the pill, so they pass nothing and the band
                // stays absent exactly as plan 3.4 intends.
                hasWorktreeCreationAffordances ? (
                  <div
                    // INERT WHILE THE STATUS COVERS THIS ROW. The phone status is an
                    // opaque `bg-base/95` strip that sits exactly on this band, and
                    // it is `pointer-events-none` so taps fall straight through it
                    // to whatever is underneath. The controls below are only
                    // `disabled={submitting}`, but `footerStatusVisible` is the
                    // wider `sendOutstanding || submitting || controlsHydrating` —
                    // so during hydration and while a send is outstanding the user
                    // could blind-tap a branch target or the mode toggle they
                    // cannot see.
                    //
                    // THIS CLOSES THE POINTER PATH ONLY, and the distinction is
                    // worth stating rather than calling it an `invisible`
                    // equivalent: `visibility: hidden` also drops the subtree from
                    // the tab order and the accessibility tree, while
                    // `pointer-events: none` removes hit-testing and nothing else.
                    // A keyboard or switch-control user can still Tab in here while
                    // the strip covers it — unchanged from before this guard, and
                    // deliberately not closed with React 19's `inert`, which blurs
                    // focus out of the subtree the moment it activates and would
                    // yank a keyboard user to `<body>` mid-hydration.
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
                /*
              One slot, not two: `submitting` and `controlsHydrating` can abut,
              and two sibling slots would unmount one row to mount the other,
              re-arming the anti-flash and blinking the spinner between two
              contiguous in-progress states. Swapping testId/copy on a single
              mounted row keeps the spinner continuous. `submitting` wins when
              both are true.

              In the composer's footer band and out of flow, so none of these
              states can move the composer's box.
            */
                fundingGate.footerMessage !== null &&
                !sendOutstanding &&
                !submitting ? (
                  // A held send (CAN-7493): the message stays in the box and
                  // this row says what it waits on, for as long as it waits.
                  // It waits on the person, not on us, so no spinner.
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
                        ? // Someone pressed send and is waiting on it, not on
                          // controls. Naming the internal state instead would
                          // relabel the wait mid-flight for the one path this is
                          // most load-bearing on. With nothing outstanding, the
                          // standalone hydration copy is unchanged.
                          STARTING_CHAT_MESSAGE
                        : 'Loading task controls…'}
                  </RemoteControlProgressStatus>
                ) : null
              }
            />
          </div>
        }
        status={
          <>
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
                    disabled={commandsDisabled}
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
