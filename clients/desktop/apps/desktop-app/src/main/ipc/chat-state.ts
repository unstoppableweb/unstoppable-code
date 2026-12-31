import { windowCommandPress } from '../lib/window-press';
import { logMainProcessError } from '../lib/main-process-logging';
import { guardWorkflowChatStatePort } from '../pipeline-editor/workflow-scope-access';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { isSharedConnectionWriteList } from '@canopy/desktop-shared/lib/automations';
import {
  TrackedPlanImplementationInputSchema,
  ChatPlanReviewApprovalSchema,
  isDeliveryEditToken,
  isSendWhileRunning,
  parseChatAgentSentInfo,
  STEER_TURN_ID_MAX_LENGTH,
} from '@canopy/protocol/remote-control/shell';
import { isOneWindowModesPatch } from '@canopy/protocol/remote-control/channels';
import { parseAgentSenderProvenance } from '../agent-messaging/sender-context';
import { CHAT_CUSTOM_TITLE_MAX_LENGTH } from '@canopy/protocol';
import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { rendererContentsOf } from '../lib/renderer-surface';
import { isFileDiffContext } from '@canopy/desktop-shared/types/code-review';
import type { ChatTranscriptSearchResult } from '@canopy/desktop-shared/types';
import { assertUntrustedChatInput } from '../agent-messaging/untrusted-input';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isSafeFilesystemRelativePath } from '@canopy/core-runtime/node';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import type { ChatScopeKey } from '../services/chat-state-contracts';
import { isChatScopeDeletingError } from '../services/chat-scope-lifecycle';
import { isDeepStrictEqual } from 'node:util';
import {
  TranscriptTargetSchema,
  type CoreChatContentReadParams,
  type CoreChatTranscriptBlocksPageParams,
  type CoreChatTranscriptPageParams,
  type TranscriptTarget,
} from '@canopy/protocol/canopy-core';
import {
  RemoteControlDelegationBlocksRequestSchema,
  RemoteControlDelegationContentRequestSchema,
  RemoteControlDelegationPageRequestSchema,
  transcriptReadFailure,
  type RemoteControlTranscriptReadReply,
} from '@canopy/protocol/remote-control/delegation-reads';
import {
  IPC_CHANNELS,
  isChatAttachmentPromptKind,
  isChatThinkingLevel,
  type ChatCommand,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatGetStateRequest,
  type ChatInterestChatRef,
  type ChatInterestDeclaration,
  type ChatInterestRunRef,
  type ChatStateChangedEvent,
  type ChatStateCommandPort,
  type ChatStateLoadError,
  type ChatStateScopesDeclaration,
  type ChatStateSnapshot,
  type ChatTranscriptPageRequest,
  type ChatVisualReadRequest,
  type ChatVisualReadResult,
  type ChatToolOutputCancelRequest,
  type ChatToolOutputRequest,
  type ChatToolOutputResponse,
  type AgentProviderType,
} from '@canopy/desktop-shared/types';
import type { TranscriptPage } from '@canopy/agent-transcript/transcript-storage';
import {
  isVisualId,
  VISUAL_HEIGHTS_MAX_ENTRIES,
  VISUAL_MAX_HEIGHT,
  VISUAL_MIN_HEIGHT,
  VISUAL_PREPARED_MAX_BYTES,
  VISUAL_TITLE_MAX_LENGTH,
} from '@canopy/agent-transcript/lib/visual-ref';
import { serializeAgentArtifactReceipt } from '@canopy/desktop-shared/lib/agent-artifacts';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import { isModelHarness } from '@canopy/execution-engine/model-harnesses';
import {
  codexSpeedFastMode,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import { isCodexContextWindowSetting } from '@canopy/execution-engine/lib/codex-context-window';
import { isChatTabPluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import { registerIpcHandler } from './register';
import { serveChatAttachmentPreview } from './chat-attachment-preview-ipc';
import type { RemoteControlAttachmentPreviewReply } from '@canopy/protocol/remote-control/attachment-preview';
import {
  createChatCommandDispatchOptions,
  dispatchChatCommandForLegacyIpc,
  type ChatCommandPrepared,
} from '../canopy-runtime/core-chat-command-adapter';
import {
  createChatForPairedDevice,
  dispatchOneWindowChatCommand,
  dispatchPairedFileTab,
} from '../canopy-runtime/paired-create-dispatch';
import {
  pairedFileMentions,
  type PairedFileMentions,
} from '../canopy-runtime/paired-file-mentions';
import {
  answerUnresolvedMentions,
  REMOTE_SEND_GRANT_REASON,
  wasRemoteMessageSent,
} from '../canopy-runtime/remote-chat-command-send';
import {
  dispatchPairedMark,
  PAIRED_MARK_COMMANDS,
  pairedMarkCommand,
} from '../canopy-runtime/paired-mark-dispatch';
import {
  closeChatForRemoteDevice,
  REMOTE_CLOSE_COMMANDS,
  remoteCloseCommand,
} from '../canopy-runtime/remote-chat-close';
import {
  isRemoteBridgeSender,
  remoteBridgeCommitGuard,
  remoteBridgeControllerKind,
  remoteBridgeHasLegacyEffort,
  remoteBridgeHoldOwner,
  remoteBridgeIsOneWindow,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { withPushedSettings } from '../canopy-runtime/daemon-chat-window-plugins';
import { remoteBridgeSenderLabel } from '../remote-control/host/remote-sender-label';
import {
  pairedDelegateReadAllowed,
  pairedDelegationReadAllowed,
} from './managed-delegation';
import {
  isOneWindowCreateTargetActive,
  isOneWindowCreateTargetRegistered,
  ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
  prepareOneWindowCreateTab,
} from '../remote-control/host/remote-chat-create';
import { withPageTurnRecords } from '../canopy-runtime/daemon-chat-turn-records-route';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { isPersistedChatTab } from '../lib/chat-tabs-reader';
import { chatClosedForPairedWindow } from '../remote-control/host/paired-window-chat';
import {
  pairedChatRequest,
  pairedComputerHoldsGrant,
  pairedTaskOpen,
  pairedComputerMayClose,
  pairedDeviceMayChangeChats,
  pairedDeviceMayMarkChats,
  PAIRED_CHAT_READER,
  PairedChatRefusedError,
  readChatForPairedComputer,
  type PairedChatRequest,
  type RemoteChatRead,
} from '../remote-control/host/paired-chat-access';
import { storedMessageId } from '../remote-control/host/paired-message-ids';
import { webChatEvents } from '../remote-control/host/web-chat-events';
import {
  cutPairedChatEvent,
  cutPairedChatState,
  cutPairedDelegateChildRead,
  cutPairedSearchResult,
  cutPairedToolOutput,
  cutPairedTranscriptPage,
  cutPairedVisual,
  readTabsPastLostChanges,
} from '../remote-control/host/paired-chat-fields';
import {
  chatIdsOf,
  PairedUpdateQueue,
  readPairedSendTimes,
  withPairedSendTimes,
} from '../remote-control/host/paired-send-times';
import {
  validateId,
  validateMessageAnchorId,
  validateOptionalRepoId,
} from '../lib/validation';
import {
  readReferenceRoots,
  resolveRootRelativeReference,
  type ReferenceRoots,
} from './root-relative-references';
import {
  assertChatPairingAuthorized,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { transcriptPageWithFileNames } from '../canopy-runtime/daemon-chat-stored-attachments';
import {
  addRendererDeliveryBarrier,
  sendToWebContents,
  setRendererDeliveryFilter,
} from '../lib/web-contents-send';
import {
  ChatEventInterestFilter,
  runsEnteringInterest,
} from './chat-event-interest';
import { shouldDropObservabilityEvent } from './observability-event-interest';
import { filterChatStateBodies } from './chat-state-body-filter';
import { MAX_DECLARED_CHAT_STATE_SCOPES } from '@canopy/desktop-shared/lib/chat-state-cadence';
import {
  partitionPluginMentions,
  type PluginMentionReference,
} from '@canopy/desktop-shared/lib/plugin-mention';
import { inlineFileReferenceOffsets } from '../lib/chat-submitted-message';
import {
  ChatStateDelivery,
  ChatStateSubscriptions,
} from './chat-state-delivery';
import { chatRouteEventsFor } from '../account-proxy/chat-route-marks';
import { installChatInterestE2eHook } from './chat-interest-e2e';
import {
  installChatInterestLookup,
  notifyRunsEnteringInterest,
  notifyShownChatsChanged,
} from './chat-interest-registry';

const MAX_ID_LENGTH = 256;
const MAX_OPAQUE_INSTRUCTION_ID_LENGTH = 4_096;
const MAX_COMMAND_BYTES = 1024 * 1024;
const MAX_SEEDED_CHAT_COMMAND_BYTES = 32 * 1024 * 1024;
const MAX_TEXT_LENGTH = 512 * 1024;
const MAX_ARRAY_ENTRIES = 1_000;

type JsonRecord = Record<string, unknown>;

let installedChatStatePort: ChatStateCommandPort | null = null;
type PendingQuestionScope = ChatScopeKey & { chatId: string };
type PendingQuestionScopeLookup = (
  requestId: string,
) => PendingQuestionScope | undefined;
type DesktopChatStatePort = ChatStateCommandPort & {
  getPendingQuestionScope?: PendingQuestionScopeLookup;
};
let installedPendingQuestionScopeLookup: PendingQuestionScopeLookup | undefined;

export function getChatStateCommandPort(): ChatStateCommandPort | null {
  return installedChatStatePort;
}

export function getStoredChatQuestionScope(
  requestId: string,
): PendingQuestionScope | undefined {
  return installedPendingQuestionScopeLookup?.(requestId);
}

export function setChatStateCommandPort(
  port: DesktopChatStatePort | null,
): void {
  installedChatStatePort = port && guardWorkflowChatStatePort(port);
  installedPendingQuestionScopeLookup =
    port?.getPendingQuestionScope?.bind(port);
}

export { recordedChatInterest } from './chat-interest-registry';

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInterestSubscriber(
  value: object,
): value is Pick<BrowserWindow['webContents'], 'id' | 'isDestroyed'> {
  return (
    'id' in value &&
    typeof value.id === 'number' &&
    'isDestroyed' in value &&
    typeof value.isDestroyed === 'function'
  );
}

class InvalidChatStateRequestError extends Error implements ChatStateLoadError {
  public override readonly name = 'ChatStateLoadError';
  public readonly code = 'invalid_request' as const;
  public readonly retryable = false;
}

class MentionGoneError extends InvalidChatStateRequestError {}

function failInvalidRequest(message: string): never {
  throw new InvalidChatStateRequestError(message);
}

function assertExactKeys(
  value: JsonRecord,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unexpected = Object.keys(value).find((key) => !allowed.has(key));
  if (unexpected) {
    failInvalidRequest(`${label} contains unexpected field "${unexpected}".`);
  }
}

function readId(
  value: unknown,
  label: string,
  validate: (value: string, label: string) => void = validateId,
): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_ID_LENGTH
  ) {
    failInvalidRequest(
      `${label} must be a nonempty string of at most ${String(MAX_ID_LENGTH)} characters.`,
    );
  }
  try {
    validate(value, label);
  } catch {
    failInvalidRequest(`invalid ${label}: unsafe id.`);
  }
  return value;
}

function readScopeId(value: unknown, label: string): string {
  return readId(value, label);
}

function readMessageAnchorId(value: unknown, label: string): string {
  try {
    validateMessageAnchorId(value, label);
  } catch (error) {
    failInvalidRequest(
      error instanceof Error ? error.message : `invalid ${label}.`,
    );
  }
  return value;
}

function readBoundedString(
  value: unknown,
  label: string,
  options: { allowEmpty?: boolean; maxLength?: number } = {},
): string {
  const maxLength = options.maxLength ?? MAX_TEXT_LENGTH;
  if (
    typeof value !== 'string' ||
    (!options.allowEmpty && value.length === 0) ||
    value.length > maxLength
  ) {
    failInvalidRequest(`${label} must be a bounded string.`);
  }
  return value;
}

function readOptionalBoolean(value: unknown, label: string): void {
  if (value !== undefined && typeof value !== 'boolean') {
    failInvalidRequest(`${label} must be a boolean.`);
  }
}

const MODEL_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
  'fastMode',
  'contextWindow',
]);

function validateCodexSpeedFields(
  modelConfig: JsonRecord,
  label: string,
): void {
  const { speed, fastMode, contextWindow } = modelConfig;
  if (
    contextWindow !== undefined &&
    !isCodexContextWindowSetting(contextWindow)
  ) {
    failInvalidRequest(`${label}.contextWindow is unsupported.`);
  }
  if (speed === undefined) return;
  if (!isCodexSpeed(speed)) {
    failInvalidRequest(`${label}.speed is unsupported.`);
  }
  if (typeof fastMode === 'boolean' && fastMode !== codexSpeedFastMode(speed)) {
    failInvalidRequest(`${label}.fastMode contradicts ${label}.speed.`);
  }
}

function readRevision(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    failInvalidRequest(`${label} must be a nonnegative safe integer.`);
  }
  return value;
}

function assertJsonValue(
  value: unknown,
  path: string,
  seen: Set<object>,
): void {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      failInvalidRequest(`${path} must not contain a non-finite number.`);
    }
    return;
  }
  if (typeof value !== 'object') {
    failInvalidRequest(`${path} must contain only JSON-serializable values.`);
  }
  if (seen.has(value)) {
    failInvalidRequest(`${path} must not contain a circular value.`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    value.forEach((entry, index) =>
      assertJsonValue(entry, `${path}[${String(index)}]`, seen),
    );
  } else {
    for (const [key, entry] of Object.entries(value)) {
      if (entry === undefined) {
        failInvalidRequest(`${path}.${key} must not be undefined.`);
      }
      assertJsonValue(entry, `${path}.${key}`, seen);
    }
  }
  seen.delete(value);
}

function readIdArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    failInvalidRequest(`${label} must be an array.`);
  }
  if (value.length > MAX_ARRAY_ENTRIES) {
    failInvalidRequest(`${label} contains too many entries.`);
  }
  return value.map((entry, index) =>
    readId(entry, `${label}[${String(index)}]`),
  );
}

function readBoundedStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    failInvalidRequest(`${label} must be an array.`);
  }
  if (value.length > MAX_ARRAY_ENTRIES) {
    failInvalidRequest(`${label} contains too many entries.`);
  }
  return value.map((entry, index) =>
    readBoundedString(entry, `${label}[${String(index)}]`),
  );
}

function readOpaqueInstructionId(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_OPAQUE_INSTRUCTION_ID_LENGTH
  ) {
    failInvalidRequest(
      `${label} must be a nonempty string of at most ${String(MAX_OPAQUE_INSTRUCTION_ID_LENGTH)} characters.`,
    );
  }
  if (
    value.split('').some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    })
  ) {
    failInvalidRequest(`invalid ${label}: control characters are not allowed.`);
  }
  return value;
}

function readOpaqueInstructionIdArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    failInvalidRequest(`${label} must be an array.`);
  }
  if (value.length > MAX_ARRAY_ENTRIES) {
    failInvalidRequest(`${label} contains too many entries.`);
  }
  return value.map((entry, index) =>
    readOpaqueInstructionId(entry, `${label}[${String(index)}]`),
  );
}

function validateAiCreditsRouting(value: unknown, label: string): void {
  if (!isRecord(value)) {
    failInvalidRequest(`${label} must be an object.`);
  }
  assertExactKeys(
    value,
    new Set(['active', 'scope', 'activatedAt', 'resetsAt', 'modelId']),
    label,
  );
  if (typeof value.active !== 'boolean') {
    failInvalidRequest(`${label}.active must be boolean.`);
  }
  if (value.scope !== 'session' && value.scope !== 'persistent') {
    failInvalidRequest(`${label}.scope is unsupported.`);
  }
  if (
    typeof value.activatedAt !== 'number' ||
    !Number.isFinite(value.activatedAt) ||
    value.activatedAt < 0
  ) {
    failInvalidRequest(`${label}.activatedAt is invalid.`);
  }
  if (
    value.resetsAt !== undefined &&
    (typeof value.resetsAt !== 'number' ||
      !Number.isFinite(value.resetsAt) ||
      value.resetsAt < 0)
  ) {
    failInvalidRequest(`${label}.resetsAt is invalid.`);
  }
  if (value.modelId !== undefined) {
    readBoundedString(value.modelId, `${label}.modelId`);
  }
}

function validatePluginSelectionTombstones(
  value: unknown,
  label: string,
): void {
  if (!isRecord(value)) {
    failInvalidRequest(`${label} must be an object.`);
  }
  assertExactKeys(
    value,
    new Set(['collectionIds', 'skillRefs', 'pluginRefs', 'mcpServerRefs']),
    label,
  );
  if (value.collectionIds !== undefined) {
    readBoundedStringArray(value.collectionIds, `${label}.collectionIds`);
  }
  for (const [field, keys] of [
    ['skillRefs', ['sourceId', 'skillName']],
    ['pluginRefs', ['marketplaceId', 'pluginName']],
    ['mcpServerRefs', ['serverId', 'configId']],
  ] as const) {
    const entries = value[field];
    if (entries === undefined) continue;
    if (!Array.isArray(entries) || entries.length > MAX_ARRAY_ENTRIES) {
      failInvalidRequest(`${label}.${field} must be a bounded array.`);
    }
    entries.forEach((entry, index) => {
      const entryLabel = `${label}.${field}[${String(index)}]`;
      if (!isRecord(entry)) {
        failInvalidRequest(`${entryLabel} must be an object.`);
      }
      assertExactKeys(entry, new Set(keys), entryLabel);
      for (const key of keys) {
        readBoundedString(entry[key], `${entryLabel}.${key}`);
      }
    });
  }
}

interface RootRelativeMentionContext {
  dispatcher: DesktopCanopyDispatcher;
  caller: CanopyCallerDescriptor;
  port: ChatStateCommandPort;
  canCommit: ChatPairingCheck | undefined;
  mentions?: PairedFileMentions | undefined;
}

interface RootRelativeMentionSend {
  projectId: string;
  worktreeId: string;
  commandId: string;
  chatId: string;
  userMessageId: string;
}

function readRootRelativeMention(
  reference: JsonRecord,
  label: string,
): { rest: JsonRecord; fileRootId: string; relativePath: string } {
  const { file, ...rest } = reference;
  if (rest.absolutePath !== undefined)
    failInvalidRequest(`${label} must name its file or its path, not both.`);
  if (!isRecord(file)) failInvalidRequest(`${label}.file must be an object.`);
  assertExactKeys(
    file,
    new Set(['fileRootId', 'relativePath']),
    `${label}.file`,
  );
  return {
    rest,
    fileRootId: readBoundedString(file.fileRootId, `${label}.file.fileRootId`),
    relativePath: readBoundedString(
      file.relativePath,
      `${label}.file.relativePath`,
    ),
  };
}

function namesCommand(value: unknown, types: ReadonlySet<string>): boolean {
  return (
    isRecord(value) &&
    isRecord(value.command) &&
    typeof value.command.type === 'string' &&
    types.has(value.command.type)
  );
}

