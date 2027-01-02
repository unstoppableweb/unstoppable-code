import { createHash } from 'node:crypto';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { daemonChatCreateCredits } from '@canopy/protocol/canopy-core';
import {
  botIdForProjectId,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { ADVISOR_ACCESS_DISABLED } from '../lib/app-advisor-project-agent-access';
import { isRecord } from '../lib/type-guards';
import { raceWithTimeout } from '../memory/memory-context';
import {
  dispatchTrustedChatCommand,
  hostChatFileRef,
  releaseCapturedChatCommandAdmission,
  type ChatFileRef,
  type DispatchChatCommandOptions,
} from './core-chat-command-adapter';
import {
  holdPairedCreateCheck,
  PAIRED_CREATE_REVOKED_REASON,
  PAIRED_GUARD_PREFIX,
  type PairedCreateCheck,
  type PairedHeldCreateCheck,
  type PairedCreateCommand,
  type PairedFilePickCommand,
  type PairedFileTabCommand,
} from './paired-create-owner-responder';
import {
  asPairedFileTabOpening,
  OPENING_LIMIT_MS,
  withinPairedFilePickLimit,
} from './paired-task-order';

export type ChatCreateCheck = Omit<
  Extract<PairedCreateCheck, { readonly prepare: unknown }>,
  'projectId' | 'worktreeId' | 'command'
>;

export function dispatchOneWindowChatCommand(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
): Promise<ChatCommandResult> {
  const { command } = request;
  return options.daemonOnly === true && command.type === 'chat.create_tab'
    ? createOnDaemon(request, command, options)
    : dispatchTrustedChatCommand(request, options);
}

function pairedCreateGuardId(
  request: ChatCommandRequest,
  type: keyof typeof PAIRED_GUARD_PREFIX,
): string {
  const { projectId, worktreeId, commandId, command } = request;
  return `${PAIRED_GUARD_PREFIX[type]}${createHash('sha256')
    .update(stableStringify([projectId, worktreeId, commandId, command]))
    .digest('hex')}`;
}

const OWNER_STREAM_WAIT_MS = 10_000;

async function createOnDaemon(
  request: ChatCommandRequest,
  command: PairedCreateCommand,
  { executionOptions, ...options }: DispatchChatCommandOptions,
): Promise<ChatCommandResult> {
  const { canCommitCreate, verifyCanCommitCreate, prepareCreateTab } =
    executionOptions ?? {};
  if (!canCommitCreate || !verifyCanCommitCreate || !prepareCreateTab)
    throw canopyCapabilityUnavailableError();
  return createChatOnDaemonUnderCheck(
    { ...request, command },
    {
      canCommit: canCommitCreate,
      verify: verifyCanCommitCreate,
      prepare: prepareCreateTab,
      legacyCodexEffort: executionOptions?.legacyCodexEffort === true,
    },
    options,
  );
}

export async function createChatOnDaemonUnderCheck(
  request: ChatCommandRequest & { readonly command: PairedCreateCommand },
  check: ChatCreateCheck,
  options: Omit<DispatchChatCommandOptions, 'executionOptions'>,
): Promise<ChatCommandResult> {
  if (request.command.aiCreditsRouting !== undefined)
    throw canopyCapabilityUnavailableError();
  return dispatchHeldCreate(request, options, {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    command: request.command,
    ...check,
  });
}

export const PAIRED_CREATE_SEED_REASON =
  "A new chat from another device can't start from another chat's content.";
export const PAIRED_CREATE_BILLING_REASON =
  "This billing choice can't be saved for a new chat.";

export interface PairedDeviceCreateChecks extends PairedFileTabChecks {
  readonly lapsed?: () => string | null;
  readonly legacyCodexEffort: boolean;
}

export async function createChatForPairedDevice(
  request: ChatCommandRequest,
  command: PairedCreateCommand,
  { executionOptions: _unsent, ...options }: DispatchChatCommandOptions,
  { canCommit, verify, lapsed, legacyCodexEffort }: PairedDeviceCreateChecks,
): Promise<ChatCommandResult> {
  void _unsent;
  const rejected = (reason: string): ChatCommandResult => ({
    commandId: request.commandId,
    revision: 0,
    outcome: 'rejected',
    reason,
  });
  if (!canCommit()) return rejected(PAIRED_CREATE_REVOKED_REASON);
  if (command.seedTab !== undefined) return rejected(PAIRED_CREATE_SEED_REASON);
  if (daemonChatCreateCredits(command) === false)
    return rejected(PAIRED_CREATE_BILLING_REASON);
  const unavailable = await verify();
  if (unavailable !== null) return rejected(unavailable);
  if (!canCommit()) return rejected(PAIRED_CREATE_REVOKED_REASON);
  const { type, tabId, planMode, pluginSelections } = command;
  return dispatchHeldCreate(
    request,
    options,
    {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
      command,
      canCommit,
      verify,
      ...(lapsed && { lapsed }),
      prepare: () => Promise.resolve({ outcome: 'ready', command }),
      legacyCodexEffort,
      deviceChoice: true,
    },
    {
      ...request,
      command: {
        type,
        tabId,
        ...(planMode === undefined ? {} : { planMode }),
        ...(pluginSelections === undefined ? {} : { pluginSelections }),
      },
    },
  );
}

export const PAIRED_FILE_OUTSIDE_REASON =
  "This file isn't in this task on the host computer, or its folder isn't available.";

export interface PairedFileTabChecks {
  readonly canCommit: () => boolean;
  readonly verify: () => Promise<string | null>;
}

export const PAIRED_FILE_OVERTAKEN_REASON =
  'This tab was changed before the file could be opened. Open the file again.';

export const PAIRED_BOT_TASK_UNAVAILABLE_REASON =
  'This Bot or its task is not available on the host computer.';

const HOST_ACCOUNT_CHANGED_REASON =
  'The account on the host computer changed. Try again.';

interface PairedFileScope {
  readonly lapsed: () => string | null;
  readonly verify: () => Promise<string | null>;
}

async function botFileScope(target: {
  readonly projectId: string;
  readonly worktreeId: string;
}): Promise<PairedFileScope> {
  const [{ assertBotChatScope }, { captureLocalBotEffectAdmission }] =
    await Promise.all([
      import('../bots/bot-chat-scope'),
      import('../bots/bot-effect-admission'),
    ]);
  const admission = captureLocalBotEffectAdmission(
    botIdForProjectId(target.projectId) ?? undefined,
  );
  return {
    lapsed: () => {
      try {
        admission.assertCurrent();
        return null;
      } catch (error) {
        return isRecord(error) && error.code === ADVISOR_ACCESS_DISABLED
          ? HOST_ACCOUNT_CHANGED_REASON
          : PAIRED_BOT_TASK_UNAVAILABLE_REASON;
      }
    },
    verify: () =>
      assertBotChatScope(target, 'file').then(
        () => null,
        () => PAIRED_BOT_TASK_UNAVAILABLE_REASON,
      ),
  };
}

export function dispatchPairedFileTab(
  request: ChatCommandRequest,
  command: PairedFileTabCommand,
  options: DispatchChatCommandOptions,
  asked: PairedFileTabChecks,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId } = request;
  return asPairedFileTabOpening(
    { projectId, worktreeId, device: options.caller.principalId },
    () => openPairedFileTab(request, command, options, asked),
  );
}

