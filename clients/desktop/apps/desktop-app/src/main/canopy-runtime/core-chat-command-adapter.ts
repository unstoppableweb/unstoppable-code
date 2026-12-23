import type { ChatLifecycleInstruction as LifecycleOperation } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { AsyncLocalStorage } from 'node:async_hooks';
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
import { validateChatCommandRequest } from '../ipc/chat-state';
import { validateId } from '../lib/validation';
import { assertNewChatIdsWithinCap } from '../lib/new-id-cap';
import { listFileTreeRoots } from '../services/files-service';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import type { DesktopInstructionDefinitions } from './desktop-instruction-definitions';
import { ChatCommandKeyFingerprints } from './chat-command-key-fingerprints';
import {
  CHAT_MESSAGE_COMMAND_ROUTES,
  isPortableTerminalPrompt,
  withLegacyChatMessageCommand,
} from './core-chat-message-command-adapter';
import { INPUT_DELIVERY_ACTION_ROUTE } from './core-chat-input-delivery-route';

interface ChatFileRef {
  fileRootId: string;
  relativePath: string;
}

interface ChatCommandCapture {
  archiveHost?: 'daemon' | 'in_process';
  request: ChatCommandRequest;
  executionOptions?: ChatCommandExecutionOptions;
  /** Opaque correlation id for `chat.set_model` live publication guard. */
  publishGuardId?: string;
  fileRef?: ChatFileRef;
  portResult?: Promise<ChatCommandResult>;
  releaseAdmission?: () => void;
  /** Run a plan, thinking or speed patch through the settings host. */
  throughSettingsHost?: boolean;
  /**
   * The command goes to core-daemon (CAN-9199 S28): Electron main is not its
   * writer, so no shutdown or outage path may commit it through the port.
   */
  daemonRouted?: boolean;
  onDaemonRouted?: () => void;
}

const DAEMON_ROUTABLE_SET_MODEL_OPTION_KEYS: ReadonlySet<string> = new Set([
  'expectedProviderType',
  'requireProviderSwitchConfirmation',
  'legacyCodexEffort',
  'canCommitSettings',
]);

/**
 * Whether a `chat.set_model`'s execution options can travel to core-daemon:
 * the remote guards ride on the action, and a settings pairing check only
 * with a publish guard id, which `owner.chat.modelChange.prepare` checks.
 */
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

const commandCapture = new AsyncLocalStorage<ChatCommandCapture>();

/** Only the archive IPC command whose manifest was just verified may use that decision. */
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

/**
 * Whether the legacy command this call runs for carries main-only effects:
 * trusted execution options (another computer's pairing, a create's
 * preparation, provider checks) or the settings host (CAN-9199 S28). The
 * daemon chat lifecycle route keeps such a command in process.
 */