function rootRelativeMentionSend(
  value: unknown,
): RootRelativeMentionSend | null {
  if (
    !isRecord(value) ||
    !isRecord(value.command) ||
    value.command.type !== 'chat.send_message' ||
    !Array.isArray(value.command.fileReferences) ||
    !value.command.fileReferences.some(
      (reference) => isRecord(reference) && reference.file !== undefined,
    )
  )
    return null;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    failInvalidRequest('Chat command request must be JSON serializable.');
  }
  if (bytes > MAX_COMMAND_BYTES)
    failInvalidRequest('Chat command request exceeds the payload-size limit.');
  const fileReferences: unknown[] = value.command.fileReferences.map(
    (reference: unknown, index) => {
      if (!isRecord(reference) || reference.file === undefined)
        return reference;
      const { rest, relativePath } = readRootRelativeMention(
        reference,
        `command.fileReferences[${String(index)}]`,
      );
      return { ...rest, absolutePath: relativePath };
    },
  );
  const request = validateChatCommandRequest({
    ...value,
    command: { ...value.command, fileReferences },
  });
  if (request.command.type !== 'chat.send_message')
    failInvalidRequest('command.type must be chat.send_message.');
  return {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    commandId: request.commandId,
    chatId: request.command.chatId,
    userMessageId: request.command.userMessageId,
  };
}

async function replayedMentionSend(
  send: RootRelativeMentionSend,
  port: ChatStateCommandPort,
): Promise<ChatCommandResult | null> {
  const receipt = await port.getCommandReceipt?.({
    projectId: send.projectId,
    worktreeId: send.worktreeId,
    commandId: send.commandId,
  });
  if (
    receipt?.outcome !== 'applied' ||
    receipt.retryAttempt !== undefined ||
    receipt.entityId !== send.chatId ||
    receipt.messageId !== send.userMessageId
  )
    return null;
  return {
    commandId: receipt.commandId,
    revision: receipt.revision,
    outcome: 'already_applied',
    entityId: receipt.entityId,
    messageId: receipt.messageId,
  };
}

export function validateMentionSend(
  request: unknown,
  fileReferences: readonly unknown[],
): void {
  if (fileReferences.length > MAX_ARRAY_ENTRIES)
    failInvalidRequest('fileReferences contains too many entries.');
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
  } catch {
    failInvalidRequest('Chat send request must be JSON serializable.');
  }
  if (bytes > MAX_COMMAND_BYTES)
    failInvalidRequest('Chat send request exceeds the payload-size limit.');
  for (const [index, reference] of fileReferences.entries()) {
    if (!isRecord(reference) || reference.file === undefined) continue;
    const label = `fileReferences[${String(index)}]`;
    const { rest, relativePath } = readRootRelativeMention(reference, label);
    if (!isSafeFilesystemRelativePath(relativePath))
      failInvalidRequest(`${label}.file is not in this worktree.`);
    validateFileReferenceMetadata(
      { ...rest, absolutePath: relativePath },
      label,
    );
  }
}

export async function resolveRootRelativeFileReferences(
  fileReferences: readonly unknown[],
  roots: ReferenceRoots,
  labelPrefix: string,
  text: unknown,
): Promise<unknown[]> {
  const resolved: unknown[] = [];
  const placed: Array<PluginMentionReference & { sent: boolean }> = [];
  const place = (reference: Record<string, unknown>, sent: boolean): void => {
    if (typeof reference.displayPath !== 'string') return;
    placed.push({
      displayPath: reference.displayPath,
      absolutePath: '',
      ...(typeof reference.kind === 'string' ? { kind: reference.kind } : {}),
      sent,
    });
  };
  for (const [index, reference] of fileReferences.entries()) {
    if (!isRecord(reference) || reference.file === undefined) {
      if (isRecord(reference)) place(reference, true);
      resolved.push(reference);
      continue;
    }
    const label = `${labelPrefix}[${String(index)}]`;
    const { rest, fileRootId, relativePath } = readRootRelativeMention(
      reference,
      label,
    );
    const resolvedPath = await resolveRootRelativeReference(
      roots,
      fileRootId,
      relativePath,
    );
    if (resolvedPath === 'unsafe')
      failInvalidRequest(`${label}.file is not in this worktree.`);
    if (resolvedPath === null) {
      place(rest, false);
      continue;
    }
    const sent = { ...rest, ...resolvedPath };
    place(sent, true);
    resolved.push(sent);
  }
  if (placed.some((reference) => !reference.sent)) {
    const prompt = typeof text === 'string' ? text : '';
    const { fileReferences: rewritten } = partitionPluginMentions(placed);
    const kept = rewritten.filter((reference) => reference.sent);
    const before = inlineFileReferenceOffsets(
      prompt,
      rewritten.map((reference) => reference.displayPath),
    ).filter((_offset, index) => rewritten[index]?.sent === true);
    const after = inlineFileReferenceOffsets(
      prompt,
      kept.map((reference) => reference.displayPath),
    );
    if (before.some((offset, index) => offset !== after[index]))
      throw new MentionGoneError(
        `${labelPrefix} names a file it can't find, and dropping it would move another mention in the message.`,
      );
  }
  return resolved;
}

async function resolveRootRelativeMentions(
  value: unknown,
  send: RootRelativeMentionSend,
  context: RootRelativeMentionContext,
): Promise<unknown> {
  if (
    !isRecord(value) ||
    !isRecord(value.command) ||
    !Array.isArray(value.command.fileReferences)
  )
    return value;
  const fileReferences = await resolveRootRelativeFileReferences(
    value.command.fileReferences,
    await readReferenceRoots(
      context.dispatcher,
      context.caller,
      send.projectId,
      send.worktreeId,
    ),
    'command.fileReferences',
    value.command.text,
  );
  return { ...value, command: { ...value.command, fileReferences } };
}

async function prepareRootRelativeMentionSend(
  value: unknown,
  send: RootRelativeMentionSend,
  context: RootRelativeMentionContext,
): Promise<ChatCommandPrepared> {
  const retired = retiredChatScopeReason(send.projectId, send.worktreeId);
  if (retired !== null)
    return {
      result: {
        commandId: send.commandId,
        revision: 0,
        outcome: 'rejected',
        reason: retired,
      },
    };
  assertChatPairingAuthorized(context.canCommit);
  const replayed = await replayedMentionSend(send, context.port);
  if (replayed || (context.mentions && (await wasRemoteMessageSent(send))))
    return {
      result: replayed ?? {
        commandId: send.commandId,
        revision: 0,
        outcome: 'already_applied',
        entityId: send.chatId,
        messageId: send.userMessageId,
      },
    };
  try {
    const refused = (await context.mentions?.refusal()) ?? null;
    if (refused !== null)
      return {
        result: {
          commandId: send.commandId,
          revision: 0,
          outcome: 'rejected',
          reason: refused,
        },
      };
    return { request: await resolveRootRelativeMentions(value, send, context) };
  } catch (error) {
    const gone = error instanceof MentionGoneError;
    const { mentions, canCommit } = context;
    if (
      !mentions ||
      !canCommit ||
      (error instanceof InvalidChatStateRequestError && !gone)
    )
      throw error;
    const maySend = (): boolean => canCommit() && mentions.denied() === null;
    const answer = await answerUnresolvedMentions(send, maySend, {
      error,
      gone,
    });
    if (!answer) throw error;
    return { result: answer };
  }
}

function validateFileReferenceMetadata(
  reference: unknown,
  label: string,
): void {
  if (!isRecord(reference)) {
    failInvalidRequest(`${label} must be an object.`);
  }
  assertExactKeys(
    reference,
    new Set(['displayPath', 'absolutePath', 'repoName', 'kind', 'textStart']),
    label,
  );
  readBoundedString(reference.displayPath, `${label}.displayPath`);
  readBoundedString(reference.absolutePath, `${label}.absolutePath`);
  for (const field of ['repoName', 'kind']) {
    if (reference[field] !== undefined) {
      readBoundedString(reference[field], `${label}.${field}`);
    }
  }
  if (
    reference.textStart !== undefined &&
    (typeof reference.textStart !== 'number' ||
      !Number.isSafeInteger(reference.textStart) ||
      reference.textStart < 0)
  ) {
    failInvalidRequest(`${label}.textStart is invalid.`);
  }
}

function validateAttachmentMetadata(command: JsonRecord): void {
  if (command.fileReferences !== undefined) {
    if (!Array.isArray(command.fileReferences)) {
      failInvalidRequest('command.fileReferences must be an array.');
    }
    if (command.fileReferences.length > MAX_ARRAY_ENTRIES) {
      failInvalidRequest('command.fileReferences contains too many entries.');
    }
    command.fileReferences.forEach((reference, index) => {
      validateFileReferenceMetadata(
        reference,
        `command.fileReferences[${String(index)}]`,
      );
    });
  }
  if (command.attachmentPaths !== undefined) {
    readBoundedStringArray(command.attachmentPaths, 'command.attachmentPaths');
  }
  if (command.attachmentPromptContexts !== undefined) {
    if (!Array.isArray(command.attachmentPromptContexts)) {
      failInvalidRequest('command.attachmentPromptContexts must be an array.');
    }
    if (command.attachmentPromptContexts.length > MAX_ARRAY_ENTRIES) {
      failInvalidRequest(
        'command.attachmentPromptContexts contains too many entries.',
      );
    }
    command.attachmentPromptContexts.forEach((context, index) => {
      const label = `command.attachmentPromptContexts[${String(index)}]`;
      if (!isRecord(context)) {
        failInvalidRequest(`${label} must be an object.`);
      }
      assertExactKeys(
        context,
        new Set(['attachmentPath', 'promptKind']),
        label,
      );
      readBoundedString(context.attachmentPath, `${label}.attachmentPath`);
      if (!isChatAttachmentPromptKind(context.promptKind)) {
        failInvalidRequest(`${label}.promptKind is unsupported.`);
      }
    });
  }
}

const PATCH_KEYS = new Set([
  'customTitle',
  'unread',
  'filePath',
  'title',
  'providerType',
  'model',
  'modelSelectionMode',
  'modelExplicitlyChosen',
  'billingExplicitlyChosen',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'modelConfig',
  'thinkingLevel',
  'codexFastModeEnabled',
  'planMode',
  'proposalMode',
  'pluginSelections',
  'deferredToolsAllowed',
  'interfaceMode',
  'selectedRepoId',
  'attentionDismissedAt',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'sharedRun',
  'scheduledSendDraft',
  'autoArchive',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
  'trackedPlanImplementation',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'hasOutstandingProposal',
  'latestRevisionNumber',
  'pendingSystemInstructions',
  'agentArtifactCarryByTurn',
  'pinned',
  'fileViewMode',
  'fileDiffContext',
]);
const MAIN_PATCH_KEYS = new Set([
  ...Array.from(PATCH_KEYS),
  'description',
  'pendingRevertAttachmentPath',
  'newChatStartedWatcherPending',
  'newChatStartedWatcherFiredAt',
]);

const COMMAND_KEYS: Record<ChatCommand['type'], ReadonlySet<string>> = {
  'chat.create_tab': new Set([
    'type',
    'tabId',
    'activate',
    'title',
    'providerType',
    'model',
    'defaultStampModel',
    'modelConfig',
    'planMode',
    'proposalMode',
    'pluginSelections',
    'deferredToolsAllowed',
    'interfaceMode',
    'selectedRepoId',
    'approvalMode',
    'aiCreditsRouting',
    'subscriptionBillingOverride',
    'seedTab',
    'starter',
  ]),
  'chat.create_file_tab': new Set([
    'type',
    'tabId',
    'filePath',
    'title',
    'viewMode',
    'pinned',
    'activate',
  ]),
  'chat.activate_tab': new Set(['type', 'tabId']),
  'chat.reorder_tabs': new Set(['type', 'tabIds']),
  'chat.close_tab': new Set([
    'type',
    'tabId',
    'mode',
    'replacementTabId',
    'replacementTab',
  ]),
  'chat.close_tabs': new Set([
    'type',
    'targets',
    'replacementTabId',
    'replacementTab',
  ]),
  'chat.patch_tab_settings': new Set([
    'type',
    'tabId',
    'patch',
    'startsUntrackedPlan',
    'expectedPendingPlanExitRequestId',
    'expectedTrackedPlanRevision',
    'expectedPluginSelections',
    'basedOnChatPlugins',
  ]),
  'chat.set_model': new Set([
    'executionHarness',
    'type',
    'tabId',
    'model',
    'providerType',
    'settings',
    'notice',
  ]),
  'chat.set_approval_mode': new Set(['type', 'tabId', 'approvalMode']),
  'chat.mark_read': new Set([
    'type',
    'chatId',
    'attentionVersion',
    'transcriptRevision',
  ]),
  'chat.mark_unread': new Set(['type', 'chatId', 'manual']),
  'chat.dismiss_attention': new Set([
    'type',
    'chatId',
    'attentionVersion',
    'transcriptRevision',
  ]),
  'chat.send_message': new Set([
    'type',
    'chatId',
    'userMessageId',
    'text',
    'selectedRepoId',
    'modelConfig',
    'planReviewApproval',
    'trackedPlanImplementation',
    'planMode',
    'codexProposalMode',
    'inputMode',
    'sendWhileRunning',
    'steerTurnId',
    'fileReferences',
    'attachmentPaths',
    'attachmentPromptContexts',
  ]),
  'chat.reject_plan_implementation_delivery': new Set([
    'type',
    'chatId',
    'userMessageId',
  ]),
  'chat.commit_terminal_initial_prompt': new Set([
    'type',
    'chatId',
    'userMessageId',
    'turnTimerMessageId',
    'text',
    'inputMode',
    'fileReferences',
    'attachmentPaths',
    'attachmentPromptContexts',
    'pendingSystemInstructionIds',
    'watcherFired',
  ]),
  'chat.edit_queued_message': new Set([
    'type',
    'chatId',
    'queuedMessageId',
    'text',
    'inputMode',
    'fileReferences',
    'attachmentPaths',
    'attachmentPromptContexts',
    'queuedMessageRevision',
  ]),
  'chat.move_queued_message': new Set([
    'type',
    'chatId',
    'queuedMessageId',
    'beforeQueuedMessageId',
    'queuedMessageRevision',
  ]),
  'chat.cancel_queued_message': new Set([
    'type',
    'chatId',
    'queuedMessageId',
    'queuedMessageRevision',
  ]),
  'chat.force_queued_message': new Set([
    'type',
    'chatId',
    'queuedMessageId',
    'queuedMessageRevision',
  ]),
  'chat.steer_queued_message': new Set([
    'type',
    'chatId',
    'queuedMessageId',
    'queuedMessageRevision',
  ]),
  'chat.set_queued_message_edit_lock': new Set([
    'type',
    'chatId',
    'queuedMessageId',
    'locked',
    'acquisitionId',
    'queuedMessageRevision',
  ]),
  'chat.input_delivery_action': new Set([
    'type',
    'chatId',
    'rowId',
    'rowRevision',
    'action',
    'text',
    'editToken',
  ]),
  'chat.answer_question': new Set(['type', 'chatId', 'questionId', 'answers']),
  'chat.dismiss_question': new Set(['type', 'chatId', 'questionId']),
  'chat.archive_tab': new Set(['type', 'tabId', 'unread', 'keepSession']),
  'chat.restore_archive': new Set(['type', 'archiveEntryId', 'targetTabId']),
  'chat.mark_archive_read': new Set(['type', 'archiveEntryId', 'unread']),
  'chat.mark_all_archives_read': new Set(['type']),
  'chat.fork_tab': new Set([
    'type',
    'sourceTabId',
    'targetTabId',
    'atMessageId',
    'sourceSdkSessionId',
    'syncWarning',
    'cloneMode',
    'destinationTab',
    'activate',
  ]),
  'chat.reset_to_point': new Set([
    'type',
    'chatId',
    'userMessageId',
    'blockId',
  ]),
  'chat.import_session': new Set(['type', 'targetChatId', 'source']),
  'chat.set_scheduled_send_draft': new Set([
    'type',
    'chatId',
    'draft',
    'clearPendingRevertAttachment',
  ]),
};

const SEEDED_CHAT_TAB_KEYS = new Set([
  'id',
  'title',
  'messages',
  'agentArtifactCarryByTurn',
  'createdAt',
  'planMode',
  'thinkingLevel',
  'modelConfig',
  'codexFastModeEnabled',
  'retainedCodexSpeed',
  'model',
  'providerType',
  'executionHarness',
  'executionHarnessExplicitlyChosen',
  'pendingPlanExit',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'pendingSystemInstructions',
  'hasOutstandingProposal',
  'proposalMode',
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'claudeForkSessionOnNextSend',
  'newChatStartedWatcherPending',
  'pluginSelections',
  'disabledGlobalPluginSelections',
  'inheritedPluginDefaultsVersion',
  'deferredToolsAllowed',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'discovery',
  'usage',
  'agentUsage',
  'turnDiffs',
  'selectedRepoId',
  'forkedFrom',
]);

