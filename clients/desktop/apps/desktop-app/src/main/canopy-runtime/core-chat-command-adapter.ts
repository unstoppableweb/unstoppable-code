import { checkWindowSend } from './window-send-admission';
import {
  isWorkflowChatScope,
  type ChatLifecycleInstruction as LifecycleOperation,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionName,
} from '@canopy/protocol/canopy-core';
import {
  CoreChatMessageSendParamsSchema,
  CoreChatQueueEntryCancelParamsSchema,
  CoreChatQueueEntryUpdateParamsSchema,
  CoreChatQueueEntryForceParamsSchema,
  CoreChatArchiveParamsSchema,
  CoreChatCreateParamsSchema,
  CoreChatDeleteParamsSchema,
  CoreChatForkParamsSchema,
  CoreChatInputDeliveryActionParamsSchema,
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  AgentProviderType,
  ChatCommand,
  ChatCommandRequest,
  ChatCommandExecutionOptions,
  ChatCommandResult,
  ChatModel,
  ChatModelChangeNotice,
  ChatStateCommandPort,
  FileTreeRoot,
  ModelHarness,
  ThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  isModelHarness,
  isChatThinkingLevel,
} from '@canopy/desktop-shared/types';
import {
  codexSpeedFastMode,
  codexSpeedFromFastMode,
  isCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type { CodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  canopyCapabilityUnavailableError,
  canopyPermissionDeniedError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { FileLookups } from '@canopy/core-runtime/node';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { validateChatCommandRequest } from '../ipc/chat-state';
import { noteInstructionSave } from '../lib/instruction-saves';
import { validateId } from '../lib/validation';
import { assertNewChatIdsWithinCap } from '../lib/new-id-cap';
import { listFileTreeRoots } from '../services/files-service';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import type { DesktopInstructionDefinitions } from './desktop-instruction-definitions';
import { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';
import { trackChatCommand } from './chat-commands-in-flight';
import {
  CHAT_MESSAGE_COMMAND_ROUTES,
  isPortableTerminalPrompt,
  withLegacyChatMessageCommand,
} from './core-chat-message-command-adapter';
import { INPUT_DELIVERY_ACTION_ROUTE } from './core-chat-input-delivery-route';
import { noteTabChange, takeBackTabChange } from './paired-task-order';
import {
  asThisComputersRequest,
  isRemoteSettingsChange,
  remoteChatSettingsOf,
  REMOTE_SETTINGS_REVOKED_REASON,
  remoteSettingsRefusal,
  remoteSettingsRefusalReason,
  withoutEffortStamp,
  type RemoteChatSettings,
} from './remote-chat-settings-dispatch';
import {
  HARNESS_SWITCH_TOO_LARGE_MESSAGE,
  harnessSwitchSeed,
  harnessSwitchTooLarge,
  isHarnessSwitchCommand,
} from './harness-switch-seed';
import { withSourceApprovalHeld } from './harness-switch-approval';
import {
  dispatchRemoteHarnessSwitch,
  isRemoteHarnessSwitch,
} from './remote-harness-switch-dispatch';
import {
  dispatchRemoteChatSend,
  isRemoteChatSend,
} from './remote-chat-command-send';
import type { PairedFileMentions } from './paired-file-mentions';
import {
  isPairedSettingsCommand,
  sendHeldPairedSettings,
  waitForPairedSettingsOwnerStream,
} from './paired-settings-guard';
import { isRemoteQueueAction } from './remote-queue-actor';
import {
  isQuestionCommandRequest,
  settleAsyncQuestionOnDaemon,
} from './daemon-async-question-answer';
import {
  pairedQuestionController,
  settlePairedQuestionOnDaemon,
} from './daemon-paired-question-answer';
import {
  isAgentChatSendCaller,
  isDaemonRoutableCaller,
} from './daemon-routable-caller';

export interface ChatFileRef {
  fileRootId: string;
  relativePath: string;
}

interface ChatCommandCapture {
  archiveHost?: 'daemon' | 'in_process';
  request: ChatCommandRequest;
  executionOptions?: ChatCommandExecutionOptions;
  publishGuardId?: string;
  pairedRestoreGuardId?: string;
  restoreKeepsActiveTab?: true;
  fileRef?: ChatFileRef;
  portResult?: Promise<ChatCommandResult>;
  releaseAdmission?: () => void;
  throughSettingsHost?: boolean;
  daemonRouted?: boolean;
  onDaemonRouted?: () => void;
  remoteSettings?: RemoteChatSettings;
}

const DAEMON_ROUTABLE_SET_MODEL_OPTION_KEYS: ReadonlySet<string> = new Set([
  'expectedProviderType',
  'requireProviderSwitchConfirmation',
  'legacyCodexEffort',
  'canCommitSettings',
]);

function isDaemonRoutableSetModelOptions(
  command: ChatCommand,
  executionOptions: ChatCommandExecutionOptions | undefined,
  publishGuardId: string | undefined,
): boolean {
  if (command.type !== 'chat.set_model' || !executionOptions) return false;
  const keys = Object.keys(executionOptions);
  if (
    executionOptions.canCommitSettings !== undefined &&
    publishGuardId === undefined
  )
    return false;
  return (
    keys.length > 0 &&
    keys.every((key) => DAEMON_ROUTABLE_SET_MODEL_OPTION_KEYS.has(key))
  );
}

const DAEMON_ROUTABLE_CREATION_OPTION_KEYS: ReadonlySet<string> = new Set([
  'beforeCommit',
  'canCommitCreate',
  'preserveActiveTab',
]);

const AGENT_SEND_OPTION_KEYS: ReadonlySet<string> = new Set([
  'beforeCommit',
  'onAgentSendAccepted',
]);

function isAgentChatSend(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
): boolean {
  const { command } = request;
  return (
    command.type === 'chat.send_message' &&
    command.agentSenderProvenance !== undefined &&
    request.origin === undefined &&
    options.throughSettingsHost !== true &&
    isAgentChatSendCaller(options.caller) &&
    Object.keys(options.executionOptions ?? {}).every((key) =>
      AGENT_SEND_OPTION_KEYS.has(key),
    )
  );
}

const DAEMON_ROUTABLE_BOT_CREATE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'canCommitCreate',
  'verifyCanCommitCreate',
]);

function isDaemonRoutableOptions(
  request: ChatCommandRequest,
  executionOptions: ChatCommandExecutionOptions | undefined,
  publishGuardId: string | undefined,
): boolean {
  const { type } = request.command;
  const keys = Object.keys(executionOptions ?? {});
  if (
    (type === 'chat.create_tab' ||
      type === 'chat.close_tab' ||
      type === 'chat.set_model') &&
    keys.length > 0 &&
    keys.every((key) => DAEMON_ROUTABLE_CREATION_OPTION_KEYS.has(key))
  )
    return true;
  if (type !== 'chat.create_tab')
    return isDaemonRoutableSetModelOptions(
      request.command,
      executionOptions,
      publishGuardId,
    );
  return (
    isBotProjectId(request.projectId) &&
    keys.length > 0 &&
    keys.every((key) => DAEMON_ROUTABLE_BOT_CREATE_OPTION_KEYS.has(key))
  );
}

const commandCapture = new AsyncLocalStorage<ChatCommandCapture>();

function capturedOptions(params: {
  readonly commandId: string;
}): ChatCommandExecutionOptions | undefined {
  const capture = commandCapture.getStore();
  return capture?.request.commandId === params.commandId
    ? capture.executionOptions
    : undefined;
}

export async function verifyCapturedCreate(params: {
  readonly commandId: string;
}): Promise<void> {
  const refusal = await capturedOptions(params)?.verifyCanCommitCreate?.();
  if (refusal) throw canopyPermissionDeniedError(refusal);
}

export function assertCapturedCreateCurrent(params: {
  readonly commandId: string;
}): void {
  checkWindowSend(params.commandId, true);
  const options = capturedOptions(params);
  if (options?.canCommitCreate?.() === false)
    throw canopyPermissionDeniedError('This Bot chat is not available.');
  options?.beforeCommit?.();
  const remote = capturedRemoteSettings(params);
  if (remote && !remote.canCommit()) {
    remote.revoked = true;
    throw canopyPermissionDeniedError(REMOTE_SETTINGS_REVOKED_REASON);
  }
}

export function capturedRemoteSettings(params: {
  readonly commandId: string;
}): RemoteChatSettings | undefined {
  const capture = commandCapture.getStore();
  return capture?.request.commandId === params.commandId
    ? capture.remoteSettings
    : undefined;
}

export function capturedCreateKeepsActiveTab(params: {
  readonly commandId: string;
}): boolean {
  return capturedOptions(params)?.preserveActiveTab === true;
}

export function capturedRestoreKeepsActiveTab(params: {
  readonly commandId: string;
}): boolean {
  const capture = commandCapture.getStore();
  return (
    capture?.restoreKeepsActiveTab === true &&
    capture.request.commandId === params.commandId &&
    capture.request.command.type === 'chat.restore_archive'
  );
}

export function capturedArchiveHost(params: {
  commandId: string;
  projectId: string;
  worktreeId: string;
}): ChatCommandCapture['archiveHost'] {
  const capture = commandCapture.getStore();
  if (!capture?.archiveHost) return undefined;
  const { request } = capture;
  if (
    request.commandId !== params.commandId ||
    request.projectId !== params.projectId ||
    request.worktreeId !== params.worktreeId
  )
    return undefined;
  switch (request.command.type) {
    case 'chat.archive_tab':
    case 'chat.restore_archive':
    case 'chat.mark_archive_read':
    case 'chat.mark_all_archives_read':
      return capture.archiveHost;
    default:
      return undefined;
  }
}

export function capturedChatCommandRunsInMain(): boolean {
  const capture = commandCapture.getStore();
  if (!capture) return false;
  if (capture.throughSettingsHost === true) return true;
  if (
    capture.executionOptions !== undefined &&
    Object.keys(capture.executionOptions).length > 0
  ) {
    return !isDaemonRoutableOptions(
      capture.request,
      capture.executionOptions,
      capture.publishGuardId,
    );
  }
  return false;
}

export function assertChatCommandMayRunInMain(
  required = commandCapture.getStore()?.daemonRouted,
): void {
  if (required)
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'The selected chat route is no longer available.',
      retry: { kind: 'never' },
    });
}

