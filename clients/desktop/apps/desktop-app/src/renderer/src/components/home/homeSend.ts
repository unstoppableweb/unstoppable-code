import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import type { CoreChatTurnBillingSource } from '@canopy/protocol/canopy-core';
import {
  readCoworkFolderMissing,
  type CoworkFolderStatus,
} from '@canopy/protocol/canopy-core/core';
import { resolveCoworkFolderMissing } from '@/lib/ipc-cowork-folder';
import { HOME_BILLING_KEY, shownBillingSource } from '@/lib/pressedBilling';
import {
  inlineFailure,
  inlineFailureText,
  type InlineFailure,
} from '@/lib/inline-app-error';
import { firstSendRecovery, type FirstSendRecovery } from './firstSendRecovery';
import { notifyAcceptedWorktreeTurn } from '../onboarding-tips/homeSendEvents';
import { isCursorModel } from '@canopy/execution-engine/lib/cursor-models';
import type {
  AttachmentMeta,
  AutomationCreateRequest,
  AutomationMutationResponse,
  BranchEntry,
  ChatAttachmentPromptContext,
  ChatModel,
  ChatTabPluginSelections,
  FileReference,
  ModelHarness,
  SidebarItem,
  WorktreeData,
} from '@canopy/desktop-shared/types';
import { isChatAttachmentPromptKind } from '@canopy/desktop-shared/types';
import {
  issueSnapshotNoun,
  issueSnapshotProviderOf,
  issueTrackerLabel,
} from '@canopy/protocol/issue-trackers';
import { composerDraftContentEquals } from '@canopy/ui-app';
import { trackProductEvent } from '@canopy/ui-app/product-events';
import {
  buildEditorValueFromMessage,
  serializeEditorValue,
} from '@canopy/ui-rich/editor';
import { beginCloudTask } from '@/cloud-chats/useCloudCoworkSidebar';
import { setFilesNotAttached } from '@/cloud-chats/cloud-task-deletion';
import { openCoworkWorkEntryFromSidebar } from '@/lib/openCoworkWorkEntryFromSidebar';
import { readWebCoreSendReceipt } from '@/stores/chat/web-core';
import {
  clearHomeSend,
  keepHomeSendPending,
  showHomeSendPending,
  noteHomeSendDispatched,
  returnHomeDraft,
  stillMissingBeforeSendAgain,
  supersedeHomeOutboxEntry,
  dropHomeOutboxEntry,
} from './homeDraftPersistence';
import {
  INSERT_CHAT_TEXT_EVENT,
  type InsertChatTextDetail,
} from '@/lib/editorSelectionContext';
import {
  getHomeCloudSource,
  getHomeScope,
  isHomeCloudTarget,
} from './homeScope';
import { isCoworkChatTarget } from '@/lib/cowork';
import { workspaceRepoPathForCreateFrom } from '@/lib/createFromSource';
import {
  importChatAttachments,
  importWebCoreChatFiles,
  type AttachmentImportTarget,
} from '@/lib/chatAttachments';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  getCwdFromFileIndex,
  rewriteFileReferencesAcrossRepoRoots,
  rewriteFileReferencesForCwd,
  rewriteFileReferencesForTargetCwd,
} from '@/lib/file-reference-paths';
import { getWorkspaceDisplayName } from '@/lib/workspaceDisplayName';
import { showAutomationCreatedToast } from '@/lib/automationToasts';
import { ensureWorktreePanelLayout } from '@/lib/panels/persistence-bridge';
import { useChatStore } from '@/stores/chatStore';
import { antigravityDefaultScope } from '@/stores/chat/defaults';
import { pressedWebCorePrincipal } from '@/stores/chat/web-core/send-binding';
import {
  pressCloudSend,
  releaseUnclaimedCloudSend,
} from '@/stores/chat/web-core/send-order';
import { newComposerMessageId, nextMsgId } from '@/stores/chat/ids';
import { presentOwner } from '@/stores/chat/local-refusal';
import type { ChatTab } from '@/stores/chat/types';
import { isTabAiCreditsRouted } from '@/stores/chat/tab-utils';
import { provisionalFirstSendAttemptId } from '@/stores/chat/provisional-first-send';
import { loadChatMessageListModule } from '@/components/chat/chatMessageListChunk';
import {
  getWorktreeCacheKey,
  useFileListStore,
  withRetainedFileIndex,
} from '@/stores/fileListStore';
import {
  useProjectsStore,
  type CreateWorktreeOptions,
} from '@/stores/projectsStore';
import {
  describePromptMentionProblem,
  expandPromptMentions,
  mentionsUnreadPrompt,
  type PromptMentionProblem,
} from '@/lib/promptMentionExpansion';
import { missingMentionedPluginRefs } from '@canopy/desktop-shared/lib/plugin-mention';
import { mergeChatPluginSelections } from '@/lib/chatPluginSelections';
import { applyNewChatPluginSelections } from '@/lib/chatPluginEditing';
import { createEmptySelections } from '@/lib/pluginSelections';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  useWorkspaceContextStore,
  resolveSendIdentity,
} from '@/stores/workspaceContextStore';
import { localSendOwner } from '@/stores/chat/local-send-owner';
import {
  OrgDefaultChatsUnavailableError,
  requireOrgDefaultChatsEligibility,
  useStandaloneChatStore,
} from '@/stores/standaloneChatStore';
import { useAutomationsStore } from '@/stores/automationsStore';
import { useGitHubConnectOfferStore } from '@/stores/githubConnectOfferStore';
import {
  createOptionsForBranchTarget,
  createOptionsForNewWorktreeBaseTarget,
  homeWorktreeBaseMissing,
  MISSING_HOME_WORKTREE_BASE_MESSAGE,
  homeDraftChatPluginSelections,
  missingFolderSendError,
  homeSendUsesSourceHead,
  resolveHomeEffectiveModelSettings,
  resolveHomeSpeed,
  promptMentionSendFailure,
  sendAgainMayDuplicateTo,
  sourceNoCommitsSendFailure,
  useHomeComposerStore,
  type HomeBranchTarget,
  type HomeCloudFile,
  type HomeNewWorktreeBaseTarget,
} from '@/stores/homeComposerStore';
import type { TaskReadyPipelineLaunchTarget } from '@/components/worktree/useTaskReadyPipelineLauncher';
import {
  materializeHomeLinkPlan,
  type HomeLinkMaterializeResult,
  homeLinkPromptWithIssueContext,
  type HomeLinkIssueContext,
} from './homeLinkTarget';
import { createHomeLinkMaterializeDeps } from './homeLinkTargetHost';
import {
  gateHomeLinkSend,
  syncHomeLinkTarget,
  type HomeLinkSendGate,
} from './homeLinkTargetSync';
import { homeLinkScopeKey } from './homeLinkTargetHost';
import {
  cachedHomeModelRefusal,
  preflightHomeModel,
  type HomeModelPreflightResult,
} from './homeModelPreflight';
import {
  homeModelDisplayLabel,
  homeModelFailureMessage,
} from './homeModelFailureCopy';

let linkSubmissionController: AbortController | null = null;
let activeHomeSubmissionId: string | null = null;

export function cancelHomeLinkSubmission(): void {
  const target = useHomeComposerStore.getState().linkTarget;
  if (target.status === 'submitting' && !target.canCancel) return;
  linkSubmissionController?.abort();
}

function isHomeSendAccountCurrent(submittedAccountEpoch: number): boolean {
  return (
    useWorkspaceContextStore.getState().accountEpoch === submittedAccountEpoch
  );
}

function attachmentsEqual(
  a: readonly AttachmentMeta[],
  b: readonly AttachmentMeta[],
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (attachment, index) => attachment.absolutePath === b[index]?.absolutePath,
    )
  );
}

function scheduleEqual(
  a: { runAt: string } | null,
  b: { runAt: string } | null,
): boolean {
  return a === null || b === null ? a === b : a.runAt === b.runAt;
}

function isSubmittedHomeDraftCurrent(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
): boolean {
  const current = useHomeComposerStore.getState();
  return (
    current.mode === draft.mode &&
    current.workspaceId === draft.workspaceId &&
    composerDraftContentEquals(current, draft) &&
    attachmentsEqual(current.attachments, draft.attachments) &&
    current.cloudFiles === draft.cloudFiles &&
    scheduleEqual(current.scheduledSendDraft, draft.scheduledSendDraft)
  );
}

interface HomeDraftWatch {
  readonly untouched: () => boolean;
  readonly sameContext: () => boolean;
  readonly release: () => void;
}

function watchHomeDraft(): HomeDraftWatch {
  let generation = useHomeComposerStore.getState().draftGeneration;
  let touched = false;
  let moved = false;
  const listChanged = (
    next: readonly unknown[],
    previous: readonly unknown[],
  ): boolean => next !== previous && (next.length > 0 || previous.length > 0);
  const stop = useHomeComposerStore.subscribe((state, previous) => {
    const contextChanged =
      state.workspaceId !== previous.workspaceId ||
      state.mode !== previous.mode ||
      state.branchTarget !== previous.branchTarget ||
      (state.newWorktreeBaseTarget !== previous.newWorktreeBaseTarget &&
        state.draftGeneration !== previous.draftGeneration);
    if (contextChanged) moved = true;
    if (
      contextChanged &&
      state.text === previous.text &&
      state.fileReferences === previous.fileReferences
    ) {
      generation = state.draftGeneration;
      return;
    }
    if (
      state.draftGeneration !== generation ||
      state.text !== previous.text ||
      listChanged(state.fileReferences, previous.fileReferences) ||
      listChanged(state.attachments, previous.attachments) ||
      listChanged(state.cloudFiles, previous.cloudFiles) ||
      state.scheduledSendDraft !== previous.scheduledSendDraft
    ) {
      touched = true;
      stop();
    }
  });
  return {
    untouched: (): boolean =>
      !touched &&
      useHomeComposerStore.getState().draftGeneration === generation,
    sameContext: (): boolean => !moved,
    release: stop,
  };
}

const submittedDraftWatches = new Map<string, HomeDraftWatch>();

const heldSubmissions = new Set<string>();

function releaseSubmittedDraftWatch(submissionId: string): void {
  if (heldSubmissions.has(submissionId)) return;
  submittedDraftWatches.get(submissionId)?.release();
  submittedDraftWatches.delete(submissionId);
}

function holdSubmission(submissionId: string): void {
  heldSubmissions.add(submissionId);
}

async function resumeHeldSubmission(
  submissionId: string,
  resume: () => Promise<boolean>,
): Promise<boolean> {
  heldSubmissions.delete(submissionId);
  try {
    return await resume();
  } finally {
    releaseSubmittedDraftWatch(submissionId);
  }
}

export const submissionWatchForTest = {
  watch: (submissionId: string): void => {
    submittedDraftWatches.set(submissionId, watchHomeDraft());
  },
  hold: holdSubmission,
  release: releaseSubmittedDraftWatch,
  resume: resumeHeldSubmission,
  untouched: (submissionId: string): boolean | undefined =>
    submittedDraftWatches.get(submissionId)?.untouched(),
};

export function homeDraftIsBeingSent(): boolean {
  const id = activeHomeSubmissionId;
  return id !== null && submittedDraftWatches.get(id)?.untouched() === true;
}

const PIPELINE_TASK_TEXT_INSTRUCTION_HEADER =
  'Review these task context files before starting (absolute paths):';

export function buildPipelineTaskText(
  text: string,
  attachments: readonly AttachmentMeta[],
): string {
  const trimmedText = text.trim();
  if (attachments.length === 0) {
    return trimmedText;
  }

  const instructionBlock = [
    PIPELINE_TASK_TEXT_INSTRUCTION_HEADER,
    ...attachments.map((attachment) => {
      const issueProviderId = issueSnapshotProviderOf(attachment.promptKind);
      const suffix =
        issueProviderId === null
          ? ''
          : ` (${issueSnapshotNoun([issueProviderId])} snapshot)`;
      return `- ${attachment.absolutePath}${suffix}`;
    }),
  ].join('\n');

  return trimmedText.length > 0
    ? `${trimmedText}\n\n${instructionBlock}`
    : instructionBlock;
}