function validateSeededChatTab(
  value: unknown,
  expectedId: string,
  allowMainOnlyFields: boolean,
): void {
  if (!isRecord(value) || !isPersistedChatTab(value)) {
    failInvalidRequest('command.seedTab must be a valid persisted chat tab.');
  }
  const seed: JsonRecord = value;
  assertExactKeys(
    seed,
    allowMainOnlyFields
      ? new Set([...Array.from(SEEDED_CHAT_TAB_KEYS), 'filePath'])
      : SEEDED_CHAT_TAB_KEYS,
    'command.seedTab',
  );
  if (seed.filePath !== undefined)
    readBoundedString(seed.filePath, 'command.seedTab.filePath');
  readId(seed.id, 'command.seedTab.id');
  if (seed.id !== expectedId) {
    failInvalidRequest('command.seedTab.id must match command.tabId.');
  }
  readBoundedString(seed.title, 'command.seedTab.title', {
    allowEmpty: true,
  });
  readBoundedString(seed.createdAt, 'command.seedTab.createdAt');

  for (const field of [
    'model',
    'sdkSessionId',
    'globalInstructionsSnapshot',
    'trackedPlanId',
  ] as const) {
    if (seed[field] !== undefined) {
      readBoundedString(seed[field], `command.seedTab.${field}`, {
        allowEmpty: field === 'globalInstructionsSnapshot',
      });
    }
  }
  if (
    seed.providerType !== undefined &&
    seed.providerType !== 'claude' &&
    seed.providerType !== 'codex' &&
    seed.providerType !== 'ollama' &&
    seed.providerType !== 'cursor' &&
    seed.providerType !== 'copilot' &&
    seed.providerType !== 'antigravity' &&
    seed.providerType !== 'opencode'
  ) {
    failInvalidRequest('command.seedTab.providerType is unsupported.');
  }
  if (
    seed.executionHarness !== undefined &&
    seed.executionHarness !== 'claude' &&
    seed.executionHarness !== 'codex' &&
    seed.executionHarness !== 'cursor' &&
    seed.executionHarness !== 'copilot' &&
    seed.executionHarness !== 'antigravity' &&
    seed.executionHarness !== 'opencode'
  ) {
    failInvalidRequest('command.seedTab.executionHarness is unsupported.');
  }
  if (
    seed.executionHarnessExplicitlyChosen !== undefined &&
    typeof seed.executionHarnessExplicitlyChosen !== 'boolean'
  ) {
    failInvalidRequest(
      'command.seedTab.executionHarnessExplicitlyChosen must be a boolean.',
    );
  }
  if (
    seed.thinkingLevel !== undefined &&
    (typeof seed.thinkingLevel !== 'string' ||
      !isChatThinkingLevel(seed.thinkingLevel))
  ) {
    failInvalidRequest('command.seedTab.thinkingLevel is unsupported.');
  }
  if (seed.modelConfig !== undefined) {
    if (!isRecord(seed.modelConfig)) {
      failInvalidRequest('command.seedTab.modelConfig must be an object.');
    }
    assertExactKeys(
      seed.modelConfig,
      MODEL_CONFIG_KEYS,
      'command.seedTab.modelConfig',
    );
    if (
      seed.modelConfig.thinkingLevel !== undefined &&
      (typeof seed.modelConfig.thinkingLevel !== 'string' ||
        !isChatThinkingLevel(seed.modelConfig.thinkingLevel))
    ) {
      failInvalidRequest(
        'command.seedTab.modelConfig.thinkingLevel is unsupported.',
      );
    }
    readOptionalBoolean(
      seed.modelConfig.fastMode,
      'command.seedTab.modelConfig.fastMode',
    );
    validateCodexSpeedFields(seed.modelConfig, 'command.seedTab.modelConfig');
  }
  if (
    seed.retainedCodexSpeed !== undefined &&
    !isCodexSpeed(seed.retainedCodexSpeed)
  ) {
    failInvalidRequest('command.seedTab.retainedCodexSpeed is unsupported.');
  }
  for (const field of [
    'planMode',
    'codexFastModeEnabled',
    'hasOutstandingProposal',
    'claudeForkSessionOnNextSend',
    'newChatStartedWatcherPending',
  ] as const) {
    readOptionalBoolean(seed[field], `command.seedTab.${field}`);
  }
  if (
    seed.proposalMode !== undefined &&
    seed.proposalMode !== 'optional' &&
    seed.proposalMode !== 'required'
  ) {
    failInvalidRequest('command.seedTab.proposalMode is unsupported.');
  }
  if (
    seed.pluginSelections !== undefined &&
    !isChatTabPluginSelections(seed.pluginSelections)
  ) {
    failInvalidRequest('command.seedTab.pluginSelections is malformed.');
  }
  if (seed.disabledGlobalPluginSelections !== undefined) {
    validatePluginSelectionTombstones(
      seed.disabledGlobalPluginSelections,
      'command.seedTab.disabledGlobalPluginSelections',
    );
  }
  if (
    seed.inheritedPluginDefaultsVersion !== undefined &&
    (typeof seed.inheritedPluginDefaultsVersion !== 'number' ||
      !Number.isSafeInteger(seed.inheritedPluginDefaultsVersion) ||
      seed.inheritedPluginDefaultsVersion < 1)
  ) {
    failInvalidRequest(
      'command.seedTab.inheritedPluginDefaultsVersion must be a positive integer.',
    );
  }
  readOptionalBoolean(
    seed.deferredToolsAllowed,
    'command.seedTab.deferredToolsAllowed',
  );
  readOptionalBoolean(
    seed.subscriptionBillingOverride,
    'command.seedTab.subscriptionBillingOverride',
  );
  if (seed.aiCreditsRouting !== undefined) {
    validateAiCreditsRouting(
      seed.aiCreditsRouting,
      'command.seedTab.aiCreditsRouting',
    );
  }
  if (seed.selectedRepoId !== undefined) {
    readId(seed.selectedRepoId, 'command.seedTab.selectedRepoId');
  }
  if (seed.pendingPlanExit !== undefined) {
    if (!isRecord(seed.pendingPlanExit)) {
      failInvalidRequest('command.seedTab.pendingPlanExit must be an object.');
    }
    assertJsonValue(
      seed.pendingPlanExit,
      'command.seedTab.pendingPlanExit',
      new Set(),
    );
  }
  if (
    seed.trackedPlanSource !== undefined &&
    (typeof seed.trackedPlanSource !== 'string' ||
      ![
        'claude',
        'codex',
        'ollama',
        'cursor',
        'copilot',
        'antigravity',
        'opencode',
        'pipeline',
        'imported',
        'detected',
      ].includes(seed.trackedPlanSource))
  ) {
    failInvalidRequest('command.seedTab.trackedPlanSource is unsupported.');
  }
  if (
    seed.trackedPlanReviewStatus !== undefined &&
    (typeof seed.trackedPlanReviewStatus !== 'string' ||
      !['pending', 'approved', 'dismissed'].includes(
        seed.trackedPlanReviewStatus,
      ))
  ) {
    failInvalidRequest(
      'command.seedTab.trackedPlanReviewStatus is unsupported.',
    );
  }
  if (
    seed.pendingSystemInstructions !== undefined &&
    (!Array.isArray(seed.pendingSystemInstructions) ||
      seed.pendingSystemInstructions.length > MAX_ARRAY_ENTRIES ||
      seed.pendingSystemInstructions.some(
        (instruction) =>
          !isRecord(instruction) ||
          Object.keys(instruction).some(
            (key) => key !== 'id' && key !== 'text',
          ) ||
          typeof instruction.id !== 'string' ||
          instruction.id.length === 0 ||
          instruction.id.length > MAX_ID_LENGTH ||
          typeof instruction.text !== 'string' ||
          instruction.text.length > MAX_TEXT_LENGTH,
      ))
  ) {
    failInvalidRequest('command.seedTab.pendingSystemInstructions is invalid.');
  }
  if (seed.forkedFrom !== undefined) {
    if (!isRecord(seed.forkedFrom)) {
      failInvalidRequest('command.seedTab.forkedFrom must be an object.');
    }
    assertExactKeys(
      seed.forkedFrom,
      new Set([
        'projectId',
        'worktreeId',
        'chatId',
        'continuedFromProvider',
        'atMessageId',
        'modelContext',
        'resumePointRequired',
      ]),
      'command.seedTab.forkedFrom',
    );
    for (const field of ['projectId', 'worktreeId', 'chatId'] as const) {
      readId(seed.forkedFrom[field], `command.seedTab.forkedFrom.${field}`);
    }
    if (seed.forkedFrom.atMessageId !== undefined) {
      readMessageAnchorId(
        seed.forkedFrom.atMessageId,
        'command.seedTab.forkedFrom.atMessageId',
      );
    }
    if (
      seed.forkedFrom.modelContext !== undefined &&
      seed.forkedFrom.modelContext !== 'fresh' &&
      seed.forkedFrom.modelContext !== 'visible-transcript'
    ) {
      failInvalidRequest(
        'command.seedTab.forkedFrom.modelContext is unsupported.',
      );
    }
    if (
      seed.forkedFrom.resumePointRequired !== undefined &&
      seed.forkedFrom.resumePointRequired !== true
    ) {
      failInvalidRequest(
        'command.seedTab.forkedFrom.resumePointRequired is unsupported.',
      );
    }
    if (
      seed.forkedFrom.continuedFromProvider !== undefined &&
      seed.forkedFrom.continuedFromProvider !== 'claude' &&
      seed.forkedFrom.continuedFromProvider !== 'codex' &&
      seed.forkedFrom.continuedFromProvider !== 'ollama' &&
      seed.forkedFrom.continuedFromProvider !== 'cursor' &&
      seed.forkedFrom.continuedFromProvider !== 'copilot' &&
      seed.forkedFrom.continuedFromProvider !== 'antigravity' &&
      seed.forkedFrom.continuedFromProvider !== 'opencode'
    ) {
      failInvalidRequest(
        'command.seedTab.forkedFrom.continuedFromProvider is unsupported.',
      );
    }
  }
  for (const field of [
    'agentArtifactCarryByTurn',
    'discovery',
    'usage',
    'agentUsage',
    'turnDiffs',
  ] as const) {
    if (seed[field] !== undefined) {
      if (!isRecord(seed[field])) {
        failInvalidRequest(`command.seedTab.${field} must be an object.`);
      }
      assertJsonValue(seed[field], `command.seedTab.${field}`, new Set());
    }
  }
}

function isChatCommandType(value: string): value is ChatCommand['type'] {
  return Object.prototype.hasOwnProperty.call(COMMAND_KEYS, value);
}

function isValidatedChatCommand(value: unknown): value is ChatCommand {
  return (
    isRecord(value) &&
    typeof value.type === 'string' &&
    isChatCommandType(value.type)
  );
}

const TURN_OVERRIDE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'model',
  'providerType',
  'executionHarness',
  'resetRuntime',
  'modelConfig',
  'planMode',
  'approvalMode',
  'pluginSelections',
]);

const PROVIDER_TYPE_KEYS: Record<AgentProviderType, true> = {
  claude: true,
  codex: true,
  ollama: true,
  cursor: true,
  copilot: true,
  antigravity: true,
  opencode: true,
};
const PROVIDER_TYPES: ReadonlySet<unknown> = new Set(
  Object.keys(PROVIDER_TYPE_KEYS),
);

function validateTurnOverride(value: unknown): void {
  if (!isRecord(value) || value.version !== 1)
    failInvalidRequest('command.turnOverride is malformed.');
  assertExactKeys(value, TURN_OVERRIDE_KEYS, 'command.turnOverride');
  if (value.model !== undefined)
    readBoundedString(value.model, 'command.turnOverride.model');
  if (
    value.providerType !== undefined &&
    !PROVIDER_TYPES.has(value.providerType)
  )
    failInvalidRequest('command.turnOverride.providerType is unsupported.');
  if (
    value.executionHarness !== undefined &&
    !isModelHarness(value.executionHarness)
  )
    failInvalidRequest('command.turnOverride.executionHarness is unsupported.');
  if (value.resetRuntime !== undefined && value.resetRuntime !== true)
    failInvalidRequest('command.turnOverride.resetRuntime is unsupported.');
  if (value.modelConfig !== undefined) {
    if (!isRecord(value.modelConfig))
      failInvalidRequest('command.turnOverride.modelConfig must be an object.');
    assertExactKeys(
      value.modelConfig,
      MODEL_CONFIG_KEYS,
      'command.turnOverride.modelConfig',
    );
    if (
      value.modelConfig.thinkingLevel !== undefined &&
      (typeof value.modelConfig.thinkingLevel !== 'string' ||
        !isChatThinkingLevel(value.modelConfig.thinkingLevel))
    )
      failInvalidRequest(
        'command.turnOverride.modelConfig.thinkingLevel is unsupported.',
      );
    readOptionalBoolean(
      value.modelConfig.fastMode,
      'command.turnOverride.modelConfig.fastMode',
    );
    validateCodexSpeedFields(
      value.modelConfig,
      'command.turnOverride.modelConfig',
    );
  }
  readOptionalBoolean(value.planMode, 'command.turnOverride.planMode');
  if (value.approvalMode !== undefined && !isApprovalMode(value.approvalMode))
    failInvalidRequest('command.turnOverride.approvalMode is unsupported.');
  if (
    value.pluginSelections !== undefined &&
    !isChatTabPluginSelections(value.pluginSelections)
  )
    failInvalidRequest('command.turnOverride.pluginSelections is malformed.');
}

const AUTOMATION_DISPATCH_KEYS: ReadonlySet<string> = new Set([
  'version',
  'automationName',
  'scheduleId',
  'executionContext',
  'presentation',
  'packageOverlay',
  'sharedConnectionWrites',
  'artifactRepublishAutomationId',
]);

const readDispatchScheduleId = (dispatch: unknown): string | undefined =>
  isRecord(dispatch) && dispatch.scheduleId !== undefined
    ? readBoundedString(
        dispatch.scheduleId,
        'command.automationDispatch.scheduleId',
      )
    : undefined;

function validateAutomationDispatch(
  value: unknown,
  automationId: string,
): void {
  if (!isRecord(value) || value.version !== 1)
    failInvalidRequest('command.automationDispatch is malformed.');
  assertExactKeys(
    value,
    AUTOMATION_DISPATCH_KEYS,
    'command.automationDispatch',
  );
  readBoundedString(
    value.automationName,
    'command.automationDispatch.automationName',
    { allowEmpty: true },
  );
  if (value.executionContext !== undefined)
    readBoundedString(
      value.executionContext,
      'command.automationDispatch.executionContext',
    );
  if (
    value.presentation !== 'foreground' &&
    value.presentation !== 'background'
  )
    failInvalidRequest(
      'command.automationDispatch.presentation is unsupported.',
    );
  if (
    value.packageOverlay !== undefined &&
    (!isRecord(value.packageOverlay) ||
      typeof value.packageOverlay.packageDigest !== 'string' ||
      !Array.isArray(value.packageOverlay.resources))
  )
    failInvalidRequest(
      'command.automationDispatch.packageOverlay is malformed.',
    );
  if (
    value.sharedConnectionWrites !== undefined &&
    !isSharedConnectionWriteList(value.sharedConnectionWrites)
  )
    failInvalidRequest(
      'command.automationDispatch.sharedConnectionWrites is malformed.',
    );
  if (
    value.scheduleId !== undefined &&
    readBoundedString(
      value.scheduleId,
      'command.automationDispatch.scheduleId',
    ) !== automationId
  )
    failInvalidRequest(
      'command.automationDispatch.scheduleId must be the sending automation.',
    );
  if (
    value.artifactRepublishAutomationId !== undefined &&
    readBoundedString(
      value.artifactRepublishAutomationId,
      'command.automationDispatch.artifactRepublishAutomationId',
    ) !== automationId
  )
    failInvalidRequest(
      'command.automationDispatch.artifactRepublishAutomationId must be the sending automation.',
    );
}