export function markCapturedChatCommandDaemonRouted(): void {
  const capture = commandCapture.getStore();
  if (capture) {
    capture.daemonRouted = true;
    capture.onDaemonRouted?.();
  }
}

export function releaseCapturedChatCommandAdmission(): void {
  commandCapture.getStore()?.releaseAdmission?.();
}

export type ChatLifecycleDaemonProbe = (
  instruction: LifecycleOperation,
  params: unknown,
  caller?: CanopyCallerDescriptor,
) => boolean;

let installedLifecycleDaemonProbe: ChatLifecycleDaemonProbe | null = null;

export function setChatLifecycleDaemonProbe(
  probe: ChatLifecycleDaemonProbe | null,
): void {
  installedLifecycleDaemonProbe = probe;
}

function legacyCommandRoutesToDaemon(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  fileRef: ChatFileRef | undefined,
): boolean {
  const route = CHAT_COMMAND_ROUTES[request.command.type];
  const probe = installedLifecycleDaemonProbe;
  const hasMainOnlyExecutionOptions =
    options.executionOptions !== undefined &&
    Object.keys(options.executionOptions).length > 0 &&
    !isDaemonRoutableOptions(
      request,
      options.executionOptions,
      options.publishGuardId,
    );
  if (
    !probe ||
    !route ||
    (route.instruction !== 'core.chat.create' &&
      route.instruction !== 'core.chat.update' &&
      route.instruction !== 'core.chat.archive' &&
      route.instruction !== 'core.chat.delete' &&
      route.instruction !== 'core.chat.fork') ||
    options.throughSettingsHost === true ||
    hasMainOnlyExecutionOptions ||
    (commandFilePath(request.command) !== undefined && fileRef === undefined)
  )
    return false;
  return probe(
    route.instruction,
    route.toParams(request.command, request),
    options.caller,
  );
}

function isDaemonOnlyPortableCommand(request: ChatCommandRequest): boolean {
  const operation =
    CHAT_MESSAGE_COMMAND_ROUTES[request.command.type]?.instruction ??
    CHAT_COMMAND_ROUTES[request.command.type]?.instruction;
  switch (operation) {
    case 'core.chat.queue.entry.cancel':
    case 'core.chat.queue.entry.update':
    case 'core.chat.queue.entry.force':
    case 'core.chat.inputDelivery.action':
      return true;
    case 'core.chat.message.send':
      return isPortableTerminalPrompt(request);
    default:
      return false;
  }
}

const commandAdmission = new Map<string, Promise<void>>();
let outOfRootPathFallthroughs = 0;
let unavailableFileRootsFallthroughs = 0;
let unsupportedHostPathFallthroughs = 0;
let incompatibleLegacyPayloadFallthroughs = 0;

export function getOutOfRootChatPathFallthroughCount(): number {
  return outOfRootPathFallthroughs;
}

export function getUnavailableChatFileRootsFallthroughCount(): number {
  return unavailableFileRootsFallthroughs;
}

export function getUnsupportedChatHostPathFallthroughCount(): number {
  return unsupportedHostPathFallthroughs;
}

export function getIncompatibleLegacyChatPayloadFallthroughCount(): number {
  return incompatibleLegacyPayloadFallthroughs;
}

function commandFilePath(command: ChatCommand): string | undefined {
  switch (command.type) {
    case 'chat.create_file_tab':
      return command.filePath || undefined;
    case 'chat.patch_tab_settings':
      return command.patch.filePath;
    case 'chat.create_tab':
      return command.seedTab?.filePath;
    case 'chat.close_tab':
    case 'chat.close_tabs':
      return command.replacementTab?.seedTab?.filePath;
    case 'chat.fork_tab':
      return command.destinationTab?.filePath;
    default:
      return undefined;
  }
}

function hasUnsupportedHostPath(command: ChatCommand): boolean {
  return (
    command.type === 'chat.patch_tab_settings' &&
    command.patch.pendingRevertAttachmentPath != null
  );
}

type ResolvedCommandFile =
  | { readonly fileRef: ChatFileRef; readonly fallthrough?: undefined }
  | {
      readonly fileRef?: undefined;
      readonly fallthrough: 'unavailable_roots' | 'out_of_root';
    };