function attachmentPromptContextsFromMeta(
  attachments: readonly AttachmentMeta[],
): ChatAttachmentPromptContext[] | undefined {
  const contexts = attachments
    .filter(
      (
        attachment,
      ): attachment is AttachmentMeta & {
        promptKind: NonNullable<AttachmentMeta['promptKind']>;
      } => isChatAttachmentPromptKind(attachment.promptKind),
    )
    .map((attachment) => ({
      attachmentPath: attachment.absolutePath,
      promptKind: attachment.promptKind,
    }));
  return contexts.length > 0 ? contexts : undefined;
}

function attachmentPathsFromMeta(
  attachments: readonly AttachmentMeta[],
): string[] | undefined {
  return attachments.length > 0
    ? attachments.map((attachment) => attachment.absolutePath)
    : undefined;
}

function outboundFileReferences(
  fileReferences: readonly FileReference[],
): FileReference[] | undefined {
  return fileReferences.length > 0 ? [...fileReferences] : undefined;
}

interface RewrittenDraftPrompt {
  prompt: string;
  fileReferences: FileReference[];
}

async function rewriteDraftPromptForWorktree(
  prompt: string,
  fileReferences: readonly FileReference[],
  workspaceId: string,
  worktreeId: string,
  selectedRepoId: string | undefined,
): Promise<RewrittenDraftPrompt> {
  if (fileReferences.length === 0) {
    return { prompt, fileReferences: [...fileReferences] };
  }

  const cacheKey = getWorktreeCacheKey(workspaceId, worktreeId);
  return withRetainedFileIndex(
    cacheKey,
    async (): Promise<RewrittenDraftPrompt> => {
      await useFileListStore.getState().fetchFileIndex(workspaceId, worktreeId);
      const targetRepos =
        useFileListStore.getState().indexCache[cacheKey]?.data.repos ?? [];
      const sourceRepos = useHomeComposerStore.getState().fileIndex ?? [];
      const repoMapped = rewriteFileReferencesAcrossRepoRoots(
        [...fileReferences],
        sourceRepos,
        targetRepos,
      );
      const targetCwd = getCwdFromFileIndex(targetRepos, selectedRepoId);
      if (!targetCwd) {
        return { prompt, fileReferences: repoMapped };
      }

      const targeted = rewriteFileReferencesForTargetCwd(repoMapped, targetCwd);
      const rewritten = rewriteFileReferencesForCwd(
        prompt,
        targeted,
        targetCwd,
      );
      return {
        prompt: rewritten.text,
        fileReferences: rewritten.fileReferences,
      };
    },
  );
}

async function rewriteDraftPromptForCowork(
  prompt: string,
  fileReferences: FileReference[] | undefined,
  workspaceId: string,
): Promise<{ prompt: string; fileReferences: FileReference[] | undefined }> {
  if (!fileReferences) {
    return { prompt, fileReferences: undefined };
  }
  let coworkRoot: string;
  try {
    coworkRoot = await window.api.homeGetCoworkRoot({ workspaceId });
  } catch {
    return { prompt, fileReferences };
  }
  const targeted = rewriteFileReferencesForTargetCwd(
    fileReferences,
    coworkRoot,
  );
  const rewritten = rewriteFileReferencesForCwd(prompt, targeted, coworkRoot);
  return { prompt: rewritten.text, fileReferences: rewritten.fileReferences };
}

function isAttachmentStagedForWorktree(
  absolutePath: string,
  worktreeId: string,
): boolean {
  return absolutePath.split(/[\\/]/).includes(worktreeId);
}

async function reimportDraftAttachmentsPreservingPromptKind(
  target: AttachmentImportTarget,
  attachments: readonly AttachmentMeta[],
): Promise<AttachmentMeta[]> {
  const restaged = await importChatAttachments(
    target,
    attachments.map((attachment) => attachment.absolutePath),
  );
  return restaged.map((meta, index) => {
    const promptKind = attachments[index]?.promptKind;
    return promptKind ? { ...meta, promptKind } : meta;
  });
}

function findWorkspace(workspaceId: string): SidebarItem | undefined {
  return useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
}

async function readMissingCoworkFolder(
  workspaceId: string,
): Promise<{ folderName: string; message: string } | null> {
  if (
    !findWorkspace(workspaceId) ||
    typeof window.api.chatProject.checkFolder !== 'function'
  )
    return null;
  let status: CoworkFolderStatus;
  try {
    status = await window.api.chatProject.checkFolder({
      projectId: workspaceId,
    });
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
  return status.kind === 'external' && status.status === 'missing'
    ? status
    : null;
}

export function resolveTaskReadyLaunchTarget(
  workspace: SidebarItem | undefined,
  branchTarget: HomeBranchTarget,
  branches: readonly BranchEntry[],
  newWorktreeBaseTarget?: HomeNewWorktreeBaseTarget | null,
): TaskReadyPipelineLaunchTarget {
  if (workspace?.type === 'cowork') {
    return { kind: 'cowork' };
  }
  if (branchTarget.kind === 'worktree') {
    return { kind: 'worktree', worktreeId: branchTarget.worktreeId };
  }
  if (
    workspace?.type === 'single-repo' &&
    branchTarget.kind === 'new-worktree'
  ) {
    return {
      kind: 'new-worktree',
      ...createOptionsForNewWorktreeBaseTarget(newWorktreeBaseTarget ?? null),
    };
  }
  const createOptions = createOptionsForBranchTarget(branchTarget, branches);
  if (createOptions?.existingBranch) {
    return { kind: 'branch', branchName: createOptions.existingBranch };
  }
  return { kind: 'new-worktree' };
}

async function isCursorRuntimeAvailable(): Promise<boolean> {
  try {
    const status = await window.api.cursorConnection?.status();
    return Boolean(status?.supported && status.enabled && status.installed);
  } catch {
    return false;
  }
}

function withMentionedPlugins(
  selections: ChatTabPluginSelections | null,
  fileReferences: readonly FileReference[],
): ChatTabPluginSelections | null {
  const missing = missingMentionedPluginRefs(
    fileReferences,
    selections?.pluginRefs ?? [],
  );
  if (missing.length === 0) return selections;
  return mergeChatPluginSelections(selections ?? createEmptySelections(), {
    ...createEmptySelections(),
    pluginRefs: missing,
  });
}

async function preflightSourceHead(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
  submittedAccountEpoch: number,
  submissionId: string,
): Promise<'send' | 'stop'> {
  const workspaceId = draft.workspaceId;
  const hasInitialMessage =
    draft.text.trim().length > 0 || draft.attachments.length > 0;
  if (!workspaceId || (draft.scheduledSendDraft && hasInitialMessage))
    return 'send';
  const usesSourceHead = (
    state: ReturnType<typeof useHomeComposerStore.getState>,
  ): boolean =>
    state.workspaceId === workspaceId &&
    state.branchTargetsStatus !== 'loading' &&
    state.branchTargets?.headUnborn === true &&
    homeSendUsesSourceHead({
      projectType: findWorkspace(workspaceId)?.type,
      branchTarget: state.branchTarget,
      newWorktreeBaseTarget: state.newWorktreeBaseTarget,
      branches: state.branchTargets.branches,
      defaultBranch: state.branchTargets.defaultBranch,
    });
  if (!usesSourceHead(draft)) return 'send';
  useHomeComposerStore.setState({ isSending: true });
  try {
    await useHomeComposerStore.getState().loadBranchTargets();
  } finally {
    if (
      isHomeSendAccountCurrent(submittedAccountEpoch) &&
      activeHomeSubmissionId === submissionId
    )
      useHomeComposerStore.setState({ isSending: false });
  }
  const current = useHomeComposerStore.getState();
  if (
    !isHomeSendAccountCurrent(submittedAccountEpoch) ||
    activeHomeSubmissionId !== submissionId ||
    !isSubmittedHomeDraftCurrent(draft) ||
    current.workspaceSelectionGeneration !==
      draft.workspaceSelectionGeneration ||
    current.draftGeneration !== draft.draftGeneration ||
    current.branchTarget !== draft.branchTarget ||
    current.pendingAttachmentImportIds.length > 0
  )
    return 'stop';
  if (!usesSourceHead(useHomeComposerStore.getState())) return 'send';
  useHomeComposerStore.setState({
    sendError: sourceNoCommitsSendFailure(findWorkspace(workspaceId)?.name),
    sendErrorRetryable: false,
    sendErrorChooseModel: null,
  });
  return 'stop';
}

const CLOUD_OFFLINE_SEND_ERROR =
  'Cloud chats are offline. Reconnect from the sidebar, then send again.';
const CLOUD_PROJECT_GONE_SEND_ERROR =
  "That cloud project isn't available any more. Choose another project.";
const CLOUD_ATTACHMENTS_SEND_ERROR =
  "Files staged for a local project can't go to a cloud project. Remove them, then attach them again.";
const CLOUD_SEND_AGAIN_UNCHECKED_ERROR =
  "Couldn't check whether your earlier message arrived. Try again in a moment.";
const CLOUD_DISCARD_UNCHECKED_ERROR =
  "Couldn't stop your earlier message from arriving. Try again in a moment.";
const CLOUD_SCHEDULE_SEND_ERROR =
  "A cloud project can't take a scheduled message. Remove the schedule, then send.";

const CLOUD_CHAT_OPEN_TIMEOUT_MS = 30_000;

function whenCloudChatOpens(
  scopeKey: string,
  chatId: string,
): Promise<boolean> {
  const opened = (): boolean =>
    useChatStore
      .getState()
      .worktreeChats[scopeKey]?.tabs.some((tab) => tab.id === chatId) === true;
  if (opened()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const settle = (result: boolean): void => {
      clearTimeout(timer);
      unsubscribe();
      resolve(result);
    };
    const timer = setTimeout(() => settle(false), CLOUD_CHAT_OPEN_TIMEOUT_MS);
    const unsubscribe = useChatStore.subscribe(() => {
      if (opened()) settle(true);
    });
  });
}

async function dispatchHomeCloudSend(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
  projectId: string,
): Promise<boolean> {
  const refuse = (error: string): boolean => {
    useHomeComposerStore.getState().setSendError(error);
    return false;
  };
  if (!getHomeCloudSource().online) return refuse(CLOUD_OFFLINE_SEND_ERROR);
  if (!getHomeScope().cloudProjects.some((project) => project.id === projectId))
    return refuse(CLOUD_PROJECT_GONE_SEND_ERROR);
  if (draft.attachments.length > 0) return refuse(CLOUD_ATTACHMENTS_SEND_ERROR);
  if (draft.scheduledSendDraft) return refuse(CLOUD_SCHEDULE_SEND_ERROR);
  const submittedAccountEpoch =
    useWorkspaceContextStore.getState().accountEpoch;
  const handedOff = await sendHomeCloudMessage(
    {
      projectId,
      text: draft.text,
      files: draft.cloudFiles,
      fileReferences: draft.fileReferences,
      leaveNewTask: (): void => {
        if (
          useHomeComposerStore.getState().draftGeneration ===
          draft.draftGeneration
        )
          useHomeComposerStore.getState().reset();
      },
    },
    submittedAccountEpoch,
  );
  if (handedOff === null) return refuse(CLOUD_OFFLINE_SEND_ERROR);
  return true;
}

interface HomeCloudMessage {
  readonly projectId: string;
  readonly text: string;
  readonly files: readonly HomeCloudFile[];
  readonly fileReferences: readonly FileReference[];
  readonly leaveNewTask?: () => void;
  readonly task?: string;
  readonly replaces?: string;
}