export function capturedChatCommandRunsInMain(): boolean {
  const capture = commandCapture.getStore();
  if (!capture) return false;
  if (capture.throughSettingsHost === true) return true;
  if (
    capture.executionOptions !== undefined &&
    Object.keys(capture.executionOptions).length > 0
  ) {
    return !isDaemonRoutableSetModelOptions(
      capture.request.command,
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

/** Marks the legacy command this call runs for as sent to core-daemon. */
export function markCapturedChatCommandDaemonRouted(): void {
  const capture = commandCapture.getStore();
  if (capture) {
    capture.daemonRouted = true;
    capture.onDaemonRouted?.();
  }
}

/** Whether a lifecycle instruction with these params goes to core-daemon. */
export type ChatLifecycleDaemonProbe = (
  instruction: LifecycleOperation,
  params: unknown,
  caller?: CanopyCallerDescriptor,
) => boolean;

let installedLifecycleDaemonProbe: ChatLifecycleDaemonProbe | null = null;

/** Installed by the desktop runtime with its chat lifecycle route (CAN-9199 S28). */
export function setChatLifecycleDaemonProbe(
  probe: ChatLifecycleDaemonProbe | null,
): void {
  installedLifecycleDaemonProbe = probe;
}

/**
 * Whether this legacy lifecycle command would go to core-daemon: a command
 * the installed route sends there, without trusted execution options, the
 * settings host or a host file path.
 */
function legacyCommandRoutesToDaemon(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
): boolean {
  const route = CHAT_COMMAND_ROUTES[request.command.type];
  const probe = installedLifecycleDaemonProbe;
  const hasMainOnlyExecutionOptions =
    options.executionOptions !== undefined &&
    Object.keys(options.executionOptions).length > 0 &&
    !isDaemonRoutableSetModelOptions(
      request.command,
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
    commandFilePath(request.command) !== undefined
  )
    return false;
  return probe(
    route.instruction,
    route.toParams(request.command, request),
    options.caller,
  );
}

/**
 * CAN-9199 CQ-1: a command the daemon chat state port may send to core-daemon
 * whole. The queue instructions and the input delivery action carry every
 * field they need. A send qualifies only as a portable terminal prompt: the
 * daemon messaging route still refuses any other send as carrying host state,
 * so it never drops attachments, file references or trusted agent-send
 * fields on the way. Anything else refuses rather than run against main's
 * chat state.
 */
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
    if (
      relativePath.split('/').some((segment) => segment === '..') ||
      relativePath.includes('\\')
    ) {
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
    const patch = { ...command.patch };
    delete patch.filePath;
    return { ...command, patch, ...(fileRef ? { fileRef } : {}) };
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
        seedTab: destinationTab,
        ...(fileRef ? { seedFileRef: fileRef } : {}),
      },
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

/**
 * Runs the captured legacy chat command through `port` with its execution
 * options, as `executeClaimed` does, when it is the command `params` came
 * from; otherwise undefined (CAN-9077).
 */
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

export interface DispatchChatCommandOptions {
  daemonOnly?: boolean;
  /** The archive command and its companion read must share a host. */
  archiveHost?: ChatCommandCapture['archiveHost'];
  port: ChatStateCommandPort;
  executionOptions?: ChatCommandExecutionOptions;
  /** Opaque correlation id for `chat.set_model` live publication guard. */
  publishGuardId?: string;
  /** Called if the command is dispatched to core-daemon rather than in process. */
  onDaemonRouted?: () => void;
  /**
   * Another computer's thinking or speed patch (CAN-8142): run it
   * through the installed settings host, as this computer's own setters
   * are, so it takes the chat's settings lock, commits with
   * `executionOptions`, and reaches the live session.
   */
  throughSettingsHost?: boolean;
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

/** A prepared raw request to validate and dispatch, or its answer as is. */
export type ChatCommandPrepared =
  | { request: unknown }
  | { result: ChatCommandResult };

/**
 * Prepares a raw request inside its scope's admission, before it is
 * validated: a browser's root-relative mentions resolve on disk there
 * (CAN-8398 R-a), so a later command to the worktree waits its turn.
 */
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
        : dispatchAdmittedChatCommand(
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
  return withChatCommandAdmission(
    request.projectId,
    request.worktreeId,
    (release) => dispatchAdmittedChatCommand(request, options, release),
  );
}

export async function withChatCommandAdmission(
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

// Admission orders port invocation, like the legacy IPC call it replaces; it
// is released once the port is invoked so long-running commands do not block
// the scope.
async function dispatchAdmittedChatCommand(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  releaseAdmission: () => void,
): Promise<ChatCommandResult> {
  assertNewChatIdsWithinCap(request.command);
  const commandPort = (): Promise<ChatCommandResult> => {
    // A daemon port is itself a dispatcher client. Never re-enter admission
    // through the compatibility fallback (even during shutdown).
    if (options.daemonOnly) throw canopyCapabilityUnavailableError();
    const result = options.executionOptions
      ? options.port.command(request, options.executionOptions)
      : options.port.command(request);
    releaseAdmission();
    return result;
  };
  // A daemon-routed command never falls back to this port, even at quit.
  const { archiveHost } = options;
  const probe = (): boolean => legacyCommandRoutesToDaemon(request, options);
  const daemonRouted = archiveHost
    ? commandCapture.run({ request, archiveHost }, probe)
    : probe();
  if (options.daemonOnly) {
    const hasMainOnlyExecutionOptions =
      options.executionOptions !== undefined &&
      !isDaemonRoutableSetModelOptions(
        request.command,
        options.executionOptions,
        options.publishGuardId,
      );
    if (
      request.origin === 'portal' ||
      hasMainOnlyExecutionOptions ||
      options.throughSettingsHost ||
      (!daemonRouted && !isDaemonOnlyPortableCommand(request))
    ) {
      throw canopyCapabilityUnavailableError();
    }
  }
  if (!daemonRouted && archiveHost === 'daemon')
    assertChatCommandMayRunInMain(true);
  if (options.isShuttingDown?.() && !daemonRouted) return commandPort();
  const messageRoute = CHAT_MESSAGE_COMMAND_ROUTES[request.command.type];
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
  const commandRoute = CHAT_COMMAND_ROUTES[request.command.type];
  if (!commandRoute) return commandPort();
  if (
    request.command.type === 'chat.patch_tab_settings' &&
    request.command.patch.pendingRevertAttachmentPath != null
  ) {
    unsupportedHostPathFallthroughs += 1;
    return commandPort();
  }
  const filePath = commandFilePath(request.command);
  let fileRef: ChatFileRef | undefined;
  if (filePath) {
    let roots: FileTreeRoot[];
    try {
      roots = (
        await listFileTreeRoots({
          projectId: request.projectId,
          worktreeId: request.worktreeId,
        })
      ).roots;
    } catch {
      unavailableFileRootsFallthroughs += 1;
      return commandPort();
    }
    fileRef = await resolveFileRef(filePath, roots);
    if (!fileRef) {
      outOfRootPathFallthroughs += 1;
      return commandPort();
    }
  }
  const capture: ChatCommandCapture = {
    request,
    archiveHost,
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

/** A plan, thinking or speed change from a core client (CAN-4110 D3). At least one is set. */
export interface CoreChatSettingsChange extends CoreChatSettingsCommand {
  planMode?: boolean;
  thinkingLevel?: ThinkingLevel;
  speed?: CodexSpeed;
  /**
   * Another computer's change (CAN-8142): it commits with the caller's
   * guards and reaches the live session only in the call that applied it.
   */
  remote?: { executionOptions: ChatCommandExecutionOptions };
}

/** A model change from a core client (CAN-4110 D5). */
export interface CoreChatModelChange extends CoreChatSettingsCommand {
  model: ChatModel;
  executionHarness?: ModelHarness;
  notice?: ChatModelChangeNotice;
}

/** Runs a settings change end to end: commit through `port`, then live-session effects. */
export interface CoreChatSettingsHost {
  applySettings(
    change: CoreChatSettingsChange,
    port: ChatStateCommandPort,
  ): Promise<ChatCommandResult>;
  changeModel(
    change: CoreChatModelChange,
    port: ChatStateCommandPort,
  ): Promise<ChatCommandResult>;
}

let installedSettingsHost: CoreChatSettingsHost | null = null;

/** Installed by main's chat IPC registration; null until then. */
export function setCoreChatSettingsHost(
  host: CoreChatSettingsHost | null,
): void {
  installedSettingsHost = host;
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
// The bound `validateChatCommandRequest` applies to `command.model`.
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

/** Throws `invalid_argument` for a mixed, contradictory or main-only settings action. */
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

interface ChatLifecycleParams {
  projectId: string;
  worktreeId: string;
  commandId: string;
  origin?: ChatCommandRequest['origin'];
  expectedRevision?: number;
  expectedTabRevision?: number;
  action: unknown;
  _meta: { idempotencyKey: string };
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
            ? // Never commit these past the settings host.
              Promise.resolve<ChatCommandResult>({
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
    // Approval mode changes only through main's trusted dispatch (the capture
    // above), which the approval-mode setter uses to order the write against
    // the live runtimes.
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
      const host = getSettingsHost();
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
        // The web core's revision 2 and its cloud create fields (CAN-6924);
        // desktop advertises none.
        const unserved = [
          ...(create.revision === undefined ? [] : ['revision']),
          ...(action.type === 'chat.create_tab'
            ? [
                ...(
                  [
                    'sidebarItemGroupId',
                    'modelSelectionMode',
                    'cloudWorktreeId',
                  ] as const
                )
                  .filter((field) => action[field] !== undefined)
                  .map((field) => `action.${field}`),
                ...(action.modelConfig?.thinkingLevel === null
                  ? ['action.modelConfig.thinkingLevel']
                  : []),
              ]
            : []),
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
        // A cloud chat's capability-state revision; desktop advertises none.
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
        // The web core's tab-scoped close (CAN-6924); desktop advertises none.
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
        // A cloud chat's in-place continue, and the web core's revision 2
        // (CAN-6924); a desktop chat resumes its own and advertises none.
        const unserved =
          fork.revision !== undefined
            ? 'revision'
            : fork.action.cloneMode === 'in-place'
              ? 'action.cloneMode'
              : fork.action.fastMode !== undefined
                ? 'action.fastMode'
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