async function hostFileRoots(scope: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<FileTreeRoot[] | null> {
  try {
    return (
      await listFileTreeRoots({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      })
    ).roots;
  } catch {
    return null;
  }
}

async function resolveCommandFileRef(
  request: ChatCommandRequest,
): Promise<ResolvedCommandFile | undefined> {
  const filePath = commandFilePath(request.command);
  if (!filePath) return undefined;
  const roots = await hostFileRoots(request);
  if (roots === null) return { fallthrough: 'unavailable_roots' };
  const fileRef = await resolveFileRef(filePath, roots);
  return fileRef ? { fileRef } : { fallthrough: 'out_of_root' };
}

async function realPathOfNearestAncestor(filePath: string): Promise<string> {
  let candidate = filePath;
  for (;;) {
    try {
      return await realpath(candidate);
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      let candidateExists = false;
      try {
        await lstat(candidate);
        candidateExists = true;
      } catch (statError) {
        if (!isRecord(statError) || statError.code !== 'ENOENT')
          throw statError;
      }
      if (candidateExists) throw error;
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

async function resolveFileRef(
  filePath: string,
  roots: readonly FileTreeRoot[],
): Promise<ChatFileRef | undefined> {
  if (!isAbsolute(filePath)) return undefined;
  for (const root of [...roots].sort(
    (left, right) => right.absolutePath.length - left.absolutePath.length,
  )) {
    const pathWithinRoot = relative(
      resolve(root.absolutePath),
      resolve(filePath),
    );
    if (
      pathWithinRoot.length === 0 ||
      pathWithinRoot === '..' ||
      pathWithinRoot.startsWith(`..${sep}`) ||
      isAbsolute(pathWithinRoot)
    ) {
      continue;
    }
    const relativePath = pathWithinRoot.split(sep).join('/');
    if (relativePath.split('/').some((segment) => segment === '..')) {
      continue;
    }
    try {
      const rootReal = await realpath(root.absolutePath);
      const ancestorReal = await realPathOfNearestAncestor(filePath);
      const realRelative = relative(rootReal, ancestorReal);
      if (
        realRelative === '..' ||
        realRelative.startsWith(`..${sep}`) ||
        isAbsolute(realRelative)
      ) {
        continue;
      }
    } catch {
      continue;
    }
    return { fileRootId: root.repoId, relativePath };
  }
  return undefined;
}

export async function hostChatFileRef(
  scope: { readonly projectId: string; readonly worktreeId: string },
  filePath: string,
): Promise<ChatFileRef | undefined> {
  const roots = await hostFileRoots(scope);
  return roots === null ? undefined : resolveFileRef(filePath, roots);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function absolutePathForFileRef(
  ref: unknown,
  params: ChatLifecycleParams,
): Promise<string> {
  if (
    !isRecord(ref) ||
    typeof ref.fileRootId !== 'string' ||
    typeof ref.relativePath !== 'string'
  ) {
    throw canopyInvalidArgumentError('Invalid chat file reference.');
  }
  const { roots } = await listFileTreeRoots({
    projectId: params.projectId,
    worktreeId: params.worktreeId,
  });
  return absolutePathInRoots(
    { fileRootId: ref.fileRootId, relativePath: ref.relativePath },
    roots,
  );
}

async function absolutePathInRoots(
  ref: ChatFileRef,
  roots: readonly FileTreeRoot[],
): Promise<string> {
  const root = roots.find((candidate) => candidate.repoId === ref.fileRootId);
  if (!root) throw canopyInvalidArgumentError('Unknown chat file root.');
  const absolutePath = resolve(
    join(root.absolutePath, ...ref.relativePath.split('/')),
  );
  if (
    (await resolveFileRef(absolutePath, [root]))?.relativePath !==
    ref.relativePath
  ) {
    throw canopyInvalidArgumentError('Chat file path escapes its root.');
  }
  return absolutePath;
}

export async function absolutePathsForFileRefs(
  scope: { readonly projectId: string; readonly worktreeId: string },
  refs: ReadonlyMap<string, ChatFileRef>,
  lookups: FileLookups,
): Promise<ReadonlyMap<string, string>> {
  const paths = new Map<string, string>();
  if (refs.size === 0) return paths;
  const { projectId, worktreeId } = scope;
  const list = async (): Promise<readonly FileTreeRoot[]> => {
    try {
      return (await listFileTreeRoots({ projectId, worktreeId })).roots;
    } catch {
      return [];
    }
  };
  return lookups.read(async (lookup) => {
    const roots = (await lookup(`roots:${projectId}`, list))?.value ?? [];
    for (const [key, ref] of refs) {
      const root = roots.find(({ repoId }) => repoId === ref.fileRootId);
      if (!root) continue;
      const path = await lookup(root.absolutePath, () =>
        absolutePathInRoots(ref, roots).catch(() => null),
      );
      if (path?.value) paths.set(key, path.value);
    }
    return paths;
  });
}

async function restoreLegacyAction(
  action: unknown,
  params: ChatLifecycleParams,
): Promise<unknown> {
  if (!isRecord(action)) return action;
  if (action.type === 'chat.create_file_tab') {
    const { fileRef, ...rest } = action;
    return {
      ...rest,
      filePath: fileRef ? await absolutePathForFileRef(fileRef, params) : '',
    };
  }
  if (action.type === 'chat.patch_tab_settings') {
    const { fileRef, ...rest } = action;
    if (!isRecord(rest.patch)) return rest;
    return {
      ...rest,
      patch: {
        ...rest.patch,
        ...(fileRef
          ? { filePath: await absolutePathForFileRef(fileRef, params) }
          : {}),
      },
    };
  }
  if (action.type === 'chat.create_tab') {
    const { seedFileRef, ...rest } = action;
    if (isRecord(rest.seedTab) && rest.seedTab.filePath !== undefined) {
      throw canopyInvalidArgumentError(
        'Chat seed requires a portable file reference.',
      );
    }
    if (!seedFileRef) return rest;
    if (!isRecord(rest.seedTab)) return rest;
    return {
      ...rest,
      seedTab: {
        ...rest.seedTab,
        filePath: await absolutePathForFileRef(seedFileRef, params),
      },
    };
  }
  if (
    (action.type === 'chat.close_tab' || action.type === 'chat.close_tabs') &&
    isRecord(action.replacementTab)
  ) {
    return {
      ...action,
      replacementTab: await restoreLegacyAction(action.replacementTab, params),
    };
  }
  if (action.type === 'chat.fork_tab' && isRecord(action.destinationCreate)) {
    const { destinationCreate, ...rest } = action;
    if (destinationCreate.tabId !== action.targetTabId) {
      throw canopyInvalidArgumentError(
        'Fork destination must create the target tab.',
      );
    }
    const create = await restoreLegacyAction(destinationCreate, params);
    if (!isRecord(create) || create.seedTab === undefined) return rest;
    return { ...rest, destinationTab: create.seedTab };
  }
  return action;
}

function canonicalAction(
  command: ChatCommand,
  fileRef: ChatFileRef | undefined,
): unknown {
  if (command.type === 'chat.create_file_tab') {
    const { filePath, ...action } = command;
    void filePath;
    return { ...action, ...(fileRef ? { fileRef } : {}) };
  }
  if (command.type === 'chat.patch_tab_settings') {
    const { startsUntrackedPlan, ...action } = command;
    void startsUntrackedPlan;
    const patch = { ...command.patch };
    delete patch.filePath;
    const remote = commandCapture.getStore()?.remoteSettings;
    return {
      ...action,
      patch,
      ...(fileRef ? { fileRef } : {}),
      ...(remote ? { remoteCaller: remote.remoteCaller } : {}),
      ...(remote?.pairedSettingsGuardId !== undefined
        ? { pairedSettingsGuardId: remote.pairedSettingsGuardId }
        : {}),
    };
  }
  if (
    command.type === 'chat.create_tab' &&
    command.seedTab?.filePath !== undefined
  ) {
    const seedTab = structuredClone(command.seedTab);
    delete seedTab.filePath;
    return {
      ...command,
      seedTab,
      ...(fileRef ? { seedFileRef: fileRef } : {}),
    };
  }
  if (
    (command.type === 'chat.close_tab' || command.type === 'chat.close_tabs') &&
    command.replacementTab?.seedTab?.filePath !== undefined
  ) {
    return {
      ...command,
      replacementTab: canonicalAction(command.replacementTab, fileRef),
    };
  }
  if (
    command.type === 'chat.close_tab' &&
    command.replacementTab !== undefined &&
    command.replacementTabId === undefined
  )
    return { ...command, replacementTabId: command.replacementTab.tabId };
  if (command.type === 'chat.fork_tab' && command.destinationTab) {
    const destinationTab = structuredClone(command.destinationTab);
    delete destinationTab.filePath;
    const { destinationTab: ignored, ...rest } = command;
    void ignored;
    return {
      ...rest,
      destinationCreate: {
        type: 'chat.create_tab',
        tabId: command.targetTabId,
        seedTab: isHarnessSwitchCommand(command)
          ? harnessSwitchSeed({ ...destinationTab })
          : destinationTab,
        ...(fileRef ? { seedFileRef: fileRef } : {}),
      },
    };
  }
  if (command.type === 'chat.set_scheduled_send_draft') {
    const remote = commandCapture.getStore()?.remoteSettings;
    return {
      type: 'chat.patch_tab_settings',
      tabId: command.chatId,
      patch: {
        scheduledSendDraft: command.draft,
        ...(command.clearPendingRevertAttachment === true && {
          pendingRevertAttachmentPath: null,
        }),
      },
      ...(remote ? { remoteCaller: remote.remoteCaller } : {}),
      ...(remote?.pairedSettingsGuardId !== undefined
        ? { pairedSettingsGuardId: remote.pairedSettingsGuardId }
        : {}),
    };
  }
  if (command.type === 'chat.set_model') {
    const capture = commandCapture.getStore();
    const exec = capture?.executionOptions;
    const publishGuardId = capture?.publishGuardId;
    if (
      exec?.expectedProviderType === undefined &&
      exec?.requireProviderSwitchConfirmation !== true &&
      exec?.legacyCodexEffort !== true &&
      publishGuardId === undefined
    ) {
      return command;
    }
    return {
      ...command,
      ...(exec?.expectedProviderType !== undefined
        ? { expectedProviderType: exec.expectedProviderType }
        : {}),
      ...(exec?.requireProviderSwitchConfirmation === true
        ? { requireProviderSwitchConfirmation: true as const }
        : {}),
      ...(exec?.legacyCodexEffort === true
        ? { legacyCodexEffort: true as const }
        : {}),
      ...(publishGuardId !== undefined ? { publishGuardId } : {}),
    };
  }
  if (command.type === 'chat.restore_archive') {
    const pairedRestoreGuardId =
      commandCapture.getStore()?.pairedRestoreGuardId;
    return pairedRestoreGuardId === undefined
      ? command
      : { ...command, pairedRestoreGuardId };
  }
  return command;
}

export interface ChatCommandRoute {
  instruction: keyof DesktopInstructionDefinitions;
  toParams(command: ChatCommand, request: ChatCommandRequest): unknown;
  toLegacyResult(
    canonicalResult: unknown,
    captured: ChatCommandResult | undefined,
  ): ChatCommandResult;
}

function route(
  instruction: keyof DesktopInstructionDefinitions,
): ChatCommandRoute {
  return {
    instruction,
    toParams: (command, request) => ({
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      commandId: request.commandId,
      ...(request.origin === undefined ? {} : { origin: request.origin }),
      ...(request.expectedRevision === undefined
        ? {}
        : { expectedRevision: request.expectedRevision }),
      ...(request.expectedTabRevision === undefined
        ? {}
        : { expectedTabRevision: request.expectedTabRevision }),
      action: canonicalAction(command, commandCapture.getStore()?.fileRef),
      _meta: { idempotencyKey: request.commandId },
    }),
    toLegacyResult: (canonicalResult, captured) =>
      captured ?? CoreChatLifecycleResultSchema.parse(canonicalResult),
  };
}

export const CHAT_COMMAND_ROUTES: Partial<
  Record<ChatCommand['type'], ChatCommandRoute>
> = {
  'chat.create_tab': route('core.chat.create'),
  'chat.create_file_tab': route('core.chat.create'),
  'chat.activate_tab': route('core.chat.update'),
  'chat.reorder_tabs': route('core.chat.update'),
  'chat.patch_tab_settings': route('core.chat.update'),
  'chat.reject_plan_implementation_delivery': route('core.chat.update'),
  'chat.set_model': route('core.chat.update'),
  'chat.set_approval_mode': route('core.chat.update'),
  'chat.set_scheduled_send_draft': route('core.chat.update'),
  'chat.mark_read': route('core.chat.update'),
  'chat.mark_unread': route('core.chat.update'),
  'chat.mark_archive_read': route('core.chat.update'),
  'chat.mark_all_archives_read': route('core.chat.update'),
  'chat.dismiss_attention': route('core.chat.update'),
  'chat.archive_tab': route('core.chat.archive'),
  'chat.restore_archive': route('core.chat.archive'),
  'chat.close_tab': route('core.chat.delete'),
  'chat.close_tabs': route('core.chat.delete'),
  'chat.fork_tab': route('core.chat.fork'),
  ...CHAT_MESSAGE_COMMAND_ROUTES,
  'chat.input_delivery_action': INPUT_DELIVERY_ACTION_ROUTE,
};

export function runCapturedChatCommand(
  port: ChatStateCommandPort,
  params: unknown,
): Promise<ChatCommandResult> | undefined {
  const capture = commandCapture.getStore();
  const captured = capture?.request;
  if (
    !capture ||
    !captured ||
    !isDeepStrictEqual(
      params,
      CHAT_COMMAND_ROUTES[captured.command.type]?.toParams(
        captured.command,
        captured,
      ),
    )
  )
    return undefined;
  const result = capture.executionOptions
    ? port.command(captured, capture.executionOptions)
    : port.command(captured);
  capture.portResult = result;
  capture.releaseAdmission?.();
  return result;
}

export function capturedChatCommandPairing(
  params: unknown,
): ChatCommandExecutionOptions['canCommitSend'] {
  const capture = commandCapture.getStore();
  const captured = capture?.request;
  return captured &&
    captured.origin !== 'portal' &&
    isDeepStrictEqual(
      params,
      CHAT_COMMAND_ROUTES[captured.command.type]?.toParams(
        captured.command,
        captured,
      ),
    )
    ? capture.executionOptions?.canCommitSend
    : undefined;
}

export interface DispatchChatCommandOptions {
  daemonOnly?: boolean;
  archiveHost?: ChatCommandCapture['archiveHost'];
  port: ChatStateCommandPort;
  executionOptions?: ChatCommandExecutionOptions;
  publishGuardId?: string;
  pairedRestoreGuardId?: string;
  restoreKeepsActiveTab?: true;
  pairedMentions?: PairedFileMentions;
  onDaemonRouted?: () => void;
  throughSettingsHost?: boolean;
  remoteSettings?: RemoteChatSettings;
  ownerStreamWaited?: true;
  caller: CanopyCallerDescriptor;
  isShuttingDown?: () => boolean;
  instruction: (
    name: keyof DesktopInstructionDefinitions,
    params: unknown,
    options: {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    },
  ) => Promise<unknown>;
}

export function createChatCommandDispatchOptions(
  port: ChatStateCommandPort,
  dispatcher: DesktopCanopyDispatcher,
  caller: CanopyCallerDescriptor,
): DispatchChatCommandOptions {
  return {
    port,
    daemonOnly: dispatcher.daemonChatStatePort === port,
    caller,
    isShuttingDown: () => dispatcher.isShuttingDown(),
    instruction: (name, params, options): Promise<unknown> => {
      switch (name) {
        case 'core.chat.create':
          return dispatcher.instruction(
            name,
            CoreChatCreateParamsSchema.parse(params),
            options,
          );
        case 'core.chat.update':
          return dispatcher.instruction(
            name,
            CoreChatUpdateParamsSchema.parse(params),
            options,
          );
        case 'core.chat.archive':
          return dispatcher.instruction(
            name,
            CoreChatArchiveParamsSchema.parse(params),
            options,
          );
        case 'core.chat.delete':
          return dispatcher.instruction(
            name,
            CoreChatDeleteParamsSchema.parse(params),
            options,
          );
        case 'core.chat.fork':
          return dispatcher.instruction(
            name,
            CoreChatForkParamsSchema.parse(params),
            options,
          );
        case 'core.chat.message.send':
          return dispatcher.instruction(
            name,
            CoreChatMessageSendParamsSchema.parse(params),
            options,
          );
        case 'core.chat.queue.entry.cancel':
          return dispatcher.instruction(
            name,
            CoreChatQueueEntryCancelParamsSchema.parse(params),
            options,
          );
        case 'core.chat.queue.entry.update':
          return dispatcher.instruction(
            name,
            CoreChatQueueEntryUpdateParamsSchema.parse(params),
            options,
          );
        case 'core.chat.queue.entry.force':
          return dispatcher.instruction(
            name,
            CoreChatQueueEntryForceParamsSchema.parse(params),
            options,
          );
        case 'core.chat.inputDelivery.action':
          return dispatcher.instruction(
            name,
            CoreChatInputDeliveryActionParamsSchema.parse(params),
            options,
          );
        default:
          throw canopyCapabilityUnavailableError();
      }
    },
  };
}

export type ChatCommandPrepared =
  | { request: unknown }
  | { result: ChatCommandResult };

export interface ChatCommandPreparation {
  projectId: string;
  worktreeId: string;
  run: () => Promise<ChatCommandPrepared>;
}

export async function dispatchChatCommandForLegacyIpc(
  request: unknown,
  options: DispatchChatCommandOptions,
  preparation?: ChatCommandPreparation,
): Promise<ChatCommandResult> {
  if (!preparation)
    return dispatchTrustedChatCommand(
      validateChatCommandRequest(request),
      options,
    );
  return withChatCommandAdmission(
    preparation.projectId,
    preparation.worktreeId,
    async (release) => {
      const prepared = await preparation.run();
      return 'result' in prepared
        ? prepared.result
        : dispatchInTurn(
            validateChatCommandRequest(prepared.request),
            options,
            release,
          );
    },
  );
}

export async function dispatchTrustedChatCommand(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
): Promise<ChatCommandResult> {
  if (isRemoteHarnessSwitch(request, options))
    return dispatchRemoteHarnessSwitch(
      request,
      options,
      dispatchTrustedChatCommand,
    );
  const waits =
    options.daemonOnly === true &&
    options.remoteSettings === undefined &&
    options.ownerStreamWaited !== true &&
    isPairedSettingsCommand(request.command) &&
    isRemoteSettingsChange(request, options);
  if (waits) await waitForPairedSettingsOwnerStream();
  const admitted: DispatchChatCommandOptions = waits
    ? { ...options, ownerStreamWaited: true }
    : options;
  const { command, projectId, worktreeId } = request;
  const run = (): Promise<ChatCommandResult> =>
    withChatCommandAdmission(projectId, worktreeId, (release) =>
      dispatchInTurn(request, admitted, release),
    );
  const dispatched = isHarnessSwitchCommand(command)
    ? withSourceApprovalHeld(projectId, worktreeId, command.sourceTabId, run)
    : run();
  if (
    command.type === 'chat.patch_tab_settings' &&
    command.patch.pendingSystemInstructions?.length
  )
    noteInstructionSave(
      { projectId, worktreeId, chatId: command.tabId },
      dispatched,
    );
  return dispatched;
}

export function withChatCommandAdmission(
  projectId: string,
  worktreeId: string,
  run: (release: () => void) => Promise<ChatCommandResult>,
): Promise<ChatCommandResult> {
  return trackChatCommand(runInChatCommandOrder(projectId, worktreeId, run));
}

async function runInChatCommandOrder(
  projectId: string,
  worktreeId: string,
  run: (release: () => void) => Promise<ChatCommandResult>,
): Promise<ChatCommandResult> {
  const scope = JSON.stringify([projectId, worktreeId]);
  const previous = commandAdmission.get(scope);
  let release = (): void => undefined;
  const admitted = new Promise<void>((resolve) => {
    release = resolve;
  });
  commandAdmission.set(scope, admitted);
  try {
    if (previous) await previous;
    return await run(release);
  } finally {
    release();
    if (commandAdmission.get(scope) === admitted)
      commandAdmission.delete(scope);
  }
}

function messageSettingsCommandId(
  chatId: string,
  userMessageId: string,
): string {
  return `message-settings-${createHash('sha256')
    .update(JSON.stringify([chatId, userMessageId]))
    .digest('hex')}`;
}

const SAVED_NOTHING: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'capability_unavailable',
]);

async function dispatchInTurn(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  releaseAdmission: () => void,
): Promise<ChatCommandResult> {
  const { command } = request;
  const refused = (): void => {
    if (command.type === 'chat.patch_tab_settings')
      takeBackTabChange({ ...request, tabId: command.tabId });
  };
  try {
    const result = await dispatchAdmittedChatCommand(
      request,
      options,
      releaseAdmission,
    );
    if (result.outcome !== 'applied' && result.outcome !== 'already_applied')
      refused();
    return result;
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      SAVED_NOTHING.has(error.payload.kind)
    )
      refused();
    throw error;
  }
}

async function dispatchAdmittedChatCommand(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  releaseAdmission: () => void,
): Promise<ChatCommandResult> {
  checkWindowSend(
    request.command.type === 'chat.send_message'
      ? request.command.userMessageId
      : request.commandId,
  );
  assertNewChatIdsWithinCap(request.command);
  if (
    options.daemonOnly &&
    options.remoteSettings === undefined &&
    isRemoteSettingsChange(request, options)
  )
    return dispatchRemoteChatSettings(request, options, releaseAdmission);
  if (
    options.remoteSettings === undefined &&
    request.command.type === 'chat.patch_tab_settings'
  )
    noteTabChange({ ...request, tabId: request.command.tabId });
  if (options.daemonOnly && isRemoteChatSend(request, options))
    return dispatchRemoteChatSend(request, {
      ...options,
      releaseAdmission,
      saveMessageSettings: (tabId, userMessageId, patch) =>
        dispatchTrustedChatCommand(
          {
            schemaVersion: request.schemaVersion,
            commandId: messageSettingsCommandId(tabId, userMessageId),
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            command: { type: 'chat.patch_tab_settings', tabId, patch },
          },
          options,
        ),
      savePlanMode: (tabId, userMessageId, planMode) =>
        dispatchTrustedChatCommand(
          {
            schemaVersion: request.schemaVersion,
            commandId: `plan-mode:${createHash('sha256')
              .update(JSON.stringify([tabId, userMessageId]))
              .digest('hex')}`,
            projectId: request.projectId,
            worktreeId: request.worktreeId,
            ...(request.origin && { origin: request.origin }),
            command: {
              type: 'chat.patch_tab_settings',
              tabId,
              patch: { planMode },
            },
          },
          {
            ...options,
            executionOptions: {
              ...options.executionOptions,
              remoteController: true,
            },
          },
        ),
      readChat: async () => {
        const chatId =
          request.command.type === 'chat.send_message'
            ? request.command.chatId
            : undefined;
        const state = await options.port.getState({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
        });
        return {
          tab: state.tabsFile.tabs.find((tab) => tab.id === chatId),
          runtimeStatus:
            chatId === undefined
              ? undefined
              : state.runtimeByChatId[chatId]?.status,
        };
      },
    });
  const commandPort = (): Promise<ChatCommandResult> => {
    if (options.daemonOnly) throw canopyCapabilityUnavailableError();
    const result = options.executionOptions
      ? options.port.command(request, options.executionOptions)
      : options.port.command(request);
    releaseAdmission();
    return result;
  };
  if (
    options.daemonOnly &&
    isQuestionCommandRequest(request) &&
    request.origin !== 'portal' &&
    Object.keys(options.executionOptions ?? {}).length === 0 &&
    options.isShuttingDown?.() !== true &&
    isDaemonRoutableCaller(options.caller)
  ) {
    const settled = settleAsyncQuestionOnDaemon(request, options);
    releaseAdmission();
    return settled;
  }
  if (options.daemonOnly && isQuestionCommandRequest(request)) {
    const paired = pairedQuestionController(
      request,
      options.caller,
      options.executionOptions,
    );
    if (paired && options.isShuttingDown?.() !== true) {
      const settled = settlePairedQuestionOnDaemon(
        request,
        paired,
        options.port,
      );
      releaseAdmission();
      return settled;
    }
  }
  const { archiveHost, pairedRestoreGuardId, remoteSettings } = options;
  const messageRoute = CHAT_MESSAGE_COMMAND_ROUTES[request.command.type];
  const commandRoute = messageRoute
    ? undefined
    : CHAT_COMMAND_ROUTES[request.command.type];
  const remoteQueue = isRemoteQueueAction(request, options.executionOptions);
  const refusedByDaemonPort =
    options.daemonOnly === true &&
    ((request.origin === 'portal' && !remoteQueue) ||
      options.throughSettingsHost === true ||
      (options.executionOptions !== undefined &&
        !remoteQueue &&
        !isDaemonRoutableOptions(
          request,
          options.executionOptions,
          options.publishGuardId,
        )));
  const resolvedFile =
    commandRoute !== undefined &&
    !refusedByDaemonPort &&
    !hasUnsupportedHostPath(request.command) &&
    options.isShuttingDown?.() !== true
      ? await resolveCommandFileRef(request)
      : undefined;
  const fileRef = resolvedFile?.fileRef;
  const probe = (): boolean =>
    legacyCommandRoutesToDaemon(request, options, fileRef);
  const probeStore: ChatCommandCapture | undefined =
    archiveHost !== undefined ||
    remoteSettings !== undefined ||
    fileRef !== undefined
      ? {
          request,
          ...(archiveHost === undefined ? {} : { archiveHost }),
          ...(pairedRestoreGuardId === undefined
            ? {}
            : { pairedRestoreGuardId }),
          ...(remoteSettings === undefined ? {} : { remoteSettings }),
          ...(fileRef === undefined ? {} : { fileRef }),
        }
      : undefined;
  const daemonRouted = probeStore
    ? commandCapture.run(probeStore, probe)
    : probe();
  if (
    !daemonRouted &&
    harnessSwitchTooLarge(request, (fitting) =>
      legacyCommandRoutesToDaemon(fitting, options, undefined),
    )
  )
    return {
      commandId: request.commandId,
      revision: 0,
      outcome: 'rejected',
      reason: HARNESS_SWITCH_TOO_LARGE_MESSAGE,
    };
  if (
    options.daemonOnly &&
    options.isShuttingDown?.() !== true &&
    isAgentChatSend(request, options)
  ) {
    const { sendAgentChatOnDaemonRows } =
      await import('../services/agent-chat-hosted-send');
    releaseAdmission();
    return sendAgentChatOnDaemonRows(request, options.executionOptions);
  }
  if (options.daemonOnly) {
    const { command } = request;
    const pairedApproval =
      daemonRouted &&
      remoteSettings !== undefined &&
      command.type === 'chat.patch_tab_settings' &&
      command.patch.trackedPlanReviewStatus === 'approved';
    if (pairedApproval) {
      const { pairedPlanStartRefusal } =
        await import('../services/plan-hosted-send');
      const refusal = await pairedPlanStartRefusal(request, options.caller);
      if (refusal !== undefined) return remoteSettingsRefusal(request, refusal);
    }
    if (
      options.throughSettingsHost !== true &&
      options.isShuttingDown?.() !== true &&
      ((command.type === 'chat.send_message' &&
        (command.planReviewApproval ?? command.trackedPlanImplementation)) ||
        (command.type === 'chat.patch_tab_settings' &&
          (command.patch.trackedPlanReviewStatus === 'approved' ||
            command.startsUntrackedPlan === true) &&
          !pairedApproval))
    ) {
      const { takeTerminalPlanForWindow } =
        await import('./terminal-plan-window');
      checkWindowSend(
        command.type === 'chat.send_message'
          ? command.userMessageId
          : request.commandId,
      );
      const terminal = await takeTerminalPlanForWindow(
        request,
        options.caller,
        options.executionOptions,
        releaseAdmission,
      );
      if (terminal.kind === 'answered') return terminal.result;
      if (terminal.kind === 'ordinary') {
        const { takePlanCommand } =
          await import('../services/plan-hosted-send');
        const taken = await takePlanCommand(
          request,
          options.caller,
          options.executionOptions,
          releaseAdmission,
        );
        if (taken) return taken;
      }
    }
  }
  if (
    refusedByDaemonPort ||
    (options.daemonOnly &&
      !daemonRouted &&
      !isDaemonOnlyPortableCommand(request))
  )
    throw canopyCapabilityUnavailableError();
  if (!daemonRouted && archiveHost === 'daemon')
    assertChatCommandMayRunInMain(true);
  if (options.isShuttingDown?.() && !daemonRouted) return commandPort();
  if (messageRoute) {
    const params = messageRoute.toParams(request.command, request);
    try {
      const result = await withLegacyChatMessageCommand(
        request,
        () =>
          options.instruction(messageRoute.instruction, params, {
            caller: options.caller,
            metadata: { idempotencyKey: request.commandId },
          }),
        releaseAdmission,
        options.executionOptions,
      );
      return messageRoute.toLegacyResult(result, undefined);
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.runtimeCause instanceof Error
      ) {
        throw error.runtimeCause;
      }
      throw error;
    }
  }
  if (!commandRoute) return commandPort();
  if (hasUnsupportedHostPath(request.command)) {
    unsupportedHostPathFallthroughs += 1;
    return commandPort();
  }
  if (resolvedFile?.fallthrough !== undefined) {
    if (resolvedFile.fallthrough === 'unavailable_roots')
      unavailableFileRootsFallthroughs += 1;
    else outOfRootPathFallthroughs += 1;
    return commandPort();
  }
  const capture: ChatCommandCapture = {
    request,
    archiveHost,
    pairedRestoreGuardId,
    ...(options.restoreKeepsActiveTab && { restoreKeepsActiveTab: true }),
    fileRef,
    releaseAdmission,
    executionOptions: options.executionOptions,
    ...(options.publishGuardId !== undefined
      ? { publishGuardId: options.publishGuardId }
      : {}),
    ...(options.throughSettingsHost === true
      ? { throughSettingsHost: true }
      : {}),
    ...(daemonRouted ? { daemonRouted: true } : {}),
    ...(remoteSettings ? { remoteSettings } : {}),
    ...(options.onDaemonRouted !== undefined
      ? { onDaemonRouted: options.onDaemonRouted }
      : {}),
  };
  try {
    return await commandCapture.run(capture, async () => {
      if (options.isShuttingDown?.() && capture.daemonRouted !== true)
        return commandPort();
      const params = commandRoute.toParams(request.command, request);
      const schema =
        commandRoute.instruction === 'core.chat.create'
          ? CoreChatCreateParamsSchema
          : commandRoute.instruction === 'core.chat.update'
            ? CoreChatUpdateParamsSchema
            : commandRoute.instruction === 'core.chat.archive'
              ? CoreChatArchiveParamsSchema
              : commandRoute.instruction === 'core.chat.delete'
                ? CoreChatDeleteParamsSchema
                : commandRoute.instruction === 'core.chat.fork'
                  ? CoreChatForkParamsSchema
                  : commandRoute.instruction ===
                      'core.chat.inputDelivery.action'
                    ? CoreChatInputDeliveryActionParamsSchema
                    : undefined;
      if (schema && !schema.safeParse(params).success) {
        incompatibleLegacyPayloadFallthroughs += 1;
        return commandPort();
      }
      const canonicalResult = await options.instruction(
        commandRoute.instruction,
        params,
        {
          caller: options.caller,
          metadata: { idempotencyKey: request.commandId },
        },
      );
      return commandRoute.toLegacyResult(canonicalResult, undefined);
    });
  } catch (error) {
    if (
      !options.daemonOnly &&
      options.isShuttingDown?.() &&
      capture.daemonRouted !== true &&
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'unavailable' ||
        error.payload.kind === 'cancelled')
    ) {
      return (
        capture.portResult ??
        (options.executionOptions
          ? options.port.command(request, options.executionOptions)
          : options.port.command(request))
      );
    }
    if (
      error instanceof CanopyOperationError &&
      error.runtimeCause instanceof Error
    ) {
      throw error.runtimeCause;
    }
    throw error;
  }
}