async function sendHomeCloudMessage(
  message: HomeCloudMessage,
  submittedAccountEpoch: number,
): Promise<boolean | null> {
  const { projectId } = message;
  const webCorePrincipalId = pressedWebCorePrincipal();
  let worktreeId: string;
  let created: Promise<unknown>;
  try {
    if (message.task !== undefined) {
      worktreeId = message.task;
      created = Promise.resolve();
      openCoworkWorkEntryFromSidebar(projectId, worktreeId);
    } else {
      ({ worktreeId, created } = beginCloudTask(projectId));
    }
  } catch (error) {
    reportClientAppError(error);
    return null;
  }
  const { text, files } = message;
  if (text.trim().length === 0 && files.length === 0) {
    message.leaveNewTask?.();
    return true;
  }
  const target = { projectId, worktreeId, chatId: worktreeId };
  const press = pressCloudSend(target);
  const userMessageId = nextMsgId();
  const commandId = crypto.randomUUID();
  noteHomeSendDispatched({
    userMessageId,
    destination: target,
    message: {
      workspaceId: projectId,
      text,
      fileReferences: message.fileReferences,
      cloudFileNames: files.map(({ file }) => file.name),
    },
    commandId,
    accountEpoch: submittedAccountEpoch,
    ...(message.replaces === undefined ? {} : { replaces: message.replaces }),
    ...(message.leaveNewTask === undefined
      ? {}
      : { leaveNewTask: message.leaveNewTask }),
  });
  let abandoned = false;
  const uploadsCurrent = (): boolean =>
    !abandoned && isHomeSendAccountCurrent(submittedAccountEpoch);
  const uploads: Promise<(AttachmentMeta | null)[]> =
    files.length === 0
      ? Promise.resolve([])
      : Promise.allSettled([created]).then(() =>
          Promise.all(
            files.map(async ({ file }): Promise<AttachmentMeta | null> => {
              if (!uploadsCurrent()) return null;
              try {
                const { attachments } = await importWebCoreChatFiles(
                  target,
                  [file],
                  uploadsCurrent,
                );
                return attachments[0] ?? null;
              } catch (error) {
                reportClientAppError(error);
                return null;
              }
            }),
          ),
        );
  let uploaded: AttachmentMeta[] = [];
  const keepAsDraft = (): boolean => {
    if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return true;
    if (uploaded.length > 0)
      useChatStore.getState().addPendingAttachments(uploaded, target);
    if (text.trim().length === 0) return true;
    let handled = false;
    const detail: InsertChatTextDetail = {
      text,
      targetTabId: worktreeId,
      markHandled: (): void => {
        handled = true;
      },
    };
    document.dispatchEvent(new CustomEvent(INSERT_CHAT_TEXT_EVENT, { detail }));
    if (!handled) {
      const chat = useChatStore.getState();
      const typed = chat.getTabDraft(worktreeId);
      const typedText =
        typed === undefined ? '' : serializeEditorValue(typed).text.trim();
      const refused = buildEditorValueFromMessage(text, []);
      if (typed !== undefined && typedText !== '' && typedText === text.trim())
        return true;
      chat.saveTabDraft(
        worktreeId,
        typed !== undefined && typedText !== ''
          ? [...refused, ...typed]
          : refused,
      );
    }
    return true;
  };
  useHomeComposerStore.setState({ isSending: true });
  let handedOff = true;
  const opened = await whenCloudChatOpens(
    `${projectId}/${worktreeId}`,
    worktreeId,
  );
  if (webCorePrincipalId === undefined) await Promise.allSettled([created]);
  if (!opened) abandoned = true;
  const settled = opened ? await uploads : [];
  uploaded = settled.filter(
    (attachment): attachment is AttachmentMeta => attachment !== null,
  );
  if (!isHomeSendAccountCurrent(submittedAccountEpoch)) {
    releaseUnclaimedCloudSend(press);
    return true;
  }
  const notAttached = files
    .filter((_, index) => (settled[index] ?? null) === null)
    .map(({ file }) => file.name);
  let settledOutcome = false;
  let queued = false;
  let dispatchRejected = false;
  let ended = false;
  if (opened && notAttached.length === 0) {
    try {
      await useChatStore
        .getState()
        .sendMessage(text, undefined, target, undefined, {
          onPreDispatchRejected: (): boolean => {
            settledOutcome = true;
            return keepAsDraft();
          },
          onDispatchAccepted: (): void => {
            settledOutcome = true;
            if (message.task === undefined && message.replaces === undefined)
              trackProductEvent('Task started from Home', {
                destination: 'cloud',
                workspace_type: 'cloud',
                branch_target: 'none',
                plan_mode: false,
                has_attachments: files.length > 0,
                from_retry: false,
              });
          },
          onDispatchRejected: (): void => {
            dispatchRejected = true;
            if (
              ended &&
              !settledOutcome &&
              isHomeSendAccountCurrent(submittedAccountEpoch)
            )
              showHomeSendPending(commandId);
          },
          onQueuedWithoutDispatch: (): void => {
            queued = true;
          },
          webCoreSendPress: press,
          webCoreCommandId: commandId,
          userMessageId,
          ...(uploaded.length > 0
            ? {
                attachmentPaths: uploaded.map(
                  (attachment) => attachment.absolutePath,
                ),
                composerAttachmentsReserved: true,
              }
            : {}),
          ...(webCorePrincipalId === undefined ? {} : { webCorePrincipalId }),
          webCoreAccountEpoch: submittedAccountEpoch,
        });
    } catch (error: unknown) {
      reportClientAppError(error);
      handedOff = false;
    }
    if (!settledOutcome && !queued)
      settledOutcome =
        (await readWebCoreSendReceipt(target, commandId)) === 'taken';
  } else {
    keepAsDraft();
    settledOutcome = true;
    setFilesNotAttached(worktreeId, notAttached);
  }
  releaseUnclaimedCloudSend(press);
  if (dispatchRejected) handedOff = false;
  if (settledOutcome) clearHomeSend(userMessageId);
  else keepHomeSendPending(userMessageId, { show: !handedOff });
  ended = true;
  if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return true;
  useHomeComposerStore.setState({ isSending: false });
  return handedOff;
}

export async function sendHomeOutboxEntryAgain(id: string): Promise<boolean> {
  const state = useHomeComposerStore.getState();
  const card = state.outboxCards.find(
    (each) => each.entry.id === id && each.state === 'missing',
  );
  if (card === undefined || state.isSending) return false;
  const { entry } = card;
  const { projectId } = entry.destination;
  const refuse = (error: string): boolean => {
    useHomeComposerStore.getState().setSendError(error);
    return false;
  };
  if (!getHomeCloudSource().online) return refuse(CLOUD_OFFLINE_SEND_ERROR);
  if (!getHomeScope().cloudProjects.some((project) => project.id === projectId))
    return refuse(CLOUD_PROJECT_GONE_SEND_ERROR);
  const submittedAccountEpoch =
    useWorkspaceContextStore.getState().accountEpoch;
  useHomeComposerStore.setState({ isSending: true });
  let standing: 'missing' | 'gone' | 'settled' | 'unknown';
  if (
    sendAgainMayDuplicateTo(useHomeComposerStore.getState(), entry.destination)
  ) {
    standing = await stillMissingBeforeSendAgain(entry);
  } else {
    const fence = await supersedeHomeOutboxEntry(entry);
    if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return false;
    if (fence === 'unfenced') {
      useHomeComposerStore.setState({ isSending: false });
      return false;
    }
    standing =
      fence === 'superseded'
        ? 'missing'
        : fence === 'gone'
          ? 'gone'
          : fence === 'settled'
            ? 'settled'
            : 'unknown';
  }
  if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return false;
  useHomeComposerStore.setState({ isSending: false });
  if (standing === 'settled') return false;
  if (standing === 'unknown') return refuse(CLOUD_SEND_AGAIN_UNCHECKED_ERROR);
  if (entry.cloudFileNames.length > 0) return false;
  const listed = standing === 'missing';
  const handedOff = await sendHomeCloudMessage(
    {
      projectId,
      text: entry.text,
      files: [],
      fileReferences: entry.fileReferences,
      replaces: entry.id,
      ...(listed ? { task: entry.destination.worktreeId } : {}),
    },
    submittedAccountEpoch,
  );
  if (handedOff === null) return refuse(CLOUD_OFFLINE_SEND_ERROR);
  return handedOff;
}
export async function discardHomeOutboxEntry(id: string): Promise<void> {
  const state = useHomeComposerStore.getState();
  const card = state.outboxCards.find((each) => each.entry.id === id);
  if (card === undefined) return;
  if (
    card.state !== 'missing' ||
    sendAgainMayDuplicateTo(state, card.entry.destination)
  ) {
    dropHomeOutboxEntry(id);
    return;
  }
  if (state.isSending) return;
  const submittedAccountEpoch =
    useWorkspaceContextStore.getState().accountEpoch;
  useHomeComposerStore.setState({ isSending: true });
  const fence = await supersedeHomeOutboxEntry(card.entry);
  if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return;
  useHomeComposerStore.setState({ isSending: false });
  if (fence === 'unknown')
    useHomeComposerStore.getState().setSendError(CLOUD_DISCARD_UNCHECKED_ERROR);
  else if (fence !== 'settled') dropHomeOutboxEntry(id);
}

export async function dispatchHomeSend(): Promise<boolean> {
  const { accountEpoch } = useWorkspaceContextStore.getState();
  const draft = useHomeComposerStore.getState();
  const press: HomePress = { submissionId: null, inChat: false };
  try {
    return await dispatchHomeSendFromPress(press);
  } finally {
    if (press.submissionId !== null) {
      releaseSubmittedDraftWatch(press.submissionId);
      const current = useWorkspaceContextStore.getState().accountEpoch;
      if (
        draft.workspaceId &&
        !press.inChat &&
        current !== accountEpoch &&
        current === presentOwner(accountEpoch)
      )
        returnHomeDraft({
          workspaceId: draft.workspaceId,
          mode: draft.mode,
          text: draft.text,
          fileReferences: draft.fileReferences,
          attachments: draft.attachments,
          ...(draft.scheduledSendDraft && {
            scheduledSendDraft: draft.scheduledSendDraft,
          }),
        });
    }
  }
}

interface HomePress {
  submissionId: string | null;
  inChat: boolean;
}

