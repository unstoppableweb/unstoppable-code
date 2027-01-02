import {
  CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION,
  CoreChatCommandReceiptSchema,
  CoreChatSnapshotGetResultSchema,
  CoreChatSendReceiptResultSchema,
  CoreChatSendSupersedeResultSchema,
  CoreChatTranscriptSearchResultSchema,
  type CanopyErrorPayload,
  type CoreChatSandbox,
} from '@canopy/protocol/canopy-core';
import {
  CoreCoworkRequestError,
  createKeyedWriteHistory,
  type CanopyCoreRelayLikeReply,
  type CoreCoworkInvoker,
  type CoreCoworkStream,
} from '@canopy/app-state/core-cowork';
import { formatAskUserAnswers } from '@canopy/desktop-shared/lib/ask-user-answers';
import { createPersistedFileTab } from '@canopy/desktop-shared/persisted-chat-state';
import {
  sendFailure,
  WebCoreSendRefusedError,
  WebCoreSendUnknownError,
} from './send-refusal';
import {
  isQueueCommandUnsettled,
  QUEUE_REREAD_MS,
  queueRereadDelayMs,
  WebCoreQueueCommandUnsettledError,
} from './queue-unconfirmed';
import type {
  AgentProviderType,
  ArchivedChatSummary,
  AttachmentMeta,
  ChatArchiveTabRequest,
  ChatCancelRequest,
  ChatCommandRequest,
  ChatCommandResult,
  ChatGetStateRequest,
  ChatQueueEditRequest,
  ChatQueueEntryRequest,
  ChatQueueSetEditLockRequest,
  ChatQueueSnapshotRequest,
  ChatQueueUpdatedEvent,
  ChatSendMessageRequest,
  ChatSendMessageResult,
  ChatStateChange,
  ChatStateChangedEvent,
  ChatStateScopesDeclaration,
  ChatStateSnapshot,
  ChatRestoreArchiveRequest,
  ChatRestoreArchiveResponse,
  ChatModel,
  ChatTranscriptPageRequest,
  ChatTranscriptSearchRequest,
  ChatTranscriptSearchResult,
  CloudChatAttachmentUploadFile,
  CloudChatAttachmentUploadResult,
  CloudChatUploadTarget,
  CodexFastModeToggleRequest,
  PersistedChatMessage,
  ChatTabSettingsPatch,
  PersistedChatTab,
  SecretRequestSettleResponse,
  ThinkingLevelToggleRequest,
} from '@canopy/desktop-shared/types';
import type {
  ChatBackendCancelRequest,
  ChatBackendCancelResult,
} from '../backend';
import type {
  AgentExecutionHarness,
  ModelCatalogOption,
} from '@canopy/protocol/models';
import {
  CLOUD_ATTACHMENTS_MAX_PER_MESSAGE,
  type CloudAttachmentMediaType,
} from '@canopy/protocol/cloud-attachments';
import {
  CLOUD_ATTACHMENT_LIMIT_MESSAGE,
  cloudAttachmentIdOfPath,
  cloudAttachmentPath,
  rememberCloudAttachmentPreview,
} from '@/cloud-chats/cloud-chat-attachments';
import type {
  TranscriptDescriptor,
  TranscriptPage,
} from '@canopy/agent-transcript/transcript-storage';
import { isWebCoreScope, webCoreLocalId } from '@/lib/chat-authority';
import {
  foldChatUsage,
  parseAgentTaskRows,
  type AgentTaskRow,
} from '@canopy/protocol/cloud-session';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  createLiveFollower,
  isTerminalEnd,
  type LiveChat,
} from './live-follower';
import {
  createApprovalFollower,
  type ApprovalFollower,
} from './approval-follower';
import { liveReplyKey, type LiveChatState } from './live-replies';
import { selectionSaveSettled, trackSelectionSave } from './selection-saves';
import { redactMcpAnswersForDisplay } from '../messages';
import {
  isTaskBeingCreated,
  taskCreated,
  taskCreationSettled,
} from './task-creations';
import {
  isCloudChatDeleted,
  isCloudTaskDeleted,
  markCloudChatDeleted,
  markCloudTaskDeleted,
} from './task-deletions';
import { setWebCoreFastMode, useWebCoreFastModeStore } from './fast-mode';
import {
  activeTurnChanges,
  bareId,
  bareScope,
  qualifiedId,
  WebCoreTranslationError,
  translateQueue,
  parseEventItem,
  rereadChatIds,
  transcriptDescriptor,
  parseChatList,
  planCommand,
  translateCommandResult,
  translateEvent,
  translateSnapshot,
  translateTranscriptPage,
  chatTabUsage,
  meteredAnswer,
  isTurnRunningStatus,
  isServedThinkingLevel,
  turnRuntimeStatus,
  sendModelConfig,
  snapshotChatHarness,
  withTabChoices,
  withTabSettings,
  withTranscriptPages,
  timerTurnEnds,
  type CommandRequest,
  type TabChoices,
  type TabReadChoice,
  type TabSettingsChoice,
  type MeteredAnswer,
  type WebCoreIds,
} from './translate';
import { useWebCoreModelCatalogStore } from './model-catalog';
import {
  releaseWebCoreSend,
  releaseWebCoreSendAccount,
  webCoreSendAccountLeft,
  webCoreSendBinding,
} from './send-binding';
import {
  claimCloudSend,
  claimCloudSendCommand,
  nextCloudSendSequence,
  settleCloudSend,
  whenCloudSendMayPost,
  type CloudSendPress,
} from './send-order';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function webCoreUnavailable(member: string): Error {
  return Object.assign(
    new Error(`${member} is not available in cloud chats yet.`),
    { code: 'capability_unavailable' },
  );
}

const TERMINAL_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'unauthenticated',
  'permission_denied',
  'capability_unavailable',
  'not_found',
]);

const isNotFound = (error: unknown): boolean =>
  error instanceof CoreCoworkRequestError && error.payload.kind === 'not_found';

const taskGone = (): CoreCoworkRequestError =>
  new CoreCoworkRequestError({
    kind: 'not_found',
    message: 'The task was not found.',
    retry: { kind: 'never' },
  });

const endedNotFound = (frame: unknown): boolean =>
  isRecord(frame) && isRecord(frame.error) && frame.error.kind === 'not_found';

const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function unwrap(reply: CanopyCoreRelayLikeReply): unknown {
  if (!reply.ok) throw new CoreCoworkRequestError(reply.error);
  return reply.value;
}

function defaultId(): string {
  return crypto.randomUUID();
}

type Scope = { readonly projectId: string; readonly worktreeId: string };

type ClaimedTurn =
  | { readonly kind: 'named'; readonly turnId: string }
  | { readonly kind: 'unnamed' }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' };

interface StopInFlight {
  turnId: string | undefined;
  readonly claim: SendClaim | undefined;
  readonly attempt: number;
  sent: boolean;
  promise: Promise<ChatBackendCancelResult>;
}

interface SendClaim {
  readonly order: number;
  readonly reported: Set<string>;
  onTurn: ((turn: ClaimedTurn) => void) | null;
  wake: (() => void) | null;
  closed: boolean;
}

interface QueueVersion {
  readonly sessionId: string | undefined;
  readonly stateVersion: string | undefined;
}

type PendingQuestion = NonNullable<
  ChatStateSnapshot['tabsFile']['pendingQuestions']
>[number];

type QuestionChange = Extract<
  ChatStateChangedEvent['changes'][number],
  { type: 'pending_question.upserted' | 'pending_question.removed' }
>;

interface AppliedQuestionChange {
  readonly revision: number;
  readonly change: QuestionChange;
}

function applyQuestionChange(
  shown: Map<string, PendingQuestion>,
  change: QuestionChange,
): void {
  if (change.type === 'pending_question.upserted')
    shown.set(change.question.requestId, change.question);
  else shown.delete(change.requestId);
}

interface HeldAnswer {
  readonly answer: MeteredAnswer;
  readonly version: number;
}

interface EventAnswerWrites {
  cleared?: number;
  readonly writes: Map<
    string,
    { readonly version: number; readonly answer: MeteredAnswer | null }
  >;
}

const NO_USAGE_SHOWN: ReadonlySet<string> = new Set(['null']);

const scopeKey = (scope: Scope): string =>
  `${scope.projectId}/${scope.worktreeId}`;

type ListedChats = ReturnType<typeof parseChatList>['items'];

interface PageAhead {
  readonly chatId: string;
  readonly changesAt: number;
  readonly read: Promise<unknown>;
}

const FAILED_READ: unique symbol = Symbol('failed early read');

interface KeptPage extends PageAhead {
  readonly timer: ReturnType<typeof setTimeout>;
}

interface StateRead {
  readonly reportsAtRead: ReadonlyMap<string, number>;
  readonly sendsAtRead: number;
  readonly taskEventsAtRead: ReadonlyMap<string, number>;
  readonly harnessEventsAtRead: number;
  readonly opened: Promise<unknown>;
  readonly listed: Promise<ListedChats | null>;
  readonly page: Promise<PageAhead | null>;
}

interface QuestionWatch {
  readonly during: AppliedQuestionChange[];
  readonly stop: () => void;
}

interface ReadAhead {
  readonly read: StateRead;
  readonly questions: QuestionWatch;
  readonly settled: Promise<void>;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface WebCoreReadAhead {
  readonly settled: Promise<void>;
  readonly discard: () => void;
}

const NO_READ_AHEAD: WebCoreReadAhead = {
  settled: Promise.resolve(),
  discard: () => undefined,
};

export interface CloudTabModel {
  readonly model: ChatModel | undefined;
  readonly providerType: AgentProviderType | undefined;
}

interface TabModelState {
  reported?: { readonly choice: CloudTabModel; readonly revision: number };
  pending?: CloudTabModel;
  picked?: CloudTabModel;
}

function withTabModel(
  tab: PersistedChatTab,
  shown: CloudTabModel,
): PersistedChatTab {
  if (tab.model === shown.model && tab.providerType === shown.providerType)
    return tab;
  const next = { ...tab };
  if (shown.model === undefined) delete next.model;
  else next.model = shown.model;
  if (shown.providerType === undefined) delete next.providerType;
  else next.providerType = shown.providerType;
  return next;
}

interface ChatTurns {
  readonly active: Map<string, string>;
  readonly pending: Map<string, string>;
  readonly pendingAt: Map<string, number>;
  readonly ended: Map<string, Set<string>>;
  readonly refused: Map<string, string>;
  readonly live: Map<string, { readonly turnId: string; readonly at: number }>;
  readonly status: Map<string, string>;
  readonly reports: Map<string, number>;
  readonly uncertain: Map<string, number>;
}

function dropPending(turns: ChatTurns, chatId: string): void {
  turns.pending.delete(chatId);
  turns.pendingAt.delete(chatId);
}

function reportedEnded(
  turns: ChatTurns,
  chatId: string,
  turnId: string,
): boolean {
  return turns.ended.get(chatId)?.has(turnId) === true;
}

function markTurnEnded(
  turns: ChatTurns,
  chatId: string,
  turnId: string | undefined,
): void {
  if (turnId === undefined) return;
  const ended = turns.ended.get(chatId) ?? new Set<string>();
  turns.ended.set(chatId, ended.add(turnId));
}

export interface StopTargetInput<Claim> {
  readonly live?: {
    readonly turnId: string;
    readonly current: boolean;
    readonly runs: boolean;
    readonly ended: boolean;
  };
  readonly pending?: {
    readonly turnId: string;
    readonly ended: boolean;
    readonly replaced: boolean;
  };
  readonly claim?: Claim;
  readonly snapshotOnly?: {
    readonly turnId: string;
    readonly runs: boolean;
    readonly ended: boolean;
  };
}

export type StopTargetChoice<Claim> =
  | { readonly kind: 'live' | 'pending' | 'fallback'; readonly turnId: string }
  | { readonly kind: 'claim'; readonly claim: Claim }
  | { readonly kind: 'none' };

export function chooseStopTarget<Claim>(
  input: StopTargetInput<Claim>,
): StopTargetChoice<Claim> {
  const { live, pending, claim, snapshotOnly } = input;
  if (live !== undefined && live.current && live.runs && !live.ended)
    return { kind: 'live', turnId: live.turnId };
  if (pending !== undefined && !pending.ended && !pending.replaced)
    return { kind: 'pending', turnId: pending.turnId };
  if (claim !== undefined) return { kind: 'claim', claim };
  if (snapshotOnly !== undefined && snapshotOnly.runs && !snapshotOnly.ended)
    return { kind: 'fallback', turnId: snapshotOnly.turnId };
  return { kind: 'none' };
}

const MESSAGE_ID_LIMIT = 500;

const ECHO_WAIT_MS = 10_000;

const CHAT_LIST_PAGE_LIMIT = 10;
const READ_AHEAD_TTL_MS = 20_000;

const isSnapshotRequired = (error: unknown): boolean =>
  isRecord(error) && error.code === 'core.chat.snapshotRequired';

const EDIT_HOLD_RENEW_MS = 20_000;

const SUPERSEDE_ATTEMPTS = 3;
interface QueueRereadFence {
  readonly generation: number;
  readonly followed: boolean;
}

const SUPERSEDE_BACKOFF_MS = 250;
const SUPERSEDE_MAX_DELAY_MS = 2_000;

const REBUILD_SEND_WAIT_MS = 10 * 60_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface QueuedEditHold {
  readonly entry: ChatQueueEntryRequest;
  readonly acquisitionId: string;
  renewTimer: ReturnType<typeof setTimeout> | undefined;
}

interface ScopeStream {
  readonly scope: Scope;
  epoch: number;
  stream: CoreCoworkStream | null;
  cursor: unknown;
  reopenTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  opening: boolean;
}

export interface WebCoreChatBackendOptions {
  readonly invoker: () => CoreCoworkInvoker | null;
  readonly newId?: () => string;
  readonly reopenDelayMs?: number;
  readonly queueRereadMs?: { readonly base: number; readonly max: number };
  readonly publishLive?: (key: string, chat: LiveChatState) => void;
  readonly publishTurnStarting?: (key: string, starting: boolean) => void;
  readonly publishSandbox?: (
    key: string,
    sandbox: CoreChatSandbox,
    revision: number,
  ) => void;
  readonly sandboxStatesServed?: () => boolean;
  readonly storeRunsTurn?: (
    target: Scope & { readonly chatId: string },
  ) => boolean;
  readonly liveReopenDelayMs?: number;
  readonly liveHoldMs?: number;
  readonly echoWaitMs?: number;
  readonly modelOption?: (
    projectId: string,
    model: string | undefined,
  ) => ModelCatalogOption | undefined;
  readonly uploadAttachment?: (
    target: CloudChatUploadTarget,
    file: CloudChatAttachmentUploadFile,
  ) => Promise<CloudChatAttachmentUploadResult>;
  readonly publishAgentTasks?: (
    scope: Scope,
    chatId: string,
    tasks: readonly AgentTaskRow[],
  ) => void;
  readonly onTaskDeleted?: (scope: Scope) => void;
  readonly holdsUnsentWork?: (scope: Scope, chatId: string) => boolean;
  readonly onWorkspaceFilesChanged?: (scope: Scope) => void;
}

export interface WebCoreAttachmentFile {
  readonly name: string;
  readonly mediaType: CloudAttachmentMediaType;
  readonly bytes: Uint8Array;
}

export interface CloudSecretRequestAnswer {
  readonly chatId: string;
  readonly requestId: string;
  readonly action: 'provide' | 'decline';
  readonly values?: Readonly<Record<string, string>>;
}

export interface CloudChatSecret {
  readonly name: string;
  readonly lastUsedAt: string | null;
}

export interface WebCoreChatBackendCore {
  readonly getState: (req: ChatGetStateRequest) => Promise<ChatStateSnapshot>;
  readonly answerSecretRequest: (
    answer: CloudSecretRequestAnswer,
  ) => Promise<SecretRequestSettleResponse>;
  readonly listChatSecrets: (chatId: string) => Promise<CloudChatSecret[]>;
  readonly revokeChatSecret: (chatId: string, name: string) => Promise<boolean>;
  readonly readAhead: (scope: Scope) => WebCoreReadAhead;
  readonly setStateScopes: (
    declaration: ChatStateScopesDeclaration,
  ) => Promise<void>;
  readonly onStateChanged: (
    cb: (event: ChatStateChangedEvent) => void,
  ) => () => void;
  readonly getTranscriptPage: (
    req: ChatTranscriptPageRequest,
  ) => Promise<TranscriptPage>;
  readonly searchTranscript: (
    req: ChatTranscriptSearchRequest,
  ) => Promise<ChatTranscriptSearchResult>;
  readonly command: (req: ChatCommandRequest) => Promise<ChatCommandResult>;
  readonly getQueue: (
    req: ChatQueueSnapshotRequest,
  ) => Promise<ChatQueueUpdatedEvent[]>;
  readonly onQueueUpdated: (
    cb: (event: ChatQueueUpdatedEvent) => void,
  ) => () => void;
  readonly cancelQueued: (req: ChatQueueEntryRequest) => Promise<void>;
  readonly editQueued: (req: ChatQueueEditRequest) => Promise<void>;
  readonly forceQueued: (req: ChatQueueEntryRequest) => Promise<void>;
  readonly setQueuedEditLock: (
    req: ChatQueueSetEditLockRequest,
  ) => Promise<void>;
  readonly archiveTab: (
    req: ChatArchiveTabRequest,
  ) => Promise<ArchivedChatSummary[]>;
  readonly restoreArchive: (
    req: ChatRestoreArchiveRequest,
  ) => Promise<ChatRestoreArchiveResponse>;
  readonly loadArchives: (
    req: ChatGetStateRequest,
  ) => Promise<ArchivedChatSummary[]>;
  readonly sendMessage: (
    req: ChatSendMessageRequest,
  ) => Promise<ChatSendMessageResult>;
  readonly cancel: (
    req: ChatBackendCancelRequest,
  ) => Promise<ChatBackendCancelResult>;
  readonly toggleCodexFastMode: (
    req: CodexFastModeToggleRequest,
  ) => Promise<void>;
  readonly toggleThinkingLevel: (
    req: ThinkingLevelToggleRequest,
  ) => Promise<void>;
  readonly webCoreChatId: (chatId: string) => string | null;
  readonly webCoreTabModel: (
    req: Scope & { readonly chatId: string },
  ) => CloudTabModel | undefined;
  readonly pickWebCoreTabModel: (
    req: Scope & { readonly chatId: string },
    choice: CloudTabModel | null,
  ) => void;
  readonly setLiveChats: (chats: readonly LiveChat[]) => void;
  readonly approvals: ApprovalFollower;
  readonly closeAll: () => void;
  readonly taskRestored: (scope: Scope) => void;
  readonly storeRuntimesChanged: () => void;
  readonly releaseSandboxStates: () => void;
  readonly uploadAttachment: (
    target: ChatTarget,
    file: WebCoreAttachmentFile,
  ) => Promise<
    | { readonly ok: true; readonly attachment: AttachmentMeta }
    | {
        readonly ok: false;
        readonly reason: Extract<
          CloudChatAttachmentUploadResult,
          { ok: false }
        >['reason'];
        readonly message?: string;
      }
  >;
  readonly readSendReceipt: (
    target: ChatTarget,
    commandId: string,
  ) => Promise<CloudSendReceiptOutcome>;
  readonly supersedeSend: (
    target: ChatTarget,
    commandId: string,
  ) => Promise<CloudSendSupersedeOutcome>;
  readonly forkChat: (
    target: ChatTarget,
    claimId: string,
  ) => Promise<CloudForkOutcome>;
}

export type CloudSendReceiptOutcome =
  | 'taken'
  | 'refused'
  | 'not_taken'
  | 'unknown';

export type CloudSendSupersedeOutcome =
  | 'superseded'
  | 'applied'
  | 'gone'
  | 'unfenced'
  | 'chatUnfenced'
  | 'unknown';

export type CloudForkOutcome =
  | { readonly kind: 'forked'; readonly taskId: string }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'unknown' };