async function dispatchRemoteChatSettings(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  releaseAdmission: () => void,
): Promise<ChatCommandResult> {
  const refusal = remoteSettingsRefusalReason(request, options);
  if (refusal !== null) return remoteSettingsRefusal(request, refusal);
  if (isWorkflowChatScope(request.worktreeId))
    throw canopyCapabilityUnavailableError();
  const { command } = request;
  const { throughSettingsHost, executionOptions = {}, ...rest } = options;
  if (throughSettingsHost) {
    const change = classifyClientSettingsAction(command);
    const host = installedSettingsHost;
    if (change?.kind !== 'settings' || !host)
      return remoteSettingsRefusal(request, 'Chat settings are unavailable.');
    const { tabId, kind, ...settings } = change;
    void kind;
    releaseAdmission();
    return host.applySettings(
      {
        commandId: request.commandId,
        target: {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: tabId,
        },
        ...(request.origin === undefined ? {} : { origin: request.origin }),
        ...settings,
        remote: { executionOptions },
      },
      {
        command: (commit) =>
          dispatchTrustedChatCommand(withoutEffortStamp(commit), {
            ...rest,
            executionOptions,
          }),
        getState: (scope) => options.port.getState(scope),
      },
    );
  }
  if (command.type === 'chat.patch_tab_settings')
    noteTabChange({ ...request, tabId: command.tabId });
  const own = asThisComputersRequest(request);
  if (command.type === 'chat.set_model') {
    const { registerChatModelChangePublishGuard } =
      await import('./chat-model-change-owner-responder');
    const canCommitSettings = (): boolean =>
      executionOptions.canCommitSettings?.() === true;
    const guard = registerChatModelChangePublishGuard(
      { canCommit: canCommitSettings },
      [request.projectId, request.worktreeId, request.commandId],
    );
    try {
      return await dispatchAdmittedChatCommand(
        own,
        {
          ...rest,
          publishGuardId: guard.id,
          executionOptions: {
            canCommitSettings,
            ...(executionOptions.legacyCodexEffort
              ? { legacyCodexEffort: true }
              : {}),
          },
        },
        releaseAdmission,
      );
    } finally {
      guard.dispose();
    }
  }
  const checked = await remoteChatSettingsOf(request, executionOptions);
  if (command.type === 'chat.reorder_tabs') {
    const remoteSettings: RemoteChatSettings = { ...checked };
    try {
      return await dispatchAdmittedChatCommand(
        own,
        { ...rest, remoteSettings },
        releaseAdmission,
      );
    } catch (error) {
      if (remoteSettings.revoked)
        return remoteSettingsRefusal(request, REMOTE_SETTINGS_REVOKED_REASON);
      throw error;
    }
  }
  if (!isPairedSettingsCommand(command))
    return remoteSettingsRefusal(request, 'Chat settings are unavailable.');
  const send = async (fileGuardId?: string): Promise<ChatCommandResult> => {
    let remoteSettings: RemoteChatSettings | undefined;
    try {
      return await sendHeldPairedSettings(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          commandId: request.commandId,
          command,
        },
        checked.canCommit,
        (pairedSettingsGuardId) => {
          remoteSettings = {
            ...checked,
            remoteCaller: {
              ...checked.remoteCaller,
              ...(fileGuardId !== undefined && { fileGuardId }),
            },
            pairedSettingsGuardId,
          };
          return dispatchAdmittedChatCommand(
            own,
            { ...rest, remoteSettings },
            releaseAdmission,
          );
        },
        { waited: options.ownerStreamWaited === true },
      );
    } catch (error) {
      if (remoteSettings?.revoked)
        return remoteSettingsRefusal(request, REMOTE_SETTINGS_REVOKED_REASON);
      throw error;
    }
  };
  if (
    command.type !== 'chat.patch_tab_settings' ||
    command.patch.filePath === undefined
  )
    return send();
  const { withPairedFilePick } = await import('./paired-create-dispatch');
  return withPairedFilePick(
    request,
    command,
    checked.canCommit,
    REMOTE_SETTINGS_REVOKED_REASON,
    send,
    releaseAdmission,
  );
}