async function dispatchHomeSendFromPress(press: HomePress): Promise<boolean> {
  const submittedAccountEpoch =
    useWorkspaceContextStore.getState().accountEpoch;
  const resumedAfterGitHubConnect = useHomeComposerStore
    .getState()
    .consumeGitHubConnectResume();
  let draft = useHomeComposerStore.getState();
  const { isSending, pendingAttachmentImportIds } = draft;

  if (
    isSending ||
    pendingAttachmentImportIds.length > 0 ||
    !draft.workspaceId
  ) {
    return false;
  }
  if (isHomeCloudTarget(draft.workspaceId))
    return dispatchHomeCloudSend(draft, draft.workspaceId);
  const submissionIdentity = {
    userMessageId: newComposerMessageId(),
    submittedAt: Date.now(),
    shownBillingSource: shownBillingSource(HOME_BILLING_KEY),
  };
  submittedDraftWatches.set(submissionIdentity.userMessageId, watchHomeDraft());
  press.submissionId = submissionIdentity.userMessageId;

  activeHomeSubmissionId = submissionIdentity.userMessageId;

  const quickGate = draft.mode === 'chat' ? gateHomeLinkSend() : null;
  let gate: HomeLinkSendGate;
  if (quickGate === null) {
    gate = { kind: 'none' };
  } else if (quickGate.kind === 'settle') {
    const scope = homeLinkScopeKey();
    useHomeComposerStore.setState({ isSending: true });
    gate = await quickGate.settle();
    if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return false;
    useHomeComposerStore.setState({ isSending: false });
    if (!isSubmittedHomeDraftCurrent(draft) || homeLinkScopeKey() !== scope)
      return false;
    draft = useHomeComposerStore.getState();
    if (draft.pendingAttachmentImportIds.length > 0) return false;
  } else {
    gate = quickGate;
  }
  if (gate.kind === 'none') {
    if (
      draft.branchTarget.kind === 'new-worktree' &&
      homeWorktreeBaseMissing(
        draft.newWorktreeBaseTarget,
        draft.branchTargets,
        draft.branchTargetsStatus,
      )
    ) {
      draft.setSendError(MISSING_HOME_WORKTREE_BASE_MESSAGE);
      return false;
    }
    const verdict = await preflightSourceHead(
      draft,
      submittedAccountEpoch,
      submissionIdentity.userMessageId,
    );
    if (verdict === 'stop' || !isHomeSendAccountCurrent(submittedAccountEpoch))
      return false;
    draft = useHomeComposerStore.getState();
    const modelSettings = await prepareHomeModelSubmission(
      draft,
      draft.workspaceId,
      submittedAccountEpoch,
      submissionIdentity.userMessageId,
    );
    if (!modelSettings || !isHomeSendAccountCurrent(submittedAccountEpoch))
      return false;
    return dispatchHomeSendTo(
      draft,
      null,
      submittedAccountEpoch,
      {
        ...submissionIdentity,
        modelSettings,
      },
      press,
    );
  }
  if (gate.kind === 'stop') {
    useHomeComposerStore
      .getState()
      .setLinkSendError(gate.message, { untilResolved: true });
    return false;
  }

  const { plan } = gate;
  if (draft.scheduledSendDraft && plan.kind === 'create-project') {
    useHomeComposerStore
      .getState()
      .setLinkSendError(
        'Scheduling isn’t available while this link’s project doesn’t exist yet. Send now, or remove the schedule.',
      );
    return false;
  }
  const crossesProjects =
    plan.kind === 'create-project' || plan.workspaceId !== draft.workspaceId;
  if (
    crossesProjects &&
    draft.fileReferences.some(
      (reference) =>
        reference.kind === undefined ||
        reference.kind === 'file' ||
        reference.kind === 'folder',
    )
  ) {
    useHomeComposerStore
      .getState()
      .setLinkSendError(
        'File mentions can’t move to another project. Remove them, or dismiss the link.',
      );
    return false;
  }

  let submittedPlan = plan;
  const restorePreview = (): void => {
    if (
      !isHomeSendAccountCurrent(submittedAccountEpoch) ||
      !isSubmittedHomeDraftCurrent(draft)
    )
      return;
    const { linkTarget } = useHomeComposerStore.getState();
    if (linkTarget.status === 'submitting' && linkTarget.key === gate.key) {
      useHomeComposerStore.getState().setLinkTarget({
        status: 'ready',
        key: gate.key,
        fingerprint: gate.fingerprint,
        plan,
      });
    }
  };
  const showProgress = (progress: string): void => {
    if (
      !isHomeSendAccountCurrent(submittedAccountEpoch) ||
      !isSubmittedHomeDraftCurrent(draft)
    )
      return;
    useHomeComposerStore.getState().setLinkTarget({
      status: 'submitting',
      key: gate.key,
      fingerprint: gate.fingerprint,
      plan: submittedPlan,
      progress,
      canCancel: true,
    });
  };

  showProgress('Preparing worktree…');
  const modelSettings = await prepareHomeModelSubmission(
    draft,
    plan.kind === 'create-project' ? draft.workspaceId : plan.workspaceId,
    submittedAccountEpoch,
    submissionIdentity.userMessageId,
  );
  if (!isHomeSendAccountCurrent(submittedAccountEpoch)) return false;
  if (!modelSettings) {
    restorePreview();
    return false;
  }
  useHomeComposerStore.setState({
    isSending: true,
    sendError: null,
    sendErrorRetryable: false,
    sendErrorChooseModel: null,
    sendErrorMissingFolder: null,
  });
  showProgress('Preparing worktree…');
  const controller = new AbortController();
  linkSubmissionController = controller;
  const scopeKey = homeLinkScopeKey();
  const unsubscribe = useHomeComposerStore.subscribe((): void => {
    if (!isSubmittedHomeDraftCurrent(draft)) controller.abort();
  });
  let destination: HomeLinkMaterializeResult;
  try {
    destination = await materializeHomeLinkPlan(
      plan,
      createHomeLinkMaterializeDeps(showProgress, controller.signal),
    );
  } catch (error: unknown) {
    destination = {
      ok: false,
      message: extractIpcErrorMessage(error),
      retryable: true,
    };
  }
  const cleanup = (): void => {
    unsubscribe();
    if (linkSubmissionController === controller)
      linkSubmissionController = null;
    const current = useHomeComposerStore.getState();
    if (
      isHomeSendAccountCurrent(submittedAccountEpoch) &&
      !isSubmittedHomeDraftCurrent(draft) &&
      current.linkTarget.status === 'submitting' &&
      current.linkTarget.key === gate.key &&
      current.linkTarget.fingerprint === gate.fingerprint
    ) {
      current.setLinkTarget({ status: 'idle' });
      syncHomeLinkTarget();
    }
  };
  if (!isHomeSendAccountCurrent(submittedAccountEpoch)) {
    cleanup();
    return false;
  }
  if (
    scopeKey !== homeLinkScopeKey() ||
    !isSubmittedHomeDraftCurrent(draft) ||
    controller.signal.aborted
  ) {
    if (isSubmittedHomeDraftCurrent(draft)) {
      restorePreview();
      useHomeComposerStore.setState({
        sendErrorMissingFolder: null,
        sendError: null,
      });
    }
    useHomeComposerStore.setState({ isSending: false });
    cleanup();
    return false;
  }
  if (!destination.ok) {
    cleanup();
    if (destination.needsChoice) {
      useHomeComposerStore.getState().setLinkTarget({ status: 'idle' });
      syncHomeLinkTarget();
    } else {
      restorePreview();
    }
    if (
      destination.githubAuthFailure &&
      !resumedAfterGitHubConnect &&
      useGitHubConnectOfferStore.getState().requestOffer({
        kind: 'home-link-add-project',
        operationId: crypto.randomUUID(),
        resume: 'send',
        linkKey: gate.key,
        draftText: draft.text,
        failureMessage: destination.message,
      }) === 'offered'
    ) {
      useHomeComposerStore.setState({ isSending: false });
      return false;
    }
    useHomeComposerStore.setState({ isSending: false });
    useHomeComposerStore.getState().setLinkSendError(destination.message, {
      retryable: destination.retryable,
      connectTracker: destination.connectIssueTracker,
      needsGitHub: destination.githubAuthFailure,
    });
    return false;
  }
  const { workspaceId, branchTarget } = destination;
  const project = useProjectsStore
    .getState()
    .projects.find((candidate) => candidate.id === workspaceId);
  if (plan.kind === 'create-project' && project)
    submittedPlan = {
      kind: 'existing-project',
      workspaceId,
      workspaceName: getWorkspaceDisplayName(project),
      branchTarget,
    };
  showProgress('Creating worktree…');
  try {
    const sent = await dispatchHomeSendTo(
      draft,
      {
        ...destination,
        signal: controller.signal,
        issueContext: destination.issueContext ?? plan.issueContext,
      },
      submittedAccountEpoch,
      { ...submissionIdentity, modelSettings },
      press,
    );
    if (!sent) restorePreview();
    return sent;
  } finally {
    cleanup();
  }
}

interface HomeSendChatTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface FirstSendModelSelection {
  model: ChatModel;
  executionHarness?: ModelHarness;
  aiCreditsRouted?: boolean;
}

interface FailedFirstSendRetry {
  userMessageId: string;
  failureId: string;
  attempted: FirstSendModelSelection;
  tabModelAtFailure: ChatModel | undefined;
  tabHarnessAtFailure: ModelHarness | undefined;
  resume: (
    attemptId: string,
    selection: FirstSendModelSelection,
  ) => Promise<boolean>;
}

const failedFirstSends = new Map<string, FailedFirstSendRetry>();

function chatTargetKey(target: HomeSendChatTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

function findChatTab(target: HomeSendChatTarget): ChatTab | undefined {
  return useChatStore
    .getState()
    .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
      (tab) => tab.id === target.chatId,
    );
}

function isChatTargetInView(target: HomeSendChatTarget): boolean {
  if (useNavigationStore.getState().activePage !== 'main') return false;
  const { selectedWorktree, worktreeChats } = useChatStore.getState();
  return (
    selectedWorktree?.projectId === target.projectId &&
    selectedWorktree.worktreeId === target.worktreeId &&
    worktreeChats[`${target.projectId}/${target.worktreeId}`]?.activeTabId ===
      target.chatId
  );
}

export async function retryFailedFirstSend(
  target: HomeSendChatTarget,
): Promise<boolean> {
  const key = chatTargetKey(target);
  const retry = failedFirstSends.get(key);
  const tab = findChatTab(target);
  const record = tab?.provisionalFirstSend;
  if (
    !retry ||
    !tab ||
    useChatStore.getState().pendingModelChanges[key] !== undefined ||
    record?.phase !== 'failed' ||
    record.userMessageId !== retry.userMessageId ||
    record.failure?.failureId !== retry.failureId
  )
    return false;
  const selection: FirstSendModelSelection =
    record.failure.recoveryModelSelectionAccepted ||
    tab.model !== retry.tabModelAtFailure ||
    tab.executionHarness !== retry.tabHarnessAtFailure
      ? {
          model: tab.model ?? retry.attempted.model,
          ...(tab.executionHarness
            ? { executionHarness: tab.executionHarness }
            : {}),
        }
      : retry.attempted;
  selection.aiCreditsRouted = isTabAiCreditsRouted(tab);
  const attemptId = nextMsgId();
  if (
    !useChatStore.getState().retryProvisionalFirstSend(target, {
      userMessageId: retry.userMessageId,
      failureId: retry.failureId,
      attemptId,
    })
  )
    return false;
  failedFirstSends.delete(key);
  return resumeHeldSubmission(retry.userMessageId, () =>
    retry.resume(attemptId, selection),
  );
}

function isSubmittedHomeSelectionCurrent(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
): boolean {
  const current = useHomeComposerStore.getState();
  return (
    isSubmittedHomeDraftCurrent(draft) &&
    current.model === draft.model &&
    current.executionHarness === draft.executionHarness &&
    current.branchTarget === draft.branchTarget
  );
}

interface HomeSendDestination {
  workspaceId: string;
  branchTarget: HomeBranchTarget;
  branches: readonly BranchEntry[];
  signal?: AbortSignal;
  issueContext?: HomeLinkIssueContext;
}

async function prepareHomeModelSubmission(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
  workspaceId: string | null,
  submittedAccountEpoch: number,
  submissionId: string,
): Promise<ReturnType<typeof resolveHomeEffectiveModelSettings> | null> {
  const revision = draft.draftGeneration;
  const scopeKey = homeLinkScopeKey();
  useHomeComposerStore.setState({
    isSending: true,
    sendError: null,
    sendErrorRetryable: false,
    sendErrorChooseModel: null,
    sendErrorMissingFolder: null,
  });
  if (
    draft.workspaceId &&
    draft.model === undefined &&
    draft.executionHarness === undefined
  ) {
    const settled = await useChatStore
      .getState()
      .settleAntigravityDefault(draft.workspaceId);
    if (
      !isHomeSendAccountCurrent(submittedAccountEpoch) ||
      activeHomeSubmissionId !== submissionId
    )
      return null;
    if (
      !isSubmittedHomeSelectionCurrent(draft) ||
      homeLinkScopeKey() !== scopeKey ||
      useHomeComposerStore.getState().draftGeneration !== revision
    ) {
      useHomeComposerStore.setState({ isSending: false });
      return null;
    }
    if (settled === null) {
      useHomeComposerStore.setState({ isSending: false });
      useHomeComposerStore
        .getState()
        .setSendError("Couldn't check which models are available. Try again.");
      return null;
    }
  }
  const settings = resolveHomeEffectiveModelSettings(
    draft.workspaceId,
    draft.model,
    draft.thinkingLevel,
    draft.executionHarness,
  );
  const { model } = settings;
  const cursorRuntimeAvailable =
    !isCursorModel(model) || (await isCursorRuntimeAvailable());
  if (
    !isHomeSendAccountCurrent(submittedAccountEpoch) ||
    activeHomeSubmissionId !== submissionId
  )
    return null;
  if (!cursorRuntimeAvailable) {
    useHomeComposerStore.setState({
      isSending: false,
      sendErrorMissingFolder: null,
      sendError: {
        error:
          'Connect Cursor in Settings to send with Cursor, or choose another model.',
      },
    });
    return null;
  }
  if (draft.scheduledSendDraft && isCursorModel(model)) {
    useHomeComposerStore.setState({
      isSending: false,
      sendErrorMissingFolder: null,
      sendError: {
        error:
          'Cursor currently supports interactive chats only. Choose another model to schedule this message.',
      },
    });
    return null;
  }
  const submittedModelSelection: FirstSendModelSelection = {
    model,
    ...(draft.executionHarness
      ? { executionHarness: draft.executionHarness }
      : {}),
  };
  const preflight = await preflightHomeModel(
    workspaceId,
    submittedModelSelection,
  );
  if (
    !isHomeSendAccountCurrent(submittedAccountEpoch) ||
    activeHomeSubmissionId !== submissionId
  )
    return null;
  if (
    !isSubmittedHomeSelectionCurrent(draft) ||
    homeLinkScopeKey() !== scopeKey ||
    useHomeComposerStore.getState().draftGeneration !== revision ||
    resolveHomeEffectiveModelSettings(
      draft.workspaceId,
      draft.model,
      draft.thinkingLevel,
      draft.executionHarness,
    ).model !== model
  ) {
    useHomeComposerStore.setState({ isSending: false });
    return null;
  }
  if (!preflight.ok) {
    const message = homeModelFailureMessage(
      preflight.reason,
      preflight.modelLabel,
    );
    useHomeComposerStore.setState({
      isSending: false,
      sendErrorMissingFolder: null,
      sendError: { error: message },
      sendErrorRetryable: false,
      sendErrorChooseModel: {
        failureId: crypto.randomUUID(),
        message,
        focus: true,
      },
    });
    return null;
  }
  return settings;
}