async function openPairedFileTab(
  request: ChatCommandRequest,
  command: PairedFileTabCommand,
  { executionOptions: _unsent, ...options }: DispatchChatCommandOptions,
  asked: PairedFileTabChecks,
): Promise<ChatCommandResult> {
  void _unsent;
  const rejected = (reason: string): ChatCommandResult => ({
    commandId: request.commandId,
    revision: 0,
    outcome: 'rejected',
    reason,
  });
  if (!asked.canCommit()) return rejected(PAIRED_CREATE_REVOKED_REASON);
  const { projectId, worktreeId } = request;
  const { canCommit } = asked;
  const bot = isBotProjectId(projectId)
    ? await botFileScope({ projectId, worktreeId })
    : undefined;
  const verify = bot?.verify ?? asked.verify;
  const unavailable = await verify();
  if (unavailable !== null) return rejected(unavailable);
  let fileRef: ChatFileRef | undefined;
  if (command.filePath) {
    fileRef = await hostChatFileRef(
      { projectId, worktreeId },
      command.filePath,
    );
    if (!fileRef) return rejected(PAIRED_FILE_OUTSIDE_REASON);
  }
  if (!canCommit()) return rejected(PAIRED_CREATE_REVOKED_REASON);
  const lapsed = bot?.lapsed() ?? null;
  if (lapsed !== null) return rejected(lapsed);
  return dispatchHeldCreate(
    request,
    options,
    {
      projectId,
      worktreeId,
      command,
      canCommit,
      verify,
      ...(bot && { lapsed: bot.lapsed }),
    },
    { ...request, command: { ...command, filePath: '' } },
    fileRef,
  );
}