export interface CoreChatSettingsTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

interface CoreChatSettingsCommand {
  commandId: string;
  target: CoreChatSettingsTarget;
  expectedRevision?: number;
  expectedTabRevision?: number;
  origin?: 'desktop' | 'portal';
}

export interface CoreChatSettingsChange extends CoreChatSettingsCommand {
  planMode?: boolean;
  thinkingLevel?: ThinkingLevel;
  speed?: CodexSpeed;
  remote?: { executionOptions: ChatCommandExecutionOptions };
}

export interface CoreChatModelChange extends CoreChatSettingsCommand {
  model: ChatModel;
  executionHarness?: ModelHarness;
  notice?: ChatModelChangeNotice;
  daemonCommits?: boolean;
}

export interface CoreChatModelRepair {
  target: CoreChatSettingsTarget;
  model: string;
  providerType: AgentProviderType;
}

export interface CoreChatSettingsHost {
  applySettings(
    change: CoreChatSettingsChange,
    port: ChatSettingsCommitPort,
  ): Promise<ChatCommandResult>;
  changeModel(
    change: CoreChatModelChange,
    port: ChatSettingsCommitPort,
  ): Promise<ChatCommandResult>;
  repairModel(repair: CoreChatModelRepair): Promise<void>;
}

let installedSettingsHost: CoreChatSettingsHost | null = null;