const UNSETTLED_ERROR_KINDS: ReadonlySet<CanopyErrorPayload['kind']> = new Set([
  'cancelled',
  'deadline_exceeded',
  'unavailable',
  'internal',
]);

type ChatTarget = {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
};

function patchFileTab(
  tab: PersistedChatTab,
  patch: ChatTabSettingsPatch,
): PersistedChatTab {
  const next: PersistedChatTab = { ...tab };
  if (patch.filePath !== undefined) next.filePath = patch.filePath;
  if (patch.title !== undefined) next.title = patch.title;
  if (patch.fileViewMode === null) delete next.fileViewMode;
  else if (patch.fileViewMode !== undefined)
    next.fileViewMode = patch.fileViewMode;
  if (patch.fileDiffContext !== undefined)
    next.fileDiffContext = patch.fileDiffContext;
  if (patch.pinned === true) next.pinned = true;
  else if (patch.pinned === false) delete next.pinned;
  return next;
}

export function createWebCoreChatBackendCore(
  options: WebCoreChatBackendOptions,
): WebCoreChatBackendCore {
  const newId = options.newId ?? defaultId;
  const reopenDelayMs = options.reopenDelayMs ?? 1_000;
  const queueRereadMs = options.queueRereadMs ?? QUEUE_REREAD_MS;
  const echoWaitMs = options.echoWaitMs ?? ECHO_WAIT_MS;
  const listeners = new Set<(event: ChatStateChangedEvent) => void>();
  const queueListeners = new Set<(event: ChatQueueUpdatedEvent) => void>();
  const queuedEntries = new Map<
    string,
    ReadonlyMap<string, number | undefined>
  >();
  const queuedIds = new Map<string, string>();
  const queueReads = new Map<
    string,
    { again: boolean; report: boolean; readonly done: Promise<boolean> }
  >();
  let queueRereadGeneration = 0;
  let snapshotReadsStarted = 0;
  const snapshotReadStarts = new WeakMap<object, number>();
  const queueRereadWaits = new Map<
    string,
    Set<{
      readonly since: number;
      readonly land: () => void;
      readonly close: () => void;
    }>
  >();
  const queueRows = new Map<string, ChatQueueUpdatedEvent>();
  const queueVersions = new Map<string, QueueVersion>();
  const editHoldChats = new Set<string>();
  const editHolds = new Map<string, QueuedEditHold>();
  const editRevisions = new Map<string, number>();
  const editSaves = new Map<string, Promise<void>>();
  let editHoldGeneration = 0;
  const streams = new Map<string, ScopeStream>();
  const cursors = new Map<string, unknown>();
  const revisions = new Map<string, number>();
  const offsets = new Map<string, number>();
  const toStoreRevision = (scope: Scope, revision: number): number =>
    revision + (offsets.get(scopeKey(scope)) ?? 0);
  const turnsByScope = new Map<string, ChatTurns>();
  const tabChoices = new Map<string, TabChoices>();
  const tabModels = new Map<string, Map<string, TabModelState>>();
  const answers = new Map<string, Map<string, HeldAnswer>>();
  let answerVersion = 0;
  const pageReads = new Map<string, number[]>();
  const eventWrites = new Map<string, EventAnswerWrites>();
  const usageShown = new Map<string, ReadonlySet<string>>();
  const meteredScopes = new Map<string, Scope>();
  let unfollowCatalog: (() => void) | null = null;
  const coreHeads = new Map<string, number>();
  const coreRevisionOf = new WeakMap<ChatStateSnapshot, number>();

  function sawCoreRevision(scope: Scope, revision: number): void {
    const key = scopeKey(scope);
    coreHeads.set(key, Math.max(coreHeads.get(key) ?? 0, revision));
  }

  function tabModelState(scope: Scope, tabId: string): TabModelState {
    const key = scopeKey(scope);
    const byTab = tabModels.get(key) ?? new Map<string, TabModelState>();
    tabModels.set(key, byTab);
    const state = byTab.get(tabId) ?? {};
    byTab.set(tabId, state);
    return state;
  }

  function shownTabModel(
    scope: Scope,
    tabId: string,
    revision: number,
    reported: CloudTabModel,
    record: boolean,
  ): CloudTabModel {
    const state = tabModelState(scope, tabId);
    if (
      record &&
      (state.reported === undefined || revision >= state.reported.revision)
    )
      state.reported = { choice: reported, revision };
    const pick = state.picked ?? state.pending;
    if (pick !== undefined) return pick;
    const newest = state.reported;
    const newer =
      newest !== undefined &&
      (record ? newest.revision > revision : newest.revision >= revision);
    return newer ? newest.choice : reported;
  }

  function withTabModels(
    scope: Scope,
    snapshot: ChatStateSnapshot,
    coreRevision: number,
    record: boolean,
  ): ChatStateSnapshot {
    return {
      ...snapshot,
      tabsFile: {
        ...snapshot.tabsFile,
        tabs: snapshot.tabsFile.tabs.map((tab) =>
          tab.kind === 'file'
            ? tab
            : withTabModel(
                tab,
                shownTabModel(
                  scope,
                  tab.id,
                  coreRevision,
                  { model: tab.model, providerType: tab.providerType },
                  record,
                ),
              ),
        ),
      },
    };
  }
  const questions = new Map<string, Map<string, PendingQuestion>>();
  const answered = new Map<string, Map<string, PendingQuestion>>();
  const questionReads = new Map<string, Set<AppliedQuestionChange[]>>();
  const questionsReadAt = new Map<string, number>();
  const readChats = new Map<string, Set<string>>();
  const openedScopes = new Set<string>();
  const readAheads = new Map<string, ReadAhead>();
  const pagesAhead = new Map<string, KeptPage>();
  const scopeChanges = new Map<string, number>();
  const taskReads = new Map<string, Set<string>>();
  const taskEvents = new Map<string, number>();
  const taskEventKey = (scope: Scope, chatId: string): string =>
    `${scopeKey(scope)}/${chatId}`;

  function publishTasks(scope: Scope, chatId: string, tasks: unknown): void {
    options.publishAgentTasks?.(
      scope,
      ids.chatToStore(chatId),
      parseAgentTaskRows(tasks),
    );
  }

  const chatHarnesses = new Map<string, Map<string, AgentExecutionHarness>>();

  let harnessEventVersion = 0;
  const harnessEventAt = new Map<string, number>();

  function eventHarnessSince(
    scope: Scope,
    storeChatId: string,
    at: number,
  ): boolean {
    return (harnessEventAt.get(answersKey(scope, storeChatId)) ?? 0) > at;
  }

  function knownHarnesses(scope: Scope): Map<string, AgentExecutionHarness> {
    const key = scopeKey(scope);
    const known =
      chatHarnesses.get(key) ?? new Map<string, AgentExecutionHarness>();
    chatHarnesses.set(key, known);
    return known;
  }

  function recordSnapshotHarnesses(
    scope: Scope,
    snapshot: ChatStateSnapshot,
    harnessEventsAtRead: number,
  ): void {
    const known = knownHarnesses(scope);
    for (const tab of snapshot.tabsFile.tabs) {
      if (eventHarnessSince(scope, tab.id, harnessEventsAtRead)) continue;
      if (tab.capturedHarness !== undefined)
        known.set(tab.id, tab.capturedHarness);
      else if (tab.id === snapshot.tabsFile.activeTabId) known.delete(tab.id);
    }
  }

  function withEventHarnesses(
    scope: Scope,
    changes: readonly ChatStateChange[],
  ): ChatStateChange[] {
    const known = knownHarnesses(scope);
    return changes.map((change) => {
      if (
        change.type === 'tab.metadata_patched' &&
        typeof change.patch.capturedHarness === 'string'
      ) {
        known.set(change.tabId, change.patch.capturedHarness);
        harnessEventVersion += 1;
        harnessEventAt.set(
          answersKey(scope, change.tabId),
          harnessEventVersion,
        );
        return change;
      }
      if (change.type !== 'tab.upserted') return change;
      const held = known.get(change.tab.id);
      if (change.tab.capturedHarness !== undefined) {
        known.set(change.tab.id, change.tab.capturedHarness);
        return change;
      }
      return held === undefined
        ? change
        : { ...change, tab: { ...change.tab, capturedHarness: held } };
    });
  }

  function withChatHarnesses(
    scope: Scope,
    harnessEventsAtRead: number,
    snapshot: ChatStateSnapshot,
  ): ChatStateSnapshot {
    const known = chatHarnesses.get(scopeKey(scope));
    if (known === undefined || known.size === 0) return snapshot;
    return {
      ...snapshot,
      tabsFile: {
        ...snapshot.tabsFile,
        tabs: snapshot.tabsFile.tabs.map((tab) => {
          const harness = known.get(tab.id);
          const opened = tab.id === snapshot.tabsFile.activeTabId;
          return harness === undefined ||
            (opened && !eventHarnessSince(scope, tab.id, harnessEventsAtRead))
            ? tab
            : { ...tab, capturedHarness: harness };
        }),
      },
    };
  }

  function publishChatHarness(
    scope: Scope,
    chatId: string,
    harness: AgentExecutionHarness | undefined,
  ): void {
    const key = scopeKey(scope);
    const storeChatId = ids.chatToStore(chatId);
    const known =
      chatHarnesses.get(key) ?? new Map<string, AgentExecutionHarness>();
    if (known.get(storeChatId) === harness) return;
    if (harness === undefined) known.delete(storeChatId);
    else known.set(storeChatId, harness);
    chatHarnesses.set(key, known);
    const base = revisions.get(key);
    if (base === undefined) return;
    offsets.set(key, (offsets.get(key) ?? 0) + 1);
    revisions.set(key, base + 1);
    emit({
      schemaVersion: 1,
      eventId: `web-core-harness:${key}:${base + 1}:${newId()}`,
      occurredAt: new Date().toISOString(),
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      baseRevision: base,
      revision: base + 1,
      changes: [
        {
          type: 'tab.metadata_patched',
          tabId: storeChatId,
          patch: { capturedHarness: harness ?? null },
        },
      ],
    });
  }

  async function readChatTasks(scope: Scope, chatId: string): Promise<void> {
    const reads = taskReads.get(scopeKey(scope)) ?? new Set<string>();
    if (reads.has(chatId)) return;
    taskReads.set(scopeKey(scope), reads.add(chatId));
    const eventsAtRead = taskEvents.get(taskEventKey(scope, chatId)) ?? 0;
    const harnessAtRead = harnessEventVersion;
    try {
      const snapshot = await request('core.chat.snapshot.get', {
        scope: bareScope(scope),
        chatId,
      });
      if (
        isRecord(snapshot) &&
        (taskEvents.get(taskEventKey(scope, chatId)) ?? 0) === eventsAtRead
      )
        publishTasks(scope, chatId, snapshot.tasks);
      if (!eventHarnessSince(scope, ids.chatToStore(chatId), harnessAtRead))
        publishChatHarness(
          scope,
          chatId,
          snapshotChatHarness(snapshot, chatId),
        );
      for (const event of takeSnapshotQueues(scope, snapshot))
        for (const listener of queueListeners) listener(event);
    } catch (error) {
      reads.delete(chatId);
      reportClientAppError(error);
    }
  }
  const storeIds = new Map<string, string>();
  const coreIds = new Map<string, string>();
  const storeChatIds = new Map<string, string>();
  const coreChatIds = new Map<string, string>();
  const released = new Map<
    string,
    { readonly scope: Scope; readonly chatId: string }
  >();
  const sending = new Map<string, Set<Promise<void>>>();
  let sendSequence = 0;
  const claims = new Map<string, SendClaim[]>();
  const unknownWrites = createKeyedWriteHistory();
  const stops = new Map<string, StopInFlight[]>();

  function claimKey(scope: Scope, chatId: string): string {
    return `${scopeKey(scope)}\u0000${chatId}`;
  }

  function openClaim(scope: Scope, chatId: string, order: number): SendClaim {
    const claim: SendClaim = {
      order,
      reported: new Set(),
      onTurn: null,
      wake: null,
      closed: false,
    };
    const key = claimKey(scope, chatId);
    const open = claims.get(key) ?? [];
    const after = open.findIndex((each) => each.order > order);
    claims.set(
      key,
      after === -1
        ? [...open, claim]
        : [...open.slice(0, after), claim, ...open.slice(after)],
    );
    refreshStarting(scope);
    return claim;
  }

  const startingByScope = new Map<
    string,
    { readonly scope: Scope; readonly chatIds: ReadonlySet<string> }
  >();

  const sandboxRevisions = new Map<string, number>();
  const heldSandboxes = new Map<
    string,
    {
      readonly scope: Scope;
      readonly chatId: string;
      readonly sandbox: CoreChatSandbox;
      readonly revision: number;
    }
  >();

  function takeSnapshotSandbox(
    scope: Scope,
    chatId: string,
    sandbox: CoreChatSandbox,
    revision: number,
  ): void {
    if (options.sandboxStatesServed?.() ?? true) {
      publishSandbox(scope, chatId, sandbox, revision);
      return;
    }
    const key = liveReplyKey({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: ids.chatToStore(chatId),
    });
    const held = heldSandboxes.get(key);
    if (held === undefined || revision >= held.revision)
      heldSandboxes.set(key, { scope, chatId, sandbox, revision });
  }

  function releaseSandboxStates(): void {
    if (!(options.sandboxStatesServed?.() ?? true)) return;
    const held = [...heldSandboxes.values()];
    heldSandboxes.clear();
    for (const each of held)
      publishSandbox(each.scope, each.chatId, each.sandbox, each.revision);
  }

  function publishSandbox(
    scope: Scope,
    chatId: string,
    sandbox: CoreChatSandbox,
    revision: number,
  ): void {
    const key = liveReplyKey({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId: ids.chatToStore(chatId),
    });
    const held = sandboxRevisions.get(key);
    if (held !== undefined && revision < held) return;
    sandboxRevisions.set(key, revision);
    options.publishSandbox?.(key, sandbox, revision);
  }

  function publishStarting(
    scope: Scope,
    chatId: string,
    starting: boolean,
  ): void {
    options.publishTurnStarting?.(
      liveReplyKey({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: ids.chatToStore(chatId),
      }),
      starting,
    );
  }

  const handoffsByScope = new Map<string, Map<string, string>>();

  function storeRuns(scope: Scope, chatId: string): boolean {
    return (
      options.storeRunsTurn?.({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId: ids.chatToStore(chatId),
      }) === true
    );
  }

  function keepHandoffs(
    scope: Scope,
    before: ReadonlySet<string>,
    starting: Set<string>,
  ): void {
    const turns = turnsFor(scope);
    const handed =
      handoffsByScope.get(scopeKey(scope)) ?? new Map<string, string>();
    const wasHanded = new Set(handed.keys());
    for (const [chatId, turnId] of [...handed])
      if (
        turns.active.get(chatId) !== turnId ||
        !turnRuns(scope, chatId) ||
        storeRuns(scope, chatId)
      )
        handed.delete(chatId);
    for (const chatId of before) {
      const turnId = turns.active.get(chatId);
      if (
        !starting.has(chatId) &&
        !wasHanded.has(chatId) &&
        turnId !== undefined &&
        turnRuns(scope, chatId) &&
        !storeRuns(scope, chatId)
      )
        handed.set(chatId, turnId);
    }
    for (const chatId of handed.keys()) starting.add(chatId);
    if (handed.size === 0) handoffsByScope.delete(scopeKey(scope));
    else handoffsByScope.set(scopeKey(scope), handed);
  }

  function storeRuntimesChanged(): void {
    for (const { scope } of [...startingByScope.values()])
      if (handoffsByScope.has(scopeKey(scope))) refreshStarting(scope);
  }

  function refreshStarting(scope: Scope): void {
    const turns = turnsFor(scope);
    const starting = new Set<string>();
    for (const chatId of turns.pending.keys())
      if (!turns.active.has(chatId)) starting.add(chatId);
    for (const chatId of turns.uncertain.keys())
      if (!turns.active.has(chatId)) starting.add(chatId);
    const prefix = `${scopeKey(scope)}\u0000`;
    for (const key of claims.keys())
      if (key.startsWith(prefix)) starting.add(key.slice(prefix.length));
    const before =
      startingByScope.get(scopeKey(scope))?.chatIds ?? new Set<string>();
    keepHandoffs(scope, before, starting);
    for (const chatId of before)
      if (!starting.has(chatId)) publishStarting(scope, chatId, false);
    for (const chatId of starting)
      if (!before.has(chatId)) publishStarting(scope, chatId, true);
    if (starting.size === 0) startingByScope.delete(scopeKey(scope));
    else startingByScope.set(scopeKey(scope), { scope, chatIds: starting });
  }

  function closeClaim(
    scope: Scope,
    chatId: string,
    claim: SendClaim,
    turn: ClaimedTurn,
  ): void {
    if (claim.closed) return;
    claim.closed = true;
    const key = claimKey(scope, chatId);
    const left = (claims.get(key) ?? []).filter((each) => each !== claim);
    if (left.length === 0) claims.delete(key);
    else claims.set(key, left);
    claim.onTurn?.(turn);
    refreshStarting(scope);
  }

  function noteReportedTurn(
    scope: Scope,
    chatId: string,
    turnId: string,
  ): void {
    for (const claim of claims.get(claimKey(scope, chatId)) ?? [])
      claim.reported.add(turnId);
  }
  const timerEnds = new Map<
    string,
    NonNullable<PersistedChatTab['turnEnds']>
  >();

  function recordTimerEnds(
    scope: Scope,
    chatId: string,
    ends: NonNullable<PersistedChatTab['turnEnds']>,
  ): NonNullable<PersistedChatTab['turnEnds']> {
    const key = `${scopeKey(scope)}\u0000${chatId}`;
    const merged = { ...timerEnds.get(key), ...ends };
    timerEnds.set(key, merged);
    return merged;
  }

  function timerEndPatches(
    scope: Scope,
    changes: readonly ChatStateChange[],
  ): ChatStateChange[] {
    const patches: ChatStateChange[] = [];
    for (const change of changes) {
      if (
        change.type !== 'message.upserted' &&
        change.type !== 'messages.replaced'
      )
        continue;
      const ends = timerTurnEnds(
        change.type === 'message.upserted' ? [change.message] : change.messages,
      );
      if (ends === undefined) continue;
      patches.push({
        type: 'tab.metadata_patched',
        tabId: change.chatId,
        patch: { turnEnds: recordTimerEnds(scope, change.chatId, ends) },
      });
    }
    return patches;
  }
  const ids: WebCoreIds = {
    chatToStore: (id) => storeChatIds.get(id) ?? qualifiedId(id),
    chatToCore: (id) => coreChatIds.get(id) ?? bareId(id),
    newChatToCore: (id) => {
      const known = coreChatIds.get(id) ?? webCoreLocalId(id);
      if (known !== null && known !== undefined) return known;
      const minted = newId();
      storeChatIds.set(minted, id);
      coreChatIds.set(id, minted);
      return minted;
    },
    messageToStore: (id) => storeIds.get(id) ?? id,
    messageToCore: (id) => coreIds.get(id) ?? id,
  };

  const questionResults = new Map<string, string>();
  const answeredCalls = new Map<string, string>();

  function rememberAnswer(
    scope: Scope,
    command: Extract<
      ChatCommandRequest['command'],
      { type: 'chat.answer_question' }
    >,
  ): () => void {
    const asked = questions.get(scopeKey(scope))?.get(command.questionId);
    if (asked === undefined) return (): void => undefined;
    const shown = redactMcpAnswersForDisplay(asked.questions, [
      ...command.answers,
    ]);
    const records =
      answered.get(scopeKey(scope)) ?? new Map<string, PendingQuestion>();
    records.set(command.questionId, {
      ...asked,
      answers: shown,
      answeredAt: Date.now(),
    });
    answered.set(scopeKey(scope), records);
    const toolUseId = asked.toolUseId;
    if (toolUseId !== undefined) {
      questionResults.set(toolUseId, formatAskUserAnswers(shown));
      answeredCalls.set(command.questionId, toolUseId);
    }
    for (const oldest of questionResults.keys()) {
      if (questionResults.size <= MESSAGE_ID_LIMIT) break;
      questionResults.delete(oldest);
    }
    for (const oldest of answeredCalls.keys()) {
      if (answeredCalls.size <= MESSAGE_ID_LIMIT) break;
      answeredCalls.delete(oldest);
    }
    return () => {
      records.delete(command.questionId);
      if (toolUseId === undefined) return;
      questionResults.delete(toolUseId);
      answeredCalls.delete(command.questionId);
    };
  }

  function withQuestionResults(
    message: PersistedChatMessage,
  ): PersistedChatMessage {
    if (message.role !== 'assistant' || questionResults.size === 0)
      return message;
    const settled = new Set(
      message.blocks.flatMap((block) =>
        block.type === 'tool_result' ? [block.toolUseId] : [],
      ),
    );
    let changed = false;
    const blocks = message.blocks.flatMap((block) => {
      if (block.type !== 'tool_use' || settled.has(block.toolUseId))
        return [block];
      const output = questionResults.get(block.toolUseId);
      if (output === undefined) return [block];
      changed = true;
      return [
        block,
        {
          type: 'tool_result' as const,
          toolUseId: block.toolUseId,
          toolName: block.toolName,
          output,
          isError: false,
        },
      ];
    });
    return changed ? { ...message, blocks } : message;
  }

  function remember(coreId: string, storeId: string): void {
    if (coreId === storeId) return;
    storeIds.set(coreId, storeId);
    coreIds.set(storeId, coreId);
    const late = released.get(coreId);
    if (late !== undefined) {
      released.delete(coreId);
      repairLateEcho(late.scope, late.chatId);
    }
    for (const [oldest, storeIdOfOldest] of storeIds) {
      if (storeIds.size <= MESSAGE_ID_LIMIT) break;
      storeIds.delete(oldest);
      coreIds.delete(storeIdOfOldest);
    }
  }

  function repairLateEcho(scope: Scope, chatId: string): void {
    const key = scopeKey(scope);
    const base = revisions.get(key);
    if (base === undefined) return;
    offsets.set(key, (offsets.get(key) ?? 0) + 1);
    revisions.set(key, base + 1);
    emit({
      schemaVersion: 1,
      eventId: `web-core-repair:${key}:${base + 1}:${newId()}`,
      occurredAt: new Date().toISOString(),
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      baseRevision: base,
      revision: base + 1,
      changes: [{ type: 'messages.omitted', chatId: ids.chatToStore(chatId) }],
    });
  }

  async function sendsSettled(
    scope: Scope,
    messages: readonly { readonly chatId: string; readonly message: unknown }[],
  ): Promise<void> {
    const unknown = messages.flatMap(({ chatId, message }) =>
      isRecord(message) &&
      message.role === 'user' &&
      typeof message.id === 'string' &&
      !storeIds.has(message.id) &&
      (sending.get(chatId)?.size ?? 0) > 0
        ? [{ chatId, id: message.id }]
        : [],
    );
    if (unknown.length === 0) return;
    const waits = unknown.flatMap(({ chatId }) => [
      ...(sending.get(chatId) ?? []),
    ]);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    await Promise.race([
      Promise.all(waits),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, echoWaitMs);
      }),
    ]);
    if (timer !== null) clearTimeout(timer);
    if (!timedOut) return;
    for (const { chatId, id } of unknown)
      if (!storeIds.has(id)) released.set(id, { scope, chatId });
    for (const oldest of released.keys()) {
      if (released.size <= MESSAGE_ID_LIMIT) break;
      released.delete(oldest);
    }
  }

  function invoker(): CoreCoworkInvoker {
    const current = options.invoker();
    if (current === null) throw webCoreUnavailable('The web core');
    return current;
  }

  function turnsFor(scope: Scope): ChatTurns {
    const key = scopeKey(scope);
    const known = turnsByScope.get(key);
    if (known !== undefined) return known;
    const created: ChatTurns = {
      active: new Map(),
      pending: new Map(),
      pendingAt: new Map(),
      ended: new Map(),
      live: new Map(),
      refused: new Map(),
      uncertain: new Map(),
      status: new Map(),
      reports: new Map(),
    };
    turnsByScope.set(key, created);
    return created;
  }

  function turnRuns(scope: Scope, chatId: string): boolean {
    const turns = turnsFor(scope);
    const status = turns.status.get(chatId) ?? 'idle';
    return (
      turns.pending.has(chatId) ||
      (ACTIVE_STATUSES.has(status) &&
        (status !== 'awaiting_input' || turns.active.has(chatId)))
    );
  }

  const live = createLiveFollower({
    invoker,
    messageIds: ids,
    chatToCore: ids.chatToCore,
    turnRuns: (chat) => turnRuns(chat, ids.chatToCore(chat.chatId)),
    publish: options.publishLive ?? ((): void => undefined),
    onIdle: (chat) => {
      if (turnRuns(chat, ids.chatToCore(chat.chatId)))
        void refreshEndedTurn(
          { projectId: chat.projectId, worktreeId: chat.worktreeId },
          chat.chatId,
        );
    },
    ...(options.liveReopenDelayMs === undefined
      ? {}
      : { reopenDelayMs: options.liveReopenDelayMs }),
    ...(options.liveHoldMs === undefined ? {} : { holdMs: options.liveHoldMs }),
  });

  const approvals = createApprovalFollower({
    invoker,
    chatToCore: ids.chatToCore,
    providerOf: (chat) =>
      tabModels.get(scopeKey(chat))?.get(chat.chatId)?.reported?.choice
        .providerType,
    turnRuns: (chat) => turnRuns(chat, ids.chatToCore(chat.chatId)),
  });

  function refreshFollowers(): void {
    live.refresh();
    approvals.refresh();
  }

  async function request(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const started =
      method === 'core.chat.snapshot.get' ? (snapshotReadsStarted += 1) : 0;
    const value = unwrap(await invoker().request(method, params));
    if (started > 0 && typeof value === 'object' && value !== null)
      snapshotReadStarts.set(value, started);
    return value;
  }

  function requestPage(
    scope: Scope,
    chatId: string,
    paging: Record<string, unknown> = {},
  ): Promise<unknown> {
    return request('core.chat.transcript.page', {
      scope: { ...bareScope(scope), chatId },
      ...paging,
    });
  }

  async function readPage(
    scope: Scope,
    chatId: string,
    paging: Record<string, unknown> = {},
    read?: Promise<unknown>,
  ): Promise<TranscriptPage> {
    const metered = answersKey(scope, ids.chatToStore(chatId));
    const stamp = startPageRead(metered);
    try {
      return await readPageAt(
        scope,
        chatId,
        paging,
        stamp,
        read ?? requestPage(scope, chatId, paging),
      );
    } finally {
      endPageRead(metered, stamp);
    }
  }

  async function readPageAt(
    scope: Scope,
    chatId: string,
    paging: Record<string, unknown>,
    stamp: number,
    read: Promise<unknown>,
  ): Promise<TranscriptPage> {
    const page = await read;
    if (isRecord(page) && Array.isArray(page.messages))
      await sendsSettled(
        scope,
        page.messages.map((message: unknown) => ({ chatId, message })),
      );
    const translated = translateTranscriptPage(page, ids);
    if (translated.turnEnds !== undefined)
      recordTimerEnds(scope, ids.chatToStore(chatId), translated.turnEnds);
    if (isRecord(page) && Array.isArray(page.messages))
      recordAnswers(
        scope,
        ids.chatToStore(chatId),
        page.messages,
        {
          newest: paging.before === undefined,
          fromStart: translated.before === undefined,
        },
        stamp,
      );
    return {
      ...translated,
      messages: translated.messages.map((message) =>
        withQuestionResults(message),
      ),
    };
  }

  async function listChats(scope: Scope): Promise<ListedChats> {
    const items: ListedChats[number][] = [];
    let cursor: string | null = null;
    for (let page = 0; page < CHAT_LIST_PAGE_LIMIT; page += 1) {
      const listed = parseChatList(
        await request('core.chat.list', {
          scope: bareScope(scope),
          ...(cursor === null ? {} : { cursor }),
        }),
      );
      items.push(...listed.items);
      cursor = listed.nextCursor;
      if (cursor === null) break;
    }
    return items;
  }

  function taskInCreation(req: Scope): ChatStateSnapshot {
    const chatId = bareId(req.worktreeId);
    const { snapshot } = translateSnapshot(
      {
        workspaceId: bareId(req.projectId),
        worktreeId: chatId,
        revision: 0,
        eventsCursor: { daemonEpoch: 'web-core-task-in-creation', sequence: 0 },
        tabs: {
          activeTabId: chatId,
          items: [
            {
              chatId,
              title: '',
              kind: 'chat',
              createdAt: new Date().toISOString(),
            },
          ],
        },
        archives: [],
        runtimeByChatId: { [chatId]: { status: 'idle', queuedMessageIds: [] } },
        queue: [],
      },
      [],
      req,
      ids,
    );
    return withTabChoices(snapshot, tabChoices.get(scopeKey(req)));
  }

  async function getState(
    req: ChatGetStateRequest,
  ): Promise<ChatStateSnapshot> {
    const key = scopeKey(req);
    const state = await stateOf(req, !openedScopes.has(key));
    openedScopes.add(key);
    return state;
  }

  async function stateOf(
    req: ChatGetStateRequest,
    opening: boolean,
  ): Promise<ChatStateSnapshot> {
    if (isTaskBeingCreated(req)) return taskInCreation(req);
    if (isCloudTaskDeleted(req)) throw taskGone();
    const snapshot = await readState(req, opening).catch((error: unknown) => {
      if (isNotFound(error)) taskDeleted(req);
      throw error;
    });
    const shown = snapshot.tabsFile.tabs
      .map((tab) => tab.id)
      .filter((id) => readChats.get(scopeKey(req))?.has(id) === true);
    const reads = await Promise.allSettled(
      shown.map(
        async (id) => [id, await readPage(req, ids.chatToCore(id))] as const,
      ),
    );
    const pages = reads.flatMap((read) =>
      read.status === 'fulfilled' ? [read.value] : [],
    );
    const failed = reads.find((read) => read.status === 'rejected');
    if (failed !== undefined) {
      publishUsageChanges(req, usageChanges(req));
      throw failed.reason;
    }
    return {
      ...withTabModels(
        req,
        withTabChoices(
          withUsage(req, withTranscriptPages(snapshot, new Map(pages))),
          tabChoices.get(scopeKey(req)),
        ),
        coreRevisionOf.get(snapshot) ?? 0,
        false,
      ),
      queue: heldQueue(req),
    };
  }

  async function readState(
    req: Scope,
    opening = false,
  ): Promise<ChatStateSnapshot> {
    if (isTaskBeingCreated(req)) return taskInCreation(req);
    if (isCloudTaskDeleted(req)) throw taskGone();
    const ahead = opening ? await takeReadAhead(req) : null;
    const questionWatch = ahead?.questions ?? watchQuestions(req);
    try {
      return await readStateFrom(
        req,
        ahead?.read ?? startStateRead(req, opening),
        questionWatch.during,
      );
    } finally {
      questionWatch.stop();
    }
  }

  function watchQuestions(req: Scope): QuestionWatch {
    const key = scopeKey(req);
    const during: AppliedQuestionChange[] = [];
    const reads = questionReads.get(key) ?? new Set();
    questionReads.set(key, reads.add(during));
    return {
      during,
      stop: () => {
        reads.delete(during);
        if (reads.size === 0 && questionReads.get(key) === reads)
          questionReads.delete(key);
      },
    };
  }

  function startStateRead(req: Scope, firstPage: boolean): StateRead {
    const reportsAtRead = new Map(turnsByScope.get(scopeKey(req))?.reports);
    const sendsAtRead = sendSequence;
    const taskEventsAtRead = new Map(taskEvents);
    const harnessEventsAtRead = harnessEventVersion;
    const opened = request('core.chat.snapshot.get', {
      scope: bareScope(req),
    });
    const listed = listChats(req).catch((error: unknown) => {
      reportClientAppError(error);
      return null;
    });
    const page = firstPage
      ? opened.then(
          (value) => readPageAhead(req, value),
          () => null,
        )
      : Promise.resolve(null);
    return {
      reportsAtRead,
      sendsAtRead,
      taskEventsAtRead,
      harnessEventsAtRead,
      opened,
      listed,
      page,
    };
  }

  function readPageAhead(req: Scope, opened: unknown): PageAhead | null {
    const chatId =
      isRecord(opened) &&
      isRecord(opened.tabs) &&
      typeof opened.tabs.activeTabId === 'string' &&
      opened.tabs.activeTabId.length > 0
        ? opened.tabs.activeTabId
        : null;
    if (chatId === null) return null;
    const read = requestPage(req, chatId).catch((error: unknown) => {
      reportClientAppError(error);
      return FAILED_READ;
    });
    return { chatId, changesAt: changesOf(req), read };
  }

  async function listedSince(
    req: Scope,
    opened: unknown,
    early: Promise<ListedChats | null>,
  ): Promise<ListedChats> {
    const at =
      isRecord(opened) && typeof opened.revision === 'number'
        ? opened.revision
        : null;
    const items = await early;
    if (
      items !== null &&
      at !== null &&
      items.length > 0 &&
      items.every((item) => item.revision >= at)
    )
      return items;
    return listChats(req);
  }

  function changesOf(scope: Scope): number {
    return scopeChanges.get(scopeKey(scope)) ?? 0;
  }

  function noteScopeChange(scope: Scope): void {
    scopeChanges.set(scopeKey(scope), changesOf(scope) + 1);
  }

  function keepPageAhead(req: Scope, ahead: PageAhead | null): void {
    if (ahead === null) return;
    const key = claimKey(req, ahead.chatId);
    const previous = pagesAhead.get(key);
    if (previous !== undefined) clearTimeout(previous.timer);
    const kept: KeptPage = {
      ...ahead,
      timer: setTimeout(() => {
        if (pagesAhead.get(key) === kept) pagesAhead.delete(key);
      }, READ_AHEAD_TTL_MS),
    };
    pagesAhead.set(key, kept);
  }

  function takePageAhead(
    scope: Scope,
    chatId: string,
  ): Promise<unknown> | undefined {
    const key = claimKey(scope, chatId);
    const kept = pagesAhead.get(key);
    if (kept === undefined) return undefined;
    pagesAhead.delete(key);
    clearTimeout(kept.timer);
    if (kept.changesAt !== changesOf(scope)) return undefined;
    return kept.read.then((page) =>
      page === FAILED_READ ? requestPage(scope, chatId) : page,
    );
  }

  function readAhead(scope: Scope): WebCoreReadAhead {
    const key = scopeKey(scope);
    if (
      !isWebCoreScope(scope.projectId) ||
      !isWebCoreScope(scope.worktreeId) ||
      isTaskBeingCreated(scope) ||
      isCloudTaskDeleted(scope) ||
      openedScopes.has(key) ||
      streams.has(key)
    )
      return NO_READ_AHEAD;
    const ahead = readAheads.get(key) ?? startReadAhead(scope);
    return {
      settled: ahead.settled,
      discard: () => {
        if (readAheads.get(key) === ahead) dropReadAhead(key, ahead);
      },
    };
  }

  function startReadAhead(scope: Scope): ReadAhead {
    const key = scopeKey(scope);
    const read = startStateRead(scope, true);
    const ahead: ReadAhead = {
      read,
      questions: watchQuestions(scope),
      settled: Promise.allSettled([
        read.opened,
        read.listed,
        read.page.then((page) => page?.read),
      ]).then(() => undefined),
      timer: setTimeout(() => {
        if (readAheads.get(key) === ahead) dropReadAhead(key, ahead);
      }, READ_AHEAD_TTL_MS),
    };
    readAheads.set(key, ahead);
    return ahead;
  }

  function dropReadAhead(key: string, ahead: ReadAhead): void {
    readAheads.delete(key);
    clearTimeout(ahead.timer);
    ahead.questions.stop();
  }

  async function takeReadAhead(req: Scope): Promise<ReadAhead | null> {
    const key = scopeKey(req);
    const ahead = readAheads.get(key);
    if (ahead === undefined) return null;
    readAheads.delete(key);
    clearTimeout(ahead.timer);
    if (
      await ahead.read.opened.then(
        () => true,
        () => false,
      )
    )
      return ahead;
    ahead.questions.stop();
    return null;
  }

  async function readStateFrom(
    req: Scope,
    sent: StateRead,
    during: readonly AppliedQuestionChange[],
  ): Promise<ChatStateSnapshot> {
    const turns = turnsFor(req);
    const { reportsAtRead, sendsAtRead, taskEventsAtRead } = sent;
    const opened = await sent.opened;
    const openedChatId =
      isRecord(opened) &&
      isRecord(opened.tabs) &&
      typeof opened.tabs.activeTabId === 'string'
        ? opened.tabs.activeTabId
        : null;
    taskReads.set(
      scopeKey(req),
      new Set(openedChatId === null ? [] : [openedChatId]),
    );
    if (
      openedChatId !== null &&
      isRecord(opened) &&
      taskEvents.get(taskEventKey(req, openedChatId)) ===
        taskEventsAtRead.get(taskEventKey(req, openedChatId))
    )
      publishTasks(req, openedChatId, opened.tasks);
    const translated = translateSnapshot(
      opened,
      await listedSince(req, opened, sent.listed),
      req,
      ids,
    );
    cursors.set(scopeKey(req), translated.eventsCursor);
    for (const event of takeSnapshotQueues(req, opened))
      for (const listener of queueListeners) listener(event);
    translated.snapshot.queue = heldQueue(req);
    const revision = toStoreRevision(req, translated.snapshot.revision);
    revisions.set(scopeKey(req), revision);
    const moved = (chatId: string): boolean =>
      (turns.reports.get(chatId) ?? 0) !== (reportsAtRead.get(chatId) ?? 0);
    const startsUnnamed = (chatId: string): boolean =>
      isTurnRunningStatus(translated.statuses.get(chatId)) &&
      !translated.activeTurns.has(chatId);
    const runs = (chatId: string): boolean => {
      const status = turns.status.get(chatId);
      return (
        turns.active.has(chatId) ||
        turns.pending.has(chatId) ||
        isTurnRunningStatus(status) ||
        status === 'awaiting_input'
      );
    };
    const namesEnded = (chatId: string): boolean => {
      const turnId = translated.activeTurns.get(chatId);
      return turnId !== undefined && reportedEnded(turns, chatId, turnId);
    };
    const lags = (chatId: string): boolean =>
      moved(chatId) || namesEnded(chatId);
    const ranBefore = new Map(
      [
        ...new Set([
          ...turns.active.keys(),
          ...turns.pending.keys(),
          ...turns.status.keys(),
        ]),
      ]
        .filter((chatId) => !lags(chatId) && runs(chatId))
        .map((chatId) => [chatId, turns.active.get(chatId)] as const),
    );
    const namedSince = (chatId: string): boolean =>
      (turns.pendingAt.get(chatId) ?? 0) > sendsAtRead;
    for (const map of [turns.active, turns.pending, turns.status])
      for (const chatId of [...map.keys()])
        if (
          !lags(chatId) &&
          !(
            map === turns.pending &&
            (startsUnnamed(chatId) || namedSince(chatId))
          )
        )
          map.delete(chatId);
    for (const chatId of [...turns.pendingAt.keys()])
      if (!turns.pending.has(chatId)) turns.pendingAt.delete(chatId);
    for (const [chatId, markedAt] of [...turns.uncertain])
      if (markedAt <= sendsAtRead && !lags(chatId) && !startsUnnamed(chatId))
        turns.uncertain.delete(chatId);
    for (const [chatId, turnId] of translated.activeTurns)
      if (!lags(chatId)) {
        turns.active.set(chatId, turnId);
        noteReportedTurn(req, chatId, turnId);
      }
    for (const [chatId, live] of [...turns.live])
      if (
        live.at <= sendsAtRead &&
        !lags(chatId) &&
        turns.active.get(chatId) !== live.turnId
      )
        turns.live.delete(chatId);
    for (const [chatId, status] of translated.statuses) {
      if (lags(chatId)) continue;
      turns.status.set(chatId, status);
      if (!startsUnnamed(chatId))
        turns.reports.set(chatId, (turns.reports.get(chatId) ?? 0) + 1);
    }
    if (
      [...ranBefore].some(
        ([chatId, turnId]) =>
          !runs(chatId) ||
          (turnId !== undefined &&
            turns.active.has(chatId) &&
            turns.active.get(chatId) !== turnId),
      )
    )
      options.onWorkspaceFilesChanged?.({
        projectId: req.projectId,
        worktreeId: req.worktreeId,
      });
    refreshStarting(req);
    const read = translated.snapshot.tabsFile.pendingQuestions ?? [];
    const kept = [...(questions.get(scopeKey(req))?.values() ?? [])].filter(
      (question) =>
        translated.unreadQuestionChatIds.has(question.chatId) &&
        !read.some((each) => each.requestId === question.requestId),
    );
    const answeredRecords = [
      ...(answered.get(scopeKey(req))?.values() ?? []),
    ].filter(
      (record) => !read.some((each) => each.requestId === record.requestId),
    );
    const pendingQuestions = [...read, ...kept, ...answeredRecords];
    const shown = new Map(
      pendingQuestions.map((question) => [question.requestId, question]),
    );
    for (const applied of during)
      if (applied.revision > revision)
        applyQuestionChange(shown, applied.change);
    if (revision >= (questionsReadAt.get(scopeKey(req)) ?? 0)) {
      questions.set(scopeKey(req), shown);
      questionsReadAt.set(scopeKey(req), revision);
    }
    refreshFollowers();
    sawCoreRevision(req, translated.snapshot.revision);
    recordSnapshotHarnesses(req, translated.snapshot, sent.harnessEventsAtRead);
    const state = withTabChoices(
      withTabModels(
        req,
        withChatHarnesses(req, sent.harnessEventsAtRead, {
          ...translated.snapshot,
          revision,
          tabsFile: {
            ...translated.snapshot.tabsFile,
            revision,
            ...(pendingQuestions.length === 0 ? {} : { pendingQuestions }),
          },
        }),
        translated.snapshot.revision,
        true,
      ),
      tabChoices.get(scopeKey(req)),
    );
    coreRevisionOf.set(state, translated.snapshot.revision);
    keepPageAhead(req, await sent.page);
    return state;
  }

  function emit(event: ChatStateChangedEvent): void {
    markPublishedUsage(event);
    for (const listener of listeners) listener(event);
  }

  function answersKey(scope: Scope, storeChatId: string): string {
    return `${scopeKey(scope)}\n${storeChatId}`;
  }

  function markPublishedUsage(event: ChatStateChangedEvent): void {
    const scope = { projectId: event.projectId, worktreeId: event.worktreeId };
    for (const change of event.changes)
      if (
        change.type === 'tab.metadata_patched' &&
        change.patch.usage !== undefined
      )
        usageShown.set(
          answersKey(scope, change.tabId),
          new Set([JSON.stringify(change.patch.usage ?? null)]),
        );
      else if (change.type === 'tab.upserted')
        usageShown.set(
          answersKey(scope, change.tab.id),
          new Set([JSON.stringify(change.tab.usage ?? null)]),
        );
      else if (change.type === 'tab.removed')
        usageShown.delete(answersKey(scope, change.tabId));
  }

  function startPageRead(key: string): number {
    answerVersion += 1;
    pageReads.set(key, [...(pageReads.get(key) ?? []), answerVersion]);
    return answerVersion;
  }

  function endPageRead(key: string, stamp: number): void {
    const reads = [...(pageReads.get(key) ?? [])];
    const at = reads.indexOf(stamp);
    if (at !== -1) reads.splice(at, 1);
    if (reads.length === 0) {
      pageReads.delete(key);
      eventWrites.delete(key);
      return;
    }
    pageReads.set(key, reads);
    const oldest = Math.min(...reads);
    const log = eventWrites.get(key);
    if (log === undefined) return;
    for (const [id, write] of log.writes)
      if (write.version <= oldest) log.writes.delete(id);
    if (log.cleared !== undefined && log.cleared <= oldest) delete log.cleared;
  }

  function recordAnswers(
    scope: Scope,
    storeChatId: string,
    rows: readonly unknown[],
    page: { readonly newest: boolean; readonly fromStart: boolean },
    stamp: number,
  ): void {
    const key = answersKey(scope, storeChatId);
    if (!(pageReads.get(key) ?? []).includes(stamp)) return;
    const log = eventWrites.get(key);
    if (log?.cleared !== undefined && log.cleared > stamp) return;
    const first = rows.find(
      (row): row is { timestamp: number } =>
        isRecord(row) && typeof row.timestamp === 'number',
    )?.timestamp;
    const held = new Map<string, HeldAnswer>();
    for (const [id, each] of answers.get(key) ?? []) {
      const covered =
        page.newest &&
        (page.fromStart ||
          (first !== undefined && each.answer.timestamp >= first));
      if (!covered || each.version > stamp) held.set(id, each);
    }
    for (const row of rows) {
      const answer = meteredAnswer(row);
      if (answer === null) continue;
      const current = held.get(answer.id);
      if (current === undefined || current.version <= stamp)
        held.set(answer.id, { answer, version: stamp });
    }
    for (const [id, write] of log?.writes ?? [])
      if (write.version > stamp)
        if (write.answer === null) held.delete(id);
        else held.set(id, { answer: write.answer, version: write.version });
    logPageWrites(key, held, stamp);
    answers.set(key, held);
    meteredScopes.set(scopeKey(scope), scope);
    followCatalog();
  }

  function logPageWrites(
    key: string,
    held: ReadonlyMap<string, HeldAnswer>,
    stamp: number,
  ): void {
    if (!(pageReads.get(key) ?? []).some((other) => other < stamp)) return;
    const log: EventAnswerWrites = eventWrites.get(key) ?? {
      writes: new Map(),
    };
    const keep = (id: string, answer: MeteredAnswer | null): void => {
      if ((log.writes.get(id)?.version ?? 0) > stamp) return;
      log.writes.set(id, { version: stamp, answer });
    };
    for (const id of answers.get(key)?.keys() ?? [])
      if (!held.has(id)) keep(id, null);
    for (const [id, each] of held)
      if (each.version === stamp) keep(id, each.answer);
    eventWrites.set(key, log);
  }

  function followCatalog(): void {
    if (unfollowCatalog !== null) return;
    unfollowCatalog = useWebCoreModelCatalogStore.subscribe(
      (state, previous) => {
        for (const scope of meteredScopes.values())
          if (
            state.byProject[scope.projectId] !==
            previous.byProject[scope.projectId]
          )
            publishUsageChanges(scope, usageChanges(scope));
      },
    );
  }

  function recordAnswerChanges(
    scope: Scope,
    changes: ReturnType<typeof parseEventItem>['changes'],
  ): void {
    answerVersion += 1;
    const version = answerVersion;
    const write = (
      chatId: string,
      id: string,
      answer: MeteredAnswer | null,
    ): void => {
      const key = answersKey(scope, ids.chatToStore(chatId));
      const held = answers.get(key);
      if (answer === null) held?.delete(id);
      else held?.set(id, { answer, version });
      if (!pageReads.has(key)) return;
      const log = eventWrites.get(key) ?? { writes: new Map() };
      log.writes.set(id, { version, answer });
      eventWrites.set(key, log);
    };
    const upsert = (chatId: string, rows: readonly unknown[]): void => {
      for (const row of rows) {
        const answer = meteredAnswer(row);
        if (answer !== null) write(chatId, answer.id, answer);
      }
    };
    for (const change of changes)
      if (change.type === 'message.upserted')
        upsert(change.chatId, [change.message]);
      else if (change.type === 'message.removed')
        write(change.chatId, change.messageId, null);
      else if (change.type === 'messages.replaced') {
        for (const id of change.removedMessageIds)
          write(change.chatId, id, null);
        upsert(change.chatId, change.messages);
      } else if (change.type === 'tab.upserted')
        upsert(change.tab.id, change.tab.messages);
      else if (change.type === 'tab.removed') {
        const key = answersKey(scope, ids.chatToStore(change.tabId));
        answers.delete(key);
        if (pageReads.has(key))
          eventWrites.set(key, { cleared: version, writes: new Map() });
      }
  }

  function usageOf(
    scope: Scope,
    storeChatId: string,
  ): PersistedChatTab['usage'] {
    const held = answers.get(answersKey(scope, storeChatId));
    if (held === undefined) return undefined;
    const catalog =
      useWebCoreModelCatalogStore.getState().byProject[scope.projectId];
    return chatTabUsage(
      foldChatUsage(
        [...held.values()]
          .map((each) => each.answer)
          .sort((left, right) => left.timestamp - right.timestamp)
          .map((each) => each.answer),
        {
          catalogContextWindow: (modelId) =>
            catalog?.get(modelId)?.contextWindow,
        },
      ),
    );
  }

  function usageChange(
    scope: Scope,
    storeChatId: string,
  ): ChatStateChange | null {
    const key = answersKey(scope, storeChatId);
    if (!answers.has(key)) return null;
    const usage = usageOf(scope, storeChatId);
    const value = JSON.stringify(usage ?? null);
    const held = usageShown.get(key) ?? NO_USAGE_SHOWN;
    if (held.size === 1 && held.has(value)) return null;
    return {
      type: 'tab.metadata_patched',
      tabId: storeChatId,
      patch: { usage: usage ?? null },
    };
  }

  function usageChanges(scope: Scope): ChatStateChange[] {
    const prefix = `${scopeKey(scope)}\n`;
    return [...answers.keys()].flatMap((key) =>
      key.startsWith(prefix)
        ? (usageChange(scope, key.slice(prefix.length)) ?? [])
        : [],
    );
  }

  function withTabUsage(scope: Scope, tab: PersistedChatTab): PersistedChatTab {
    if (!answers.has(answersKey(scope, tab.id))) return tab;
    const usage = usageOf(scope, tab.id);
    if (usage !== undefined) return { ...tab, usage };
    const rest = { ...tab };
    delete rest.usage;
    return rest;
  }

  function withUsage(
    scope: Scope,
    snapshot: ChatStateSnapshot,
  ): ChatStateSnapshot {
    return {
      ...snapshot,
      tabsFile: {
        ...snapshot.tabsFile,
        tabs: snapshot.tabsFile.tabs.map((tab) => {
          const carried = withTabUsage(scope, tab);
          const key = answersKey(scope, tab.id);
          if (answers.has(key))
            usageShown.set(
              key,
              new Set([
                ...(usageShown.get(key) ?? NO_USAGE_SHOWN),
                JSON.stringify(carried.usage ?? null),
              ]),
            );
          return carried;
        }),
      },
    };
  }

  function publishUsage(scope: Scope, storeChatId: string): void {
    if (revisions.get(scopeKey(scope)) === undefined) return;
    const change = usageChange(scope, storeChatId);
    if (change !== null) publishUsageChanges(scope, [change]);
  }

  function publishUsageChanges(
    scope: Scope,
    changes: readonly ChatStateChange[],
  ): void {
    const key = scopeKey(scope);
    const base = revisions.get(key);
    if (base === undefined || changes.length === 0) return;
    offsets.set(key, (offsets.get(key) ?? 0) + 1);
    revisions.set(key, base + 1);
    emit({
      schemaVersion: 1,
      eventId: `web-core-usage:${key}:${base + 1}:${newId()}`,
      occurredAt: new Date().toISOString(),
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      baseRevision: base,
      revision: base + 1,
      changes: [...changes],
    });
  }

  function taskDeleted(scope: Scope): void {
    if (!markCloudTaskDeleted(scope)) return;
    const entry = streams.get(scopeKey(scope));
    if (entry !== undefined) closeStream(entry);
    options.onTaskDeleted?.(scope);
  }

  function removesOwnChat(
    scope: Scope,
    change: { readonly type: string; readonly tabId?: unknown },
  ): boolean {
    return (
      change.type === 'tab.removed' &&
      typeof change.tabId === 'string' &&
      change.tabId.toLowerCase() === bareId(scope.worktreeId).toLowerCase()
    );
  }

  async function answeredQuestionMessages(
    scope: Scope,
    item: ReturnType<typeof parseEventItem>,
  ): Promise<ChatStateChangedEvent['changes']> {
    const callsByChat = new Map<string, Set<string>>();
    for (const change of item.changes) {
      if (change.type !== 'pending_question.removed') continue;
      const toolUseId = answeredCalls.get(change.requestId);
      if (toolUseId === undefined) continue;
      callsByChat.set(
        change.chatId,
        (callsByChat.get(change.chatId) ?? new Set()).add(toolUseId),
      );
    }
    const pages = await Promise.all(
      [...callsByChat].map(async ([chatId, calls]) => {
        const page = await readPage(scope, chatId).catch((error: unknown) => {
          reportClientAppError(error);
          return null;
        });
        return (page?.messages ?? [])
          .filter((message) =>
            message.blocks.some(
              (block) =>
                block.type === 'tool_use' && calls.has(block.toolUseId),
            ),
          )
          .map((message) => ({
            type: 'message.upserted' as const,
            chatId: ids.chatToStore(chatId),
            message,
          }));
      }),
    );
    return pages.flat();
  }

  async function refreshEndedTurn(
    scope: Scope,
    storeChatId: string,
  ): Promise<void> {
    try {
      const chatId = ids.chatToCore(storeChatId);
      await Promise.all([...(sending.get(chatId) ?? [])]);
      const reports = turnsFor(scope).reports;
      const reportsAtRead = reports.get(chatId) ?? 0;
      const snapshot = await getState(scope);
      if ((reports.get(chatId) ?? 0) !== reportsAtRead + 1) {
        publishUsageChanges(scope, usageChanges(scope));
        return;
      }
      const runtime = snapshot.runtimeByChatId[storeChatId];
      const key = scopeKey(scope);
      const base = revisions.get(key);
      if (
        runtime === undefined ||
        base === undefined ||
        isTurnRunningStatus(runtime.status) ||
        runtime.status === 'awaiting_input'
      ) {
        publishUsageChanges(scope, usageChanges(scope));
        return;
      }
      offsets.set(key, (offsets.get(key) ?? 0) + 1);
      revisions.set(key, base + 1);
      emit({
        schemaVersion: 1,
        eventId: `web-core-turn-ended:${key}:${base + 1}:${newId()}`,
        occurredAt: new Date().toISOString(),
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        baseRevision: base,
        revision: base + 1,
        changes: [
          { type: 'runtime.patched', chatId: storeChatId, runtime },
          ...usageChanges(scope),
        ],
      });
      options.onWorkspaceFilesChanged?.(scope);
    } catch (error) {
      reportClientAppError(error);
    }
  }

  async function apply(entry: ScopeStream, item: unknown): Promise<void> {
    const parsed = parseEventItem(item);
    recordAnswerChanges(entry.scope, parsed.changes);
    const kept = (change: {
      readonly type: string;
      readonly tabId?: unknown;
    }): boolean =>
      removesOwnChat(entry.scope, change) ||
      (change.type === 'tab.removed' &&
        typeof change.tabId === 'string' &&
        options.holdsUnsentWork?.(
          entry.scope,
          ids.chatToStore(change.tabId),
        ) === true);
    const keepsRemovals = parsed.changes.some(kept);
    if (parsed.changes.some((change) => removesOwnChat(entry.scope, change)))
      taskDeleted(entry.scope);
    for (const change of parsed.changes)
      if (
        change.type === 'tab.removed' &&
        !removesOwnChat(entry.scope, change) &&
        kept(change)
      )
        markCloudChatDeleted(entry.scope, ids.chatToStore(change.tabId));
    const transcripts = new Map<string, TranscriptDescriptor>();
    for (const chatId of rereadChatIds(parsed))
      transcripts.set(
        chatId,
        transcriptDescriptor(await readPage(entry.scope, chatId)),
      );
    const answeredMessages = await answeredQuestionMessages(
      entry.scope,
      parsed,
    );
    const turns = turnsFor(entry.scope);
    const startingUnnamed = new Map<string, boolean>();
    for (const change of parsed.changes)
      if (change.type === 'runtime.patched')
        startingUnnamed.set(
          change.chatId,
          change.runtime.status === 'starting' &&
            typeof change.runtime.activeTurnId !== 'string',
        );
    let turnEnded = false;
    for (const [chatId, turnId] of activeTurnChanges(parsed)) {
      const previous = turns.active.get(chatId);
      const ran =
        previous !== undefined ||
        turns.pending.has(chatId) ||
        isTurnRunningStatus(turns.status.get(chatId));
      const ends = turnId === null && startingUnnamed.get(chatId) !== true;
      const refused = turns.refused.get(chatId);
      if (turnId !== null || ends) turns.refused.delete(chatId);
      if (ends) {
        markTurnEnded(turns, chatId, previous);
        markTurnEnded(turns, chatId, turns.pending.get(chatId));
        markTurnEnded(turns, chatId, refused);
      } else if (turnId !== null) {
        if (previous !== undefined && previous !== turnId)
          markTurnEnded(turns, chatId, previous);
        if (refused !== undefined && refused !== turnId)
          markTurnEnded(turns, chatId, refused);
      }
      if (turnId !== null || startingUnnamed.get(chatId) !== true) {
        dropPending(turns, chatId);
        turns.uncertain.delete(chatId);
      }
      turns.reports.set(chatId, (turns.reports.get(chatId) ?? 0) + 1);
      if (turnId === null) {
        turns.active.delete(chatId);
        turns.live.delete(chatId);
        if (startingUnnamed.get(chatId) !== true) turnEnded ||= ran;
      } else {
        if (previous !== undefined && previous !== turnId) turnEnded = true;
        turns.ended.get(chatId)?.delete(turnId);
        turns.active.set(chatId, turnId);
        sendSequence += 1;
        turns.live.set(chatId, { turnId, at: sendSequence });
        noteReportedTurn(entry.scope, chatId, turnId);
      }
    }
    if (turnEnded) options.onWorkspaceFilesChanged?.(entry.scope);
    for (const chatId of queueMoves(entry.scope, parsed.changes))
      void refreshQueue(entry.scope, chatId);
    for (const change of parsed.changes)
      if (change.type === 'runtime.patched')
        turns.status.set(change.chatId, turnRuntimeStatus(change.runtime));
      else if (change.type === 'sandbox.changed')
        publishSandbox(
          entry.scope,
          change.chatId,
          change.sandbox,
          parsed.revision,
        );
      else if (change.type === 'agent_tasks.replaced') {
        const key = taskEventKey(entry.scope, change.chatId);
        taskEvents.set(key, (taskEvents.get(key) ?? 0) + 1);
        publishTasks(entry.scope, change.chatId, change.tasks);
      } else if (
        change.type === 'tab.metadata_patched' &&
        typeof change.patch.unread === 'boolean'
      )
        setReadChoice(
          scopeKey(entry.scope),
          ids.chatToStore(change.tabId),
          null,
        );
    await sendsSettled(
      entry.scope,
      parsed.changes.flatMap((change) =>
        change.type === 'message.upserted'
          ? [{ chatId: change.chatId, message: change.message }]
          : [],
      ),
    );
    const translated = translateEvent(
      keepsRemovals
        ? {
            ...parsed,
            changes: parsed.changes.filter((change) => !kept(change)),
          }
        : parsed,
      entry.scope,
      transcripts,
      ids,
    );
    const settings = tabChoices.get(scopeKey(entry.scope))?.settings;
    const revision = toStoreRevision(entry.scope, translated.revision);
    sawCoreRevision(entry.scope, translated.revision);
    const answers = answered.get(scopeKey(entry.scope));
    const event: ChatStateChangedEvent = {
      ...translated,
      changes: [
        ...withEventHarnesses(entry.scope, translated.changes),
        ...answeredMessages,
        ...timerEndPatches(entry.scope, translated.changes),
        ...usageChanges(entry.scope),
      ].map((change) => {
        const record =
          change.type === 'pending_question.removed'
            ? answers?.get(change.requestId)
            : undefined;
        if (record !== undefined)
          return { type: 'pending_question.upserted', question: record };
        if (change.type === 'tab.upserted') {
          const tab = withTabUsage(
            entry.scope,
            withTabSettings(change.tab, settings?.get(change.tab.id)),
          );
          return {
            ...change,
            tab: withTabModel(
              tab,
              shownTabModel(
                entry.scope,
                tab.id,
                translated.revision,
                { model: tab.model, providerType: tab.providerType },
                true,
              ),
            ),
          };
        }
        if (change.type === 'message.upserted')
          return {
            ...change,
            message: withQuestionResults(change.message),
          };
        if (
          change.type !== 'tab.metadata_patched' ||
          change.patch.model === undefined
        )
          return change;
        const shown = shownTabModel(
          entry.scope,
          change.tabId,
          translated.revision,
          {
            model: change.patch.model ?? undefined,
            providerType: tabModelState(entry.scope, change.tabId).reported
              ?.choice.providerType,
          },
          true,
        );
        return {
          ...change,
          patch: {
            ...change.patch,
            model: shown.model ?? null,
            ...(shown.providerType === undefined
              ? {}
              : { providerType: shown.providerType }),
          },
        };
      }),
      baseRevision: toStoreRevision(entry.scope, translated.baseRevision),
      revision,
    };
    revisions.set(
      scopeKey(entry.scope),
      Math.max(revisions.get(scopeKey(entry.scope)) ?? 0, event.revision),
    );
    const shown =
      questions.get(scopeKey(entry.scope)) ??
      new Map<string, PendingQuestion>();
    for (const change of event.changes)
      if (
        (change.type === 'pending_question.upserted' ||
          change.type === 'pending_question.removed') &&
        event.revision > (questionsReadAt.get(scopeKey(entry.scope)) ?? 0)
      ) {
        applyQuestionChange(shown, change);
        for (const during of questionReads.get(scopeKey(entry.scope)) ?? [])
          during.push({ revision: event.revision, change });
      }
    questions.set(scopeKey(entry.scope), shown);
    if (event.changes.length > 0 || event.revision > event.baseRevision)
      emit(event);
    refreshStarting(entry.scope);
    refreshFollowers();
  }

  function scheduleReopen(entry: ScopeStream, epoch: number): void {
    if (entry.closed || entry.epoch !== epoch || entry.reopenTimer !== null)
      return;
    entry.reopenTimer = setTimeout(() => {
      entry.reopenTimer = null;
      if (!entry.closed && entry.epoch === epoch) void open(entry);
    }, reopenDelayMs);
  }

  async function applyFrame(
    entry: ScopeStream,
    frame: unknown,
  ): Promise<boolean> {
    if (!isRecord(frame) || frame.kind !== 'item') return false;
    noteScopeChange(entry.scope);
    await apply(entry, frame.item);
    if (frame.cursor !== undefined) {
      entry.cursor = frame.cursor;
      cursors.set(scopeKey(entry.scope), frame.cursor);
    }
    return true;
  }

  async function pump(
    entry: ScopeStream,
    opened: CoreCoworkStream,
    epoch: number,
  ): Promise<void> {
    let after: 'reopen' | 'resync' | 'stop' = 'reopen';
    try {
      for (;;) {
        const next = await opened.next();
        if (entry.closed || entry.epoch !== epoch || next.done) break;
        if (await applyFrame(entry, next.value)) continue;
        const frame = next.value;
        if (isRecord(frame) && isSnapshotRequired(frame.error))
          after = 'resync';
        else if (isTerminalEnd(frame)) {
          after = 'stop';
          if (endedNotFound(frame)) taskDeleted(entry.scope);
        }
        break;
      }
    } finally {
      void opened.close();
      if (entry.stream === opened) entry.stream = null;
      if (after === 'resync') void resync(entry, epoch);
      else if (after === 'reopen') scheduleReopen(entry, epoch);
    }
  }

  async function resync(entry: ScopeStream, epoch: number): Promise<void> {
    const key = scopeKey(entry.scope);
    entry.cursor = null;
    cursors.delete(key);
    try {
      const snapshot = await stateOf(entry.scope, false);
      if (entry.closed || entry.epoch !== epoch) return;
      entry.cursor = cursors.get(key) ?? null;
      for (const storeChatId of readChats.get(key) ?? [])
        void readChatTasks(entry.scope, ids.chatToCore(storeChatId));
      emit({
        schemaVersion: 1,
        eventId: `web-core-resync:${key}:${snapshot.revision}:${newId()}`,
        occurredAt: new Date().toISOString(),
        projectId: entry.scope.projectId,
        worktreeId: entry.scope.worktreeId,
        baseRevision: -1,
        revision: snapshot.revision,
        changes: [],
      });
    } catch (error) {
      reportClientAppError(error);
    }
    scheduleReopen(entry, epoch);
  }

  async function open(entry: ScopeStream): Promise<void> {
    if (isCloudTaskDeleted(entry.scope)) return;
    if (isTaskBeingCreated(entry.scope)) {
      void taskCreated(entry.scope).then(() => {
        if (!entry.closed && streams.get(scopeKey(entry.scope)) === entry)
          void open(entry);
      });
      return;
    }
    entry.epoch += 1;
    const epoch = entry.epoch;
    const previous = entry.stream;
    entry.stream = null;
    if (previous !== null) void previous.close();
    entry.opening = true;
    try {
      const opened = await invoker()
        .openStream('core.chat.events', {
          scope: {
            projectId: bareId(entry.scope.projectId),
            worktreeId: bareId(entry.scope.worktreeId),
          },
          cursor: entry.cursor ?? null,
        })
        .finally(() => {
          if (entry.epoch === epoch) entry.opening = false;
        });
      if (entry.closed || entry.epoch !== epoch) {
        void opened.close();
        return;
      }
      entry.stream = opened;
      void pump(entry, opened, epoch).catch((error: unknown) => {
        reportClientAppError(error);
        scheduleReopen(entry, epoch);
      });
    } catch (error) {
      reportClientAppError(error);
      if (isNotFound(error)) taskDeleted(entry.scope);
      else if (
        error instanceof CoreCoworkRequestError &&
        isSnapshotRequired(error.payload)
      )
        void resync(entry, epoch);
      else if (
        !(error instanceof CoreCoworkRequestError) ||
        !TERMINAL_KINDS.has(error.payload.kind)
      )
        scheduleReopen(entry, epoch);
    }
  }

  function taskRestored(scope: Scope): void {
    const entry = streams.get(scopeKey(scope));
    if (entry === undefined) return;
    const following =
      !entry.closed &&
      (entry.stream !== null || entry.opening || entry.reopenTimer !== null);
    if (following) return;
    entry.closed = false;
    void open(entry);
  }

  function closeStream(entry: ScopeStream): void {
    entry.closed = true;
    entry.epoch += 1;
    if (entry.reopenTimer !== null) clearTimeout(entry.reopenTimer);
    entry.reopenTimer = null;
    const open = entry.stream;
    entry.stream = null;
    if (open !== null) void open.close();
  }

  function setStateScopes(
    declaration: ChatStateScopesDeclaration,
  ): Promise<void> {
    const wanted =
      declaration.kind === 'scopes'
        ? declaration.scopes.filter(
            (scope) =>
              isWebCoreScope(scope.projectId) &&
              isWebCoreScope(scope.worktreeId),
          )
        : [];
    const keys = new Set(wanted.map(scopeKey));
    for (const [key, entry] of streams) {
      if (keys.has(key)) continue;
      closeStream(entry);
      streams.delete(key);
      openedScopes.delete(key);
    }
    for (const scope of wanted) {
      const key = scopeKey(scope);
      if (streams.has(key)) continue;
      const entry: ScopeStream = {
        scope: { projectId: scope.projectId, worktreeId: scope.worktreeId },
        epoch: 0,
        stream: null,
        cursor: cursors.get(key) ?? null,
        reopenTimer: null,
        closed: false,
        opening: false,
      };
      streams.set(key, entry);
      void open(entry);
    }
    return Promise.resolve();
  }

  async function searchTranscript(
    req: ChatTranscriptSearchRequest,
  ): Promise<ChatTranscriptSearchResult> {
    if (req.target?.kind === 'delegation')
      throw webCoreUnavailable('Searching a delegation');
    const found = CoreChatTranscriptSearchResultSchema.safeParse(
      await request('core.chat.transcript.search', {
        scope: { ...bareScope(req), chatId: ids.chatToCore(req.chatId) },
        query: req.query,
      }),
    );
    if (!found.success) throw new WebCoreTranslationError('transcript search');
    return {
      totalCount: found.data.totalCount,
      matches: found.data.matches.map((match) => ({
        messageId: ids.messageToStore(match.messageId),
        turnId: ids.messageToStore(match.turnId),
        count: match.count,
        ...(match.renderMessageId === undefined
          ? {}
          : { renderMessageId: ids.messageToStore(match.renderMessageId) }),
      })),
    };
  }

  async function getTranscriptPage(
    req: ChatTranscriptPageRequest,
  ): Promise<TranscriptPage> {
    if (
      req.target?.kind === 'delegation' ||
      req.archivedContainerId !== undefined ||
      req.standaloneHistory === true ||
      req.turnId !== undefined
    )
      throw webCoreUnavailable('This transcript view');
    const key = scopeKey(req);
    readChats.set(key, (readChats.get(key) ?? new Set()).add(req.chatId));
    if (isTaskBeingCreated(req) || isCloudChatDeleted(req, req.chatId))
      return translateTranscriptPage(
        { messages: [], totalMessages: 0, transcriptRevision: 0 },
        ids,
      );
    if (req.before === undefined)
      void readChatTasks(req, ids.chatToCore(req.chatId));
    const chatId = ids.chatToCore(req.chatId);
    const ahead =
      req.before === undefined && req.transcriptRevision === undefined
        ? takePageAhead(req, chatId)
        : undefined;
    const page = await readPage(
      req,
      chatId,
      {
        ...(req.before === undefined ? {} : { before: req.before }),
        ...(req.transcriptRevision === undefined
          ? {}
          : { transcriptRevision: req.transcriptRevision }),
      },
      ahead,
    );
    publishUsage(req, req.chatId);
    return page;
  }

  function setSettingsChoice(
    req: Scope & { readonly chatId: string },
    choice: TabSettingsChoice,
  ): void {
    const key = scopeKey(req);
    const choices = tabChoices.get(key) ?? {};
    const next = new Map(choices.settings);
    next.set(req.chatId, choice);
    tabChoices.set(key, { ...choices, settings: next });
  }

  function toggleThinkingLevel(req: ThinkingLevelToggleRequest): Promise<void> {
    if (!isServedThinkingLevel(req.level))
      return Promise.reject(webCoreUnavailable('This thinking level'));
    setSettingsChoice(req, { thinkingLevel: req.level });
    return Promise.resolve();
  }

  function toggleCodexFastMode(req: CodexFastModeToggleRequest): Promise<void> {
    if (req.speed === 'ultrafast')
      return Promise.reject(webCoreUnavailable('Ultra fast'));
    setWebCoreFastMode(
      req.chatId,
      req.speed === undefined ? req.enabled : req.speed === 'fast',
    );
    return Promise.resolve();
  }

  function setReadChoice(
    key: string,
    tabId: string,
    read: TabReadChoice | null,
  ): void {
    const choices = tabChoices.get(key) ?? {};
    const next = new Map(choices.read);
    if (read === null) next.delete(tabId);
    else next.set(tabId, read);
    tabChoices.set(key, { ...choices, read: next });
  }

  function rememberTabChoice(req: ChatCommandRequest): void {
    const key = scopeKey(req);
    const choices = tabChoices.get(key) ?? {};
    switch (req.command.type) {
      case 'chat.activate_tab':
        tabChoices.set(key, { ...choices, activeTabId: req.command.tabId });
        return;
      case 'chat.reorder_tabs':
        tabChoices.set(key, { ...choices, order: [...req.command.tabIds] });
        return;
      case 'chat.mark_read':
        setReadChoice(key, req.command.chatId, {
          unread: false,
          unreadMarkedManually: false,
        });
        return;
      case 'chat.mark_unread':
        setReadChoice(key, req.command.chatId, {
          unread: true,
          unreadMarkedManually: req.command.manual === true,
        });
        return;
      case 'chat.dismiss_attention': {
        const read = choices.read?.get(req.command.chatId);
        setReadChoice(key, req.command.chatId, {
          unread: read?.unread ?? false,
          unreadMarkedManually: read?.unreadMarkedManually ?? false,
          attentionDismissedAt: Date.now(),
        });
        return;
      }
      default:
        return;
    }
  }

  async function applyCommand(
    scope: Scope,
    change: ChatCommandRequest['command'],
  ): Promise<void> {
    const result = await command({
      schemaVersion: 1,
      commandId: newId(),
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      command: change,
    });
    if (result.outcome !== 'applied' && result.outcome !== 'already_applied')
      throw new Error(
        result.reason ?? `The web core did not apply ${change.type}.`,
      );
  }

  function keepFileTab(
    req: ChatCommandRequest,
  ): Promise<ChatCommandResult> | undefined {
    const key = scopeKey(req);
    const choices = tabChoices.get(key) ?? {};
    const fileTabs = choices.fileTabs ?? [];
    const isFileTab = (tabId: string): boolean =>
      fileTabs.some((tab) => tab.id === tabId);
    const keep = (
      next: readonly PersistedChatTab[],
      activeTabId?: string,
    ): Promise<ChatCommandResult> => {
      tabChoices.set(key, {
        ...choices,
        fileTabs: next,
        ...(activeTabId === undefined ? {} : { activeTabId }),
      });
      return Promise.resolve({
        commandId: req.commandId,
        revision: revisions.get(key) ?? 0,
        outcome: 'applied',
      });
    };
    const change = req.command;
    switch (change.type) {
      case 'chat.create_file_tab':
        return keep(
          [
            ...fileTabs.filter((tab) => tab.id !== change.tabId),
            createPersistedFileTab({
              id: change.tabId,
              filePath: change.filePath,
              createdAt: new Date().toISOString(),
              ...(change.title === undefined ? {} : { title: change.title }),
              ...(change.viewMode === undefined
                ? {}
                : { viewMode: change.viewMode }),
              ...(change.pinned === true ? { pinned: true } : {}),
            }),
          ],
          change.activate === false ? undefined : change.tabId,
        );
      case 'chat.patch_tab_settings':
        return isFileTab(change.tabId)
          ? keep(
              fileTabs.map((tab) =>
                tab.id === change.tabId ? patchFileTab(tab, change.patch) : tab,
              ),
            )
          : undefined;
      case 'chat.close_tab':
        return isFileTab(change.tabId)
          ? keep(fileTabs.filter((tab) => tab.id !== change.tabId))
          : undefined;
      case 'chat.close_tabs': {
        const closing = change.targets.filter((target) =>
          isFileTab(target.tabId),
        );
        if (closing.length === 0) return undefined;
        const kept = keep(
          fileTabs.filter(
            (tab) => !closing.some((target) => target.tabId === tab.id),
          ),
        );
        const rest = change.targets.filter(
          (target) => !isFileTab(target.tabId),
        );
        return rest.length === 0
          ? kept
          : command({ ...req, command: { ...change, targets: rest } });
      }
      default:
        return undefined;
    }
  }

  async function command(req: ChatCommandRequest): Promise<ChatCommandResult> {
    const fileTab = keepFileTab(req);
    if (fileTab !== undefined) return fileTab;
    if (req.command.type === 'chat.patch_tab_settings') {
      const level = req.command.patch.thinkingLevel;
      if (level !== undefined && isServedThinkingLevel(level))
        setSettingsChoice(
          { ...req, chatId: req.command.tabId },
          { thinkingLevel: level },
        );
    }
    const plan = planCommand(req, ids);
    if (plan.kind === 'unavailable') throw webCoreUnavailable(plan.what);
    if (plan.kind === 'local') {
      rememberTabChoice(req);
      return {
        commandId: req.commandId,
        revision: revisions.get(scopeKey(req)) ?? 0,
        outcome: 'applied',
      };
    }
    if (plan.kind === 'question') {
      const forget =
        req.command.type === 'chat.answer_question'
          ? rememberAnswer(req, req.command)
          : (): void => undefined;
      await request(plan.request.method, plan.request.params).catch(
        (error: unknown) => {
          forget();
          throw error;
        },
      );
      return {
        commandId: req.commandId,
        revision: revisions.get(scopeKey(req)) ?? 0,
        outcome: 'applied',
      };
    }
    const pick =
      req.command.type === 'chat.set_model'
        ? {
            state: tabModelState(req, req.command.tabId),
            choice: {
              model: req.command.model,
              providerType: req.command.providerType,
            },
          }
        : null;
    if (pick !== null) pick.state.pending = pick.choice;
    const running = runPlan(req, plan.requests).catch((error: unknown) => {
      if (!isNotFound(error)) throw error;
      if (req.command.type === 'chat.create_tab') taskDeleted(req);
      const result: ChatCommandResult = {
        commandId: req.commandId,
        revision: revisions.get(scopeKey(req)) ?? 0,
        outcome: 'not_found',
        ...(error instanceof Error ? { reason: error.message } : {}),
      };
      return { result, coreRevision: 0 };
    });
    if (req.command.type === 'chat.set_model')
      trackSelectionSave(req.command.tabId, running);
    try {
      const { result, coreRevision } = await running;
      const { reported } = pick?.state ?? {};
      const at =
        coreRevision > 0
          ? coreRevision
          : (coreHeads.get(scopeKey(req)) ?? 0) + 0.5;
      if (
        pick !== null &&
        (result.outcome === 'applied' ||
          result.outcome === 'already_applied') &&
        (reported === undefined || reported.revision <= at)
      )
        pick.state.reported = { choice: pick.choice, revision: at };
      return result;
    } finally {
      if (pick !== null && pick.state.pending === pick.choice)
        pick.state.pending = undefined;
    }
  }

  async function runPlan(
    req: ChatCommandRequest,
    requests: readonly CommandRequest[],
  ): Promise<{ result: ChatCommandResult; coreRevision: number }> {
    let result: ChatCommandResult | null = null;
    let revision = 0;
    let coreRevision = 0;
    for (const { method, params } of requests) {
      const next = translateCommandResult(await request(method, params), ids);
      if (next.outcome !== 'applied' && next.outcome !== 'already_applied')
        return {
          result: {
            ...next,
            commandId: req.commandId,
            revision: toStoreRevision(req, next.revision),
          },
          coreRevision: next.revision,
        };
      revision = Math.max(revision, toStoreRevision(req, next.revision));
      coreRevision = Math.max(coreRevision, next.revision);
      result = { ...next, commandId: req.commandId, revision };
    }
    if (result === null) throw webCoreUnavailable(req.command.type);
    if (req.command.type === 'chat.create_tab') {
      const key = scopeKey(req);
      tabChoices.set(key, {
        ...tabChoices.get(key),
        activeTabId: req.command.tabId,
      });
    }
    return { result, coreRevision };
  }

  async function archivesOf(scope: Scope): Promise<ArchivedChatSummary[]> {
    return (await readState(scope)).archives;
  }

  async function archiveTab(
    req: ChatArchiveTabRequest,
  ): Promise<ArchivedChatSummary[]> {
    await applyCommand(req, { type: 'chat.archive_tab', tabId: req.tabId });
    return archivesOf(req);
  }

  async function restoreArchive(
    req: ChatRestoreArchiveRequest,
  ): Promise<ChatRestoreArchiveResponse> {
    await applyCommand(req, {
      type: 'chat.restore_archive',
      archiveEntryId: req.chatId,
    });
    const restored = (await readState(req)).tabsFile.tabs.find(
      (tab) => tab.id === req.chatId,
    );
    if (restored === undefined)
      throw new Error('The restored chat is not in its task.');
    return { tab: restored };
  }

  async function sendOnce(
    target: {
      readonly scope: {
        readonly workspaceId: string;
        readonly worktreeId: string;
      };
      readonly chatId: string;
      readonly commandId: string;
      readonly messageId: string;
      readonly claim: SendClaim;
    },
    params: Record<string, unknown>,
    uncertain: { landed: boolean },
    rebuildWaitUntil = Date.now() + REBUILD_SEND_WAIT_MS,
  ): Promise<unknown> {
    if (webCoreSendAccountLeft(target.messageId))
      throw sendFailure({
        kind: 'failed_precondition',
        message: 'This message was sent from another account.',
        code: 'core.chat.message.accountChanged',
        retry: { kind: 'never' },
      });
    uncertain.landed = true;
    const reply = await invoker().request('core.chat.message.send', params);
    if (reply.ok) {
      uncertain.landed = false;
      unknownWrites.settle(target.commandId);
      return reply.value;
    }
    const { retry, details } = reply.error;
    if (
      retry.kind === 'same_idempotency_key' &&
      isRecord(details) &&
      details.cloudCode === 'cloud-worktree-recovery-in-progress'
    ) {
      uncertain.landed = false;
      if (Date.now() >= rebuildWaitUntil)
        throw new WebCoreSendRefusedError(reply.error);
      const { claim } = target;
      if (!claim.closed && claim.onTurn === null)
        await new Promise<void>((resolve) => {
          const timer = setTimeout(
            resolve,
            Math.max(
              0,
              Math.min(retry.delayMs ?? 2_000, rebuildWaitUntil - Date.now()),
            ),
          );
          claim.wake = (): void => {
            clearTimeout(timer);
            resolve();
          };
        });
      claim.wake = null;
      if (claim.closed) throw webCoreUnavailable('The web core');
      if (claim.onTurn !== null || Date.now() >= rebuildWaitUntil)
        throw new WebCoreSendRefusedError(reply.error);
      return sendOnce(target, params, uncertain, rebuildWaitUntil);
    }
    if (
      retry.kind !== 'same_request' &&
      !unknownWrites.unknown(target.commandId, reply.error)
    ) {
      uncertain.landed = false;
      throw sendFailure(reply.error);
    }
    const receipt = CoreChatSendReceiptResultSchema.safeParse(
      await request('core.chat.send.receipt', {
        scope: { ...target.scope, chatId: target.chatId },
        commandId: target.commandId,
      }),
    );
    if (!receipt.success)
      throw new Error('The web core returned an invalid send receipt.');
    if (receipt.data.outcome === 'matched') {
      uncertain.landed = false;
      unknownWrites.settle(target.commandId);
      return receipt.data.receipt;
    }
    if (receipt.data.outcome === 'conflict')
      throw new Error('This send conflicts with an earlier one.');
    unknownWrites.markUnknown(target.commandId);
    throw new WebCoreSendUnknownError(reply.error);
  }

  async function uploadAttachment(
    target: ChatTarget,
    file: WebCoreAttachmentFile,
  ): ReturnType<WebCoreChatBackendCore['uploadAttachment']> {
    if (options.uploadAttachment === undefined)
      return { ok: false, reason: 'disabled' };
    if (isCloudChatDeleted(target, target.chatId))
      return { ok: false, reason: 'rejected' };
    const created = await taskCreationSettled(target).then(
      () => true,
      () => false,
    );
    if (!created) return { ok: false, reason: 'rejected' };
    const result = await options.uploadAttachment(
      {
        key: qualifiedId(ids.chatToCore(target.chatId)),
        ...bareScope(target),
      },
      { name: file.name, mimeType: file.mediaType, bytes: file.bytes },
    );
    if (!result.ok)
      return result.message === undefined
        ? { ok: false, reason: result.reason }
        : { ok: false, reason: result.reason, message: result.message };
    const filename = result.attachment.filename;
    const absolutePath = cloudAttachmentPath(result.attachmentId, filename);
    rememberCloudAttachmentPreview(absolutePath, {
      filename,
      mediaType: file.mediaType,
      bytes: file.bytes,
    });
    return {
      ok: true,
      attachment: {
        filename,
        absolutePath,
        sizeBytes: file.bytes.byteLength,
      },
    };
  }

  async function readSendReceipt(
    target: ChatTarget,
    commandId: string,
  ): Promise<CloudSendReceiptOutcome> {
    let reply: unknown;
    try {
      reply = await request('core.chat.send.receipt', {
        scope: { ...bareScope(target), chatId: ids.chatToCore(target.chatId) },
        commandId,
      });
    } catch (error) {
      reportClientAppError(error);
      return 'unknown';
    }
    const receipt = CoreChatSendReceiptResultSchema.safeParse(reply);
    if (!receipt.success || receipt.data.outcome === 'conflict')
      return 'unknown';
    if (receipt.data.outcome === 'missing') return 'not_taken';
    return receipt.data.receipt.outcome === 'applied' ||
      receipt.data.receipt.outcome === 'already_applied'
      ? 'taken'
      : 'refused';
  }

  async function supersedeSend(
    target: ChatTarget,
    commandId: string,
  ): Promise<CloudSendSupersedeOutcome> {
    let reply: unknown;
    for (let attempt = 1; ; attempt += 1) {
      try {
        reply = await request('core.chat.send.supersede', {
          scope: bareScope(target),
          chatId: ids.chatToCore(target.chatId),
          commandId,
        });
        break;
      } catch (error) {
        if (error instanceof CoreCoworkRequestError) {
          const { kind, code, retry } = error.payload;
          if (kind === 'not_found') return 'gone';
          if (code === 'core.chat.send.supersede.invalidState')
            return 'chatUnfenced';
          if (kind === 'capability_unavailable') return 'unfenced';
          if (retry.kind === 'same_request' && attempt < SUPERSEDE_ATTEMPTS) {
            await delay(
              Math.min(
                retry.delayMs ?? SUPERSEDE_BACKOFF_MS * attempt,
                SUPERSEDE_MAX_DELAY_MS,
              ),
            );
            continue;
          }
        }
        reportClientAppError(error);
        return 'unknown';
      }
    }
    const result = CoreChatSendSupersedeResultSchema.safeParse(reply);
    return result.success ? result.data.outcome : 'unknown';
  }

  async function forkChat(
    target: ChatTarget,
    claimId: string,
  ): Promise<CloudForkOutcome> {
    let reply: unknown;
    try {
      reply = await request('core.chat.fork', {
        projectId: bareId(target.projectId),
        worktreeId: bareId(target.worktreeId),
        commandId: claimId,
        action: {
          type: 'chat.fork_tab',
          sourceTabId: ids.chatToCore(target.chatId),
          targetTabId: claimId,
        },
        _meta: { idempotencyKey: claimId },
      });
    } catch (error) {
      if (
        error instanceof CoreCoworkRequestError &&
        !UNSETTLED_ERROR_KINDS.has(error.payload.kind) &&
        !unknownWrites.unknown(claimId, error.payload)
      )
        return {
          kind: 'refused',
          reason: error.payload.code ?? error.payload.kind,
        };
      reportClientAppError(error);
      unknownWrites.markUnknown(claimId);
      return { kind: 'unknown' };
    }
    const receipt = CoreChatCommandReceiptSchema.safeParse(reply);
    if (!receipt.success) {
      unknownWrites.markUnknown(claimId);
      return { kind: 'unknown' };
    }
    const { outcome, entityId } = receipt.data;
    unknownWrites.settle(claimId);
    if (
      (outcome === 'applied' || outcome === 'already_applied') &&
      entityId !== undefined
    )
      return { kind: 'forked', taskId: entityId };
    return { kind: 'refused', reason: outcome };
  }

  function sendAttachments(
    req: ChatSendMessageRequest,
  ): { attachmentId: string }[] | undefined {
    const paths = req.attachmentPaths ?? [];
    if (paths.length === 0) return undefined;
    if ((req.attachmentPromptContexts?.length ?? 0) > 0)
      throw webCoreUnavailable('This kind of attachment');
    const ids = paths.map(cloudAttachmentIdOfPath);
    if (ids.some((id) => id === null))
      throw webCoreUnavailable('Attaching a file from this computer');
    if (ids.length > CLOUD_ATTACHMENTS_MAX_PER_MESSAGE)
      throw new Error(CLOUD_ATTACHMENT_LIMIT_MESSAGE);
    return ids.flatMap((attachmentId) =>
      attachmentId === null ? [] : [{ attachmentId }],
    );
  }

  async function sendMessage(
    req: ChatSendMessageRequest,
  ): Promise<ChatSendMessageResult> {
    const press = claimCloudSend(req.userMessageId);
    const commandId = claimCloudSendCommand(req.userMessageId) ?? newId();
    try {
      return await sendMessageInOrder(req, press, commandId);
    } finally {
      releaseWebCoreSendAccount(req.userMessageId);
      if (press !== undefined) settleCloudSend(press);
    }
  }

  async function sendMessageInOrder(
    req: ChatSendMessageRequest,
    press: CloudSendPress | undefined,
    commandId: string,
  ): Promise<ChatSendMessageResult> {
    if ((req.fileReferences?.length ?? 0) > 0)
      throw webCoreUnavailable('File mentions');
    const attachments = sendAttachments(req);
    if (req.planMode === true) throw webCoreUnavailable('Plan mode');
    const chatId = ids.chatToCore(req.chatId);
    const turns = turnsFor(req);
    noteScopeChange(req);
    const claim = openClaim(
      req,
      chatId,
      press?.sequence ?? nextCloudSendSequence(),
    );
    const uncertain = { landed: false };
    let claimed: ClaimedTurn = { kind: 'none' };
    try {
      const created = await taskCreationSettled(req).then(
        () => true,
        () => false,
      );
      if (!created)
        throw new Error(
          "The cloud task this message was sent to wasn't created.",
        );
      await selectionSaveSettled(req.chatId);
      const modelConfig = sendModelConfig(
        req.modelConfig?.thinkingLevel ?? req.thinkingLevel,
        options.modelOption?.(req.projectId, req.model),
        useWebCoreFastModeStore.getState().byChat[req.chatId],
      );
      const scope = bareScope(req);
      const boundPrincipal = webCoreSendBinding(req.userMessageId);
      let settle = (): void => undefined;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const inFlight = sending.get(chatId) ?? new Set<Promise<void>>();
      sending.set(chatId, inFlight.add(settled));
      let receipt: ReturnType<typeof CoreChatCommandReceiptSchema.parse>;
      try {
        if (press !== undefined) await whenCloudSendMayPost(press);
        const parsed = CoreChatCommandReceiptSchema.safeParse(
          await sendOnce(
            {
              scope,
              chatId,
              commandId,
              messageId: req.userMessageId,
              claim,
            },
            {
              scope,
              commandId,
              chatId,
              messageId: req.userMessageId,
              text: req.text,
              ...(attachments === undefined ? {} : { attachments }),
              ...(modelConfig === undefined ? {} : { modelConfig }),
              ...(boundPrincipal === undefined
                ? {}
                : {
                    expectedPrincipalId: boundPrincipal,
                    revision: CORE_CHAT_MESSAGE_SEND_ACCOUNT_BOUND_REVISION,
                  }),
              _meta: { idempotencyKey: commandId },
            },
            uncertain,
          ),
        );
        if (!parsed.success) {
          uncertain.landed = true;
          throw new Error('The web core returned an invalid send receipt.');
        }
        receipt = parsed.data;
        releaseWebCoreSend(req.userMessageId);
        if (receipt.messageId !== undefined) {
          remember(receipt.messageId, req.userMessageId);
          renameQueuedPrompt(req, receipt.messageId, req.userMessageId);
        }
      } finally {
        if (press !== undefined) settleCloudSend(press);
        inFlight.delete(settled);
        if (inFlight.size === 0) sending.delete(chatId);
        settle();
      }
      const { outcome, reason, entityId } = receipt;
      if (outcome !== 'applied' && outcome !== 'already_applied')
        throw new Error(reason ?? 'The web core did not accept the message.');
      options.onWorkspaceFilesChanged?.({
        projectId: req.projectId,
        worktreeId: req.worktreeId,
      });
      claimed =
        entityId === undefined
          ? { kind: 'unnamed' }
          : claim.reported.has(entityId) &&
              turns.active.get(chatId) !== entityId
            ? { kind: 'none' }
            : { kind: 'named', turnId: entityId };
      const startsPending =
        claimed.kind === 'named' && !turns.active.has(chatId);
      if (claimed.kind === 'named' && startsPending) {
        turns.pending.set(chatId, claimed.turnId);
        sendSequence += 1;
        turns.pendingAt.set(chatId, sendSequence);
      }
      if (claimed.kind === 'unnamed') markUncertain(turns, chatId);
      closeClaim(req, chatId, claim, claimed);
      if (startsPending) refreshFollowers();
      return {};
    } catch (error) {
      if (uncertain.landed) {
        claimed = { kind: 'unknown' };
        markUncertain(turns, chatId);
        if (!(error instanceof WebCoreSendUnknownError))
          throw new WebCoreSendUnknownError(
            error instanceof CoreCoworkRequestError
              ? error.payload
              : {
                  kind: 'unavailable',
                  message: 'The send may have landed.',
                  retry: { kind: 'never' },
                },
          );
      }
      throw error;
    } finally {
      closeClaim(req, chatId, claim, claimed);
    }
  }

  function markUncertain(turns: ChatTurns, chatId: string): void {
    if (turns.active.has(chatId)) return;
    sendSequence += 1;
    turns.uncertain.set(chatId, sendSequence);
  }

  async function readActiveTurn(
    scope: Scope,
    chatId: string,
  ): Promise<string | null> {
    const turns = turnsFor(scope);
    const reportsAtRead = turns.reports.get(chatId) ?? 0;
    const parsed = CoreChatSnapshotGetResultSchema.safeParse(
      await request('core.chat.snapshot.get', {
        scope: bareScope(scope),
        chatId,
      }),
    );
    if (!parsed.success)
      throw new Error('The web core returned an invalid chat snapshot.');
    if ((turns.reports.get(chatId) ?? 0) !== reportsAtRead)
      return turns.active.get(chatId) ?? null;
    const named = parsed.data.runtimeByChatId[chatId]?.activeTurnId ?? null;
    const turnId =
      named !== null && reportedEnded(turns, chatId, named) ? null : named;
    if (turnId !== null) turns.active.set(chatId, turnId);
    return turnId;
  }

  function stopTarget(
    req: ChatCancelRequest,
    chatId: string,
  ): Pick<StopInFlight, 'turnId' | 'claim'> {
    const turns = turnsFor(req);
    const runs = turnRuns(req, chatId);
    const active = turns.active.get(chatId);
    const live = turns.live.get(chatId);
    const pending = turns.pending.get(chatId);
    const claim = claims.get(claimKey(req, chatId))?.[0];
    const choice = chooseStopTarget({
      ...(live === undefined
        ? {}
        : {
            live: {
              turnId: live.turnId,
              current: active === live.turnId,
              runs,
              ended: reportedEnded(turns, chatId, live.turnId),
            },
          }),
      ...(pending === undefined
        ? {}
        : {
            pending: {
              turnId: pending,
              ended: reportedEnded(turns, chatId, pending),
              replaced:
                live !== undefined &&
                live.turnId !== pending &&
                live.at > (turns.pendingAt.get(chatId) ?? 0),
            },
          }),
      ...(claim === undefined ? {} : { claim }),
      ...(active === undefined || active === live?.turnId
        ? {}
        : {
            snapshotOnly: {
              turnId: active,
              runs,
              ended: reportedEnded(turns, chatId, active),
            },
          }),
    });
    switch (choice.kind) {
      case 'claim':
        return { turnId: undefined, claim: choice.claim };
      case 'none':
        return { turnId: undefined, claim: undefined };
      default:
        return { turnId: choice.turnId, claim: undefined };
    }
  }

  function cancel(
    req: ChatBackendCancelRequest,
  ): Promise<ChatBackendCancelResult> {
    return stopAt(req, stopTarget(req, ids.chatToCore(req.chatId)));
  }

  async function stopAt(
    req: ChatBackendCancelRequest,
    target: Pick<StopInFlight, 'turnId' | 'claim'>,
  ): Promise<ChatBackendCancelResult> {
    const chatId = ids.chatToCore(req.chatId);
    const key = claimKey(req, chatId);
    const attempt = req.attempt ?? 0;
    const inFlight = stops.get(key) ?? [];
    const joined = inFlight.find(
      (each) =>
        (each.attempt === attempt || !each.sent) &&
        (target.turnId !== undefined
          ? each.turnId === target.turnId
          : target.claim !== undefined
            ? each.claim === target.claim
            : each.turnId === undefined && each.claim === undefined),
    );
    if (joined !== undefined) return joined.promise;
    const entry: StopInFlight = {
      ...target,
      attempt,
      sent: false,
      promise: Promise.resolve({}),
    };
    entry.promise = stopTurn(req, chatId, entry);
    stops.set(key, [...inFlight, entry]);
    try {
      return await entry.promise;
    } finally {
      const left = (stops.get(key) ?? []).filter((each) => each !== entry);
      if (left.length === 0) stops.delete(key);
      else stops.set(key, left);
    }
  }

  async function stopTurn(
    req: ChatCancelRequest,
    chatId: string,
    entry: StopInFlight,
  ): Promise<ChatBackendCancelResult> {
    const runs = turnRuns(req, chatId);
    if (entry.turnId !== undefined)
      return cancelTurn(req, chatId, entry.turnId, entry);
    const claim = entry.claim;
    if (claim !== undefined)
      return new Promise<ChatBackendCancelResult>((resolve) => {
        claim.onTurn = (turn): void => {
          if (turn.kind === 'named') entry.turnId = turn.turnId;
          resolve(stopClaimedTurn(req, chatId, turn, entry));
        };
        claim.wake?.();
      });
    if (turnsFor(req).uncertain.has(chatId)) {
      const named = await readActiveTurn(req, chatId);
      return named === null
        ? { outcome: 'not_stopped' }
        : cancelTurn(req, chatId, named, entry);
    }
    if (!runs) return { outcome: 'turn_not_active' };
    const turnId = await readActiveTurn(req, chatId);
    return turnId === null
      ? { outcome: 'turn_not_active' }
      : cancelTurn(req, chatId, turnId, entry);
  }

  async function stopClaimedTurn(
    req: ChatCancelRequest,
    chatId: string,
    turn: ClaimedTurn,
    entry: StopInFlight,
  ): Promise<ChatBackendCancelResult> {
    switch (turn.kind) {
      case 'named':
        return cancelTurn(req, chatId, turn.turnId, entry);
      case 'none':
        return { outcome: 'turn_not_active' };
      case 'unknown':
        return { outcome: 'not_stopped' };
      case 'unnamed': {
        const turnId = await readActiveTurn(req, chatId);
        return turnId === null
          ? { outcome: 'not_stopped' }
          : cancelTurn(req, chatId, turnId, entry);
      }
    }
  }

  async function cancelTurn(
    req: ChatCancelRequest,
    chatId: string,
    turnId: string,
    entry: StopInFlight,
  ): Promise<ChatBackendCancelResult> {
    const turns = turnsFor(req);
    entry.sent = true;
    try {
      await request('core.chat.turn.cancel', {
        chatId,
        turnId,
        reason: 'user',
      });
    } catch (error) {
      if (
        error instanceof CoreCoworkRequestError &&
        error.payload.kind === 'not_found'
      ) {
        if (turns.active.get(chatId) === turnId) turns.active.delete(chatId);
        if (turns.live.get(chatId)?.turnId === turnId)
          turns.live.delete(chatId);
        if (turns.pending.get(chatId) === turnId) dropPending(turns, chatId);
        turns.refused.set(chatId, turnId);
        refreshStarting(req);
        void refreshEndedTurn(
          { projectId: req.projectId, worktreeId: req.worktreeId },
          req.chatId,
        );
        return { outcome: 'turn_not_active' };
      }
      reportClientAppError(error);
      return { outcome: 'not_stopped' };
    }
    return { outcome: 'stop_requested' };
  }

  function closeAll(): void {
    sandboxRevisions.clear();
    heldSandboxes.clear();
    live.closeAll();
    approvals.closeAll();
    for (const [key, ahead] of [...readAheads]) dropReadAhead(key, ahead);
    for (const kept of pagesAhead.values()) clearTimeout(kept.timer);
    pagesAhead.clear();
    answers.clear();
    usageShown.clear();
    pageReads.clear();
    eventWrites.clear();
    meteredScopes.clear();
    unfollowCatalog?.();
    unfollowCatalog = null;
    for (const entry of streams.values()) closeStream(entry);
    streams.clear();
    openedScopes.clear();
    cursors.clear();
    turnsByScope.clear();
    sending.clear();
    for (const open of claims.values())
      for (const claim of open) {
        claim.closed = true;
        claim.onTurn?.({ kind: 'unknown' });
        claim.wake?.();
      }
    claims.clear();
    stops.clear();
    for (const { scope, chatIds } of startingByScope.values())
      for (const chatId of chatIds) publishStarting(scope, chatId, false);
    startingByScope.clear();
    handoffsByScope.clear();
    tabModels.clear();
    coreHeads.clear();
    editHoldGeneration += 1;
    queueRereadGeneration += 1;
    for (const waits of queueRereadWaits.values())
      for (const wait of waits) wait.close();
    queueRereadWaits.clear();
    editRevisions.clear();
    editSaves.clear();
    for (const [key, hold] of editHolds) {
      clearTimeout(hold.renewTimer);
      releaseEditHold(hold.entry, hold.acquisitionId);
      editHolds.delete(key);
    }
  }

  const queueKey = (scope: Scope, storeChatId: string): string =>
    `${scopeKey(scope)}|${storeChatId}`;

  function rememberQueue(
    scope: Scope,
    covered: readonly string[],
    queue: readonly ChatQueueUpdatedEvent[],
  ): ChatQueueUpdatedEvent[] {
    const read = new Map(queue.map((entry) => [entry.chatId, entry]));
    const changed: ChatQueueUpdatedEvent[] = [];
    for (const chatId of new Set([...covered, ...read.keys()])) {
      const entry = read.get(chatId) ?? {
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
        chatId,
        queue: [],
      };
      const key = queueKey(scope, chatId);
      const before = queuedEntries.get(key);
      const after = new Map(
        entry.queue.map((row) => [row.id, row.revision] as const),
      );
      if (after.size === 0) {
        queuedEntries.delete(key);
        queueRows.delete(key);
      } else {
        queuedEntries.set(key, after);
        queueRows.set(key, entry);
      }
      if (
        before === undefined
          ? after.size > 0
          : before.size !== after.size ||
            [...after].some(([id, revision]) => before.get(id) !== revision)
      )
        changed.push(entry);
    }
    return changed;
  }

  function noteQueuedIds(
    scope: Scope,
    storeChatId: string,
    queued: readonly unknown[],
  ): boolean {
    const key = queueKey(scope, storeChatId);
    const named = queued.map(String).join('\n');
    const moved = (queuedIds.get(key) ?? '') !== named;
    if (named === '') queuedIds.delete(key);
    else queuedIds.set(key, named);
    return moved;
  }

  function queueMoves(
    scope: Scope,
    changes: ReturnType<typeof parseEventItem>['changes'],
  ): string[] {
    const moved: string[] = [];
    for (const change of changes) {
      if (change.type !== 'runtime.patched') continue;
      const chatId = ids.chatToStore(change.chatId);
      const queued = change.runtime.queuedMessageIds;
      const differs = noteQueuedIds(scope, chatId, queued);
      const held = queuedEntries.has(queueKey(scope, chatId));
      if (differs || held !== queued.length > 0) moved.push(chatId);
    }
    return moved;
  }

  function newerQueue(key: string, version: QueueVersion): boolean {
    const held = queueVersions.get(key);
    if (
      held === undefined ||
      held.sessionId !== version.sessionId ||
      held.stateVersion === undefined ||
      version.stateVersion === undefined
    )
      return true;
    return BigInt(version.stateVersion) >= BigInt(held.stateVersion);
  }

  function takeSnapshotQueues(
    scope: Scope,
    value: unknown,
  ): ChatQueueUpdatedEvent[] {
    const parsed = CoreChatSnapshotGetResultSchema.safeParse(value);
    if (!parsed.success) return [];
    const started =
      typeof value === 'object' && value !== null
        ? (snapshotReadStarts.get(value) ?? 0)
        : 0;
    for (const coreChatId of [
      parsed.data.tabs.activeTabId,
      ...Object.keys(parsed.data.runtimeByChatId),
    ])
      for (const wait of [
        ...(queueRereadWaits.get(
          queueKey(scope, ids.chatToStore(coreChatId)),
        ) ?? []),
      ])
        if (wait.since < started) wait.land();
    const opened = parsed.data.tabs.activeTabId;
    if (parsed.data.sandbox != null && opened.length > 0)
      takeSnapshotSandbox(
        scope,
        opened,
        parsed.data.sandbox,
        parsed.data.revision,
      );
    const changed: ChatQueueUpdatedEvent[] = [];
    for (const [coreChatId, runtime] of Object.entries(
      parsed.data.runtimeByChatId,
    )) {
      const chatId = ids.chatToStore(coreChatId);
      const key = queueKey(scope, chatId);
      const summary = parsed.data.queue.find(
        (each) => each.chatId === coreChatId,
      );
      const version: QueueVersion = {
        sessionId: summary?.sessionId ?? parsed.data.sessionId,
        stateVersion: summary?.stateVersion,
      };
      if (!newerQueue(key, version)) continue;
      queueVersions.set(key, version);
      changed.push(
        ...rememberQueue(
          scope,
          [chatId],
          translateQueue(summary === undefined ? [] : [summary], scope, ids),
        ),
      );
      noteQueuedIds(scope, chatId, runtime.queuedMessageIds);
      if (runtime.queuedEditHold === true) editHoldChats.add(key);
      else editHoldChats.delete(key);
    }
    return changed;
  }

  function renameQueuedPrompt(
    scope: Scope & { readonly chatId: string },
    coreMessageId: string,
    storeMessageId: string,
  ): void {
    const key = queueKey(scope, scope.chatId);
    const held = queueRows.get(key);
    if (
      held === undefined ||
      !held.queue.some((row) => row.supersedesUserMessageId === coreMessageId)
    )
      return;
    const renamed: ChatQueueUpdatedEvent = {
      ...held,
      queue: held.queue.map((row) =>
        row.supersedesUserMessageId === coreMessageId
          ? { ...row, supersedesUserMessageId: storeMessageId }
          : row,
      ),
    };
    queueRows.set(key, renamed);
    for (const listener of queueListeners) listener(renamed);
  }

  function heldQueue(scope: Scope): ChatQueueUpdatedEvent[] {
    const prefix = `${scopeKey(scope)}|`;
    return [...queueRows].flatMap(([key, entry]) =>
      key.startsWith(prefix) ? [entry] : [],
    );
  }

  function readChatSnapshot(
    scope: Scope,
    storeChatId: string,
  ): Promise<unknown> {
    return request('core.chat.snapshot.get', {
      scope: bareScope(scope),
      chatId: ids.chatToCore(storeChatId),
    });
  }

  async function refreshQueue(
    scope: Scope,
    storeChatId: string,
    quiet = false,
  ): Promise<boolean> {
    const key = queueKey(scope, storeChatId);
    const inFlight = queueReads.get(key);
    if (inFlight !== undefined) {
      inFlight.again = true;
      if (!quiet) inFlight.report = true;
      return inFlight.done;
    }
    let settled: (read: boolean) => void = () => undefined;
    const state = {
      again: true,
      report: !quiet,
      done: new Promise<boolean>((resolve) => {
        settled = resolve;
      }),
    };
    queueReads.set(key, state);
    let read = false;
    try {
      while (state.again) {
        state.again = false;
        const value = await readChatSnapshot(scope, storeChatId);
        for (const event of takeSnapshotQueues(scope, value))
          for (const listener of queueListeners) listener(event);
      }
      read = true;
    } catch (error) {
      queuedIds.delete(key);
      if (state.report) reportClientAppError(error);
    } finally {
      queueReads.delete(key);
      settled(read);
    }
    return read;
  }

  function rereadQueue(
    scope: Scope,
    storeChatId: string,
    { generation, followed }: QueueRereadFence,
  ): { readonly first: Promise<boolean>; readonly shown: Promise<void> } {
    const followedKey = scopeKey(scope);
    const closed = (): boolean =>
      generation !== queueRereadGeneration ||
      (followed && !streams.has(followedKey));
    const key = queueKey(scope, storeChatId);
    let done = false;
    let markShown = (): void => undefined;
    const shown = new Promise<void>((resolve) => {
      markShown = resolve;
    });
    let wake = (): void => undefined;
    const wait = {
      since: snapshotReadsStarted,
      land: (): void => {
        if (done || closed()) return;
        done = true;
        markShown();
        wake();
      },
      close: (): void => wake(),
    };
    const waits = queueRereadWaits.get(key) ?? new Set();
    waits.add(wait);
    queueRereadWaits.set(key, waits);
    const stop = (): void => {
      waits.delete(wait);
      if (waits.size === 0 && queueRereadWaits.get(key) === waits)
        queueRereadWaits.delete(key);
    };
    let reported = false;
    const readOnce = async (): Promise<boolean> => {
      if (!done && !closed()) {
        const read = await refreshQueue(scope, storeChatId, reported);
        if (!read) reported = true;
      }
      return done;
    };
    const first = readOnce();
    void (async (): Promise<void> => {
      try {
        if (await first) return;
        for (let failed = 1; !done && !closed(); failed += 1) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(
              resolve,
              queueRereadDelayMs(failed, queueRereadMs),
            );
            wake = (): void => {
              clearTimeout(timer);
              resolve();
            };
          });
          if (await readOnce()) return;
        }
      } finally {
        stop();
      }
    })();
    return { first, shown };
  }

  async function getQueue(
    req: ChatQueueSnapshotRequest,
  ): Promise<ChatQueueUpdatedEvent[]> {
    const prefix = `${scopeKey(req)}|`;
    const chats = new Set([
      ids.chatToStore(webCoreLocalId(req.worktreeId) ?? req.worktreeId),
    ]);
    for (const key of [...queuedIds.keys(), ...queuedEntries.keys()])
      if (key.startsWith(prefix)) chats.add(key.slice(prefix.length));
    const reads = await Promise.all(
      [...chats].map((chatId) => readChatSnapshot(req, chatId)),
    );
    for (const value of reads) takeSnapshotQueues(req, value);
    return heldQueue(req);
  }

  function queueEntryCommand(
    req: ChatQueueEntryRequest,
  ): Record<string, unknown> {
    const revision = queuedEntries
      .get(queueKey(req, req.chatId))
      ?.get(req.entryId);
    const commandId = newId();
    return {
      scope: bareScope(req),
      commandId,
      chatId: ids.chatToCore(req.chatId),
      entryId: req.entryId,
      ...(revision === undefined ? {} : { entryRevision: revision }),
      _meta: { idempotencyKey: commandId },
    };
  }

  function appliedQueueReceipt(
    value: unknown,
    action: string,
  ): Record<string, unknown> {
    const receipt = CoreChatCommandReceiptSchema.safeParse(value);
    if (!receipt.success)
      throw new WebCoreTranslationError(`queue ${action} receipt`);
    if (
      receipt.data.outcome !== 'applied' &&
      receipt.data.outcome !== 'already_applied'
    )
      throw new Error(
        receipt.data.reason ??
          `The web core did not ${action} the queued message (${receipt.data.outcome}).`,
      );
    return receipt.data;
  }

  async function queueCommand(
    req: ChatQueueEntryRequest,
    method: string,
    action: 'cancel' | 'run' | 'edit' | 'hold' | 'release',
    extra: Record<string, unknown> = {},
    changesRow = true,
  ): Promise<Record<string, unknown>> {
    let refused = true;
    let reread = false;
    const fence: QueueRereadFence = {
      generation: queueRereadGeneration,
      followed: streams.has(scopeKey(req)),
    };
    try {
      const receipt = appliedQueueReceipt(
        await request(method, { ...queueEntryCommand(req), ...extra }),
        action,
      );
      refused = false;
      return receipt;
    } catch (error) {
      if (
        action !== 'hold' &&
        action !== 'release' &&
        isQueueCommandUnsettled(error)
      ) {
        reread = true;
        const read = rereadQueue(req, req.chatId, fence);
        throw new WebCoreQueueCommandUnsettledError(error.payload, {
          installed: await read.first,
          shown: read.shown,
        });
      }
      throw error;
    } finally {
      if (!reread && (changesRow || refused))
        void refreshQueue(req, req.chatId);
    }
  }

  async function cancelQueued(req: ChatQueueEntryRequest): Promise<void> {
    await queueCommand(req, 'core.chat.queue.entry.cancel', 'cancel');
  }

  async function forceQueued(req: ChatQueueEntryRequest): Promise<void> {
    const chatId = ids.chatToCore(req.chatId);
    const running =
      turnsFor(req).active.get(chatId) ??
      (turnRuns(req, chatId)
        ? ((await readActiveTurn(req, chatId)) ?? undefined)
        : undefined);
    await queueCommand(req, 'core.chat.queue.entry.force', 'run');
    if (running === undefined || turnsFor(req).active.get(chatId) !== running)
      return;
    await stopAt(
      {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      },
      { turnId: running, claim: undefined },
    );
  }

  const editHoldKey = (req: ChatQueueEntryRequest): string =>
    `${queueKey(req, req.chatId)}|${req.entryId}`;

  function dropEditHold(key: string): QueuedEditHold | undefined {
    const hold = editHolds.get(key);
    if (hold === undefined) return undefined;
    clearTimeout(hold.renewTimer);
    editHolds.delete(key);
    return hold;
  }

  function releaseEditHold(
    req: ChatQueueEntryRequest,
    acquisitionId: string,
  ): void {
    void Promise.resolve()
      .then(() =>
        request('core.chat.queue.entry.update', {
          ...queueEntryCommand(req),
          mutation: { kind: 'lock', locked: false, acquisitionId },
        }),
      )
      .catch(reportClientAppError);
  }

  function holdLeaseMs(receipt: Record<string, unknown>): number | null {
    const { expiresAt, serverTime } = receipt;
    if (typeof expiresAt !== 'string' || typeof serverTime !== 'string')
      return null;
    const lease = Date.parse(expiresAt) - Date.parse(serverTime) - 1_000;
    return Number.isFinite(lease) && lease > 0 ? lease : null;
  }

  function renewEditHoldLater(
    req: ChatQueueEntryRequest,
    key: string,
    leaseMs: number,
  ): void {
    const hold = editHolds.get(key);
    if (hold === undefined) return;
    hold.renewTimer = setTimeout(
      () => {
        if (editHolds.get(key) !== hold) return;
        queueCommand(
          req,
          'core.chat.queue.entry.update',
          'hold',
          {
            mutation: {
              kind: 'lock',
              locked: true,
              acquisitionId: hold.acquisitionId,
            },
          },
          false,
        ).then(
          (receipt) => {
            const lease = holdLeaseMs(receipt);
            if (editHolds.get(key) !== hold) return;
            if (lease === null) dropEditHold(key);
            else renewEditHoldLater(req, key, lease);
          },
          (error: unknown) => {
            if (editHolds.get(key) === hold) dropEditHold(key);
            reportClientAppError(error);
          },
        );
      },
      Math.min(EDIT_HOLD_RENEW_MS, leaseMs),
    );
  }

  async function setQueuedEditLock(
    req: ChatQueueSetEditLockRequest,
  ): Promise<void> {
    const key = editHoldKey(req);
    if (!req.locked) {
      editRevisions.delete(key);
      const hold = dropEditHold(key);
      if (hold === undefined) return;
      await queueCommand(
        req,
        'core.chat.queue.entry.update',
        'release',
        {
          mutation: {
            kind: 'lock',
            locked: false,
            acquisitionId: hold.acquisitionId,
          },
        },
        false,
      );
      return;
    }
    const generation = editHoldGeneration;
    const saving = editSaves.get(key);
    if (saving !== undefined) {
      await Promise.allSettled([saving]);
      await refreshQueue(req, req.chatId);
      if (generation !== editHoldGeneration) return;
    }
    if (editHolds.has(key)) return;
    const revision = queuedEntries
      .get(queueKey(req, req.chatId))
      ?.get(req.entryId);
    if (revision === undefined) editRevisions.delete(key);
    else editRevisions.set(key, revision);
    if (!editHoldChats.has(queueKey(req, req.chatId))) return;
    const receipt = await queueCommand(
      req,
      'core.chat.queue.entry.update',
      'hold',
      { mutation: { kind: 'lock', locked: true } },
      false,
    );
    const { acquisitionId } = receipt;
    if (generation !== editHoldGeneration) {
      if (typeof acquisitionId === 'string')
        releaseEditHold(req, acquisitionId);
      throw webCoreUnavailable('The web core');
    }
    const lease = holdLeaseMs(receipt);
    if (typeof acquisitionId !== 'string' || lease === null)
      throw new WebCoreTranslationError('queued edit hold');
    if (editHolds.has(key)) {
      releaseEditHold(req, acquisitionId);
      return;
    }
    editHolds.set(key, {
      entry: {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
        entryId: req.entryId,
      },
      acquisitionId,
      renewTimer: undefined,
    });
    renewEditHoldLater(req, key, lease);
  }

  async function editQueued(req: ChatQueueEditRequest): Promise<void> {
    if ((req.fileReferences?.length ?? 0) > 0)
      throw webCoreUnavailable('File mentions');
    if (
      (req.attachmentPaths?.length ?? 0) > 0 ||
      (req.attachmentPromptContexts?.length ?? 0) > 0
    )
      throw webCoreUnavailable("Changing a queued message's attachments");
    const key = editHoldKey(req);
    const hold = editHolds.get(key);
    const revision = editRevisions.get(key);
    const generation = editHoldGeneration;
    const saved = (async (): Promise<void> => {
      await queueCommand(req, 'core.chat.queue.entry.update', 'edit', {
        ...(revision === undefined ? {} : { entryRevision: revision }),
        mutation: {
          kind: 'edit',
          text: req.text,
          ...(hold === undefined ? {} : { acquisitionId: hold.acquisitionId }),
        },
      });
      if (generation !== editHoldGeneration) return;
      if (editRevisions.get(key) === revision) editRevisions.delete(key);
      if (editHolds.get(key) === hold) dropEditHold(key);
    })();
    editSaves.set(key, saved);
    try {
      await saved;
    } finally {
      if (editSaves.get(key) === saved) editSaves.delete(key);
    }
  }

  function secretRefusal(error: CoreCoworkRequestError): string {
    const { code, details } = error.payload;
    if (code === 'core.chat.secretRequest.signInRequired')
      return 'Log in to provide secrets.';
    if (
      code === 'core.chat.secretRequest.unavailable' ||
      error.payload.kind === 'capability_unavailable'
    )
      return "Secret requests aren't available for your account.";
    if (code === 'core.chat.secretRequest.notFound')
      return 'This request is no longer waiting.';
    const field =
      isRecord(details) && typeof details.field === 'string'
        ? details.field
        : '';
    const reason =
      isRecord(details) && typeof details.reason === 'string'
        ? details.reason
        : '';
    const name = field.startsWith('values.') ? field.slice(7) : null;
    if (name === null) return "The secrets weren't accepted.";
    if (reason === 'required_missing') return `Enter ${name}.`;
    if (reason === 'too_long') return `${name} is too long.`;
    if (reason === 'empty') return `${name} is empty.`;
    return `${name} wasn't accepted.`;
  }

  async function answerSecretRequest(
    answer: CloudSecretRequestAnswer,
  ): Promise<SecretRequestSettleResponse> {
    try {
      await request('core.chat.secretRequest.submit', {
        chatId: ids.chatToCore(answer.chatId),
        interactionId: answer.requestId,
        submissionId: defaultId(),
        action: answer.action,
        ...(answer.action === 'provide' && answer.values !== undefined
          ? { values: { ...answer.values } }
          : {}),
      });
      return { accepted: true };
    } catch (error) {
      if (!(error instanceof CoreCoworkRequestError)) throw error;
      if (error.payload.code === 'core.chat.secretRequest.alreadyResolved')
        return { accepted: true };
      if (
        error.payload.kind === 'unavailable' ||
        error.payload.kind === 'deadline_exceeded'
      )
        throw error;
      return {
        accepted: false,
        error: secretRefusal(error),
        ...(error.payload.code === 'core.chat.secretRequest.notFound'
          ? { reason: 'ended' as const }
          : {}),
      };
    }
  }

  async function listChatSecrets(chatId: string): Promise<CloudChatSecret[]> {
    const value = await request('core.chat.secret.list', {
      chatId: ids.chatToCore(chatId),
    });
    const secrets = isRecord(value) ? value.secrets : undefined;
    if (!Array.isArray(secrets)) return [];
    return secrets.flatMap((item) =>
      isRecord(item) &&
      typeof item.name === 'string' &&
      (item.lastUsedAt === null || typeof item.lastUsedAt === 'string')
        ? [{ name: item.name, lastUsedAt: item.lastUsedAt }]
        : [],
    );
  }

  async function revokeChatSecret(
    chatId: string,
    name: string,
  ): Promise<boolean> {
    try {
      await request('core.chat.secret.revoke', {
        chatId: ids.chatToCore(chatId),
        name,
      });
      return true;
    } catch (error) {
      if (
        error instanceof CoreCoworkRequestError &&
        error.payload.code === 'core.chat.secret.notFound'
      )
        return false;
      throw error;
    }
  }

  return {
    getState,
    answerSecretRequest,
    listChatSecrets,
    revokeChatSecret,
    readAhead,
    setStateScopes,
    onStateChanged: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    getTranscriptPage,
    searchTranscript,
    command,
    getQueue,
    onQueueUpdated: (cb) => {
      queueListeners.add(cb);
      return () => {
        queueListeners.delete(cb);
      };
    },
    cancelQueued,
    editQueued,
    forceQueued,
    setQueuedEditLock,
    archiveTab,
    restoreArchive,
    loadArchives: archivesOf,
    sendMessage,
    cancel,
    toggleThinkingLevel,
    toggleCodexFastMode,
    webCoreTabModel: (req) =>
      tabModels.get(scopeKey(req))?.get(req.chatId)?.reported?.choice,
    pickWebCoreTabModel: (req, choice) => {
      const state = tabModelState(req, req.chatId);
      if (choice === null) delete state.picked;
      else state.picked = choice;
    },
    webCoreChatId: (chatId) =>
      coreChatIds.get(chatId) ?? webCoreLocalId(chatId),
    setLiveChats: (chats) => {
      live.setFocused(chats);
      approvals.setFocused(chats);
    },
    approvals,
    closeAll,
    taskRestored,
    storeRuntimesChanged,
    releaseSandboxStates,
    uploadAttachment,
    readSendReceipt,
    supersedeSend,
    forkChat,
  };
}