async function openOwnerStream(): Promise<void> {
  await raceWithTimeout(
    import('../pipelines/daemon-pipeline-owner').then(
      ({ ensureDaemonPipelineOwnerSettlement }) =>
        ensureDaemonPipelineOwnerSettlement(),
    ),
    OWNER_STREAM_WAIT_MS,
  );
}

export function withPairedFilePick(
  request: ChatCommandRequest,
  command: PairedFilePickCommand,
  canCommit: () => boolean,
  revoked: string,
  send: (fileGuardId: string) => Promise<ChatCommandResult>,
  release: () => void,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId, commandId } = request;
  return withinPairedFilePickLimit(
    { projectId, worktreeId, tabId: command.tabId, commandId },
    release,
    (isOvertaken) =>
      pickPairedFile(request, command, canCommit, revoked, send, isOvertaken),
  );
}

async function pickPairedFile(
  request: ChatCommandRequest,
  command: PairedFilePickCommand,
  canCommit: () => boolean,
  revoked: string,
  send: (fileGuardId: string) => Promise<ChatCommandResult>,
  isOvertaken: () => boolean,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId } = request;
  const rejected = (reason: string): ChatCommandResult => ({
    commandId: request.commandId,
    revision: 0,
    outcome: 'rejected',
    reason: reason === PAIRED_CREATE_REVOKED_REASON ? revoked : reason,
  });
  const bot = isBotProjectId(projectId)
    ? await botFileScope({ projectId, worktreeId })
    : undefined;
  const verify = bot?.verify ?? ((): Promise<null> => Promise.resolve(null));
  const unavailable = await verify();
  if (unavailable !== null) return rejected(unavailable);
  const guardId = pairedCreateGuardId(request, command.type);
  const hold = holdPairedCreateCheck(guardId, {
    projectId,
    worktreeId,
    command,
    canCommit,
    verify,
    lapsed: () =>
      isOvertaken() ? PAIRED_FILE_OVERTAKEN_REASON : (bot?.lapsed() ?? null),
  });
  try {
    await openOwnerStream();
    return await send(guardId);
  } catch (error) {
    const reason = hold.refusal();
    if (reason === undefined) throw error;
    return rejected(reason);
  } finally {
    hold.dispose();
  }
}

async function holdingTurnForLimit(
  send: () => Promise<unknown>,
): Promise<unknown> {
  const limit = setTimeout(
    releaseCapturedChatCommandAdmission,
    OPENING_LIMIT_MS,
  );
  limit.unref();
  try {
    return await send();
  } finally {
    clearTimeout(limit);
  }
}

async function dispatchHeldCreate(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  check: PairedHeldCreateCheck,
  sent: ChatCommandRequest = request,
  fileRef?: ChatFileRef,
): Promise<ChatCommandResult> {
  const guardId = pairedCreateGuardId(request, check.command.type);
  const hold = holdPairedCreateCheck(guardId, check);
  try {
    await openOwnerStream();
    const result = await dispatchTrustedChatCommand(sent, {
      ...options,
      instruction: (name, params, instructionOptions) => {
        const send = (): Promise<unknown> =>
          options.instruction(
            name,
            withGuardId(name, params, guardId, fileRef),
            instructionOptions,
          );
        return check.command.type === 'chat.create_file_tab'
          ? holdingTurnForLimit(send)
          : send();
      },
    });
    if (result.outcome === 'applied') hold.committed();
    return result;
  } catch (error) {
    const reason = hold.refusal();
    if (reason === undefined) throw error;
    return {
      commandId: request.commandId,
      revision: 0,
      outcome: 'rejected',
      reason,
    };
  } finally {
    hold.dispose();
  }
}

export function releaseTurnOfPairedCreate(action: { type: string }): void {
  if (
    action.type === 'chat.create_tab' &&
    'pairedCreateGuardId' in action &&
    action.pairedCreateGuardId !== undefined
  )
    releaseCapturedChatCommandAdmission();
}

function withGuardId(
  name: string,
  params: unknown,
  guardId: string,
  fileRef: ChatFileRef | undefined,
): unknown {
  if (
    name !== 'core.chat.create' ||
    !isRecord(params) ||
    !isRecord(params.action)
  )
    throw canopyCapabilityUnavailableError();
  return {
    ...params,
    action: {
      ...params.action,
      ...(fileRef && { fileRef }),
      pairedCreateGuardId: guardId,
    },
  };
}