export function setCoreChatSettingsHost(
  host: CoreChatSettingsHost | null,
): void {
  installedSettingsHost = host;
}

export async function repairClientModelChange(
  repair: CoreChatModelRepair,
): Promise<void> {
  await installedSettingsHost?.repairModel(repair);
}

type ClientSettingsAction =
  | {
      kind: 'settings';
      tabId: string;
      planMode?: boolean;
      thinkingLevel?: ThinkingLevel;
      speed?: CodexSpeed;
    }
  | {
      kind: 'model';
      tabId: string;
      model: ChatModel;
      executionHarness?: ModelHarness;
      notice?: ChatModelChangeNotice;
    }
  | null;

const CLIENT_MODEL_CHANGE_KEYS = new Set([
  'type',
  'tabId',
  'model',
  'providerType',
  'executionHarness',
  'notice',
]);
const ORCHESTRATED_SETTINGS_KEYS = new Set([
  'planMode',
  'thinkingLevel',
  'modelConfig',
]);
const MAX_MODEL_LENGTH = 512 * 1024;

function isModelChangeNotice(value: unknown): value is ChatModelChangeNotice {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.timestamp === 'number' &&
    Number.isFinite(value.timestamp) &&
    typeof value.text === 'string'
  );
}

function classifyClientSettingsAction(action: unknown): ClientSettingsAction {
  if (!isRecord(action) || typeof action.tabId !== 'string') return null;
  if (action.type === 'chat.set_model') {
    if (Object.keys(action).some((key) => !CLIENT_MODEL_CHANGE_KEYS.has(key)))
      throw canopyInvalidArgumentError(
        'Model changes from a client carry only the model and harness.',
      );
    const { model, executionHarness, notice } = action;
    if (
      typeof model !== 'string' ||
      model.length === 0 ||
      model.length > MAX_MODEL_LENGTH ||
      (executionHarness !== undefined && !isModelHarness(executionHarness)) ||
      (notice !== undefined && !isModelChangeNotice(notice))
    )
      throw canopyInvalidArgumentError('Invalid model change.');
    return {
      kind: 'model',
      tabId: action.tabId,
      model,
      ...(executionHarness === undefined ? {} : { executionHarness }),
      ...(notice === undefined ? {} : { notice }),
    };
  }
  if (action.type !== 'chat.patch_tab_settings' || !isRecord(action.patch))
    return null;
  const patch = action.patch;
  const keys = Object.keys(patch);
  if (!keys.some((key) => ORCHESTRATED_SETTINGS_KEYS.has(key))) return null;
  if (
    keys.some((key) => !ORCHESTRATED_SETTINGS_KEYS.has(key)) ||
    action.fileRef !== undefined ||
    action.expectedPendingPlanExitRequestId !== undefined ||
    action.expectedPluginSelections !== undefined
  )
    throw canopyInvalidArgumentError(
      'Change model, thinking, plan and speed settings on their own.',
    );
  const modelConfig = isRecord(patch.modelConfig)
    ? patch.modelConfig
    : undefined;
  const directThinking = patch.thinkingLevel;
  const configThinking = modelConfig?.thinkingLevel;
  if (
    directThinking !== undefined &&
    configThinking !== undefined &&
    directThinking !== configThinking
  )
    throw canopyInvalidArgumentError(
      'Two different thinking levels were requested.',
    );
  const thinkingLevel = directThinking ?? configThinking;
  if (thinkingLevel !== undefined && !isChatThinkingLevel(thinkingLevel))
    throw canopyInvalidArgumentError('Unsupported thinking level.');
  const requestedSpeed = modelConfig?.speed;
  if (requestedSpeed !== undefined && !isCodexSpeed(requestedSpeed))
    throw canopyInvalidArgumentError('Unsupported Codex speed.');
  const fastMode = modelConfig?.fastMode;
  const speed =
    requestedSpeed ??
    (typeof fastMode === 'boolean'
      ? codexSpeedFromFastMode(fastMode)
      : undefined);
  if (
    requestedSpeed !== undefined &&
    typeof fastMode === 'boolean' &&
    fastMode !== codexSpeedFastMode(requestedSpeed)
  )
    throw canopyInvalidArgumentError('Codex fast mode contradicts the speed.');
  const planMode =
    typeof patch.planMode === 'boolean' ? patch.planMode : undefined;
  if (
    planMode === undefined &&
    thinkingLevel === undefined &&
    speed === undefined
  )
    throw canopyInvalidArgumentError('Nothing to change.');
  return {
    kind: 'settings',
    tabId: action.tabId,
    ...(planMode === undefined ? {} : { planMode }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(speed === undefined ? {} : { speed }),
  };
}

export interface ChatLifecycleParams {
  projectId: string;
  worktreeId: string;
  commandId: string;
  origin?: ChatCommandRequest['origin'];
  expectedRevision?: number;
  expectedTabRevision?: number;
  action: unknown;
  _meta: { idempotencyKey: string };
}

export type ChatSettingsCommitPort = Pick<
  ChatStateCommandPort,
  'command' | 'getState'
>;

export function isCapturedChatUpdate(params: unknown): boolean {
  const request = commandCapture.getStore()?.request;
  return (
    request !== undefined &&
    isDeepStrictEqual(
      params,
      CHAT_COMMAND_ROUTES[request.command.type]?.toParams(
        request.command,
        request,
      ),
    )
  );
}

export async function runClientSettingsUpdate(
  params: ChatLifecycleParams,
  port: ChatSettingsCommitPort,
  options: {
    readonly getSettingsHost?: () => CoreChatSettingsHost | null;
    readonly daemonCommits?: boolean;
  } = {},
): Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse> | undefined> {
  if (
    isRecord(params.action) &&
    params.action.type === 'chat.set_approval_mode'
  ) {
    throw canopyPermissionDeniedError(
      'Approval mode changes only through the approval-mode setter.',
    );
  }
  const settings = classifyClientSettingsAction(params.action);
  if (settings) {
    try {
      validateId(params.projectId, 'projectId');
      validateId(params.worktreeId, 'worktreeId');
      validateId(settings.tabId, 'tabId');
    } catch (error) {
      throw canopyInvalidArgumentError(
        error instanceof Error ? error.message : 'Invalid chat id.',
      );
    }
    const host = options.getSettingsHost
      ? options.getSettingsHost()
      : installedSettingsHost;
    if (!host)
      throw canopyUnavailableError('Chat settings are unavailable.', {
        kind: 'same_idempotency_key',
      });
    const command = {
      commandId: params.commandId,
      target: {
        projectId: params.projectId,
        worktreeId: params.worktreeId,
        chatId: settings.tabId,
      },
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision }),
      ...(params.expectedTabRevision === undefined
        ? {}
        : { expectedTabRevision: params.expectedTabRevision }),
      ...(params.origin === undefined ? {} : { origin: params.origin }),
    };
    const result =
      settings.kind === 'model'
        ? await host.changeModel(
            {
              ...command,
              ...(options.daemonCommits ? { daemonCommits: true } : {}),
              model: settings.model,
              ...(settings.executionHarness === undefined
                ? {}
                : { executionHarness: settings.executionHarness }),
              ...(settings.notice === undefined
                ? {}
                : { notice: settings.notice }),
            },
            port,
          )
        : await host.applySettings(
            {
              ...command,
              ...(settings.planMode === undefined
                ? {}
                : { planMode: settings.planMode }),
              ...(settings.thinkingLevel === undefined
                ? {}
                : { thinkingLevel: settings.thinkingLevel }),
              ...(settings.speed === undefined
                ? {}
                : { speed: settings.speed }),
            },
            port,
          );
    return CoreChatLifecycleResultSchema.parse(result);
  }
  return undefined;
}