function validateCommand(
  command: JsonRecord,
  allowMainOnlyFields: boolean,
): ChatCommand {
  const type = command.type;
  if (typeof type !== 'string' || !isChatCommandType(type)) {
    failInvalidRequest('command.type is unsupported.');
  }
  const commandType = type;
  if (commandType === 'chat.set_approval_mode' && !allowMainOnlyFields) {
    failInvalidRequest('command.type chat.set_approval_mode is main-only.');
  }
  assertExactKeys(
    command,
    commandType === 'chat.send_message' && allowMainOnlyFields
      ? new Set([
          ...Array.from(COMMAND_KEYS[commandType]),
          'agentSent',
          'agentSenderProvenance',
          'hiddenContext',
          'agentSendSetup',
          'turnOverride',
          'automationDispatch',
          'quickTurn',
        ])
      : commandType === 'chat.set_model' && allowMainOnlyFields
        ? new Set([
            ...Array.from(COMMAND_KEYS[commandType]),
            'preserveModelSelectionMode',
            'autoRoutedMessageId',
          ])
        : COMMAND_KEYS[commandType],
    'command',
  );

  const idFieldsByType: Partial<Record<ChatCommand['type'], string[]>> = {
    'chat.create_tab': ['tabId'],
    'chat.create_file_tab': ['tabId'],
    'chat.activate_tab': ['tabId'],
    'chat.close_tab': ['tabId'],
    'chat.patch_tab_settings': ['tabId'],
    'chat.set_model': ['tabId'],
    'chat.set_approval_mode': ['tabId'],
    'chat.mark_read': ['chatId'],
    'chat.mark_unread': ['chatId'],
    'chat.dismiss_attention': ['chatId'],
    'chat.send_message': ['chatId', 'userMessageId'],
    'chat.reject_plan_implementation_delivery': ['chatId', 'userMessageId'],
    'chat.commit_terminal_initial_prompt': [
      'chatId',
      'userMessageId',
      'turnTimerMessageId',
    ],
    'chat.edit_queued_message': ['chatId', 'queuedMessageId'],
    'chat.move_queued_message': ['chatId', 'queuedMessageId'],
    'chat.cancel_queued_message': ['chatId', 'queuedMessageId'],
    'chat.force_queued_message': ['chatId', 'queuedMessageId'],
    'chat.steer_queued_message': ['chatId', 'queuedMessageId'],
    'chat.set_queued_message_edit_lock': ['chatId', 'queuedMessageId'],
    'chat.input_delivery_action': ['chatId', 'rowId', 'action'],
    'chat.answer_question': ['chatId', 'questionId'],
    'chat.dismiss_question': ['chatId', 'questionId'],
    'chat.archive_tab': ['tabId'],
    'chat.restore_archive': ['archiveEntryId'],
    'chat.mark_archive_read': ['archiveEntryId'],
    'chat.fork_tab': ['sourceTabId', 'targetTabId'],
    'chat.reset_to_point': ['chatId', 'userMessageId'],
    'chat.import_session': ['targetChatId'],
    'chat.set_scheduled_send_draft': ['chatId'],
  };
  for (const field of idFieldsByType[commandType] ?? []) {
    readId(command[field], `command.${field}`);
  }
  for (const optionalId of [
    'targetTabId',
    'replacementTabId',
    'selectedRepoId',
  ]) {
    if (command[optionalId] !== undefined) {
      readId(
        command[optionalId],
        `command.${optionalId}`,
        optionalId === 'selectedRepoId' && commandType === 'chat.send_message'
          ? validateOptionalRepoId
          : validateId,
      );
    }
  }
  for (const anchorId of ['atMessageId', 'blockId']) {
    if (command[anchorId] !== undefined) {
      readMessageAnchorId(command[anchorId], `command.${anchorId}`);
    }
  }
  if (commandType === 'chat.reorder_tabs') {
    readIdArray(command.tabIds, 'command.tabIds');
  }
  if (
    commandType === 'chat.move_queued_message' &&
    command.beforeQueuedMessageId !== null
  ) {
    readId(command.beforeQueuedMessageId, 'command.beforeQueuedMessageId');
  }
  if (
    command.queuedMessageRevision !== undefined &&
    (!Number.isSafeInteger(command.queuedMessageRevision) ||
      Number(command.queuedMessageRevision) < 1)
  )
    failInvalidRequest(
      'command.queuedMessageRevision must be a positive integer.',
    );
  if (commandType === 'chat.set_queued_message_edit_lock') {
    if (typeof command.locked !== 'boolean')
      failInvalidRequest('command.locked must be a boolean.');
    if (command.acquisitionId !== undefined)
      readId(command.acquisitionId, 'command.acquisitionId');
  }
  if (
    commandType === 'chat.set_approval_mode' &&
    !isApprovalMode(command.approvalMode)
  ) {
    failInvalidRequest('command.approvalMode is unsupported.');
  }
  if (commandType === 'chat.input_delivery_action') {
    if (
      !Number.isSafeInteger(command.rowRevision) ||
      Number(command.rowRevision) < 1
    )
      failInvalidRequest('command.rowRevision must be a positive integer.');
    if (
      ![
        'cancel',
        'queue',
        'edit',
        'save-draft',
        'save',
        'resend',
        'resend-original',
        'dismiss',
        'close-editor',
      ].includes(String(command.action))
    )
      failInvalidRequest('Unknown input delivery action.');
    if (command.text !== undefined && typeof command.text !== 'string')
      failInvalidRequest('command.text must be text.');
    if (
      command.editToken !== undefined &&
      !isDeliveryEditToken(command.editToken)
    )
      failInvalidRequest('command.editToken must be a UUID.');
  }
  if (commandType === 'chat.close_tabs') {
    if (!Array.isArray(command.targets) || command.targets.length === 0) {
      failInvalidRequest('command.targets must be a nonempty array.');
    }
    if (command.targets.length > 1_000) {
      failInvalidRequest('command.targets contains too many entries.');
    }
    command.targets.forEach((target, index) => {
      if (!isRecord(target)) {
        failInvalidRequest(
          `command.targets[${String(index)}] must be an object.`,
        );
      }
      assertExactKeys(
        target,
        new Set(['tabId', 'mode']),
        `command.targets[${String(index)}]`,
      );
      readId(target.tabId, `command.targets[${String(index)}].tabId`);
      if (
        target.mode !== 'archive' &&
        target.mode !== 'discard_empty' &&
        target.mode !== 'discard'
      ) {
        failInvalidRequest(
          `command.targets[${String(index)}].mode is unsupported.`,
        );
      }
    });
  }
  if (
    (commandType === 'chat.close_tab' || commandType === 'chat.close_tabs') &&
    command.replacementTab !== undefined
  ) {
    if (!isRecord(command.replacementTab)) {
      failInvalidRequest('command.replacementTab must be an object.');
    }
    const replacementTab = validateCommand(
      command.replacementTab,
      allowMainOnlyFields,
    );
    if (replacementTab.type !== 'chat.create_tab') {
      failInvalidRequest(
        'command.replacementTab must be a chat.create_tab command.',
      );
    }
    if (
      command.replacementTabId !== undefined &&
      command.replacementTabId !== replacementTab.tabId
    ) {
      failInvalidRequest(
        'command.replacementTabId must match command.replacementTab.tabId.',
      );
    }
  }
  if (commandType === 'chat.create_tab') {
    if (command.seedTab !== undefined) {
      validateSeededChatTab(
        command.seedTab,
        readId(command.tabId, 'command.tabId'),
        allowMainOnlyFields,
      );
    }
    if (command.title !== undefined) {
      readBoundedString(command.title, 'command.title', { allowEmpty: true });
    }
    if (
      command.providerType !== undefined &&
      command.providerType !== 'claude' &&
      command.providerType !== 'codex' &&
      command.providerType !== 'ollama' &&
      command.providerType !== 'cursor' &&
      command.providerType !== 'copilot' &&
      command.providerType !== 'antigravity' &&
      command.providerType !== 'opencode'
    ) {
      failInvalidRequest('command.providerType is unsupported.');
    }
    if (command.model !== undefined) {
      readBoundedString(command.model, 'command.model');
    }
    if (command.defaultStampModel !== undefined) {
      readBoundedString(command.defaultStampModel, 'command.defaultStampModel');
    }
    if (command.modelConfig !== undefined) {
      if (!isRecord(command.modelConfig)) {
        failInvalidRequest('command.modelConfig must be an object.');
      }
      assertExactKeys(
        command.modelConfig,
        MODEL_CONFIG_KEYS,
        'command.modelConfig',
      );
      if (
        command.modelConfig.thinkingLevel !== undefined &&
        (typeof command.modelConfig.thinkingLevel !== 'string' ||
          !isChatThinkingLevel(command.modelConfig.thinkingLevel))
      ) {
        failInvalidRequest('command.modelConfig.thinkingLevel is unsupported.');
      }
      readOptionalBoolean(
        command.modelConfig.fastMode,
        'command.modelConfig.fastMode',
      );
      validateCodexSpeedFields(command.modelConfig, 'command.modelConfig');
    }
    readOptionalBoolean(command.planMode, 'command.planMode');
    readOptionalBoolean(command.starter, 'command.starter');
    readOptionalBoolean(command.activate, 'command.activate');
    if (
      command.proposalMode !== undefined &&
      command.proposalMode !== 'optional' &&
      command.proposalMode !== 'required'
    ) {
      failInvalidRequest('command.proposalMode is unsupported.');
    }
    if (
      command.pluginSelections !== undefined &&
      !isChatTabPluginSelections(command.pluginSelections)
    ) {
      failInvalidRequest('command.pluginSelections is malformed.');
    }
    readOptionalBoolean(
      command.deferredToolsAllowed,
      'command.deferredToolsAllowed',
    );
    readOptionalBoolean(
      command.subscriptionBillingOverride,
      'command.subscriptionBillingOverride',
    );
    if (command.aiCreditsRouting !== undefined) {
      validateAiCreditsRouting(
        command.aiCreditsRouting,
        'command.aiCreditsRouting',
      );
    }
    if (
      command.interfaceMode !== undefined &&
      command.interfaceMode !== 'canopy' &&
      command.interfaceMode !== 'claude-code' &&
      command.interfaceMode !== 'auto'
    ) {
      failInvalidRequest('command.interfaceMode is unsupported.');
    }
    if (
      command.approvalMode !== undefined &&
      !isApprovalMode(command.approvalMode)
    ) {
      failInvalidRequest('command.approvalMode is unsupported.');
    }
  }
  if (
    commandType === 'chat.send_message' ||
    commandType === 'chat.edit_queued_message' ||
    commandType === 'chat.commit_terminal_initial_prompt'
  ) {
    readBoundedString(command.text, 'command.text', { allowEmpty: true });
    if (
      command.inputMode !== undefined &&
      command.inputMode !== 'typed' &&
      command.inputMode !== 'voice'
    ) {
      failInvalidRequest('command.inputMode is unsupported.');
    }
    validateAttachmentMetadata(command);
  }
  if (commandType === 'chat.commit_terminal_initial_prompt') {
    if (command.pendingSystemInstructionIds !== undefined) {
      readOpaqueInstructionIdArray(
        command.pendingSystemInstructionIds,
        'command.pendingSystemInstructionIds',
      );
    }
    if (command.watcherFired !== undefined) {
      if (!isRecord(command.watcherFired)) {
        failInvalidRequest('command.watcherFired must be an object.');
      }
      assertExactKeys(
        command.watcherFired,
        new Set(['kind']),
        'command.watcherFired',
      );
      readBoundedString(command.watcherFired.kind, 'command.watcherFired.kind');
    }
  }
  if (commandType === 'chat.send_message') {
    if (command.trackedPlanImplementation !== undefined) {
      const parsed = TrackedPlanImplementationInputSchema.safeParse(
        command.trackedPlanImplementation,
      );
      if (
        !parsed.success ||
        parsed.data.userMessageId !== command.userMessageId
      )
        failInvalidRequest(
          'command.trackedPlanImplementation must identify the sent message.',
        );
    }
    if (
      command.planReviewApproval !== undefined &&
      !ChatPlanReviewApprovalSchema.safeParse(command.planReviewApproval)
        .success
    ) {
      failInvalidRequest(
        'command.planReviewApproval must identify a current plan revision.',
      );
    }

    if (allowMainOnlyFields) {
      const hasMetadata =
        command.agentSent !== undefined ||
        command.agentSenderProvenance !== undefined ||
        command.hiddenContext !== undefined;
      if (hasMetadata) {
        const sent = parseChatAgentSentInfo(command.agentSent);
        const evidence = parseAgentSenderProvenance(
          command.agentSenderProvenance,
        );
        if (
          !sent ||
          !evidence ||
          evidence.acceptedInputId !== command.userMessageId ||
          !isRecord(command.hiddenContext) ||
          command.hiddenContext.kind !== 'agent-sender-context' ||
          typeof command.hiddenContext.text !== 'string' ||
          !command.hiddenContext.text.trim()
        )
          failInvalidRequest(
            'Main send attribution must contain the complete trusted metadata trio.',
          );
        assertExactKeys(
          command.hiddenContext,
          new Set(['kind', 'text']),
          'command.hiddenContext',
        );
      }
      if (command.quickTurn !== undefined && command.quickTurn !== true)
        failInvalidRequest('command.quickTurn must be true when present.');
      if (command.turnOverride !== undefined) {
        if (
          !hasMetadata ||
          parseChatAgentSentInfo(command.agentSent)?.sender.kind !==
            'pipeline' ||
          parseAgentSenderProvenance(command.agentSenderProvenance)?.sender
            .kind !== 'pipeline'
        )
          failInvalidRequest(
            'A turn override needs pipeline send attribution.',
          );
        validateTurnOverride(command.turnOverride);
      }
      if (command.automationDispatch !== undefined) {
        const sent = parseChatAgentSentInfo(command.agentSent)?.sender;
        const evidence = parseAgentSenderProvenance(
          command.agentSenderProvenance,
        )?.sender;
        const automationId =
          sent?.kind === 'pipeline'
            ? sent.automationId
            : readDispatchScheduleId(command.automationDispatch);
        const sameSender =
          sent?.kind === 'pipeline'
            ? evidence?.kind === 'pipeline' &&
              evidence.automationId === sent.automationId &&
              evidence.executionId === sent.executionId
            : (sent?.kind === 'project' || sent?.kind === 'bot') &&
              isDeepStrictEqual({ ...evidence }, { ...sent });
        if (!hasMetadata || automationId === undefined || !sameSender)
          failInvalidRequest(
            'An automation dispatch needs automation send attribution.',
          );
        validateAutomationDispatch(command.automationDispatch, automationId);
      }
      if (command.agentSendSetup !== undefined) {
        if (
          !hasMetadata ||
          !isRecord(command.agentSendSetup) ||
          command.agentSendSetup.version !== 1 ||
          (command.agentSendSetup.startedChat !== undefined &&
            command.agentSendSetup.startedChat !== true)
        )
          failInvalidRequest('Invalid main setup queue marker.');
        assertExactKeys(
          command.agentSendSetup,
          new Set(['version', 'startedChat']),
          'command.agentSendSetup',
        );
      }
    }
    readOptionalBoolean(command.planMode, 'command.planMode');
    if (
      command.sendWhileRunning !== undefined &&
      !isSendWhileRunning(command.sendWhileRunning)
    ) {
      failInvalidRequest('command.sendWhileRunning is unsupported.');
    }
    if (command.steerTurnId !== undefined) {
      readBoundedString(command.steerTurnId, 'command.steerTurnId', {
        maxLength: STEER_TURN_ID_MAX_LENGTH,
      });
    }
    if (
      command.codexProposalMode !== undefined &&
      command.codexProposalMode !== 'optional' &&
      command.codexProposalMode !== 'required'
    ) {
      failInvalidRequest('command.codexProposalMode is unsupported.');
    }
    if (command.modelConfig !== undefined) {
      if (!isRecord(command.modelConfig)) {
        failInvalidRequest('command.modelConfig must be an object.');
      }
      assertExactKeys(
        command.modelConfig,
        MODEL_CONFIG_KEYS,
        'command.modelConfig',
      );
      if (
        command.modelConfig.thinkingLevel !== undefined &&
        (typeof command.modelConfig.thinkingLevel !== 'string' ||
          !isChatThinkingLevel(command.modelConfig.thinkingLevel))
      ) {
        failInvalidRequest('command.modelConfig.thinkingLevel is unsupported.');
      }
      readOptionalBoolean(
        command.modelConfig.fastMode,
        'command.modelConfig.fastMode',
      );
      validateCodexSpeedFields(command.modelConfig, 'command.modelConfig');
    }
  }
  if (commandType === 'chat.create_file_tab') {
    readBoundedString(command.filePath, 'command.filePath', {
      allowEmpty: true,
    });
    if (
      command.viewMode !== undefined &&
      command.viewMode !== 'raw' &&
      command.viewMode !== 'preview' &&
      command.viewMode !== 'table' &&
      command.viewMode !== 'diff'
    ) {
      failInvalidRequest('command.viewMode is unsupported.');
    }
    readOptionalBoolean(command.pinned, 'command.pinned');
    readOptionalBoolean(command.activate, 'command.activate');
  }
  if (commandType === 'chat.patch_tab_settings') {
    if (command.expectedPendingPlanExitRequestId !== undefined) {
      readId(
        command.expectedPendingPlanExitRequestId,
        'command.expectedPendingPlanExitRequestId',
      );
    }
    if (!isRecord(command.patch)) {
      failInvalidRequest('command.patch must be an object.');
    }
    assertExactKeys(
      command.patch,
      allowMainOnlyFields ? MAIN_PATCH_KEYS : PATCH_KEYS,
      'command.patch',
    );
    if (
      command.patch.customTitle !== undefined &&
      command.patch.customTitle !== null
    ) {
      const customTitle = readBoundedString(
        command.patch.customTitle,
        'command.patch.customTitle',
        {
          maxLength: CHAT_CUSTOM_TITLE_MAX_LENGTH,
        },
      );
      if (customTitle.trim() !== customTitle) {
        failInvalidRequest(
          'command.patch.customTitle must already be trimmed.',
        );
      }
    }
    if (allowMainOnlyFields) {
      if (
        command.patch.description !== undefined &&
        typeof command.patch.description !== 'string'
      ) {
        failInvalidRequest('command.patch.description must be a string.');
      }
      if (
        command.patch.pendingRevertAttachmentPath !== undefined &&
        command.patch.pendingRevertAttachmentPath !== null
      ) {
        failInvalidRequest(
          'command.patch.pendingRevertAttachmentPath must be null.',
        );
      }
      if (
        command.patch.newChatStartedWatcherPending !== undefined &&
        command.patch.newChatStartedWatcherPending !== null
      ) {
        readOptionalBoolean(
          command.patch.newChatStartedWatcherPending,
          'command.patch.newChatStartedWatcherPending',
        );
      }
      if (
        command.patch.newChatStartedWatcherFiredAt !== undefined &&
        command.patch.newChatStartedWatcherFiredAt !== null &&
        typeof command.patch.newChatStartedWatcherFiredAt !== 'string'
      ) {
        failInvalidRequest(
          'command.patch.newChatStartedWatcherFiredAt must be a string or null.',
        );
      }
    }
    if (
      command.patch.modelSelectionMode !== undefined &&
      command.patch.modelSelectionMode !== null &&
      command.patch.modelSelectionMode !== 'auto'
    ) {
      failInvalidRequest('command.patch.modelSelectionMode is unsupported.');
    }
    if (
      command.patch.providerType !== undefined &&
      command.patch.providerType !== 'claude' &&
      command.patch.providerType !== 'codex' &&
      command.patch.providerType !== 'ollama' &&
      command.patch.providerType !== 'cursor' &&
      command.patch.providerType !== 'copilot' &&
      command.patch.providerType !== 'antigravity' &&
      command.patch.providerType !== 'opencode'
    ) {
      failInvalidRequest('command.patch.providerType is unsupported.');
    }
    if (command.patch.model !== undefined) {
      readBoundedString(command.patch.model, 'command.patch.model');
    }
    readOptionalBoolean(
      command.patch.modelExplicitlyChosen,
      'command.patch.modelExplicitlyChosen',
    );
    readOptionalBoolean(
      command.patch.billingExplicitlyChosen,
      'command.patch.billingExplicitlyChosen',
    );
    if (
      command.patch.autoArchive !== undefined &&
      command.patch.autoArchive !== null
    ) {
      readOptionalBoolean(
        command.patch.autoArchive,
        'command.patch.autoArchive',
      );
    }
    if (
      command.patch.sdkSessionId !== undefined &&
      command.patch.sdkSessionId !== null
    ) {
      readBoundedString(
        command.patch.sdkSessionId,
        'command.patch.sdkSessionId',
      );
    }
    if (command.patch.globalInstructionsSnapshot !== undefined) {
      readBoundedString(
        command.patch.globalInstructionsSnapshot,
        'command.patch.globalInstructionsSnapshot',
        { allowEmpty: true },
      );
    }
    if (
      command.patch.pluginSelections !== undefined &&
      !isChatTabPluginSelections(command.patch.pluginSelections)
    ) {
      failInvalidRequest('command.patch.pluginSelections is malformed.');
    }
    if (
      command.expectedPluginSelections !== undefined &&
      !isChatTabPluginSelections(command.expectedPluginSelections)
    ) {
      failInvalidRequest('command.expectedPluginSelections is malformed.');
    }
    const based: unknown = command.basedOnChatPlugins;
    if (based !== undefined) {
      if (!isRecord(based))
        failInvalidRequest('command.basedOnChatPlugins is malformed.');
      assertExactKeys(
        based,
        new Set([
          'pluginSelections',
          'disabledGlobalPluginSelections',
          'deferredToolsAllowed',
        ]),
        'command.basedOnChatPlugins',
      );
    }
    if (
      command.startsUntrackedPlan !== undefined &&
      command.startsUntrackedPlan !== true
    )
      failInvalidRequest('command.startsUntrackedPlan is malformed.');
    const reviewed = command.expectedTrackedPlanRevision;
    if (reviewed !== undefined) {
      if (!isRecord(reviewed))
        failInvalidRequest('command.expectedTrackedPlanRevision is malformed.');
      assertExactKeys(
        reviewed,
        new Set(['planId', 'revisionNumber']),
        'command.expectedTrackedPlanRevision',
      );
      readId(reviewed.planId, 'command.expectedTrackedPlanRevision.planId');
      readRevision(
        reviewed.revisionNumber,
        'command.expectedTrackedPlanRevision.revisionNumber',
      );
    }
    if (
      command.patch.selectedRepoId !== undefined &&
      command.patch.selectedRepoId !== null
    ) {
      readId(command.patch.selectedRepoId, 'command.patch.selectedRepoId');
    }
    if (
      command.patch.aiCreditsRouting !== undefined &&
      command.patch.aiCreditsRouting !== null
    ) {
      validateAiCreditsRouting(
        command.patch.aiCreditsRouting,
        'command.patch.aiCreditsRouting',
      );
    }
    if (
      command.patch.scheduledSendDraft !== undefined &&
      command.patch.scheduledSendDraft !== null
    ) {
      if (!isRecord(command.patch.scheduledSendDraft)) {
        failInvalidRequest(
          'command.patch.scheduledSendDraft must be an object or null.',
        );
      }
      assertExactKeys(
        command.patch.scheduledSendDraft,
        new Set(['runAt']),
        'command.patch.scheduledSendDraft',
      );
      readBoundedString(
        command.patch.scheduledSendDraft.runAt,
        'command.patch.scheduledSendDraft.runAt',
      );
    }
    for (const field of [
      'unread',
      'planMode',
      'deferredToolsAllowed',
      'subscriptionBillingOverride',
      'codexFastModeEnabled',
      'hasOutstandingProposal',
      'pinned',
    ]) {
      if (field === 'codexFastModeEnabled' && command.patch[field] === null)
        continue;
      readOptionalBoolean(command.patch[field], `command.patch.${field}`);
    }
    if (
      command.patch.fileViewMode !== undefined &&
      command.patch.fileViewMode !== null &&
      command.patch.fileViewMode !== 'raw' &&
      command.patch.fileViewMode !== 'preview' &&
      command.patch.fileViewMode !== 'table' &&
      command.patch.fileViewMode !== 'diff'
    ) {
      failInvalidRequest('command.patch.fileViewMode is unsupported.');
    }
    if (
      command.patch.fileDiffContext !== undefined &&
      !isFileDiffContext(command.patch.fileDiffContext)
    ) {
      failInvalidRequest('command.patch.fileDiffContext is invalid.');
    }
    if (command.patch.filePath !== undefined) {
      readBoundedString(command.patch.filePath, 'command.patch.filePath');
    }
    if (command.patch.title !== undefined) {
      readBoundedString(command.patch.title, 'command.patch.title');
    }
    if (
      command.patch.proposalMode !== undefined &&
      command.patch.proposalMode !== 'optional' &&
      command.patch.proposalMode !== 'required'
    ) {
      failInvalidRequest('command.patch.proposalMode is unsupported.');
    }
    if (command.patch.modelConfig !== undefined) {
      if (!isRecord(command.patch.modelConfig)) {
        failInvalidRequest('command.patch.modelConfig must be an object.');
      }
      assertExactKeys(
        command.patch.modelConfig,
        MODEL_CONFIG_KEYS,
        'command.patch.modelConfig',
      );
      readOptionalBoolean(
        command.patch.modelConfig.fastMode,
        'command.patch.modelConfig.fastMode',
      );
      validateCodexSpeedFields(
        command.patch.modelConfig,
        'command.patch.modelConfig',
      );
      if (
        command.patch.modelConfig.thinkingLevel !== undefined &&
        (typeof command.patch.modelConfig.thinkingLevel !== 'string' ||
          !isChatThinkingLevel(command.patch.modelConfig.thinkingLevel))
      ) {
        failInvalidRequest(
          'command.patch.modelConfig.thinkingLevel is unsupported.',
        );
      }
    }
    if (
      command.patch.thinkingLevel !== undefined &&
      (typeof command.patch.thinkingLevel !== 'string' ||
        !isChatThinkingLevel(command.patch.thinkingLevel))
    ) {
      failInvalidRequest('command.patch.thinkingLevel is unsupported.');
    }
    if (
      command.patch.interfaceMode !== undefined &&
      command.patch.interfaceMode !== null &&
      command.patch.interfaceMode !== 'canopy' &&
      command.patch.interfaceMode !== 'claude-code' &&
      command.patch.interfaceMode !== 'auto'
    ) {
      failInvalidRequest('command.patch.interfaceMode is unsupported.');
    }
    if (
      command.patch.pendingPlanExit !== undefined &&
      command.patch.pendingPlanExit !== null &&
      !isRecord(command.patch.pendingPlanExit)
    ) {
      failInvalidRequest(
        'command.patch.pendingPlanExit must be an object or null.',
      );
    }
    if (isRecord(command.patch.pendingPlanExit)) {
      assertJsonValue(
        command.patch.pendingPlanExit,
        'command.patch.pendingPlanExit',
        new Set(),
      );
    }
    if (
      command.patch.pendingPlanExitRequestId !== undefined &&
      command.patch.pendingPlanExitRequestId !== null
    ) {
      readId(
        command.patch.pendingPlanExitRequestId,
        'command.patch.pendingPlanExitRequestId',
      );
    }
    if (
      command.patch.trackedPlanImplementation !== undefined &&
      command.patch.trackedPlanImplementation !== null &&
      !TrackedPlanImplementationInputSchema.safeParse(
        command.patch.trackedPlanImplementation,
      ).success
    )
      failInvalidRequest(
        'command.patch.trackedPlanImplementation must contain only attempt identity.',
      );
    const trackedPlanId = command.patch.trackedPlanId;
    if (trackedPlanId !== undefined && trackedPlanId !== null) {
      readBoundedString(trackedPlanId, 'command.patch.trackedPlanId');
    }
    const trackedPlanSource = command.patch.trackedPlanSource;
    if (
      trackedPlanSource !== undefined &&
      trackedPlanSource !== null &&
      (typeof trackedPlanSource !== 'string' ||
        ![
          'claude',
          'codex',
          'ollama',
          'cursor',
          'copilot',
          'antigravity',
          'opencode',
          'pipeline',
          'imported',
          'detected',
        ].includes(trackedPlanSource))
    ) {
      failInvalidRequest('command.patch.trackedPlanSource is unsupported.');
    }
    const trackedPlanReviewStatus = command.patch.trackedPlanReviewStatus;
    if (
      trackedPlanReviewStatus !== undefined &&
      trackedPlanReviewStatus !== null &&
      (typeof trackedPlanReviewStatus !== 'string' ||
        !['pending', 'approved', 'dismissed'].includes(trackedPlanReviewStatus))
    ) {
      failInvalidRequest(
        'command.patch.trackedPlanReviewStatus is unsupported.',
      );
    }
    const latestRevisionNumber = command.patch.latestRevisionNumber;
    if (
      latestRevisionNumber !== undefined &&
      latestRevisionNumber !== null &&
      (typeof latestRevisionNumber !== 'number' ||
        !Number.isInteger(latestRevisionNumber) ||
        latestRevisionNumber < 0)
    ) {
      failInvalidRequest(
        'command.patch.latestRevisionNumber must be a non-negative integer or null.',
      );
    }
    const attentionDismissedAt = command.patch.attentionDismissedAt;
    if (
      attentionDismissedAt !== undefined &&
      attentionDismissedAt !== null &&
      (typeof attentionDismissedAt !== 'number' ||
        !Number.isFinite(attentionDismissedAt) ||
        attentionDismissedAt < 0)
    ) {
      failInvalidRequest(
        'command.patch.attentionDismissedAt must be a non-negative number or null.',
      );
    }
    if (
      command.patch.pendingSystemInstructions !== undefined &&
      command.patch.pendingSystemInstructions !== null &&
      (!Array.isArray(command.patch.pendingSystemInstructions) ||
        command.patch.pendingSystemInstructions.some(
          (instruction) =>
            !isRecord(instruction) ||
            Object.keys(instruction).some(
              (key) => key !== 'id' && key !== 'text',
            ) ||
            typeof instruction.id !== 'string' ||
            instruction.id.length === 0 ||
            instruction.id.length > MAX_ID_LENGTH ||
            typeof instruction.text !== 'string' ||
            instruction.text.length > MAX_TEXT_LENGTH,
        ))
    ) {
      failInvalidRequest('command.patch.pendingSystemInstructions is invalid.');
    }
    if (command.patch.sharedRun !== undefined) {
      if (command.patch.sharedRun !== null) {
        if (!isRecord(command.patch.sharedRun)) {
          failInvalidRequest(
            'command.patch.sharedRun must be an object or null.',
          );
        }
        assertExactKeys(
          command.patch.sharedRun,
          new Set([
            'externalId',
            'teamId',
            'teamName',
            'organizationId',
            'organizationName',
            'shareScope',
            'sharedAt',
            'commentRevision',
            'unreadCommentCount',
          ]),
          'command.patch.sharedRun',
        );
        readBoundedString(
          command.patch.sharedRun.externalId,
          'command.patch.sharedRun.externalId',
        );
        readBoundedString(
          command.patch.sharedRun.sharedAt,
          'command.patch.sharedRun.sharedAt',
        );
        if (
          command.patch.sharedRun.shareScope !== 'private' &&
          command.patch.sharedRun.shareScope !== 'team' &&
          command.patch.sharedRun.shareScope !== 'organization'
        ) {
          failInvalidRequest(
            'command.patch.sharedRun.shareScope is unsupported.',
          );
        }
        const optionalStringFields: Array<readonly [string, unknown]> = [
          ['teamId', command.patch.sharedRun.teamId],
          ['teamName', command.patch.sharedRun.teamName],
          ['organizationId', command.patch.sharedRun.organizationId],
          ['organizationName', command.patch.sharedRun.organizationName],
        ];
        for (const [field, value] of optionalStringFields) {
          if (value !== undefined) {
            readBoundedString(value, `command.patch.sharedRun.${field}`);
          }
        }
        for (const field of [
          'commentRevision',
          'unreadCommentCount',
        ] as const) {
          const value = command.patch.sharedRun[field];
          if (
            value !== undefined &&
            (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
          ) {
            failInvalidRequest(
              `command.patch.sharedRun.${field} must be a non-negative integer.`,
            );
          }
        }
      }
    }
    if (command.patch.agentArtifactCarryByTurn !== undefined) {
      if (
        command.patch.agentArtifactCarryByTurn !== null &&
        !isRecord(command.patch.agentArtifactCarryByTurn)
      ) {
        failInvalidRequest(
          'command.patch.agentArtifactCarryByTurn must be an object or null.',
        );
      }
      assertJsonValue(
        command.patch.agentArtifactCarryByTurn,
        'command.patch.agentArtifactCarryByTurn',
        new Set(),
      );
      if (isRecord(command.patch.agentArtifactCarryByTurn)) {
        for (const [turnId, receipts] of Object.entries(
          command.patch.agentArtifactCarryByTurn,
        )) {
          readMessageAnchorId(
            turnId,
            'command.patch.agentArtifactCarryByTurn turn id',
          );
          if (
            !Array.isArray(receipts) ||
            receipts.length > MAX_ARRAY_ENTRIES ||
            receipts.some((receipt) => {
              const serialized = serializeAgentArtifactReceipt(receipt);
              return (
                serialized === null ||
                (serialized.kind !== 'pipeline_run' &&
                  serialized.kind !== 'github_workflow_run') ||
                !isDeepStrictEqual(serialized, receipt)
              );
            })
          ) {
            failInvalidRequest(
              'command.patch.agentArtifactCarryByTurn is malformed.',
            );
          }
        }
      }
    }
  }
  if (commandType === 'chat.set_model') {
    readBoundedString(command.model, 'command.model');
    if (
      command.preserveModelSelectionMode !== undefined &&
      command.preserveModelSelectionMode !== true
    ) {
      failInvalidRequest('command.preserveModelSelectionMode must be true.');
    }
    if (command.autoRoutedMessageId !== undefined) {
      readId(command.autoRoutedMessageId, 'command.autoRoutedMessageId');
    }
    if (
      command.providerType !== 'claude' &&
      command.providerType !== 'codex' &&
      command.providerType !== 'ollama' &&
      command.providerType !== 'cursor' &&
      command.providerType !== 'copilot' &&
      command.providerType !== 'antigravity' &&
      command.providerType !== 'opencode'
    ) {
      failInvalidRequest('command.providerType is unsupported.');
    }
    if (
      command.executionHarness !== undefined &&
      command.executionHarness !== 'claude' &&
      command.executionHarness !== 'codex' &&
      command.executionHarness !== 'cursor' &&
      command.executionHarness !== 'copilot' &&
      command.executionHarness !== 'antigravity' &&
      command.executionHarness !== 'opencode'
    ) {
      failInvalidRequest('command.executionHarness is unsupported.');
    }
    if (command.settings !== undefined) {
      if (!isRecord(command.settings)) {
        failInvalidRequest('command.settings must be an object.');
      }
      assertExactKeys(
        command.settings,
        new Set([
          'thinkingLevel',
          'modelConfig',
          'codexFastModeEnabled',
          'interfaceMode',
        ]),
        'command.settings',
      );
      if (
        typeof command.settings.thinkingLevel !== 'string' ||
        !isChatThinkingLevel(command.settings.thinkingLevel)
      ) {
        failInvalidRequest('command.settings.thinkingLevel is unsupported.');
      }
      if (!isRecord(command.settings.modelConfig)) {
        failInvalidRequest('command.settings.modelConfig must be an object.');
      }
      assertExactKeys(
        command.settings.modelConfig,
        MODEL_CONFIG_KEYS,
        'command.settings.modelConfig',
      );
      if (
        typeof command.settings.modelConfig.thinkingLevel !== 'string' ||
        !isChatThinkingLevel(command.settings.modelConfig.thinkingLevel)
      ) {
        failInvalidRequest(
          'command.settings.modelConfig.thinkingLevel is unsupported.',
        );
      }
      if (typeof command.settings.modelConfig.fastMode !== 'boolean') {
        failInvalidRequest(
          'command.settings.modelConfig.fastMode must be a boolean.',
        );
      }
      if (typeof command.settings.codexFastModeEnabled !== 'boolean') {
        failInvalidRequest(
          'command.settings.codexFastModeEnabled must be a boolean.',
        );
      }
      validateCodexSpeedFields(
        command.settings.modelConfig,
        'command.settings.modelConfig',
      );
      const settingsSpeed = command.settings.modelConfig.speed;
      if (
        isCodexSpeed(settingsSpeed) &&
        command.settings.codexFastModeEnabled !==
          codexSpeedFastMode(settingsSpeed)
      ) {
        failInvalidRequest(
          'command.settings.codexFastModeEnabled contradicts command.settings.modelConfig.speed.',
        );
      }
      if (
        command.settings.interfaceMode !== null &&
        command.settings.interfaceMode !== 'canopy' &&
        command.settings.interfaceMode !== 'claude-code' &&
        command.settings.interfaceMode !== 'auto'
      ) {
        failInvalidRequest('command.settings.interfaceMode is unsupported.');
      }
    }
    if (command.notice !== undefined) {
      if (!isRecord(command.notice)) {
        failInvalidRequest('command.notice must be an object.');
      }
      assertExactKeys(
        command.notice,
        new Set(['id', 'timestamp', 'text']),
        'command.notice',
      );
      readId(command.notice.id, 'command.notice.id');
      if (
        typeof command.notice.timestamp !== 'number' ||
        !Number.isFinite(command.notice.timestamp)
      ) {
        failInvalidRequest('command.notice.timestamp must be finite.');
      }
      readBoundedString(command.notice.text, 'command.notice.text');
    }
  }
  if (commandType === 'chat.close_tab') {
    if (
      command.mode !== 'archive' &&
      command.mode !== 'discard_empty' &&
      command.mode !== 'discard'
    ) {
      failInvalidRequest('command.mode is unsupported.');
    }
  }
  if (commandType === 'chat.mark_unread') {
    if (command.manual !== undefined && command.manual !== true) {
      failInvalidRequest('command.manual must be true when present.');
    }
  }
  if (
    commandType === 'chat.dismiss_attention' ||
    commandType === 'chat.mark_read'
  ) {
    if (command.attentionVersion !== undefined) {
      readRevision(command.attentionVersion, 'command.attentionVersion');
    }
    if (command.transcriptRevision !== undefined) {
      readRevision(command.transcriptRevision, 'command.transcriptRevision');
    }
  }
  if (commandType === 'chat.answer_question') {
    if (!Array.isArray(command.answers)) {
      failInvalidRequest('command.answers must be an array.');
    }
    command.answers.forEach((answer, index) => {
      if (!isRecord(answer)) {
        failInvalidRequest(`command.answers[${String(index)}] is invalid.`);
      }
      assertExactKeys(
        answer,
        new Set(['questionId', 'question', 'selectedOptions', 'freeformText']),
        `command.answers[${String(index)}]`,
      );
      readBoundedString(
        answer.question,
        `command.answers[${String(index)}].question`,
      );
      if (answer.questionId !== undefined) {
        readBoundedString(
          answer.questionId,
          `command.answers[${String(index)}].questionId`,
        );
      }
      readBoundedStringArray(
        answer.selectedOptions,
        `command.answers[${String(index)}].selectedOptions`,
      );
      if (answer.freeformText !== undefined) {
        readBoundedString(
          answer.freeformText,
          `command.answers[${String(index)}].freeformText`,
          { allowEmpty: true },
        );
      }
    });
  }
  if (commandType === 'chat.archive_tab') {
    readOptionalBoolean(command.unread, 'command.unread');
    readOptionalBoolean(command.keepSession, 'command.keepSession');
  }
  if (commandType === 'chat.fork_tab') {
    readOptionalBoolean(command.activate, 'command.activate');
    if (
      command.cloneMode !== undefined &&
      command.cloneMode !== 'continuation'
    ) {
      failInvalidRequest('command.cloneMode is unsupported.');
    }
    if (command.destinationTab !== undefined) {
      const destinationTab = command.destinationTab;
      if (!isPersistedChatTab(destinationTab))
        failInvalidRequest(
          'command.destinationTab must be a valid persisted chat tab.',
        );
      validateSeededChatTab(
        destinationTab,
        String(command.targetTabId),
        allowMainOnlyFields,
      );
      if (destinationTab.messages.length !== 0)
        failInvalidRequest('command.destinationTab.messages must be empty.');
    }
    if (command.sourceSdkSessionId !== undefined) {
      readBoundedString(
        command.sourceSdkSessionId,
        'command.sourceSdkSessionId',
      );
    }
    if (command.syncWarning !== undefined) {
      readBoundedString(command.syncWarning, 'command.syncWarning');
    }
  }
  if (commandType === 'chat.mark_archive_read') {
    if (typeof command.unread !== 'boolean') {
      failInvalidRequest('command.unread must be a boolean.');
    }
  }
  if (commandType === 'chat.import_session') {
    if (!isRecord(command.source)) {
      failInvalidRequest('command.source must be an object.');
    }
    if (command.source.kind === 'session_export') {
      assertExactKeys(
        command.source,
        new Set(['kind', 'exportId']),
        'command.source',
      );
      readId(command.source.exportId, 'command.source.exportId');
    } else if (command.source.kind === 'transcript') {
      assertExactKeys(
        command.source,
        new Set(['kind', 'providerType', 'content']),
        'command.source',
      );
      readBoundedString(command.source.content, 'command.source.content', {
        allowEmpty: true,
      });
      if (
        command.source.providerType !== 'claude' &&
        command.source.providerType !== 'codex' &&
        command.source.providerType !== 'ollama' &&
        command.source.providerType !== 'cursor' &&
        command.source.providerType !== 'copilot' &&
        command.source.providerType !== 'antigravity' &&
        command.source.providerType !== 'opencode'
      ) {
        failInvalidRequest('command.source.providerType is unsupported.');
      }
    } else {
      failInvalidRequest('command.source.kind is unsupported.');
    }
  }
  if (commandType === 'chat.set_scheduled_send_draft') {
    readOptionalBoolean(
      command.clearPendingRevertAttachment,
      'command.clearPendingRevertAttachment',
    );
    if (command.draft !== null) {
      if (!isRecord(command.draft)) {
        failInvalidRequest('command.draft must be an object or null.');
      }
      assertExactKeys(command.draft, new Set(['runAt']), 'command.draft');
      readBoundedString(command.draft.runAt, 'command.draft.runAt');
    }
  }
  if (!isValidatedChatCommand(command)) {
    failInvalidRequest('command.type is unsupported.');
  }
  return command;
}

export function validateChatGetStateRequest(
  value: unknown,
): ChatGetStateRequest {
  if (!isRecord(value)) {
    failInvalidRequest('Chat state request must be an object.');
  }
  assertExactKeys(value, new Set(['projectId', 'worktreeId']), 'request');
  return {
    projectId: readScopeId(value.projectId, 'projectId'),
    worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
  };
}

export function validateChatStateScopesDeclaration(
  value: unknown,
): ChatStateScopesDeclaration {
  if (!isRecord(value)) {
    failInvalidRequest('Chat state scope declaration must be an object.');
  }
  if (value.kind === 'all') {
    assertExactKeys(value, new Set(['kind']), 'declaration');
    return { kind: 'all' };
  }
  if (value.kind !== 'scopes') {
    failInvalidRequest('Unsupported chat state scope declaration.');
  }
  assertExactKeys(value, new Set(['kind', 'scopes']), 'declaration');
  if (!Array.isArray(value.scopes)) {
    failInvalidRequest('Declared chat state scopes must be an array.');
  }
  if (value.scopes.length > MAX_DECLARED_CHAT_STATE_SCOPES) {
    failInvalidRequest('Too many declared chat state scopes.');
  }
  return {
    kind: 'scopes',
    scopes: value.scopes.map((scope: unknown) =>
      validateChatGetStateRequest(scope),
    ),
  };
}

function validateInterestChatRef(value: unknown): ChatInterestChatRef {
  if (!isRecord(value))
    failInvalidRequest('Chat interest ref must be an object.');
  assertExactKeys(
    value,
    new Set(['projectId', 'worktreeId', 'chatId']),
    'chat ref',
  );
  return {
    projectId: readScopeId(value.projectId, 'projectId'),
    worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
    chatId: readId(value.chatId, 'chatId'),
  };
}

function validateInterestRunRef(value: unknown): ChatInterestRunRef {
  if (!isRecord(value))
    failInvalidRequest('Chat interest run ref must be an object.');
  assertExactKeys(
    value,
    new Set([
      'projectId',
      'worktreeId',
      'chatId',
      'delegationId',
      'runGeneration',
    ]),
    'run ref',
  );
  const chat = validateInterestChatRef({
    projectId: value.projectId,
    worktreeId: value.worktreeId,
    chatId: value.chatId,
  });
  if (
    typeof value.runGeneration !== 'number' ||
    !Number.isSafeInteger(value.runGeneration) ||
    value.runGeneration < 0
  )
    failInvalidRequest('runGeneration must be a nonnegative safe integer.');
  return {
    ...chat,
    delegationId: readId(value.delegationId, 'delegationId'),
    runGeneration: value.runGeneration,
  };
}

function uniqueByKey<Ref>(refs: Ref[], keyOf: (ref: Ref) => string): Ref[] {
  const seen = new Set<string>();
  return refs.filter((ref) => {
    const key = keyOf(ref);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function interestChatKey(ref: ChatInterestChatRef): string {
  return JSON.stringify([ref.projectId, ref.worktreeId, ref.chatId]);
}

export function validateChatInterestDeclaration(
  value: unknown,
): ChatInterestDeclaration {
  if (!isRecord(value))
    failInvalidRequest('Chat interest declaration must be an object.');
  assertExactKeys(
    value,
    new Set([
      'focused',
      'warm',
      'focusedRuns',
      'acceptsMessagesOmitted',
      'observabilityEntries',
    ]),
    'declaration',
  );
  if (
    value.acceptsMessagesOmitted !== undefined &&
    value.acceptsMessagesOmitted !== true
  )
    failInvalidRequest('acceptsMessagesOmitted must be true when present.');
  if (
    value.observabilityEntries !== undefined &&
    typeof value.observabilityEntries !== 'boolean'
  )
    failInvalidRequest('observabilityEntries must be a boolean when present.');
  if (!Array.isArray(value.focused) || value.focused.length > 32)
    failInvalidRequest('focused must be an array of at most 32 chats.');
  if (!Array.isArray(value.warm) || value.warm.length > 16)
    failInvalidRequest('warm must be an array of at most 16 chats.');
  if (
    value.focusedRuns !== undefined &&
    (!Array.isArray(value.focusedRuns) || value.focusedRuns.length > 64)
  )
    failInvalidRequest('focusedRuns must be an array of at most 64 runs.');
  const focused = uniqueByKey(
    value.focused.map(validateInterestChatRef),
    interestChatKey,
  );
  const focusedKeys = new Set(focused.map(interestChatKey));
  const warm = uniqueByKey(
    value.warm.map(validateInterestChatRef),
    interestChatKey,
  ).filter((ref) => !focusedKeys.has(interestChatKey(ref)));
  const focusedRuns = value.focusedRuns?.map(validateInterestRunRef);
  return {
    focused,
    warm,
    ...(value.acceptsMessagesOmitted === true
      ? { acceptsMessagesOmitted: true }
      : {}),
    ...(value.observabilityEntries === undefined
      ? {}
      : { observabilityEntries: value.observabilityEntries }),
    ...(focusedRuns === undefined
      ? {}
      : {
          focusedRuns: uniqueByKey(focusedRuns, (ref) =>
            JSON.stringify([
              ref.projectId,
              ref.worktreeId,
              ref.chatId,
              ref.delegationId,
              ref.runGeneration,
            ]),
          ),
        }),
  };
}

function readTranscriptOrdinal(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    failInvalidRequest(`${label} must be a nonnegative safe integer.`);
  return value;
}

export function validateChatTranscriptPageRequest(
  value: unknown,
): ChatTranscriptPageRequest {
  if (!isRecord(value))
    failInvalidRequest('Transcript request must be an object.');
  assertExactKeys(
    value,
    new Set([
      'projectId',
      'worktreeId',
      'archivedContainerId',
      'standaloneHistory',
      'chatId',
      'before',
      'view',
      'turnId',
      'transcriptRevision',
    ]),
    'request',
  );
  if (
    value.standaloneHistory !== undefined &&
    (value.standaloneHistory !== true ||
      value.archivedContainerId !== undefined)
  )
    failInvalidRequest('Invalid standalone archive scope.');
  if (
    value.archivedContainerId !== undefined &&
    value.archivedContainerId !== value.worktreeId
  )
    failInvalidRequest('Archived container must match the transcript scope.');
  if (value.view !== undefined && value.view !== 'turns')
    failInvalidRequest('Invalid transcript view.');
  if (value.turnId !== undefined && value.view !== 'turns')
    failInvalidRequest('Turn paging requires the turn view.');
  return {
    ...(value.view === 'turns' ? { view: 'turns' as const } : {}),
    ...(value.turnId !== undefined
      ? { turnId: readMessageAnchorId(value.turnId, 'turnId') }
      : {}),
    ...(value.standaloneHistory === true ? { standaloneHistory: true } : {}),
    ...(value.archivedContainerId !== undefined
      ? {
          archivedContainerId: readId(
            value.archivedContainerId,
            'archivedContainerId',
          ),
        }
      : {}),
    projectId: readScopeId(value.projectId, 'projectId'),
    worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
    chatId: readId(value.chatId, 'chatId'),
    ...(value.before !== undefined
      ? { before: readTranscriptOrdinal(value.before, 'before') }
      : {}),
    ...(value.transcriptRevision !== undefined
      ? {
          transcriptRevision: readTranscriptOrdinal(
            value.transcriptRevision,
            'transcriptRevision',
          ),
        }
      : {}),
  };
}

export function validateChatToolOutputRequest(
  value: unknown,
): ChatToolOutputRequest {
  if (!isRecord(value))
    failInvalidRequest('Tool output request must be an object.');
  assertExactKeys(
    value,
    new Set([
      'projectId',
      'worktreeId',
      'archivedContainerId',
      'standaloneHistory',
      'chatId',
      'messageId',
      'toolUseId',
      'requestId',
      'reference',
      'offset',
      'limit',
    ]),
    'request',
  );
  const reference = value.reference;
  if (!isRecord(reference))
    failInvalidRequest('Tool output reference must be an object.');
  assertExactKeys(
    reference,
    new Set([
      'version',
      'artifactId',
      'byteLength',
      'sha256',
      'encoding',
      'mediaType',
    ]),
    'reference',
  );
  if (
    reference.version !== 1 ||
    typeof reference.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(reference.sha256) ||
    reference.artifactId !== `sha256-v1-${reference.sha256}` ||
    (reference.encoding !== 'utf-8' && reference.encoding !== 'utf-16le') ||
    reference.mediaType !== 'text/plain'
  )
    failInvalidRequest('Invalid tool output reference.');
  const byteLength = readTranscriptOrdinal(reference.byteLength, 'byteLength');
  const offset = readTranscriptOrdinal(value.offset, 'offset');
  const limit = readTranscriptOrdinal(value.limit, 'limit');
  if (offset > byteLength || limit < 4 || limit > 65_536)
    failInvalidRequest('Invalid tool output range.');
  const archiveScope = readArchiveScope(value);
  return {
    ...archiveScope,
    projectId: readScopeId(value.projectId, 'projectId'),
    worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
    chatId: readId(value.chatId, 'chatId'),
    messageId: readMessageAnchorId(value.messageId, 'messageId'),
    toolUseId: readMessageAnchorId(value.toolUseId, 'toolUseId'),
    requestId: readId(value.requestId, 'requestId'),
    offset,
    limit,
    reference: {
      version: 1,
      artifactId: `sha256-v1-${reference.sha256}`,
      byteLength,
      sha256: reference.sha256,
      encoding: reference.encoding,
      mediaType: 'text/plain',
    },
  };
}

function readArchiveScope(value: JsonRecord): {
  archivedContainerId?: string;
  standaloneHistory?: true;
} {
  if (
    value.standaloneHistory !== undefined &&
    (value.standaloneHistory !== true ||
      value.archivedContainerId !== undefined)
  )
    failInvalidRequest('Invalid standalone archive scope.');
  if (
    value.archivedContainerId !== undefined &&
    value.archivedContainerId !== value.worktreeId
  )
    failInvalidRequest('Archived container must match the transcript scope.');
  return {
    ...(value.standaloneHistory === true ? { standaloneHistory: true } : {}),
    ...(value.archivedContainerId !== undefined
      ? {
          archivedContainerId: readId(
            value.archivedContainerId,
            'archivedContainerId',
          ),
        }
      : {}),
  };
}

export function validateChatVisualReadRequest(
  value: unknown,
): ChatVisualReadRequest {
  if (!isRecord(value))
    failInvalidRequest('Visual read request must be an object.');
  assertExactKeys(
    value,
    new Set([
      'projectId',
      'worktreeId',
      'archivedContainerId',
      'standaloneHistory',
      'chatId',
      'messageId',
      'toolUseId',
      'reference',
      'offset',
      'limit',
    ]),
    'request',
  );
  const reference = value.reference;
  if (!isRecord(reference))
    failInvalidRequest('Visual reference must be an object.');
  assertExactKeys(
    reference,
    new Set([
      'version',
      'visualId',
      'artifactId',
      'byteLength',
      'sha256',
      'mediaType',
      'title',
      'maxHeight',
      'heights',
    ]),
    'reference',
  );
  if (
    reference.version !== 1 ||
    typeof reference.visualId !== 'string' ||
    !isVisualId(reference.visualId) ||
    typeof reference.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(reference.sha256) ||
    reference.artifactId !== `sha256-v1-${reference.sha256}` ||
    reference.mediaType !== 'text/html' ||
    typeof reference.title !== 'string' ||
    reference.title.length < 1 ||
    reference.title.length > VISUAL_TITLE_MAX_LENGTH ||
    typeof reference.maxHeight !== 'number' ||
    !Number.isInteger(reference.maxHeight) ||
    reference.maxHeight < VISUAL_MIN_HEIGHT ||
    reference.maxHeight > VISUAL_MAX_HEIGHT
  )
    failInvalidRequest('Invalid visual reference.');
  const byteLength = readTranscriptOrdinal(reference.byteLength, 'byteLength');
  if (byteLength > VISUAL_PREPARED_MAX_BYTES)
    failInvalidRequest('Visual reference exceeds the maximum byte length.');
  const heights = reference.heights;
  if (
    heights !== undefined &&
    (!Array.isArray(heights) ||
      heights.length > VISUAL_HEIGHTS_MAX_ENTRIES ||
      heights.some(
        (pair: unknown) =>
          !Array.isArray(pair) ||
          pair.length !== 2 ||
          pair.some(
            (number: unknown) =>
              typeof number !== 'number' ||
              !Number.isFinite(number) ||
              number <= 0,
          ),
      ))
  )
    failInvalidRequest('Invalid visual heights.');
  const offset = readTranscriptOrdinal(value.offset, 'offset');
  const limit = readTranscriptOrdinal(value.limit, 'limit');
  if (offset > byteLength || limit < 1 || limit > 1_048_576)
    failInvalidRequest('Invalid visual range.');
  return {
    ...readArchiveScope(value),
    projectId: readScopeId(value.projectId, 'projectId'),
    worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
    chatId: readId(value.chatId, 'chatId'),
    messageId: readMessageAnchorId(value.messageId, 'messageId'),
    toolUseId: readMessageAnchorId(value.toolUseId, 'toolUseId'),
    reference: {
      version: 1,
      visualId: reference.visualId,
      artifactId: `sha256-v1-${reference.sha256}`,
      byteLength,
      sha256: reference.sha256,
      mediaType: 'text/html',
      title: reference.title,
      maxHeight: reference.maxHeight,
      ...(heights !== undefined ? { heights } : {}),
    },
    offset,
    limit,
  };
}

export function validateChatToolOutputCancelRequest(
  value: unknown,
): ChatToolOutputCancelRequest {
  if (!isRecord(value))
    failInvalidRequest('Tool output cancellation must be an object.');
  assertExactKeys(value, new Set(['requestId']), 'request');
  return { requestId: readId(value.requestId, 'requestId') };
}

export function validateChatCommandRequest(
  value: unknown,
  options: { allowMainOnlyFields?: boolean } = {},
): ChatCommandRequest {
  if (!isRecord(value)) {
    failInvalidRequest('Chat command request must be an object.');
  }
  if (options.allowMainOnlyFields !== true) {
    try {
      assertUntrustedChatInput(value);
    } catch (error) {
      failInvalidRequest(
        error instanceof Error
          ? error.message
          : 'Chat command request contains main-only attribution.',
      );
    }
  }
  assertJsonValue(value, 'request', new Set());
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    failInvalidRequest('Chat command request must be JSON serializable.');
  }
  const command = value.command;
  const maxCommandBytes =
    isRecord(command) &&
    command.type === 'chat.create_tab' &&
    command.seedTab !== undefined
      ? MAX_SEEDED_CHAT_COMMAND_BYTES
      : MAX_COMMAND_BYTES;
  if (bytes > maxCommandBytes) {
    failInvalidRequest('Chat command request exceeds the payload-size limit.');
  }
  assertExactKeys(
    value,
    new Set([
      'schemaVersion',
      'commandId',
      'projectId',
      'worktreeId',
      'expectedRevision',
      'expectedTabRevision',
      'command',
    ]),
    'request',
  );
  if (value.schemaVersion !== 1) {
    failInvalidRequest('schemaVersion must equal 1.');
  }
  if (!isRecord(value.command)) {
    failInvalidRequest('command must be an object.');
  }
  const expectedRevision =
    value.expectedRevision === undefined
      ? undefined
      : readRevision(value.expectedRevision, 'expectedRevision');
  const expectedTabRevision =
    value.expectedTabRevision === undefined
      ? undefined
      : readRevision(value.expectedTabRevision, 'expectedTabRevision');
  return {
    schemaVersion: 1,
    commandId: readId(value.commandId, 'commandId'),
    projectId: readScopeId(value.projectId, 'projectId'),
    worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(expectedTabRevision === undefined ? {} : { expectedTabRevision }),
    command: validateCommand(
      value.command,
      options.allowMainOnlyFields === true,
    ),
  };
}

function assertCommittedEvent(event: ChatStateChangedEvent): void {
  if (
    event.schemaVersion !== 1 ||
    !Number.isSafeInteger(event.baseRevision) ||
    !Number.isSafeInteger(event.revision) ||
    event.baseRevision < 0 ||
    event.revision <= event.baseRevision ||
    event.changes.length === 0 ||
    event.eventId.length === 0 ||
    event.projectId.length === 0 ||
    event.worktreeId.length === 0
  ) {
    throw new Error('Chat state service emitted an invalid committed event.');
  }
}

function canSend(window: BrowserWindow): boolean {
  return !window.isDestroyed() && !window.webContents.isDestroyed();
}

type ChatStatePushTarget = BrowserWindow['webContents'];

interface ToolCallIds {
  readonly messageId: string;
  readonly toolUseId: string;
}

type ChatStateSender = Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>;

const MAX_CONFIRMED_CHILD_STREAMS = 1_000;

export type ChatDelegationReadKind = 'page' | 'content' | 'blocks';

export type ChatDelegationCoreRead =
  | {
      readonly operation: 'core.chat.transcript.page';
      readonly params: CoreChatTranscriptPageParams;
    }
  | {
      readonly operation: 'core.chat.content.read';
      readonly params: CoreChatContentReadParams;
    }
  | {
      readonly operation: 'core.chat.transcript.blocks.page';
      readonly params: CoreChatTranscriptBlocksPageParams;
    };

function delegationCoreRead(
  kind: ChatDelegationReadKind,
  value: unknown,
): ChatDelegationCoreRead {
  const invalid = (): never =>
    failInvalidRequest('Delegation transcript read request is invalid.');
  const scopeOf = (request: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    archivedContainerId?: string | undefined;
  }): Pick<CoreChatTranscriptPageParams, 'scope' | 'archivedContainerId'> => ({
    scope: {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      chatId: request.chatId,
    },
    ...(request.archivedContainerId === undefined
      ? {}
      : { archivedContainerId: request.archivedContainerId }),
  });
  switch (kind) {
    case 'page': {
      const parsed = RemoteControlDelegationPageRequestSchema.safeParse(value);
      if (!parsed.success) return invalid();
      const request = parsed.data;
      return {
        operation: 'core.chat.transcript.page',
        params: {
          ...scopeOf(request),
          target: request.target,
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        },
      };
    }
    case 'content': {
      const parsed =
        RemoteControlDelegationContentRequestSchema.safeParse(value);
      if (!parsed.success) return invalid();
      const request = parsed.data;
      return {
        operation: 'core.chat.content.read',
        params: {
          ...scopeOf(request),
          target: request.target,
          messageId: request.messageId,
          blockOrdinal: request.blockOrdinal,
          field: request.field,
          ...(request.fieldSource === undefined
            ? {}
            : { fieldSource: request.fieldSource }),
          offset: request.offset,
          limit: request.limit,
        },
      };
    }
    case 'blocks': {
      const parsed =
        RemoteControlDelegationBlocksRequestSchema.safeParse(value);
      if (!parsed.success) return invalid();
      const request = parsed.data;
      return {
        operation: 'core.chat.transcript.blocks.page',
        params: {
          ...scopeOf(request),
          target: request.target,
          messageId: request.messageId,
          ...(request.firstBlockOrdinal === undefined
            ? {}
            : { firstBlockOrdinal: request.firstBlockOrdinal }),
          ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
          limit: request.limit,
          projection: 'bounded-v1',
        },
      };
    }
  }
}

function namesUnknownStream(error: unknown): boolean {
  return (
    isRecord(error) &&
    isRecord(error.payload) &&
    error.payload.code === 'core.chat.transcript.search.notFound'
  );
}

function withStoredMessageId(value: unknown): unknown {
  if (!isRecord(value) || typeof value.messageId !== 'string') return value;
  try {
    return { ...value, messageId: storedMessageId(value.messageId) };
  } catch {
    return null;
  }
}

function delegationReadChat(value: unknown): {
  projectId: string;
  worktreeId: string;
  chatId: string;
  stream: TranscriptTarget | null;
} | null {
  if (!isRecord(value)) return null;
  const { projectId, worktreeId, chatId } = value;
  const stream = TranscriptTargetSchema.safeParse(value.target);
  return typeof projectId === 'string' &&
    typeof worktreeId === 'string' &&
    typeof chatId === 'string'
    ? {
        projectId,
        worktreeId,
        chatId,
        stream: stream.success ? stream.data : null,
      }
    : null;
}

export async function serveChatDelegationRead(
  kind: ChatDelegationReadKind,
  value: unknown,
  read: (request: ChatDelegationCoreRead) => Promise<unknown>,
): Promise<RemoteControlTranscriptReadReply> {
  const request = delegationCoreRead(kind, value);
  try {
    return { ok: true, value: await read(request) };
  } catch (error) {
    if (error instanceof CanopyOperationError)
      return { ok: false, reason: transcriptReadFailure(error.payload) };
    try {
      logMainProcessError(`[chat-state] ${request.operation} failed`, error);
    } catch {}
    return { ok: false, reason: 'failed' };
  }
}

type BotTabCreateAdmission =
  | { readonly kind: 'refused'; readonly result: ChatCommandResult }
  | {
      readonly kind: 'admitted';
      readonly verify: () => Promise<string | null>;
      readonly isCurrent: () => boolean;
    };

async function botTabCreateAdmission(
  value: unknown,
): Promise<BotTabCreateAdmission | null> {
  if (typeof value !== 'object' || value === null) return null;
  const projectId: unknown = Reflect.get(value, 'projectId');
  const worktreeId: unknown = Reflect.get(value, 'worktreeId');
  const commandId: unknown = Reflect.get(value, 'commandId');
  const command: unknown = Reflect.get(value, 'command');
  if (
    typeof projectId !== 'string' ||
    !isBotProjectId(projectId) ||
    typeof command !== 'object' ||
    command === null ||
    Reflect.get(command, 'type') !== 'chat.create_tab'
  )
    return null;
  if (typeof worktreeId !== 'string' || typeof commandId !== 'string')
    throw new InvalidChatStateRequestError('Invalid chat command request.');
  const [{ assertBotChatScope }, { captureLocalBotEffectAdmission }] =
    await Promise.all([
      import('../bots/bot-chat-scope'),
      import('../bots/bot-effect-admission'),
    ]);
  const verify = async (): Promise<string | null> => {
    try {
      await assertBotChatScope({ projectId, worktreeId }, 'create');
      return null;
    } catch (error) {
      return error instanceof Error
        ? error.message
        : 'This Bot chat is not available.';
    }
  };
  const admission = captureLocalBotEffectAdmission(
    botIdForProjectId(projectId) ?? undefined,
  );
  const refusal = await verify();
  if (refusal !== null)
    return {
      kind: 'refused',
      result: { commandId, revision: 0, outcome: 'rejected', reason: refusal },
    };
  return {
    kind: 'admitted',
    verify,
    isCurrent: (): boolean => {
      try {
        return admission.assertCurrent();
      } catch {
        return false;
      }
    },
  };
}

export function registerChatStateHandlers(
  unguardedPort: DesktopChatStatePort,
  getWindows: () => Array<BrowserWindow | null>,
  runtime: {
    dispatcher: DesktopCanopyDispatcher;
    resolveCaller: (event: ChatStateSender) => CanopyCallerDescriptor;
    installScopePinProvider?: (
      provider: (scope: ChatScopeKey) => boolean,
    ) => () => void;
  },
): () => void {
  const port = guardWorkflowChatStatePort(unguardedPort);
  const rethrowLegacyError = (error: unknown): never => {
    if (error instanceof CanopyOperationError) {
      if (error.runtimeCause instanceof Error) throw error.runtimeCause;
      if (error.payload.kind === 'cancelled')
        throw new DOMException('This operation was aborted', 'AbortError');
      throw new Error(error.payload.message);
    }
    throw error;
  };
  const pairedRead = (
    event: ChatStateSender,
    read?: RemoteChatRead,
  ): PairedChatRequest | null =>
    pairedChatRequest(event.sender, () => runtime.resolveCaller(event), read);
  const refuseArchiveSource = (request: {
    readonly archivedContainerId?: string | undefined;
    readonly standaloneHistory?: boolean | undefined;
  }): void => {
    if (
      request.archivedContainerId !== undefined ||
      request.standaloneHistory === true
    )
      throw new PairedChatRefusedError();
  };
  const searches = new Map<string, AbortController>();
  registerIpcHandler<[unknown], ChatTranscriptSearchResult>(
    IPC_CHANNELS.chatSearchTranscript,
    async (event, value) => {
      if (!isRecord(value)) failInvalidRequest('Invalid transcript search.');
      assertExactKeys(
        value,
        new Set(['projectId', 'worktreeId', 'chatId', 'query', 'requestId']),
        'request',
      );
      if (
        typeof value.query !== 'string' ||
        value.query.length < 2 ||
        value.query.length > 256
      )
        failInvalidRequest('Search query must contain 2 to 256 characters.');
      const request = {
        projectId: readScopeId(value.projectId, 'projectId'),
        worktreeId: readScopeId(value.worktreeId, 'worktreeId'),
        chatId: readId(value.chatId, 'chatId'),
        query: value.query,
        requestId: readId(value.requestId, 'requestId'),
      };
      const key = `${event.sender.id}:${request.requestId}`;
      if (searches.has(key)) failInvalidRequest('Duplicate search request.');
      const controller = new AbortController();
      searches.set(key, controller);
      try {
        try {
          const read = async (
            caller: CanopyCallerDescriptor,
          ): Promise<ChatTranscriptSearchResult> =>
            (
              await runtime.dispatcher.queryChatTranscriptSearchForLegacyIpc(
                {
                  scope: {
                    workspaceId: request.projectId,
                    worktreeId: request.worktreeId,
                    chatId: request.chatId,
                  },
                  query: request.query,
                },
                { caller, signal: controller.signal },
                request.requestId,
              )
            ).legacyResult;
          const paired = pairedRead(event);
          return paired
            ? await readChatForPairedComputer({
                request: paired,
                chat: request,
                read,
                cut: cutPairedSearchResult,
              })
            : await read(runtime.resolveCaller(event));
        } catch (error) {
          return rethrowLegacyError(error);
        }
      } finally {
        searches.delete(key);
      }
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.chatCancelTranscriptSearch,
    (event, value) => {
      searches.get(`${event.sender.id}:${readId(value, 'requestId')}`)?.abort();
    },
  );
  const activeToolOutputReads = new Map<string, AbortController>();
  const requestKey = (senderId: number, requestId: string): string =>
    `${senderId}:${requestId}`;
  setChatStateCommandPort(unguardedPort);
  registerIpcHandler<[unknown], TranscriptPage>(
    IPC_CHANNELS.chatGetTranscriptPage,
    async (event, value) => {
      const request = validateChatTranscriptPageRequest(value);
      const read = async (
        caller: CanopyCallerDescriptor,
        turnId = request.turnId,
      ): Promise<TranscriptPage> =>
        (
          await runtime.dispatcher.queryChatTranscriptPageForLegacyIpc(
            {
              scope: {
                workspaceId: request.projectId,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
              },
              archivedContainerId: request.archivedContainerId,
              standaloneHistory:
                request.standaloneHistory === true ? true : undefined,
              before: request.before,
              view: request.view,
              turnId,
              transcriptRevision: request.transcriptRevision,
            },
            { caller },
          )
        ).legacyResult;
      try {
        const paired = pairedRead(event, 'page');
        if (!paired) {
          const caller = runtime.resolveCaller(event);
          return await withPageTurnRecords(await read(caller), request, caller);
        }
        refuseArchiveSource(request);
        return await readChatForPairedComputer({
          request: paired,
          chat: request,
          read: async (caller) => {
            const page = await read(
              caller,
              request.turnId && storedMessageId(request.turnId),
            );
            return remoteBridgeControllerKind(event.sender) === 'mobile'
              ? transcriptPageWithFileNames(request, page)
              : page;
          },
          cut: cutPairedTranscriptPage,
        });
      } catch (error) {
        return rethrowLegacyError(error);
      }
    },
  );
  registerIpcHandler<[unknown], ChatToolOutputResponse>(
    IPC_CHANNELS.chatReadToolOutput,
    async (event, value) => {
      const request = validateChatToolOutputRequest(value);
      const key = requestKey(event.sender.id, request.requestId);
      if (activeToolOutputReads.has(key))
        throw new Error('Duplicate tool output request');
      const controller = new AbortController();
      activeToolOutputReads.set(key, controller);
      const archivedForPairedWindow = (): Promise<boolean> =>
        chatClosedForPairedWindow(event.sender, request);
      const read = async (
        caller: CanopyCallerDescriptor,
        { messageId, toolUseId }: ToolCallIds = request,
      ): Promise<ChatToolOutputResponse> => {
        try {
          const { legacyResult } =
            await runtime.dispatcher.queryChatToolOutputForLegacyIpc(
              {
                scope: {
                  workspaceId: request.projectId,
                  worktreeId: request.worktreeId,
                  chatId: request.chatId,
                },
                archivedContainerId: request.archivedContainerId,
                standaloneHistory:
                  request.standaloneHistory === true ? true : undefined,
                messageId,
                toolUseId,
                reference: request.reference,
                offset: request.offset,
                limit: request.limit,
              },
              { caller, signal: controller.signal },
              request.requestId,
            );
          return legacyResult;
        } catch (error) {
          return rethrowLegacyError(error);
        }
      };
      try {
        const paired = pairedRead(event);
        if (paired) {
          refuseArchiveSource(request);
          return await readChatForPairedComputer({
            request: paired,
            chat: request,
            read: (caller) =>
              read(caller, {
                messageId: storedMessageId(
                  request.messageId,
                  'Tool output is unavailable',
                ),
                toolUseId: storedMessageId(
                  request.toolUseId,
                  'Tool output is unavailable',
                ),
              }),
            refusal: 'Tool output is unavailable',
            cut: cutPairedToolOutput,
          });
        }
        if (await archivedForPairedWindow())
          throw new Error('Tool output is unavailable');
        const page = await read(runtime.resolveCaller(event));
        if (await archivedForPairedWindow())
          throw new Error('Tool output is unavailable');
        return page;
      } finally {
        activeToolOutputReads.delete(key);
      }
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.chatCancelToolOutput,
    (event, value) => {
      const request = validateChatToolOutputCancelRequest(value);
      activeToolOutputReads
        .get(requestKey(event.sender.id, request.requestId))
        ?.abort();
    },
  );
  const rethrowVisualError = (error: unknown): never => {
    if (error instanceof CanopyOperationError) {
      if (error.payload.kind === 'cancelled')
        throw new DOMException('This operation was aborted', 'AbortError');
      throw new Error(error.payload.message);
    }
    throw new Error('Chat visual read failed.');
  };
  const activeVisualReads = new Set<AbortController>();
  registerIpcHandler<[unknown], ChatVisualReadResult>(
    IPC_CHANNELS.chatReadVisual,
    async (event, value) => {
      const request = validateChatVisualReadRequest(value);
      const { heights, ...reference } = request.reference;
      const controller = new AbortController();
      activeVisualReads.add(controller);
      try {
        const read = (
          caller: CanopyCallerDescriptor,
          { messageId, toolUseId }: ToolCallIds = request,
        ): Promise<ChatVisualReadResult> =>
          runtime.dispatcher.query(
            'core.chat.visual.read',
            {
              scope: {
                workspaceId: request.projectId,
                worktreeId: request.worktreeId,
                chatId: request.chatId,
              },
              archivedContainerId: request.archivedContainerId,
              standaloneHistory:
                request.standaloneHistory === true ? true : undefined,
              messageId,
              toolUseId,
              reference: {
                ...reference,
                ...(heights
                  ? {
                      heights: heights.map(
                        ([width, height]): [number, number] => [width, height],
                      ),
                    }
                  : {}),
              },
              offset: request.offset,
              limit: request.limit,
            },
            { caller, signal: controller.signal },
          );
        const paired = pairedRead(event, 'visual');
        if (paired) {
          refuseArchiveSource(request);
          return await readChatForPairedComputer({
            request: paired,
            chat: request,
            read: (caller) =>
              read(caller, {
                messageId: storedMessageId(
                  request.messageId,
                  'Chat visual is unavailable.',
                ),
                toolUseId: storedMessageId(
                  request.toolUseId,
                  'Chat visual is unavailable.',
                ),
              }),
            refusal: 'Chat visual is unavailable.',
            cut: cutPairedVisual,
          });
        }
        if (await chatClosedForPairedWindow(event.sender, request))
          throw new Error('Chat visual is unavailable.');
        const result = await read(runtime.resolveCaller(event));
        if (await chatClosedForPairedWindow(event.sender, request))
          throw new Error('Chat visual is unavailable.');
        return result;
      } catch (error) {
        return rethrowVisualError(error);
      } finally {
        activeVisualReads.delete(controller);
      }
    },
  );
  const activeDelegationReads = new Set<AbortController>();
  const confirmedChildStreams = new Set<string>();
  const isRegisteredChildStream = async (
    scope: { projectId: string; worktreeId: string; chatId: string },
    target: Extract<TranscriptTarget, { kind: 'delegation' }>,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const key = JSON.stringify([
      scope.projectId,
      scope.worktreeId,
      scope.chatId,
      target.delegationId,
      target.runGeneration,
    ]);
    if (confirmedChildStreams.has(key)) return true;
    try {
      await runtime.dispatcher.query(
        'core.chat.transcript.search',
        {
          scope: {
            workspaceId: scope.projectId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
          },
          target,
          query: 'registered child stream',
        },
        { caller: PAIRED_CHAT_READER, signal },
      );
    } catch (error) {
      if (namesUnknownStream(error)) return false;
      throw error;
    }
    if (confirmedChildStreams.size >= MAX_CONFIRMED_CHILD_STREAMS)
      confirmedChildStreams.clear();
    confirmedChildStreams.add(key);
    return true;
  };
  const pairedChildReadAllowed = async (
    paired: PairedChatRequest,
    value: unknown,
    chat: ReturnType<typeof delegationReadChat>,
    signal: AbortSignal,
  ): Promise<boolean> => {
    if (
      chat?.stream?.kind !== 'delegation' ||
      chat.stream.chatId !== chat.chatId ||
      (isRecord(value) && value.archivedContainerId !== undefined)
    )
      return false;
    return (
      (await pairedDelegateReadAllowed(paired, chat)) &&
      (await isRegisteredChildStream(chat, chat.stream, signal)) &&
      pairedComputerHoldsGrant(paired, 'core.chat.read')
    );
  };
  const delegationRead =
    (kind: ChatDelegationReadKind) =>
    async (
      event: IpcMainInvokeEvent,
      value: unknown,
    ): Promise<RemoteControlTranscriptReadReply> => {
      const controller = new AbortController();
      activeDelegationReads.add(controller);
      try {
        const paired = pairedRead(event, 'delegate-child');
        const context = {
          caller: paired ? PAIRED_CHAT_READER : runtime.resolveCaller(event),
          signal: controller.signal,
        };
        const chat = delegationReadChat(value);
        let refusal: 'unavailable' | 'failed' = 'unavailable';
        const allowed = (): Promise<boolean> =>
          paired
            ? pairedChildReadAllowed(
                paired,
                value,
                chat,
                controller.signal,
              ).catch((error: unknown) => {
                logMainProcessError('[chat-state] delegate run check', error);
                refusal = 'failed';
                return false;
              })
            : chat === null
              ? Promise.resolve(!remoteBridgeIsOneWindow(event.sender))
              : pairedDelegationReadAllowed(
                  event.sender,
                  chat,
                  chat.stream,
                ).catch((error: unknown) => {
                  logMainProcessError(
                    '[chat-state] delegate read check',
                    error,
                  );
                  return false;
                });
        if (!(await allowed())) return { ok: false, reason: refusal };
        const named = paired ? withStoredMessageId(value) : value;
        if (paired && named === null)
          return { ok: false, reason: 'unavailable' };
        const reply = await serveChatDelegationRead(kind, named, (request) => {
          switch (request.operation) {
            case 'core.chat.transcript.page':
              return runtime.dispatcher.query(
                request.operation,
                request.params,
                context,
              );
            case 'core.chat.content.read':
              return runtime.dispatcher.query(
                request.operation,
                request.params,
                context,
              );
            case 'core.chat.transcript.blocks.page':
              return runtime.dispatcher.query(
                request.operation,
                request.params,
                context,
              );
          }
        });
        if (!(await allowed())) return { ok: false, reason: refusal };
        return paired && reply.ok
          ? { ok: true, value: cutPairedDelegateChildRead(kind, reply.value) }
          : reply;
      } finally {
        activeDelegationReads.delete(controller);
      }
    };
  registerIpcHandler<[unknown], RemoteControlTranscriptReadReply>(
    IPC_CHANNELS.chatReadDelegationPage,
    delegationRead('page'),
  );
  registerIpcHandler<[unknown], RemoteControlTranscriptReadReply>(
    IPC_CHANNELS.chatReadDelegationContent,
    delegationRead('content'),
  );
  registerIpcHandler<[unknown], RemoteControlTranscriptReadReply>(
    IPC_CHANNELS.chatReadDelegationBlocks,
    delegationRead('blocks'),
  );
  registerIpcHandler<[unknown], RemoteControlAttachmentPreviewReply>(
    IPC_CHANNELS.chatReadAttachmentPreview,
    async (event, value) => {
      const peer = resolveRemoteBridgeSender(event.sender);
      const stillAllowed = remoteBridgeCommitGuard(event.sender);
      if (peer === null || stillAllowed === undefined)
        return { ok: false, reason: 'refused' };
      const controller = new AbortController();
      const cancel = (): void => controller.abort();
      activeDelegationReads.add(controller);
      event.sender.once('destroyed', cancel);
      try {
        return await serveChatAttachmentPreview(
          value,
          (params, signal) =>
            runtime.dispatcher.query(
              'core.chat.attachmentPreview.read',
              params,
              { caller: runtime.resolveCaller(event), signal },
            ),
          { bridge: { peer, stillAllowed }, signal: controller.signal },
        );
      } finally {
        event.sender.removeListener('destroyed', cancel);
        activeDelegationReads.delete(controller);
      }
    },
  );
  const subscriptions = new ChatStateSubscriptions<
    Pick<BrowserWindow['webContents'], 'id' | 'isDestroyed'>
  >();
  const uninstallScopePinProvider =
    runtime.installScopePinProvider?.((scope): boolean =>
      getWindows().some((window): boolean => {
        if (!window || !canSend(window)) return false;
        const renderer = rendererContentsOf(window.webContents);
        const interest = subscriptions.interestOf(renderer);
        const matchesScope = (chat: ChatInterestChatRef): boolean =>
          chat.projectId === scope.projectId &&
          chat.worktreeId === scope.worktreeId;
        return (
          interest?.focused.some(matchesScope) === true ||
          interest?.warm.some(matchesScope) === true
        );
      }),
    ) ?? ((): void => undefined);
  const removeInterestE2eHook = installChatInterestE2eHook(subscriptions);
  const removeInterestLookup = installChatInterestLookup((contents) =>
    subscriptions.interestOf(contents),
  );
  const eventInterestFilter = new ChatEventInterestFilter();
  const removeEventFilter = setRendererDeliveryFilter(
    IPC_CHANNELS.chatEvent,
    (target, args) =>
      isInterestSubscriber(target) &&
      eventInterestFilter.shouldDrop(
        target,
        subscriptions.interestOf(target),
        args[0],
      ),
  );
  const removeObservabilityEventFilter = setRendererDeliveryFilter(
    IPC_CHANNELS.observabilityEvent,
    (target, args) =>
      isInterestSubscriber(target) &&
      shouldDropObservabilityEvent(subscriptions.interestOf(target), args[0]),
  );
  const pairedTarget = (
    contents: ChatStatePushTarget,
  ): PairedChatRequest | null =>
    isRemoteBridgeSender(contents)
      ? pairedRead(
          { sender: contents, senderFrame: contents.mainFrame },
          'updates',
        )
      : null;
  const mayHearChats = (contents: ChatStatePushTarget): boolean => {
    const paired = pairedTarget(contents);
    return !paired || pairedComputerHoldsGrant(paired, 'core.chat.read');
  };
  const pairedUpdates = new PairedUpdateQueue<ChatStatePushTarget>();
  const sendUpdate = (
    contents: ChatStatePushTarget,
    event: ChatStateChangedEvent,
  ): void => {
    if (contents.isDestroyed() || !mayHearChats(contents)) return;
    if (pairedTarget(contents) && !pairedTaskOpen(event)) return;
    try {
      const kind = pairedTarget(contents)
        ? remoteBridgeControllerKind(contents)
        : null;
      if (kind === 'browser' || kind === 'hosted') {
        for (const chatEvent of webChatEvents(event))
          sendToWebContents(contents, IPC_CHANNELS.chatEvent, chatEvent);
        return;
      }
      sendToWebContents(contents, IPC_CHANNELS.chatStateChanged, event);
    } catch {}
  };
  const delivery = new ChatStateDelivery<ChatStatePushTarget>({
    transform: (target, event): ChatStateChangedEvent | null => {
      const filtered = filterChatStateBodies(
        isInterestSubscriber(target)
          ? subscriptions.interestOf(target)
          : undefined,
        pairedTarget(target) ? event : withPushedSettings(event),
      );
      if (!pairedTarget(target)) return filtered;
      try {
        return cutPairedChatEvent(filtered);
      } catch {
        return null;
      }
    },
    deliver: (contents, event): void => {
      const paired = pairedTarget(contents);
      if (!paired) sendUpdate(contents, event);
      else
        pairedUpdates.send(contents, event, paired, (update) =>
          sendUpdate(contents, update),
        );
    },
    setTimer: (callback, delayMs): (() => void) => {
      const timer = setTimeout(callback, delayMs);
      return (): void => {
        clearTimeout(timer);
      };
    },
    now: (): number => performance.now(),
  });
  const removeDeliveryBarrier = addRendererDeliveryBarrier(
    (target, channel): void => {
      if (channel !== IPC_CHANNELS.chatStateChanged)
        delivery.flushTarget(target);
    },
  );
  const watchedSubscribers = new WeakSet<object>();
  const watchSubscriber = (subscriber: BrowserWindow['webContents']): void => {
    if (watchedSubscribers.has(subscriber)) return;
    watchedSubscribers.add(subscriber);
    subscriber.once?.('destroyed', () => {
      subscriptions.reset(subscriber);
      delivery.forgetTarget(subscriber);
    });
  };
  registerIpcHandler<[unknown], ChatStateSnapshot>(
    IPC_CHANNELS.chatGetState,
    async (event, value) => {
      const request = validateChatGetStateRequest(value);
      watchSubscriber(event.sender);
      const endSnapshot = delivery.beginSnapshot(
        event.sender,
        request.projectId,
        request.worktreeId,
      );
      let revision: number | undefined;
      try {
        const read = async (
          caller: CanopyCallerDescriptor,
        ): Promise<ChatStateSnapshot> =>
          (
            await runtime.dispatcher.queryChatStateForLegacyIpc(
              {
                scope: {
                  workspaceId: request.projectId,
                  worktreeId: request.worktreeId,
                },
              },
              { caller },
            )
          ).legacyResult;
        const paired = pairedRead(event, 'state');
        const state = paired
          ? await readChatForPairedComputer({
              request: paired,
              chat: {
                projectId: request.projectId,
                worktreeId: request.worktreeId,
              },
              read: async (caller) => {
                const answer = await readTabsPastLostChanges(request, () =>
                  read(caller),
                );
                const times = await readPairedSendTimes(
                  paired,
                  request,
                  chatIdsOf(answer.tabsFile),
                );
                return { answer, times };
              },
              cut: ({ answer, times }) => {
                if (
                  answer.projectId !== request.projectId ||
                  answer.worktreeId !== request.worktreeId
                )
                  throw new PairedChatRefusedError();
                const cut = cutPairedChatState(answer);
                return {
                  ...cut,
                  tabsFile: withPairedSendTimes(cut.tabsFile, times),
                };
              },
            })
          : await read(runtime.resolveCaller(event));
        revision = state.revision;
        return state;
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.runtimeCause !== undefined
        ) {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return await Promise.reject(error.runtimeCause);
        }
        throw error;
      } finally {
        endSnapshot(revision);
      }
    },
  );
  registerIpcHandler<[unknown], ChatCommandResult>(
    IPC_CHANNELS.chatCommand,
    async (event, value) => {
      const oneWindow = remoteBridgeIsOneWindow(event.sender);
      const legacyEffort = remoteBridgeHasLegacyEffort(event.sender);
      const canCommit = remoteBridgeCommitGuard(event.sender);
      const remoteSenderLabel = canCommit
        ? remoteBridgeSenderLabel(event.sender)
        : undefined;
      const remoteHoldOwner = canCommit
        ? remoteBridgeHoldOwner(event.sender)
        : undefined;
      try {
        const press =
          isRecord(value) &&
          (canCommit === undefined || value.composerOwner !== undefined)
            ? windowCommandPress(value)
            : undefined;
        if (press) {
          if (!press.owns()) return press.rejected;
          value = press.envelope;
        }
        const botCreate = oneWindow ? null : await botTabCreateAdmission(value);
        if (botCreate?.kind === 'refused') return botCreate.result;
        const caller = runtime.resolveCaller(event);
        const dispatchOptions = createChatCommandDispatchOptions(
          port,
          runtime.dispatcher,
          caller,
        );
        if (
          canCommit !== undefined &&
          dispatchOptions.daemonOnly === true &&
          namesCommand(value, PAIRED_MARK_COMMANDS)
        ) {
          const validated = validateChatCommandRequest(value);
          const mark = pairedMarkCommand(validated.command, oneWindow);
          if (mark !== null) {
            const marking = {
              sender: event.sender,
              resolveCaller: (): CanopyCallerDescriptor =>
                runtime.resolveCaller(event),
            };
            return await dispatchPairedMark(
              validated,
              mark,
              () => pairedDeviceMayMarkChats(marking, oneWindow),
              dispatchOptions,
            );
          }
        }
        if (oneWindow) {
          const validated = validateChatCommandRequest(value);
          const isCreate = validated.command.type === 'chat.create_tab';
          const createScope = {
            projectId: validated.projectId,
            worktreeId: validated.worktreeId,
          };
          if (isCreate) {
            if (canCommit?.() !== true) {
              return {
                commandId: validated.commandId,
                revision: 0,
                outcome: 'rejected',
                reason:
                  'The paired session no longer authorizes this chat creation.',
              };
            }
            if (!(await isOneWindowCreateTargetRegistered(createScope))) {
              return {
                commandId: validated.commandId,
                revision: 0,
                outcome: 'rejected',
                reason: ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
              };
            }
          }
          return await dispatchOneWindowChatCommand(validated, {
            ...dispatchOptions,
            ...(validated.command.type === 'chat.patch_tab_settings' &&
            isOneWindowModesPatch(validated.command.patch)
              ? { throughSettingsHost: true }
              : {}),
            ...(canCommit === undefined
              ? {}
              : {
                  executionOptions: {
                    remoteController: true,
                    ...(legacyEffort ? { legacyCodexEffort: true } : {}),
                    oneWindowController: true,
                    remoteInput: true,
                    ...(remoteSenderLabel ? { remoteSenderLabel } : {}),
                    ...(remoteHoldOwner ? { remoteHoldOwner } : {}),
                    canCommitSend: canCommit,
                    canCommitSettings: canCommit,
                    canCommitCreate: isCreate
                      ? (): boolean =>
                          canCommit() &&
                          isOneWindowCreateTargetActive(createScope)
                      : canCommit,
                    ...(isCreate
                      ? {
                          preserveActiveTab: true,
                          verifyCanCommitCreate: async (): Promise<
                            string | null
                          > =>
                            (await isOneWindowCreateTargetRegistered(
                              createScope,
                            ))
                              ? null
                              : ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
                          prepareCreateTab: prepareOneWindowCreateTab,
                        }
                      : {}),
                  },
                }),
          });
        }
        if (
          canCommit !== undefined &&
          namesCommand(value, REMOTE_CLOSE_COMMANDS)
        ) {
          const validated = validateChatCommandRequest(value);
          const closed = remoteCloseCommand(validated.command);
          if (closed !== null) {
            const closing = {
              sender: event.sender,
              resolveCaller: (): CanopyCallerDescriptor =>
                runtime.resolveCaller(event),
            };
            return await closeChatForRemoteDevice({
              request: { ...validated, command: closed },
              mayClose: () => pairedComputerMayClose(closing),
              options: dispatchOptions,
            });
          }
        }
        if (
          canCommit !== undefined &&
          dispatchOptions.daemonOnly === true &&
          isRecord(value) &&
          isRecord(value.command) &&
          value.command.type === 'chat.create_tab'
        ) {
          const validated = validateChatCommandRequest(value);
          const { command, projectId, worktreeId } = validated;
          const target = { projectId, worktreeId };
          const creating = {
            sender: event.sender,
            resolveCaller: (): CanopyCallerDescriptor =>
              runtime.resolveCaller(event),
          };
          if (command.type === 'chat.create_tab')
            return await createChatForPairedDevice(
              validated,
              command,
              dispatchOptions,
              {
                canCommit: () =>
                  pairedDeviceMayChangeChats(creating) &&
                  (botCreate !== null || isOneWindowCreateTargetActive(target)),
                verify:
                  botCreate?.verify ??
                  (async (): Promise<string | null> =>
                    (await isOneWindowCreateTargetRegistered(target))
                      ? null
                      : ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON),
                ...(botCreate && {
                  lapsed: (): string | null =>
                    botCreate.isCurrent()
                      ? null
                      : 'This Bot chat is not available.',
                }),
                legacyCodexEffort: legacyEffort,
              },
            );
        }
        if (
          canCommit !== undefined &&
          dispatchOptions.daemonOnly === true &&
          isRecord(value) &&
          isRecord(value.command) &&
          value.command.type === 'chat.create_file_tab'
        ) {
          const validated = validateChatCommandRequest(value);
          const { command, projectId, worktreeId } = validated;
          const target = { projectId, worktreeId };
          if (command.type === 'chat.create_file_tab')
            return await dispatchPairedFileTab(
              validated,
              command,
              dispatchOptions,
              {
                canCommit: () =>
                  canCommit() &&
                  runtime
                    .resolveCaller(event)
                    .grants.includes('core.chat.write') &&
                  isOneWindowCreateTargetActive(target),
                verify: async () =>
                  (await isOneWindowCreateTargetRegistered(target))
                    ? null
                    : ONE_WINDOW_CREATE_TARGET_UNAVAILABLE_REASON,
              },
            );
        }
        const botCommit =
          botCreate === null
            ? {}
            : {
                canCommitCreate: (): boolean =>
                  (canCommit === undefined || canCommit()) &&
                  botCreate.isCurrent(),
                verifyCanCommitCreate: botCreate.verify,
              };
        const mention = rootRelativeMentionSend(value);
        const mentioning = {
          sender: event.sender,
          resolveCaller: (): CanopyCallerDescriptor =>
            runtime.resolveCaller(event),
        };
        const mentions =
          canCommit !== undefined &&
          dispatchOptions.daemonOnly === true &&
          isRecord(value) &&
          typeof value.projectId === 'string' &&
          typeof value.worktreeId === 'string' &&
          isRecord(value.command) &&
          value.command.type === 'chat.send_message' &&
          Array.isArray(value.command.fileReferences)
            ? pairedFileMentions(
                value.command.fileReferences,
                () =>
                  pairedDeviceMayChangeChats(mentioning)
                    ? null
                    : REMOTE_SEND_GRANT_REASON,
                readReferenceRoots.bind(
                  null,
                  runtime.dispatcher,
                  caller,
                  value.projectId,
                  value.worktreeId,
                ),
              )
            : undefined;
        const dispatch = (): Promise<ChatCommandResult> =>
          dispatchChatCommandForLegacyIpc(
            value,
            {
              ...dispatchOptions,
              ...(mentions && { pairedMentions: mentions }),
              ...(canCommit === undefined && botCreate === null
                ? {}
                : {
                    executionOptions: {
                      ...(canCommit === undefined
                        ? {}
                        : {
                            remoteController: true,
                            ...(legacyEffort
                              ? { legacyCodexEffort: true }
                              : {}),
                            remoteInput: true,
                            ...(remoteSenderLabel ? { remoteSenderLabel } : {}),
                            ...(remoteHoldOwner ? { remoteHoldOwner } : {}),
                            canCommitSend: canCommit,
                            canCommitCreate: canCommit,
                            canCommitSettings: canCommit,
                          }),
                      ...botCommit,
                    },
                  }),
            },
            mention === null
              ? undefined
              : {
                  projectId: mention.projectId,
                  worktreeId: mention.worktreeId,
                  run: (): Promise<ChatCommandPrepared> =>
                    prepareRootRelativeMentionSend(value, mention, {
                      dispatcher: runtime.dispatcher,
                      caller,
                      port,
                      canCommit,
                      mentions,
                    }),
                },
          );
        return await (press ? press.run(dispatch) : dispatch());
      } catch (error) {
        if (error instanceof InvalidChatStateRequestError)
          throw classifyError(error, 'input.not_accepted');
        if (isChatScopeDeletingError(error))
          throw classifyError(error, 'external.state_changed');
        throw error;
      }
    },
    {
      onPairedScopeRefused: (value) => ({
        commandId:
          isRecord(value) && typeof value.commandId === 'string'
            ? value.commandId
            : '',
        revision: 0,
        outcome: 'rejected',
        reason: new PairedChatRefusedError().message,
      }),
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.chatSetStateScopes,
    (event, value) => {
      const subscriber = event.sender;
      if (
        event.senderFrame !== null &&
        event.senderFrame !== subscriber.mainFrame
      ) {
        failInvalidRequest('Only a window can declare its chat state scopes.');
      }
      delivery.flushTarget(subscriber);
      watchSubscriber(subscriber);
      let declaration: ChatStateScopesDeclaration;
      try {
        declaration = validateChatStateScopesDeclaration(value);
      } catch (error) {
        subscriptions.resetScopes(subscriber);
        throw error;
      }
      subscriptions.declare(
        subscriber,
        declaration.kind === 'all' ? 'all' : declaration.scopes,
      );
    },
  );
  registerIpcHandler<[unknown], void>(
    IPC_CHANNELS.chatSetInterest,
    (event, value) => {
      const subscriber = event.sender;
      if (
        event.senderFrame !== null &&
        event.senderFrame !== subscriber.mainFrame
      ) {
        subscriptions.resetInterest(subscriber);
        failInvalidRequest('Only a window can declare its chat interest.');
      }
      watchSubscriber(subscriber);
      const previous = subscriptions.interestOf(subscriber);
      let declaration: ChatInterestDeclaration;
      try {
        declaration = validateChatInterestDeclaration(value);
      } catch (error) {
        subscriptions.resetInterest(subscriber);
        throw error;
      }
      subscriptions.declareInterest(subscriber, declaration);
      notifyShownChatsChanged();
      if (!isRemoteBridgeSender(subscriber))
        for (const routeEvent of chatRouteEventsFor(declaration))
          sendToWebContents(subscriber, IPC_CHANNELS.chatEvent, routeEvent);
      const enteringRuns = runsEnteringInterest(previous, declaration);
      if (enteringRuns.length > 0) {
        notifyRunsEnteringInterest(enteringRuns);
      }
    },
  );
  let closed = false;
  const reopening = new AbortController();
  let streamHandle:
    | Awaited<
        ReturnType<DesktopCanopyDispatcher['openChatEventsForLegacyIpc']>
      >['handle']
    | undefined;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main-chat-push',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.chat.read'],
  };
  void (async (): Promise<void> => {
    let reportedEnd = false;
    let endsWithoutItem = 0;
    while (!closed) {
      let sawItem = false;
      let resolveEnded: () => void = () => undefined;
      const ended = new Promise<void>((resolve) => {
        resolveEnded = resolve;
      });
      const { handle } = await runtime.dispatcher.openChatEventsForLegacyIpc(
        { scope: 'all' },
        {
          caller,
          onFrame: (frame) => {
            if (frame.kind === 'end') {
              if (!closed && frame.outcome !== 'cancelled' && !reportedEnd) {
                reportedEnd = true;
                process.stderr.write('Chat event stream ended; reopening.\n');
              }
              delivery.resetClassification();
              resolveEnded();
              return;
            }
            sawItem = true;
            reportedEnd = false;
            const event = runtime.dispatcher.takeChatEventForLegacyIpc(
              frame.cursor,
            );
            try {
              assertCommittedEvent(event);
            } catch {
              process.stderr.write(
                'Skipped an invalid committed chat event.\n',
              );
              delivery.resetClassification();
              return;
            }
            const targets: ChatStatePushTarget[] = [];
            for (const window of getWindows()) {
              if (!window || !canSend(window)) continue;
              const renderer = rendererContentsOf(window.webContents);
              if (
                subscriptions.wants(
                  renderer,
                  event.projectId,
                  event.worktreeId,
                ) &&
                mayHearChats(renderer)
              ) {
                watchSubscriber(renderer);
                targets.push(renderer);
              }
            }
            delivery.publish(event, targets);
          },
        },
      );
      streamHandle = handle;
      if (closed) {
        handle.close();
        return;
      }
      await ended;
      streamHandle = undefined;
      if (sawItem) endsWithoutItem = 0;
      else if (!closed) {
        await runtime.dispatcher.waitToReopenChatEventsForLegacyIpc(
          reopening.signal,
          endsWithoutItem,
        );
        endsWithoutItem += 1;
      }
    }
  })().catch((error) => {
    try {
      logMainProcessError('[chat-state] event stream stopped', error);
    } catch {}
  });
  return (): void => {
    searches.forEach((controller) => controller.abort());
    searches.clear();
    activeToolOutputReads.forEach((controller) => controller.abort());
    activeToolOutputReads.clear();
    activeVisualReads.forEach((controller) => controller.abort());
    activeVisualReads.clear();
    activeDelegationReads.forEach((controller) => controller.abort());
    activeDelegationReads.clear();
    closed = true;
    reopening.abort();
    streamHandle?.close();
    runtime.dispatcher.closeChatEventsForLegacyIpc();
    delivery.dispose();
    uninstallScopePinProvider();
    removeInterestE2eHook();
    removeInterestLookup();
    removeEventFilter();
    removeObservabilityEventFilter();
    removeDeliveryBarrier();
    if (installedChatStatePort === port) setChatStateCommandPort(null);
  };
}