async function dispatchHomeSendTo(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
  destination: HomeSendDestination | null,
  submittedAccountEpoch: number,
  submissionIdentity: {
    userMessageId: string;
    submittedAt: number;
    shownBillingSource: CoreChatTurnBillingSource;
    modelSettings: ReturnType<typeof resolveHomeEffectiveModelSettings>;
  },
  press: HomePress,
): Promise<boolean> {
  try {
    const { branchTargets, newWorktreeBaseTarget } =
      useHomeComposerStore.getState();
    return await dispatchHomeSendToTarget(
      { ...draft, branchTargets, newWorktreeBaseTarget },
      destination,
      submittedAccountEpoch,
      submissionIdentity,
      press,
    );
  } finally {
    releaseSubmittedDraftWatch(submissionIdentity.userMessageId);
  }
}

async function dispatchHomeSendToTarget(
  draft: ReturnType<typeof useHomeComposerStore.getState>,
  destination: HomeSendDestination | null,
  submittedAccountEpoch: number,
  submissionIdentity: {
    userMessageId: string;
    submittedAt: number;
    shownBillingSource: CoreChatTurnBillingSource;
    modelSettings: ReturnType<typeof resolveHomeEffectiveModelSettings>;
  },
  press: HomePress,
): Promise<boolean> {
  let ownerChanged = false;
  const onOwnerChanged = (): void => {
    ownerChanged = true;
  };
  const ownsSend = (): boolean =>
    !ownerChanged && isHomeSendAccountCurrent(submittedAccountEpoch);
  if (!ownsSend()) return false;
  const submittedDraft =
    submittedDraftWatches.get(submissionIdentity.userMessageId) ??
    watchHomeDraft();
  let clearedSubmission: HomeDraftWatch | null = null;
  let leftNewTask = false;
  let heldByItsChat = false;
  let backInNewTask = false;
  function returnUndeliveredFirstMessage(): void {
    if (!leftNewTask || heldByItsChat || backInNewTask || !firstSend) return;
    if (!ownsSend()) return;
    backInNewTask = true;
    returnHomeDraft({
      workspaceId: sendProjectId,
      mode: draft.mode,
      text: firstSend.text,
      fileReferences: firstSend.fileReferences,
      attachments: draft.attachments,
    });
  }
  function ownsHomeSubmission(): boolean {
    return activeHomeSubmissionId === submissionIdentity.userMessageId;
  }
  function newerDraftStarted(): boolean {
    return leftNewTask && clearedSubmission?.untouched() !== true;
  }
  function completeSubmittedDraft(): void {
    if (!ownsSend() || !ownsHomeSubmission()) return;
    const store = useHomeComposerStore.getState();
    if (!leftNewTask) {
      leftNewTask = true;
      const untouched = submittedDraft.untouched();
      if (untouched && submittedDraft.sameContext()) {
        store.reset();
        clearedSubmission = watchHomeDraft();
        return;
      }
      if (untouched || isSubmittedHomeDraftCurrent(draft)) {
        store.clearSubmittedDraft();
        clearedSubmission = watchHomeDraft();
      }
    }
    if (!resumedByRetry && ownsHomeSubmission())
      useHomeComposerStore.setState({ isSending: false });
  }
  const workspaceId = destination?.workspaceId ?? draft.workspaceId;
  if (!workspaceId) return false;
  const sendProjectId: string = workspaceId;
  const sameProject = destination === null || workspaceId === draft.workspaceId;
  const draftBranches =
    destination?.branches ?? draft.branchTargets?.branches ?? [];
  const draftNewWorktreeBaseTarget =
    destination === null ? draft.newWorktreeBaseTarget : null;

  const hasInitialMessage =
    draft.text.trim().length > 0 || draft.attachments.length > 0;
  const scheduledSendDraft = hasInitialMessage
    ? draft.scheduledSendDraft
    : null;
  const firstSend =
    hasInitialMessage && !scheduledSendDraft
      ? {
          ...submissionIdentity,
          text: draft.text,
          fileReferences: draft.fileReferences,
          attachmentPaths: draft.attachments.map(
            (attachment) => attachment.absolutePath,
          ),
        }
      : null;

  useHomeComposerStore.setState({
    isSending: true,
    sendError: null,
    sendErrorRetryable: false,
    sendErrorChooseModel: null,
    sendErrorMissingFolder: null,
  });

  if (isCoworkChatTarget(workspaceId)) {
    const missingFolder = await readMissingCoworkFolder(workspaceId);
    if (!ownsSend()) return false;
    if (!ownsHomeSubmission() || !isSubmittedHomeDraftCurrent(draft)) {
      if (ownsHomeSubmission())
        useHomeComposerStore.setState({ isSending: false });
      return false;
    }
    if (missingFolder) {
      useHomeComposerStore.setState({
        isSending: false,
        ...missingFolderSendError({ projectId: workspaceId, ...missingFolder }),
      });
      return false;
    }
  }

  const promptRead: { problem?: PromptMentionProblem } = {};
  let expandedDraft;
  try {
    expandedDraft = await expandPromptMentions(
      draft.workspaceId ?? workspaceId,
      draft.text,
      draft.fileReferences,
    ).catch(async (error: unknown): Promise<never> => {
      promptRead.problem = await describePromptMentionProblem(error);
      throw error;
    });
  } catch {
    if (!ownsSend()) return false;
    const { problem } = promptRead;
    const stillMentioned = mentionsUnreadPrompt(
      useHomeComposerStore.getState().fileReferences,
      problem?.absolutePath,
    );
    useHomeComposerStore.setState({
      isSending: false,
      sendErrorMissingFolder: null,
      sendError: stillMentioned
        ? promptMentionSendFailure(
            problem?.message ?? "Couldn't load the prompt you mentioned.",
            problem?.absolutePath,
          )
        : null,
      sendErrorRetryable: stillMentioned && (problem?.retryable ?? false),
    });
    return false;
  }
  if (!ownsSend()) return false;
  const prompt = homeLinkPromptWithIssueContext(
    expandedDraft.text,
    destination?.issueContext,
  );
  const transcriptChunkReady = firstSend
    ? loadChatMessageListModule().then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      )
    : null;
  let firstSendRejected = false;
  let taskStartTracked = false;
  let starterWasProvisional = false;
  const firstSendPresentation: { target: HomeSendChatTarget | null } = {
    target: null,
  };
  let firstSendAttemptId = submissionIdentity.userMessageId;
  let resumedByRetry = false;
  let chatAttempt: {
    target: HomeSendChatTarget;
    selection: FirstSendModelSelection;
    continueFromModel: (selection: FirstSendModelSelection) => Promise<boolean>;
  } | null = null;
  const presentFirstSend = (target: HomeSendChatTarget): void => {
    if (!firstSend || !ownsSend()) return;
    if (
      !useChatStore.getState().presentProvisionalFirstSend(target, firstSend)
    ) {
      throw new Error('Failed to prepare the first message in this chat.');
    }
    starterWasProvisional =
      useChatStore
        .getState()
        .worktreeChats[`${target.projectId}/${target.worktreeId}`]?.tabs.find(
          (tab) => tab.id === target.chatId,
        )?.pendingInitialCreation === true;
    firstSendPresentation.target = target;
    press.inChat = true;
  };
  const withdrawFirstSend = (): void => {
    const { target } = firstSendPresentation;
    if (!firstSend || !target || !ownsSend()) return;
    useChatStore
      .getState()
      .withdrawProvisionalFirstSend(target, firstSend.userMessageId);
    firstSendPresentation.target = null;
    press.inChat = false;
  };
  const firstSendDispatchOptions = (): FirstSendRecovery & {
    onOwnerChanged: () => void;
    localAccountEpoch?: number;
    shownBillingSource?: CoreChatTurnBillingSource;
    onDispatchAccepted?: () => void;
    userMessageId?: string;
    submittedAt?: number;
    onQueuedWithoutDispatch?: () => void;
  } => {
    const { target } = firstSendPresentation;
    const billingShown =
      resumedByRetry && target
        ? shownBillingSource(target)
        : submissionIdentity.shownBillingSource;
    const onDispatchAccepted = (): void => {
      if (!ownsSend()) return;
      const workspace = useProjectsStore
        .getState()
        .projects.find((entry) => entry.id === workspaceId);
      if (!taskStartTracked) {
        taskStartTracked = true;
        trackProductEvent('Task started from Home', {
          destination: 'local',
          workspace_type: workspace?.type ?? 'unknown',
          branch_target: (destination?.branchTarget ?? draft.branchTarget).kind,
          plan_mode: draft.planMode,
          has_attachments: draft.attachments.length > 0,
          from_retry: resumedByRetry,
        });
      }
      if (!resumedByRetry && workspace && workspace.type !== 'cowork')
        notifyAcceptedWorktreeTurn();
    };
    if (!firstSend || !target)
      return {
        localAccountEpoch: submittedAccountEpoch,
        onDispatchAccepted,
        onOwnerChanged,
        shownBillingSource: billingShown,
      };
    const { userMessageId } = firstSend;
    completeSubmittedDraft();
    return {
      localAccountEpoch: submittedAccountEpoch,
      onDispatchAccepted,
      onOwnerChanged,
      shownBillingSource: billingShown,
      userMessageId,
      submittedAt: firstSend.submittedAt,
      ...firstSendRecovery(
        (reason) => {
          if (!ownsSend()) return false;
          firstSendRejected = true;
          fail(reason, true);
          return backInNewTask;
        },
        () => {
          if (!ownsSend()) return;
          heldByItsChat = true;
          firstSendPresentation.target = null;
        },
        () => {
          if (!ownsSend()) return false;
          const tab = findChatTab(target);
          return (
            tab?.provisionalFirstSend?.phase === 'dispatched' &&
            tab.status !== 'error'
          );
        },
      ),
      onQueuedWithoutDispatch: (): void => {
        if (!ownsSend()) return;
        useChatStore
          .getState()
          .handOffProvisionalFirstSend(target, userMessageId);
      },
    };
  };

  const branchTarget = destination?.branchTarget ?? draft.branchTarget;
  const selectedRepoId = sameProject ? draft.selectedRepoId : undefined;
  const {
    planMode,
    approvalMode,
    pluginSelections: draftPluginSelections,
  } = draft;
  const chatPlugins = homeDraftChatPluginSelections(
    withMentionedPlugins(draftPluginSelections, expandedDraft.fileReferences),
    workspaceId,
  );
  const { model, thinkingLevel } = submissionIdentity.modelSettings;
  const submittedModelSelection: FirstSendModelSelection = {
    model,
    ...(draft.executionHarness
      ? { executionHarness: draft.executionHarness }
      : {}),
  };
  const modelExplicitlyChosen = draft.model !== undefined;
  const inheritedAntigravity =
    !modelExplicitlyChosen &&
    antigravityDefaultScope(
      workspaceId,
      useChatStore.getState().modelDefaults,
    ) !== undefined;
  const scheduledModelSettings = inheritedAntigravity
    ? draft.thinkingLevel === undefined
      ? {}
      : { thinking: draft.thinkingLevel }
    : { model, thinking: thinkingLevel };
  const speed = resolveHomeSpeed(
    model,
    { speed: draft.speed, fastMode: draft.fastMode },
    draft.executionHarness,
  );
  const attachmentPaths = attachmentPathsFromMeta(draft.attachments);
  const attachmentPromptContexts = attachmentPromptContextsFromMeta(
    draft.attachments,
  );
  const fileReferences = outboundFileReferences(expandedDraft.fileReferences);

  if (
    scheduledSendDraft &&
    draft.attachments.length > 0 &&
    !isCoworkChatTarget(workspaceId) &&
    (branchTarget.kind === 'new-worktree' ||
      branchTarget.kind === 'branch' ||
      branchTarget.kind === 'pr' ||
      branchTarget.kind === 'issue')
  ) {
    useHomeComposerStore.setState({
      isSending: false,
      sendErrorMissingFolder: null,
      sendError: {
        error:
          'Scheduled sends to this destination cannot include attachments. Remove the attachments or send now.',
      },
    });
    return false;
  }

  function fail(
    failure: string | InlineFailure,
    retryable = false,
    modelFailure?: {
      failureId: string;
      inlineTarget: HomeSendChatTarget | null;
      chooseModel?: boolean;
    },
    missingFolder?: { folderName: string; message: string },
  ): boolean {
    if (!ownsSend()) return false;
    const missingFolderError = missingFolder
      ? missingFolderSendError({ projectId: sendProjectId, ...missingFolder })
      : null;
    const normalized =
      missingFolderError?.sendError ??
      (typeof failure === 'string' ? { error: failure } : failure);
    const message =
      inlineFailureText(normalized) ?? "Couldn't send this message.";
    const inlineTarget = modelFailure?.inlineTarget ?? null;
    const failedTarget = firstSendPresentation.target ?? inlineTarget;
    if (
      !modelFailure &&
      chatAttempt &&
      firstSendPresentation.target &&
      (!ownsHomeSubmission() || !isSubmittedHomeDraftCurrent(draft))
    ) {
      const attempt = chatAttempt;
      failInChat(
        attempt.target,
        attempt.selection,
        resumeFirstSend(attempt.target, attempt.continueFromModel),
        message,
        { failure: normalized, retryable },
      );
      return false;
    }
    withdrawFirstSend();
    const currentDraft = useHomeComposerStore.getState();
    if (
      !heldByItsChat &&
      ownsHomeSubmission() &&
      clearedSubmission?.untouched() === true
    ) {
      backInNewTask = true;
      useHomeComposerStore.setState({
        workspaceId: draft.workspaceId,
        branchTarget: draft.branchTarget,
        newWorktreeBaseTarget: draft.newWorktreeBaseTarget,
        selectedRepoId: draft.selectedRepoId,
        mode: draft.mode,
        text: draft.text,
        fileReferences: draft.fileReferences,
        ...(draft.cloudFiles.length === 0
          ? { cloudFiles: draft.cloudFiles }
          : {}),
        attachments: draft.attachments,
        model: draft.model,
        modelSelectionMode: draft.modelSelectionMode,
        executionHarness: draft.executionHarness,
        thinkingLevel: draft.thinkingLevel,
        speed: draft.speed,
        fastMode: draft.fastMode,
        planMode: draft.planMode,
        approvalMode: draft.approvalMode,
        pluginSelections: draft.pluginSelections,
        manualPluginSelections: draft.manualPluginSelections,
        pluginSelectionsEdited: draft.pluginSelectionsEdited,
        scheduledSendDraft: draft.scheduledSendDraft,
        draftGeneration: currentDraft.draftGeneration + 1,
      });
    }
    returnUndeliveredFirstMessage();
    if (!ownsHomeSubmission() || !isSubmittedHomeDraftCurrent(draft)) {
      if (!resumedByRetry && ownsHomeSubmission())
        useHomeComposerStore.setState({ isSending: false });
      return false;
    }
    useHomeComposerStore.setState({
      ...(resumedByRetry ? {} : { isSending: false }),
      sendError: normalized,
      sendErrorRetryable: retryable,
      sendErrorChooseModel:
        modelFailure && modelFailure.chooseModel !== false
          ? { failureId: modelFailure.failureId, message, focus: false }
          : null,
      sendErrorMissingFolder:
        missingFolderError?.sendErrorMissingFolder ?? null,
    });
    if (
      failedTarget &&
      isChatTargetInView(failedTarget) &&
      !(inlineTarget && isChatTargetInView(inlineTarget))
    )
      useNavigationStore.getState().navigate('home');
    return true;
  }

  async function createHomeSchedule(
    request: AutomationCreateRequest,
  ): Promise<AutomationMutationResponse | null> {
    if (!ownsSend()) return null;
    const composerOwner =
      localSendOwner(sendProjectId) === undefined
        ? undefined
        : await resolveSendIdentity(submittedAccountEpoch);
    if (!ownsSend()) return null;
    if (composerOwner === null) {
      fail(
        'Wait for your account to load before sending this scheduled message.',
      );
      return null;
    }
    const response = await useAutomationsStore
      .getState()
      .createActivity({ ...request, composerOwner });
    if (response.ok) press.inChat = true;
    return ownsSend() ? response : null;
  }

  function isAttemptCurrent(target: HomeSendChatTarget): boolean {
    if (!ownsSend()) return false;
    if (!firstSend) return true;
    const record = findChatTab(target)?.provisionalFirstSend;
    return (
      record?.userMessageId === firstSend.userMessageId &&
      record.phase === 'preparing' &&
      provisionalFirstSendAttemptId(record) === firstSendAttemptId
    );
  }

  async function applyFirstSendModel(
    target: HomeSendChatTarget,
    selection: FirstSendModelSelection,
  ): Promise<'accepted' | 'refused' | 'stale'> {
    if (!isAttemptCurrent(target)) return 'stale';
    const before = findChatTab(target);
    const application = useChatStore
      .getState()
      .setModelAndWait(
        selection.model,
        target,
        ...(selection.executionHarness ? [selection.executionHarness] : []),
      );
    const requestId =
      useChatStore.getState().pendingModelChanges[chatTargetKey(target)]
        ?.requestId;
    const accepted = await application.then(
      (result: boolean) => result,
      () => false,
    );
    if (!isAttemptCurrent(target)) return 'stale';
    const pending =
      useChatStore.getState().pendingModelChanges[chatTargetKey(target)];
    const after = findChatTab(target);
    if (
      (pending && pending.requestId !== requestId) ||
      (!accepted &&
        (before?.model !== after?.model ||
          before?.executionHarness !== after?.executionHarness))
    )
      return 'stale';
    return accepted ? 'accepted' : 'refused';
  }

  function failRefusedModel(
    target: HomeSendChatTarget,
    selection: FirstSendModelSelection,
    resume: FailedFirstSendRetry['resume'],
    refusal: HomeModelPreflightResult = cachedHomeModelRefusal(
      draft.workspaceId,
      selection,
    ),
  ): void {
    if (!isAttemptCurrent(target)) return;
    const message = refusal.ok
      ? homeModelFailureMessage(
          'model-rejected',
          homeModelDisplayLabel(selection.model),
        )
      : homeModelFailureMessage(refusal.reason, refusal.modelLabel);
    failInChat(target, selection, resume, message);
  }

  function failInChat(
    target: HomeSendChatTarget,
    selection: FirstSendModelSelection,
    resume: FailedFirstSendRetry['resume'],
    message: string,
    home?: { failure: string | InlineFailure; retryable: boolean },
  ): void {
    if (!ownsSend()) return;
    const failureId = crypto.randomUUID();
    const homeFailure = home?.failure ?? message;
    const retryable = home?.retryable ?? false;
    const chooseModel = home === undefined;
    const presented = firstSendPresentation.target;
    const tabModelAtFailure = findChatTab(target)?.model;
    if (
      firstSend &&
      presented &&
      chatTargetKey(presented) === chatTargetKey(target) &&
      useChatStore.getState().failProvisionalFirstSend(target, {
        userMessageId: firstSend.userMessageId,
        attemptId: firstSendAttemptId,
        failure: { failureId, model: selection.model, message },
        refusedBeforeDispatch: firstSendRejected,
      })
    ) {
      firstSendPresentation.target = null;
      heldByItsChat = true;
      holdSubmission(submissionIdentity.userMessageId);
      failedFirstSends.set(chatTargetKey(target), {
        userMessageId: firstSend.userMessageId,
        failureId,
        attempted: selection,
        tabModelAtFailure,
        tabHarnessAtFailure: findChatTab(target)?.executionHarness,
        resume,
      });
      fail(homeFailure, retryable, {
        failureId,
        inlineTarget: target,
        chooseModel,
      });
      return;
    }
    fail(homeFailure, retryable, {
      failureId,
      inlineTarget: null,
      chooseModel,
    });
  }

  function resumeFirstSend(
    target: HomeSendChatTarget,
    continueFromModel: (selection: FirstSendModelSelection) => Promise<boolean>,
  ): FailedFirstSendRetry['resume'] {
    return async (attemptId, selection): Promise<boolean> => {
      resumedByRetry = true;
      firstSendAttemptId = attemptId;
      firstSendRejected = false;
      heldByItsChat = false;
      backInNewTask = false;
      firstSendPresentation.target = target;
      try {
        if (!isAttemptCurrent(target)) return false;
        const eligibility = await preflightHomeModel(
          draft.workspaceId,
          selection,
        );
        if (!isAttemptCurrent(target)) return false;
        if (!eligibility.ok) {
          failRefusedModel(
            target,
            selection,
            resumeFirstSend(target, continueFromModel),
            eligibility,
          );
          return false;
        }
        return await continueFromModel(selection);
      } catch (err: unknown) {
        if (!isAttemptCurrent(target)) return false;
        const appError = toAppError(resolveClientAppError(err));
        const home: { failure: InlineFailure; retryable: boolean } | null =
          err instanceof OrgDefaultChatsUnavailableError
            ? { failure: { error: err.message }, retryable: true }
            : appError
              ? {
                  failure: inlineFailure(
                    appError,
                    "Couldn't send this message.",
                  ),
                  retryable: false,
                }
              : null;
        if (home !== null)
          failInChat(
            target,
            selection,
            resumeFirstSend(target, continueFromModel),
            inlineFailureText(home.failure) ?? "Couldn't send this message.",
            home,
          );
        return false;
      }
    };
  }

  const creationAborted = (): boolean =>
    !ownsSend() || (!resumedByRetry && destination?.signal?.aborted === true);

  destination?.signal?.addEventListener('abort', withdrawFirstSend, {
    once: true,
  });
  try {
    if (destination?.signal?.aborted) {
      withdrawFirstSend();
      if (ownsHomeSubmission())
        useHomeComposerStore.setState({ isSending: false });
      return false;
    }
    if (isCoworkChatTarget(workspaceId)) {
      if (!ownsHomeSubmission() || !isSubmittedHomeDraftCurrent(draft)) {
        if (ownsHomeSubmission())
          useHomeComposerStore.setState({ isSending: false });
        return false;
      }
      if (scheduledSendDraft && draft.attachments.length > 0) {
        fail(
          'Scheduled sends to this destination cannot include attachments. Remove the attachments or send now.',
        );
        return false;
      }
      if (scheduledSendDraft) {
        try {
          const organizationId =
            await requireOrgDefaultChatsEligibility(workspaceId);
          if (organizationId && !findWorkspace(workspaceId)) {
            if (
              typeof window.api.chatProject.ensureOrgDefaultCoworkWorkspace !==
              'function'
            ) {
              throw new OrgDefaultChatsUnavailableError(workspaceId);
            }
            await window.api.chatProject.ensureOrgDefaultCoworkWorkspace(
              organizationId,
            );
          }
        } catch (error) {
          const unavailable =
            error instanceof OrgDefaultChatsUnavailableError
              ? error
              : new OrgDefaultChatsUnavailableError(workspaceId, {
                  cause: error,
                });
          fail(unavailable.message, true);
          return false;
        }
        const workspace = findWorkspace(workspaceId);
        const workspaceName = workspace
          ? getWorkspaceDisplayName(workspace)
          : undefined;

        const response = await createHomeSchedule({
          name: 'Scheduled message',
          schedule: {
            kind: 'one_time',
            runAt: scheduledSendDraft.runAt,
            timezone: 'local',
          },
          action: {
            type: 'standalone_prompt',
            chatProjectId: workspaceId,
            prompt,
            ...scheduledModelSettings,
            ...(approvalMode ? { approvalMode } : {}),
          },
        });

        if (!response) return false;
        if (!response.ok || !response.activity) {
          const missingFolder = !response.ok
            ? readCoworkFolderMissing(response.coworkFolderMissing)
            : undefined;
          if (missingFolder) {
            fail(missingFolder.message, false, undefined, missingFolder);
            return false;
          }
          fail('Could not schedule message.');
          return false;
        }

        showAutomationCreatedToast(response.activity, workspaceName);
        completeSubmittedDraft();
        return true;
      }

      const coworkRewrite = await rewriteDraftPromptForCowork(
        prompt,
        fileReferences,
        workspaceId,
      );

      if (!ownsSend()) return false;
      await useStandaloneChatStore.getState().createStandaloneChatWithMessage({
        chatProjectId: workspaceId,
        message: coworkRewrite.prompt,
        localAccountEpoch: submittedAccountEpoch,
        ...(firstSend
          ? {
              onChatCreated: completeSubmittedDraft,
              homeSubmission: {
                onOwnerChanged,
                onSending: (): void => {
                  press.inChat = true;
                },
                userMessageId: firstSend.userMessageId,
                submittedAt: firstSend.submittedAt,
                onDispatchUncertain: (): void => {
                  if (ownsSend()) heldByItsChat = true;
                },
              },
            }
          : {}),
        config: {
          model,
          modelExplicitlyChosen,
          ...(draft.modelSelectionMode === 'auto'
            ? { modelSelectionMode: 'auto' as const }
            : {}),
          thinkingLevel,
          pluginSelections: chatPlugins?.pluginSelections,
          ...(chatPlugins?.disabledGlobalPluginSelections
            ? {
                disabledGlobalPluginSelections:
                  chatPlugins.disabledGlobalPluginSelections,
              }
            : {}),
          fileReferences: coworkRewrite.fileReferences,
          attachmentPaths,
          attachmentPromptContexts,
          ...(draft.attachments.length > 0
            ? { attachments: draft.attachments }
            : {}),
          ...(speed !== undefined ? { speed } : {}),
          ...(!hasInitialMessage && draft.scheduledSendDraft
            ? { scheduledSendDraft: draft.scheduledSendDraft }
            : {}),
          approvalMode,
        },
      });
      if (!ownsSend()) return false;
      if (!newerDraftStarted()) useNavigationStore.getState().navigate('chat');
      completeSubmittedDraft();
      return true;
    }

    if (branchTarget.kind === 'worktree') {
      const { worktreeId } = branchTarget;
      useChatStore.getState().createTab({
        projectId: workspaceId,
        worktreeId,
        model,
        modelExplicitlyChosen,
        thinkingLevel,
        pluginSelections: chatPlugins?.pluginSelections,
      });

      const key = `${workspaceId}/${worktreeId}`;
      const chatId = useChatStore.getState().worktreeChats[key]?.activeTabId;
      if (!chatId) {
        fail('Failed to create chat tab.');
        return false;
      }
      presentFirstSend({ projectId: workspaceId, worktreeId, chatId });
      if (transcriptChunkReady) {
        const chunk = await transcriptChunkReady;
        if (!chunk.ok) throw chunk.error;
      }
      if (creationAborted()) return false;
      if (
        firstSend &&
        !useChatStore
          .getState()
          .worktreeChats[key]?.tabs.some((tab) => tab.id === chatId)
      ) {
        fail('The destination chat is no longer available.', true);
        return false;
      }
      useChatStore.getState().selectWorktree(workspaceId, worktreeId);
      useNavigationStore.getState().navigate('main');

      await useChatStore.getState().ensureWorktreeHasChatTab({
        projectId: workspaceId,
        worktreeId,
      });

      if (!ownsSend()) return false;
      const target = { projectId: workspaceId, worktreeId, chatId };
      if (chatPlugins?.disabledGlobalPluginSelections) {
        await applyNewChatPluginSelections(
          useChatStore.getState,
          target,
          chatPlugins,
        );
      }
      const continueFromModel = async (
        selection: FirstSendModelSelection,
      ): Promise<boolean> => {
        if (!isAttemptCurrent(target)) return false;
        chatAttempt = { target, selection, continueFromModel };
        const submittedModel =
          selection.model === model &&
          selection.executionHarness === draft.executionHarness;
        if (selection.executionHarness) {
          const outcome = await applyFirstSendModel(target, selection);
          if (outcome === 'stale') return false;
          if (outcome === 'refused') {
            failRefusedModel(
              target,
              selection,
              resumeFirstSend(target, continueFromModel),
            );
            return false;
          }
          if (submittedModel) {
            await useChatStore
              .getState()
              .setThinkingLevel(thinkingLevel, target);
          }
        }
        if (!isAttemptCurrent(target)) return false;
        if (submittedModel && draft.modelSelectionMode === 'auto') {
          await useChatStore.getState().setModelSelectionMode('auto', target);
        }
        if (!isAttemptCurrent(target)) return false;
        if (submittedModel && speed !== undefined) {
          await useChatStore.getState().setSpeed(speed, target);
        }
        if (!isAttemptCurrent(target)) return false;
        if (planMode && findChatTab(target)?.planMode !== true) {
          useChatStore.getState().togglePlanMode(target);
        }
        if (approvalMode) {
          await useChatStore
            .getState()
            .setTabApprovalMode(target, approvalMode);
        }
        if (!isAttemptCurrent(target)) return false;
        if (selectedRepoId) {
          useChatStore.getState().setSelectedRepoId(selectedRepoId, target);
        }

        const existingWorktreeRewrite = fileReferences
          ? await rewriteDraftPromptForWorktree(
              prompt,
              fileReferences,
              workspaceId,
              worktreeId,
              selectedRepoId,
            )
          : { prompt, fileReferences: [] };
        const existingWorktreePrompt = existingWorktreeRewrite.prompt;
        const existingWorktreeFileReferences = outboundFileReferences(
          existingWorktreeRewrite.fileReferences,
        );

        let existingWorktreeAttachmentPaths = attachmentPaths;
        let existingWorktreeAttachmentPromptContexts = attachmentPromptContexts;
        let existingWorktreeAttachments = draft.attachments;
        if (!isAttemptCurrent(target)) return false;
        if (
          draft.attachments.some(
            (attachment) =>
              !isAttachmentStagedForWorktree(
                attachment.absolutePath,
                worktreeId,
              ),
          )
        ) {
          const restaged = await reimportDraftAttachmentsPreservingPromptKind(
            { projectId: workspaceId, worktreeId },
            draft.attachments,
          );
          existingWorktreeAttachments = restaged;
          existingWorktreeAttachmentPaths = attachmentPathsFromMeta(restaged);
          existingWorktreeAttachmentPromptContexts =
            attachmentPromptContextsFromMeta(restaged);
        }

        if (!isAttemptCurrent(target)) return false;
        if (!hasInitialMessage) {
          useChatStore
            .getState()
            .addPendingAttachments(existingWorktreeAttachments, target);
          if (draft.scheduledSendDraft) {
            await useChatStore
              .getState()
              .setScheduledSendDraft(draft.scheduledSendDraft, target);
          }
          await useChatStore
            .getState()
            .flushWorktreeTabs(workspaceId, worktreeId);
          completeSubmittedDraft();
          return true;
        }

        if (!isAttemptCurrent(target)) return false;
        if (scheduledSendDraft) {
          const workspace = findWorkspace(workspaceId);
          const worktreeName =
            workspace && workspace.type !== 'cowork'
              ? workspace.worktrees.find((wt) => wt.uuid === worktreeId)
                  ?.branchName
              : undefined;

          const response = await createHomeSchedule({
            name: 'Scheduled message',
            schedule: {
              kind: 'one_time',
              runAt: scheduledSendDraft.runAt,
              timezone: 'local',
            },
            action: {
              type: 'worktree_session_prompt',
              workspaceId,
              worktreeId,
              chatId,
              prompt: existingWorktreePrompt,
              ...(existingWorktreeFileReferences
                ? { fileReferences: existingWorktreeFileReferences }
                : {}),
              ...(existingWorktreeAttachmentPaths
                ? { attachmentPaths: existingWorktreeAttachmentPaths }
                : {}),
              ...(existingWorktreeAttachmentPromptContexts
                ? {
                    attachmentPromptContexts:
                      existingWorktreeAttachmentPromptContexts,
                  }
                : {}),
              purpose: 'scheduled_send',
              ...(workspace
                ? { workspaceName: getWorkspaceDisplayName(workspace) }
                : {}),
              ...(worktreeName ? { worktreeName } : {}),
            },
          });

          if (!response) return false;
          if (!response.ok) {
            fail('Could not schedule message.');
            return false;
          }

          await useChatStore
            .getState()
            .setScheduledSendDraft({ runAt: scheduledSendDraft.runAt }, target);
          await useChatStore
            .getState()
            .flushWorktreeTabs(workspaceId, worktreeId);

          completeSubmittedDraft();
          return true;
        }

        if (!isAttemptCurrent(target)) return false;
        await useChatStore
          .getState()
          .sendMessage(
            existingWorktreePrompt,
            existingWorktreeFileReferences,
            target,
            undefined,
            {
              attachmentPaths: existingWorktreeAttachmentPaths,
              attachmentPromptContexts:
                existingWorktreeAttachmentPromptContexts,
              ...firstSendDispatchOptions(),
            },
          );

        if (!ownsSend() || firstSendRejected) return false;
        completeSubmittedDraft();
        return true;
      };
      return await continueFromModel(submittedModelSelection);
    }

    const workspace = findWorkspace(workspaceId);
    const createOptions: CreateWorktreeOptions | undefined =
      destination &&
      !scheduledSendDraft &&
      branchTarget.kind === 'issue' &&
      workspace &&
      workspaceRepoPathForCreateFrom(workspace)
        ? { suggestedBranch: branchTarget.branchName }
        : workspace?.type === 'single-repo' &&
            branchTarget.kind === 'new-worktree'
          ? createOptionsForNewWorktreeBaseTarget(draftNewWorktreeBaseTarget)
          : createOptionsForBranchTarget(branchTarget, draftBranches);

    if (scheduledSendDraft) {
      if (createOptions?.branchName) {
        fail(
          `Scheduling is not available for ${branchTarget.kind === 'issue' ? `a ${issueTrackerLabel(branchTarget.providerId)} issue` : 'an issue'} whose branch does not exist yet. Send now, or pick its PR or an existing branch.`,
        );
        return false;
      }

      const workspaceName = workspace
        ? getWorkspaceDisplayName(workspace)
        : undefined;

      if (creationAborted()) return false;
      const linkTarget = useHomeComposerStore.getState().linkTarget;
      if (destination && linkTarget.status === 'submitting' && ownsSend())
        useHomeComposerStore.getState().setLinkTarget({
          ...linkTarget,
          canCancel: false,
          progress: 'Scheduling task…',
        });
      const response = await createHomeSchedule({
        name: 'Scheduled task',
        schedule: {
          kind: 'one_time',
          runAt: scheduledSendDraft.runAt,
          timezone: 'local',
        },
        action: {
          type: 'worktree_prompt',
          workspaceId,
          prompt,
          ...(createOptions?.existingBranch
            ? { existingBranch: createOptions.existingBranch }
            : {}),
          ...(createOptions?.baseWorktreeId
            ? { baseWorktreeId: createOptions.baseWorktreeId }
            : {}),
          ...(createOptions?.baseBranch
            ? { baseBranch: createOptions.baseBranch }
            : {}),
          ...scheduledModelSettings,
          ...(planMode ? { planMode: true } : {}),
          ...(approvalMode ? { approvalMode } : {}),
          purpose: 'scheduled_task',
          ...(workspaceName ? { workspaceName } : {}),
        },
      });

      if (!response) return false;
      if (!response.ok || !response.activity) {
        fail('Could not schedule task.');
        return false;
      }

      showAutomationCreatedToast(response.activity, workspaceName);
      if (firstSendRejected) return false;
      completeSubmittedDraft();
      return true;
    }

    useChatStore.getState().deselectWorktree();

    let activatedWorktreeId: string | null = null;
    let activationFailed = false;
    let registeredSetupPhase: WorktreeData['setupPhase'];
    let activationPromise: Promise<void> = Promise.resolve();
    const activateCreatedWorktree = async (
      worktreeId: string,
      setupPhase: WorktreeData['setupPhase'],
    ): Promise<void> => {
      if (creationAborted()) return;
      activatedWorktreeId = worktreeId;
      registeredSetupPhase = setupPhase;
      await useChatStore.getState().loadTabsForTarget(workspaceId, worktreeId, {
        model,
        thinkingLevel,
        pluginSelections: chatPlugins?.pluginSelections,
        skipActiveSessions: true,
      });
      if (creationAborted()) return;
      await useChatStore.getState().ensureWorktreeHasChatTab({
        projectId: workspaceId,
        worktreeId,
      });
      if (creationAborted()) return;
      if (firstSend) {
        const starterId =
          useChatStore.getState().worktreeChats[`${workspaceId}/${worktreeId}`]
            ?.activeTabId;
        if (!starterId) {
          activationFailed = true;
          return;
        }
        presentFirstSend({
          projectId: workspaceId,
          worktreeId,
          chatId: starterId,
        });
      }
      await ensureWorktreePanelLayout(`${workspaceId}/${worktreeId}`);
      if (transcriptChunkReady) {
        const chunk = await transcriptChunkReady;
        if (!chunk.ok) throw chunk.error;
      }
      if (creationAborted()) return;
      if (
        firstSend &&
        firstSendPresentation.target &&
        !useChatStore
          .getState()
          .worktreeChats[`${workspaceId}/${worktreeId}`]?.tabs.some(
            (tab) => tab.id === firstSendPresentation.target?.chatId,
          )
      ) {
        activationFailed = true;
        return;
      }
      if (setupPhase === 'git-pending') {
        useChatStore.getState().selectWorktree(workspaceId, worktreeId, {
          deferTabLoad: true,
        });
      } else {
        useChatStore.getState().selectWorktree(workspaceId, worktreeId);
      }
      useNavigationStore.getState().navigate('main');
    };

    const created = await useProjectsStore
      .getState()
      .createWorktree(workspaceId, {
        ...createOptions,
        suppressStartPage: hasInitialMessage,
        select: false,
        onRegistered: (worktree) => {
          activationPromise = activateCreatedWorktree(
            worktree.uuid,
            worktree.setupPhase,
          );
        },
      });
    if (!ownsSend()) {
      await activationPromise;
      return false;
    }
    if (!created) {
      if (useProjectsStore.getState().pendingWorkspaceRepair !== null) {
        useNavigationStore.getState().navigate('main');
        useHomeComposerStore.setState({ isSending: false });
        return false;
      }
      const projects = useProjectsStore.getState();
      if (fail(projects.worktreeError ?? 'Failed to create worktree.'))
        projects.clearWorktreeError();
      return false;
    }

    const reservedWorkspace = useProjectsStore
      .getState()
      .projects.find((project) => project.id === workspaceId);
    const reservedWorktree =
      reservedWorkspace && reservedWorkspace.type !== 'cowork'
        ? reservedWorkspace.worktrees.find(
            (worktree) => worktree.uuid === created.id,
          )
        : undefined;
    const createdSetupPhase =
      registeredSetupPhase ??
      created.setupPhase ??
      reservedWorktree?.setupPhase;
    const createdIsGitPending = createdSetupPhase === 'git-pending';
    if (activatedWorktreeId !== created.id) {
      activationPromise = activateCreatedWorktree(
        created.id,
        createdSetupPhase,
      );
    }
    await activationPromise;
    if (!ownsSend()) return false;
    if (activationFailed) {
      fail('Failed to create chat tab.');
      return false;
    }
    if (destination?.signal?.aborted) {
      fail(
        'Creation stopped after the worktree was registered. The worktree remains available.',
        false,
      );
      return false;
    }

    await useChatStore
      .getState()
      .loadAllWorktreeTabs([
        { projectId: workspaceId, worktreeId: created.id },
      ]);
    if (!ownsSend()) return false;
    if (
      firstSend &&
      !useChatStore.getState().worktreeChats[`${workspaceId}/${created.id}`]
        ?.tabs.length
    ) {
      fail('The destination chat is no longer available.', true);
      return false;
    }
    const refreshedTabs =
      useChatStore.getState().worktreeChats[`${workspaceId}/${created.id}`]
        ?.tabs;
    if (
      firstSend &&
      firstSendPresentation.target &&
      !refreshedTabs?.some(
        (tab) => tab.id === firstSendPresentation.target?.chatId,
      ) &&
      (!starterWasProvisional ||
        refreshedTabs.filter((tab) => tab.kind !== 'file').length !== 1)
    ) {
      fail('The destination chat is no longer available.', true);
      return false;
    }
    await useChatStore
      .getState()
      .ensureWorktreeHasChatTab(
        { projectId: workspaceId, worktreeId: created.id },
        firstSend ? { preserveActiveTab: true } : undefined,
      );

    if (!ownsSend()) return false;
    if (!createdIsGitPending) {
      const tabsLoaded = await useChatStore
        .getState()
        .ensureSelectedWorktreeTabsLoaded(10_000);
      if (!tabsLoaded) {
        fail('Failed to load chat tabs.');
        return false;
      }
    }

    if (!ownsSend()) return false;
    const key = `${workspaceId}/${created.id}`;
    const scopeTabs = useChatStore.getState().worktreeChats[key];
    const presentedChatId = firstSendPresentation.target?.chatId ?? null;
    const replacementChatTabs =
      scopeTabs?.tabs.filter((tab) => tab.kind !== 'file') ?? [];
    const chatId =
      presentedChatId &&
      scopeTabs?.tabs.some((tab) => tab.id === presentedChatId)
        ? presentedChatId
        : firstSend
          ? replacementChatTabs.length === 1
            ? replacementChatTabs[0]?.id
            : undefined
          : scopeTabs?.activeTabId;
    if (!chatId) {
      fail('Failed to create chat tab.');
      return false;
    }
    if (firstSend && chatId !== presentedChatId) {
      firstSendPresentation.target = null;
      presentFirstSend({
        projectId: workspaceId,
        worktreeId: created.id,
        chatId,
      });
    }

    let newWorktreeAttachmentPaths = attachmentPaths;
    let newWorktreeAttachmentPromptContexts = attachmentPromptContexts;
    let newWorktreeAttachments = draft.attachments;
    let newWorktreeAttachmentsRestaged = draft.attachments.length === 0;
    const restageNewWorktreeAttachments = async (): Promise<void> => {
      if (newWorktreeAttachmentsRestaged) return;
      const restaged = await reimportDraftAttachmentsPreservingPromptKind(
        { projectId: workspaceId, worktreeId: created.id },
        draft.attachments,
      );
      newWorktreeAttachments = restaged;
      newWorktreeAttachmentPaths = attachmentPathsFromMeta(restaged);
      newWorktreeAttachmentPromptContexts =
        attachmentPromptContextsFromMeta(restaged);
      newWorktreeAttachmentsRestaged = true;
    };

    const target = { projectId: workspaceId, worktreeId: created.id, chatId };
    const continueFromModel = async (
      selection: FirstSendModelSelection,
    ): Promise<boolean> => {
      if (!isAttemptCurrent(target)) return false;
      chatAttempt = { target, selection, continueFromModel };
      await restageNewWorktreeAttachments();
      if (!isAttemptCurrent(target)) return false;
      const outcome = await applyFirstSendModel(target, selection);
      if (outcome === 'stale') return false;
      if (outcome === 'refused') {
        failRefusedModel(
          target,
          selection,
          resumeFirstSend(target, continueFromModel),
        );
        return false;
      }
      const submittedModel =
        selection.model === model &&
        selection.executionHarness === draft.executionHarness;
      if (submittedModel && draft.modelSelectionMode === 'auto') {
        await useChatStore.getState().setModelSelectionMode('auto', target);
      }
      if (!isAttemptCurrent(target)) return false;
      if (submittedModel) {
        await useChatStore.getState().setThinkingLevel(thinkingLevel, target);
      }
      if (!isAttemptCurrent(target)) return false;
      if (chatPlugins !== null) {
        await applyNewChatPluginSelections(
          useChatStore.getState,
          target,
          chatPlugins,
        );
      }
      if (!isAttemptCurrent(target)) return false;
      if (planMode && findChatTab(target)?.planMode !== true) {
        useChatStore.getState().togglePlanMode(target);
      }
      if (approvalMode) {
        await useChatStore.getState().setTabApprovalMode(target, approvalMode);
      }
      if (!isAttemptCurrent(target)) return false;
      if (selectedRepoId) {
        useChatStore.getState().setSelectedRepoId(selectedRepoId, target);
      }

      if (!isAttemptCurrent(target)) return false;
      if (!hasInitialMessage) {
        if (!isAttemptCurrent(target)) return false;
        if (submittedModel && speed !== undefined) {
          await useChatStore.getState().setSpeed(speed, target);
        }
        if (!ownsSend()) return false;
        useChatStore
          .getState()
          .addPendingAttachments(newWorktreeAttachments, target);
        if (draft.scheduledSendDraft) {
          await useChatStore
            .getState()
            .setScheduledSendDraft(draft.scheduledSendDraft, target);
        }
        await useChatStore
          .getState()
          .flushWorktreeTabs(workspaceId, created.id);
        completeSubmittedDraft();
        return true;
      }

      const newWorktreeRewrite = await rewriteDraftPromptForWorktree(
        prompt,
        expandedDraft.fileReferences,
        workspaceId,
        created.id,
        selectedRepoId,
      );

      if (!ownsSend()) return false;
      if (submittedModel && speed !== undefined) {
        await useChatStore.getState().setSpeed(speed, target);
      }
      if (!isAttemptCurrent(target)) return false;
      if (creationAborted()) {
        fail(
          'Creation stopped after the worktree was registered. The worktree remains available.',
          false,
        );
        return false;
      }
      if (
        firstSend &&
        !useChatStore
          .getState()
          .worktreeChats[key]?.tabs.some((tab) => tab.id === chatId)
      ) {
        fail('The destination chat is no longer available.', true);
        return false;
      }
      if (!isAttemptCurrent(target)) return false;
      await useChatStore
        .getState()
        .sendMessage(
          newWorktreeRewrite.prompt,
          outboundFileReferences(newWorktreeRewrite.fileReferences),
          target,
          undefined,
          {
            attachmentPaths: newWorktreeAttachmentPaths,
            attachmentPromptContexts: newWorktreeAttachmentPromptContexts,
            ...firstSendDispatchOptions(),
          },
        );

      if (!ownsSend() || firstSendRejected) return false;
      completeSubmittedDraft();
      return true;
    };
    return await continueFromModel(submittedModelSelection);
  } catch (err: unknown) {
    if (!ownsSend()) return false;
    const missingFolder = resolveCoworkFolderMissing(err, workspaceId);
    if (missingFolder) {
      fail(missingFolder.message, false, undefined, missingFolder);
      return false;
    }
    const appError = toAppError(resolveClientAppError(err));
    if (err instanceof OrgDefaultChatsUnavailableError) {
      fail(err.message, true);
    } else if (appError) {
      fail(inlineFailure(appError, "Couldn't send this message."));
    } else if (ownsHomeSubmission()) {
      withdrawFirstSend();
      useHomeComposerStore.setState({ isSending: false });
    }
    returnUndeliveredFirstMessage();
    return false;
  } finally {
    destination?.signal?.removeEventListener('abort', withdrawFirstSend);
  }
}