export function initialTitleRouteRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Chat titles are generated by the app only.',
    details: { unsupported: ['action.type'], reason: 'unserved' },
    retry: { kind: 'never' },
  });
}

function botModeRowRouteRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: "A Bot's mode change is recorded by the app only.",
    details: { unsupported: ['action.type'], reason: 'unserved' },
    retry: { kind: 'never' },
  });
}

function lostBotTriggerRouteRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: "Only the app records a Bot's lost trigger event.",
    details: { unsupported: ['action.type'], reason: 'unserved' },
    retry: { kind: 'never' },
  });
}

export function createCoreChatCommandAdapter(
  getPort: () => ChatStateCommandPort | null,
  getSettingsHost: () => CoreChatSettingsHost | null = () =>
    installedSettingsHost,
  fingerprints = new ChatCommandKeyFingerprints(),
): {
  instructions: {
    'core.chat.create': (
      params: unknown,
    ) => Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>>;
    'core.chat.update': (
      params: unknown,
    ) => Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>>;
    'core.chat.archive': (
      params: unknown,
    ) => Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>>;
    'core.chat.delete': (
      params: unknown,
    ) => Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>>;
    'core.chat.fork': (
      params: unknown,
    ) => Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>>;
  };
} {
  const execute = async (
    operation: CanopyInstructionName,
    params: ChatLifecycleParams,
  ): Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>> => {
    if (params._meta.idempotencyKey !== params.commandId) {
      throw canopyInvalidArgumentError(
        'Chat command ID and idempotency key must match.',
      );
    }
    assertNewChatIdsWithinCap(params.action);
    const release = fingerprints.claim(
      { projectId: params.projectId, worktreeId: params.worktreeId },
      params.commandId,
      operation,
      params,
    );
    try {
      const result = await executeClaimed(params);
      if (result.outcome === 'conflict') release();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  };
  const executeClaimed = async (
    params: ChatLifecycleParams,
  ): Promise<ReturnType<typeof CoreChatLifecycleResultSchema.parse>> => {
    const port = getPort();
    if (!port)
      throw canopyUnavailableError('Chat state is unavailable.', {
        kind: 'same_idempotency_key',
      });
    const capture = commandCapture.getStore();
    const captured = capture?.request;
    if (
      captured?.commandId === params.commandId &&
      captured.projectId === params.projectId &&
      captured.worktreeId === params.worktreeId &&
      isDeepStrictEqual(
        params,
        CHAT_COMMAND_ROUTES[captured.command.type]?.toParams(
          captured.command,
          captured,
        ),
      )
    ) {
      const remoteSettings =
        capture?.throughSettingsHost === true
          ? classifyClientSettingsAction(captured.command)
          : null;
      const settingsHost = remoteSettings ? getSettingsHost() : null;
      const result =
        remoteSettings?.kind === 'settings' && settingsHost
          ? settingsHost.applySettings(
              {
                commandId: captured.commandId,
                target: {
                  projectId: captured.projectId,
                  worktreeId: captured.worktreeId,
                  chatId: remoteSettings.tabId,
                },
                ...(remoteSettings.planMode === undefined
                  ? {}
                  : { planMode: remoteSettings.planMode }),
                ...(remoteSettings.thinkingLevel === undefined
                  ? {}
                  : { thinkingLevel: remoteSettings.thinkingLevel }),
                ...(remoteSettings.speed === undefined
                  ? {}
                  : { speed: remoteSettings.speed }),
                remote: { executionOptions: capture?.executionOptions ?? {} },
              },
              port,
            )
          : capture?.throughSettingsHost === true
            ? Promise.resolve<ChatCommandResult>({
                commandId: captured.commandId,
                revision: 0,
                outcome: 'rejected',
                reason: 'Chat settings are unavailable.',
              })
            : capture?.executionOptions
              ? port.command(captured, capture.executionOptions)
              : port.command(captured);
      if (capture) {
        capture.portResult = result;
        capture.releaseAdmission?.();
      }
      return CoreChatLifecycleResultSchema.parse(await result);
    }
    const settled = await runClientSettingsUpdate(params, port, {
      getSettingsHost,
    });
    if (settled) return settled;
    const action = await restoreLegacyAction(params.action, params);
    let reconstructed: ChatCommandRequest;
    try {
      reconstructed = validateChatCommandRequest(
        {
          schemaVersion: 1,
          commandId: params.commandId,
          projectId: params.projectId,
          worktreeId: params.worktreeId,
          ...(params.expectedRevision === undefined
            ? {}
            : { expectedRevision: params.expectedRevision }),
          ...(params.expectedTabRevision === undefined
            ? {}
            : { expectedTabRevision: params.expectedTabRevision }),
          command: action,
        },
        { allowMainOnlyFields: true },
      );
    } catch (error) {
      throw canopyInvalidArgumentError(
        error instanceof Error ? error.message : 'Invalid chat command.',
      );
    }
    return CoreChatLifecycleResultSchema.parse(
      await port.command({
        ...reconstructed,
        ...(params.origin === undefined ? {} : { origin: params.origin }),
      }),
    );
  };
  return {
    instructions: {
      'core.chat.create': async (params: unknown) => {
        const create = CoreChatCreateParamsSchema.parse(params);
        const { action } = create;
        const unserved = [
          ...(create.revision === undefined ? [] : ['revision']),
          ...(action.type === 'chat.create_tab'
            ? [
                ...(
                  [
                    'sidebarItemGroupId',
                    'cloudWorktreeId',
                    'pairedCreateGuardId',
                  ] as const
                )
                  .filter((field) => action[field] !== undefined)
                  .map((field) => `action.${field}`),
                ...(action.modelConfig?.thinkingLevel === null
                  ? ['action.modelConfig.thinkingLevel']
                  : []),
              ]
            : action.pairedCreateGuardId === undefined
              ? []
              : ['action.pairedCreateGuardId']),
        ];
        if (unserved.length > 0)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Desktop chats do not serve these fields.',
            details: { unsupported: unserved, reason: 'unserved' },
            retry: {
              kind: 'after_refresh',
              resource: 'core.runtime.manifest.get',
            },
          });
        return execute('core.chat.create', create);
      },
      'core.chat.update': (params: unknown) => {
        const update = CoreChatUpdateParamsSchema.parse(params);
        if (update.action.type === 'chat.commit_initial_title')
          return Promise.reject(initialTitleRouteRefused());
        if (update.action.type === 'chat.record_withheld_settings')
          return Promise.reject(
            new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Only the background service records settings notices.',
              details: { unsupported: ['action.type'], reason: 'unserved' },
              retry: { kind: 'never' },
            }),
          );
        if (update.action.type === 'chat.record_bot_mode_change')
          return Promise.reject(botModeRowRouteRefused());
        if (update.action.type === 'chat.record_lost_bot_trigger')
          return Promise.reject(lostBotTriggerRouteRefused());
        if (update.revision !== undefined)
          return Promise.reject(
            new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Desktop chats do not serve this revision.',
              details: { unsupported: ['revision'], reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            }),
          );
        return execute('core.chat.update', update);
      },
      'core.chat.archive': (params: unknown) =>
        execute('core.chat.archive', CoreChatArchiveParamsSchema.parse(params)),
      'core.chat.delete': (params: unknown) => {
        const remove = CoreChatDeleteParamsSchema.parse(params);
        if (remove.revision !== undefined)
          return Promise.reject(
            new CanopyOperationError({
              kind: 'capability_unavailable',
              message: 'Desktop chats do not serve this revision.',
              details: { unsupported: ['revision'], reason: 'unserved' },
              retry: {
                kind: 'after_refresh',
                resource: 'core.runtime.manifest.get',
              },
            }),
          );
        return execute('core.chat.delete', remove);
      },
      'core.chat.fork': async (params: unknown) => {
        const fork = CoreChatForkParamsSchema.parse(params);
        const unserved =
          fork.revision !== undefined
            ? 'revision'
            : fork.action.cloneMode === 'in-place'
              ? 'action.cloneMode'
              : fork.action.fastMode !== undefined
                ? 'action.fastMode'
                : fork.action.answersOpenCalls !== undefined
                  ? 'action.answersOpenCalls'
                  : null;
        if (unserved !== null)
          throw new CanopyOperationError({
            kind: 'capability_unavailable',
            message: 'Desktop chats do not serve these fields.',
            details: { unsupported: [unserved], reason: 'unserved' },
            retry: {
              kind: 'after_refresh',
              resource: 'core.runtime.manifest.get',
            },
          });
        return execute('core.chat.fork', fork);
      },
    },
  };
}
