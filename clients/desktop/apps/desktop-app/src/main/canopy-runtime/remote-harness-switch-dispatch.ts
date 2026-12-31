import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { isCanopyOutcomeUnknown } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyPermissionDeniedError,
} from '@canopy/core-runtime/runtime/errors';
import { CHAT_ADDRESS_CHANGED_INSTRUCTION_ID } from '@canopy/desktop-shared/lib/chat-address-prompt';
import {
  CONTINUATION_SUMMARY_STALE_MESSAGE,
  continuationHandoffText,
  isContinuableHarnessPair,
} from '@canopy/desktop-shared/lib/chat-continuation';
import { createSeededTabUsage } from '@canopy/desktop-shared/lib/chat-usage-normalization';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  isWorkflowChatScope,
  type DaemonRoutedLifecycle,
} from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import {
  getProviderForModel,
  type ChatCommand,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatStateSnapshot,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import type {
  CanopyCallerDescriptor,
  CanopyInstructionParams,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { raceWithTimeout } from '../memory/memory-context';
import {
  findModelHarnessAssignmentsRefusal,
  resolveFreshPinHarness,
} from '../models/fresh-pin-harness';
import type { DispatchChatCommandOptions } from './core-chat-command-adapter';
import { isMainFeatureChatCaller } from './daemon-routable-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from './desktop-runtime-identity';
import {
  holdPairedCreateCheck,
  PAIRED_CONTINUE_GUARD_PREFIX,
} from './paired-create-owner-responder';
import {
  holdContinuationSummary,
  type HeldContinuationSummary,
} from './remote-continuation-summaries';

type ForkCommand = Extract<ChatCommand, { type: 'chat.fork_tab' }>;
type PairedContinuation = NonNullable<
  CanopyInstructionParams<'core.chat.fork'>['action']['pairedContinuation']
>;
type Dispatch = (
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
) => Promise<ChatCommandResult>;

const REMOTE_SWITCH_FEATURE = 'paired-harness-switch';
const REMOTE_SWITCH_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: `desktop-main:${REMOTE_SWITCH_FEATURE}`,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};

export const REMOTE_SWITCH_GRANT_REASON = "This caller can't continue chats.";
export const REMOTE_SWITCH_REVOKED_REASON =
  'The paired session no longer authorizes this chat creation.';
export const REMOTE_SWITCH_PRIMARY_REASON =
  "Continue a Bot's Primary on the computer that has it.";
export const REMOTE_SWITCH_MODEL_REASON =
  "This chat can't be continued on that model.";
export const REMOTE_SWITCH_ANCHOR_REASON =
  "Couldn't tell which message to continue from. Update the app on the other computer, then try again.";
export const REMOTE_SWITCH_BUSY_REASON =
  'Wait for this chat to finish its turn.';
const REMOTE_SWITCH_FAILED_REASON =
  'The chat could not be continued. Try continuing it again.';
const REMOTE_SWITCH_KEY_REUSED_REASON =
  'This command was already used for another request.';

const CALLER_SEED_FIELDS = [
  'thinkingLevel',
  'modelConfig',
  'codexFastModeEnabled',
  'planMode',
  'proposalMode',
  'pluginSelections',
  'deferredToolsAllowed',
  'subscriptionBillingOverride',
] as const satisfies readonly (keyof PersistedChatTab)[];

const MAX_INSTRUCTION_ID_LENGTH = 256;
const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

interface Sending {
  readonly commandId: string;
  readonly assertMaySend: () => void;
  readonly check: PairedContinuation;
}
const sending = new AsyncLocalStorage<Sending>();

export function isRemoteHarnessSwitchSend(
  params: { readonly commandId: string },
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  return (
    sending.getStore()?.commandId === params.commandId &&
    isMainFeatureChatCaller(caller, REMOTE_SWITCH_FEATURE)
  );
}

export function assertRemoteHarnessSwitchCurrent(operation: string): void {
  if (operation === 'core.chat.fork') sending.getStore()?.assertMaySend();
}

export function withRemoteHarnessSwitchCheck(
  target: DaemonRoutedLifecycle,
): DaemonRoutedLifecycle {
  const check = sending.getStore()?.check;
  if (check === undefined || target.operation !== 'core.chat.fork')
    return target;
  const { operation, params } = target;
  return {
    operation,
    params: {
      ...params,
      action: { ...params.action, pairedContinuation: check },
    },
  };
}

export function isRemoteHarnessSwitch(
  { command, origin }: ChatCommandRequest,
  {
    daemonOnly,
    executionOptions,
  }: Pick<DispatchChatCommandOptions, 'daemonOnly' | 'executionOptions'>,
): boolean {
  return (
    daemonOnly === true &&
    command.type === 'chat.fork_tab' &&
    command.cloneMode === 'continuation' &&
    executionOptions?.remoteController === true &&
    executionOptions.oneWindowController !== true &&
    origin !== 'portal'
  );
}

interface PreparedSwitch {
  readonly request: ChatCommandRequest & { readonly command: ForkCommand };
  readonly summary?: HeldContinuationSummary;
}

interface SwitchRecord {
  readonly asked: string;
  running?: Promise<ChatCommandResult>;
  unanswered?: PreparedSwitch & { readonly summary: HeldContinuationSummary };
  lapsed?: boolean;
  saved?: ChatCommandResult;
}
const switches = new Map<string, SwitchRecord>();
const MAX_SWITCHES = 512;

const sha256 = (value: unknown): string =>
  createHash('sha256')
    .update(stableStringify(value) ?? '')
    .digest('hex');

function lapse(record: SwitchRecord): void {
  delete record.unanswered;
  record.lapsed = true;
}

function keepUnanswered(
  record: SwitchRecord,
  unanswered: NonNullable<SwitchRecord['unanswered']>,
): void {
  record.unanswered = unanswered;
  setTimeout(
    () => {
      if (!record.running && record.unanswered === unanswered) lapse(record);
    },
    Math.max(0, unanswered.summary.expiresAt - Date.now()),
  ).unref();
}

async function runsTurnInMain(
  { projectId, worktreeId }: ChatCommandRequest,
  chatId: string,
): Promise<boolean> {
  const [{ getActiveChatIds }, { getClaudeTerminalSessionService }] =
    await Promise.all([
      import('@canopy/core-runtime/node/agent/session'),
      import('../integration/claude-terminal-session-service'),
    ]);
  const terminal = getClaudeTerminalSessionService().getState(
    projectId,
    worktreeId,
    chatId,
  );
  return (
    getActiveChatIds(projectId, worktreeId).includes(chatId) ||
    (terminal !== undefined &&
      !['exited', 'error'].includes(terminal.turnState))
  );
}

async function primaryCheck(
  { projectId, worktreeId }: ChatCommandRequest,
  chatId: string,
): Promise<() => boolean> {
  if (!isBotProjectId(projectId)) return () => false;
  const [{ readPrimaryHandoffClaim }, { ensureBotRegistryLoaded }] =
    await Promise.all([
      import('../bots/primary-handoff'),
      import('../project-discovery/bots/registry'),
    ]);
  await ensureBotRegistryLoaded();
  return () =>
    readPrimaryHandoffClaim({ projectId, worktreeId }, chatId) !== null;
}

function targetHarness(
  model: string,
): { readonly provider: 'claude' | 'codex' } | { readonly reason: string } {
  const provider = getProviderForModel(model);
  const native =
    provider === 'claude' || provider === 'codex' ? provider : undefined;
  try {
    const harness = resolveFreshPinHarness(model, {
      intent: 'continuation-fork',
      ...(native ? { resolved: native } : {}),
    });
    return native && harness === native
      ? { provider: native }
      : { reason: REMOTE_SWITCH_MODEL_REASON };
  } catch (error) {
    const refusal = findModelHarnessAssignmentsRefusal(error);
    if (refusal === undefined) throw error;
    return { reason: refusal.message };
  }
}

type CallerSeed = Partial<
  Pick<
    PersistedChatTab,
    (typeof CALLER_SEED_FIELDS)[number] | 'aiCreditsRouting'
  >
>;

function callerSeed(destination: PersistedChatTab): CallerSeed {
  const chosen: CallerSeed = Object.fromEntries(
    CALLER_SEED_FIELDS.flatMap((field) =>
      destination[field] === undefined
        ? []
        : [[field, structuredClone(destination[field])]],
    ),
  );
  const routing = destination.aiCreditsRouting;
  return routing?.active === true && routing.scope === 'persistent'
    ? {
        ...chosen,
        aiCreditsRouting: {
          active: true,
          scope: 'persistent',
          activatedAt: routing.activatedAt,
        },
      }
    : chosen;
}

function callerHandoffId(destination: PersistedChatTab): string | undefined {
  const id = destination.pendingSystemInstructions
    ?.slice(-1)
    .map((instruction) => instruction.id)[0];
  return id !== undefined &&
    id.length > 0 &&
    id.length <= MAX_INSTRUCTION_ID_LENGTH &&
    id !== CHAT_ADDRESS_CHANGED_INSTRUCTION_ID
    ? id
    : undefined;
}

type Preparation =
  | { readonly answer: ChatCommandResult }
  | { readonly prepared: PreparedSwitch };

async function prepareSwitch(
  request: ChatCommandRequest,
  command: ForkCommand,
  state: ChatStateSnapshot,
  lapsed: boolean,
): Promise<Preparation> {
  const { projectId, worktreeId, commandId } = request;
  const { sourceTabId, targetTabId, atMessageId, destinationTab } = command;
  const answer = (
    outcome: ChatCommandResult['outcome'],
    details: Pick<ChatCommandResult, 'reason' | 'entityId'> = {},
  ): Preparation => ({
    answer: { commandId, revision: state.revision, outcome, ...details },
  });
  const { tabs } = state.tabsFile;
  const source = tabs.find(({ id }) => id === sourceTabId);
  if (!source || (source.kind ?? 'chat') !== 'chat') return answer('not_found');
  const model = destinationTab?.model;
  if (!model || !destinationTab)
    return answer('rejected', { reason: REMOTE_SWITCH_MODEL_REASON });
  if (atMessageId === undefined)
    return answer('rejected', { reason: REMOTE_SWITCH_ANCHOR_REASON });
  const target = targetHarness(model);
  if ('reason' in target) return answer('rejected', target);
  const sourceProvider =
    source.providerType ??
    (source.model ? getProviderForModel(source.model) : 'claude');
  if (
    !sourceProvider ||
    !isContinuableHarnessPair(sourceProvider, target.provider)
  )
    return answer('rejected', { reason: REMOTE_SWITCH_MODEL_REASON });
  const fork = (
    anchor: string,
    handoff: { readonly id: string; readonly text: string },
    chosen: CallerSeed,
    ownCommandId = commandId,
  ): PreparedSwitch['request'] => {
    const usage = createSeededTabUsage(
      model,
      chosen.aiCreditsRouting !== undefined || isGatewayOnlyModel(model),
    );
    return {
      schemaVersion: 1,
      commandId: ownCommandId,
      projectId,
      worktreeId,
      command: {
        type: 'chat.fork_tab',
        sourceTabId,
        targetTabId,
        atMessageId: anchor,
        cloneMode: 'continuation',
        destinationTab: {
          ...chosen,
          id: targetTabId,
          title: destinationTab.title,
          messages: [],
          createdAt: new Date().toISOString(),
          newChatStartedWatcherPending: true,
          model,
          providerType: target.provider,
          executionHarness: target.provider,
          pendingSystemInstructions: [handoff],
          ...(usage ? { usage } : {}),
          forkedFrom: {
            projectId,
            worktreeId,
            chatId: sourceTabId,
            atMessageId: anchor,
            continuedFromProvider: sourceProvider,
          },
        },
        ...(command.activate === undefined
          ? {}
          : { activate: command.activate }),
      },
    };
  };
  if (tabs.some(({ id }) => id === targetTabId))
    return {
      prepared: {
        request: fork(
          randomUUID(),
          { id: randomUUID(), text: CONTINUATION_SUMMARY_STALE_MESSAGE },
          {},
          `find-${randomUUID()}`,
        ),
      },
    };
  if (lapsed)
    return answer('rejected', { reason: CONTINUATION_SUMMARY_STALE_MESSAGE });
  if (
    LIVE_STATUSES.has(state.runtimeByChatId[sourceTabId]?.status ?? 'idle') ||
    (await runsTurnInMain(request, sourceTabId))
  )
    return answer('rejected', { reason: REMOTE_SWITCH_BUSY_REASON });
  const summary = holdContinuationSummary(
    { projectId, worktreeId, chatId: sourceTabId },
    commandId,
  );
  if (!summary)
    return answer('rejected', { reason: CONTINUATION_SUMMARY_STALE_MESSAGE });
  return {
    prepared: {
      summary,
      request: fork(
        atMessageId,
        {
          id: callerHandoffId(destinationTab) ?? randomUUID(),
          text: continuationHandoffText(sourceProvider, summary.text),
        },
        callerSeed(destinationTab),
      ),
    },
  };
}

function outcomeUnknown(error: unknown): boolean {
  return isCanopyOutcomeUnknown(
    error instanceof CanopyOperationError ? error.payload : error,
  );
}

const OWNER_STREAM_WAIT_MS = 10_000;

interface SwitchRun {
  readonly request: ChatCommandRequest;
  readonly command: ForkCommand;
  readonly options: DispatchChatCommandOptions;
  readonly dispatch: Dispatch;
  readonly paired: () => boolean;
  readonly refused: (reason: string) => ChatCommandResult;
}

async function sendSwitch(
  { request, options, dispatch, paired, refused }: SwitchRun,
  { request: own, summary }: PreparedSwitch,
  isPrimary: () => boolean,
): Promise<ChatCommandResult> {
  const { projectId, worktreeId } = request;
  const { executionOptions: _bridge, ...ownOptions } = options;
  void _bridge;
  const guardId = `${PAIRED_CONTINUE_GUARD_PREFIX}${sha256([
    projectId,
    worktreeId,
    own.commandId,
    request.command,
  ])}`;
  const hold = holdPairedCreateCheck(guardId, {
    projectId,
    worktreeId,
    command: own.command,
    canCommit: paired,
    verify: () =>
      Promise.resolve(isPrimary() ? REMOTE_SWITCH_PRIMARY_REASON : undefined),
  });
  let stopped: string | undefined;
  const assertMaySend = (): void => {
    stopped = !paired()
      ? REMOTE_SWITCH_REVOKED_REASON
      : isPrimary()
        ? REMOTE_SWITCH_PRIMARY_REASON
        : undefined;
    if (stopped !== undefined) throw canopyPermissionDeniedError(stopped);
  };
  const check: PairedContinuation = {
    guardId,
    summarySha256: summary?.conversationSha256 ?? sha256(own.commandId),
  };
  try {
    await raceWithTimeout(
      import('../pipelines/daemon-pipeline-owner').then(
        ({ ensureDaemonPipelineOwnerSettlement }) =>
          ensureDaemonPipelineOwnerSettlement(),
      ),
      OWNER_STREAM_WAIT_MS,
    );
    return await sending.run(
      { commandId: own.commandId, assertMaySend, check },
      () => dispatch(own, { ...ownOptions, caller: REMOTE_SWITCH_CALLER }),
    );
  } catch (error) {
    if (outcomeUnknown(error)) throw error;
    const reason = stopped ?? hold.refusal();
    if (reason !== undefined) return refused(reason);
    logMainProcessWarn(
      "[chat-continue] Could not make another computer's continue:",
      error,
    );
    return refused(REMOTE_SWITCH_FAILED_REASON);
  } finally {
    hold.dispose();
  }
}

async function targetExists({
  request: { projectId, worktreeId },
  command: { targetTabId },
  options,
}: SwitchRun): Promise<boolean | undefined> {
  try {
    const { tabsFile, archives } = await options.port.getState({
      projectId,
      worktreeId,
    });
    return (
      tabsFile.tabs.some(({ id }) => id === targetTabId) ||
      archives.some(({ chatId }) => chatId === targetTabId)
    );
  } catch (error) {
    logMainProcessWarn(
      '[chat-continue] Could not read whether a continued chat was saved:',
      error,
    );
    return undefined;
  }
}

async function runSwitch(
  run: SwitchRun,
  record: SwitchRecord,
): Promise<ChatCommandResult> {
  const { request, command, options, refused } = run;
  const { projectId, worktreeId, commandId } = request;
  let isPrimary: () => boolean;
  let prepared: PreparedSwitch;
  try {
    isPrimary = await primaryCheck(request, command.sourceTabId);
    if (isPrimary()) return refused(REMOTE_SWITCH_PRIMARY_REASON);
    if (record.unanswered && record.unanswered.summary.expiresAt <= Date.now())
      lapse(record);
    if (record.unanswered) prepared = record.unanswered;
    else {
      const preparation = await prepareSwitch(
        request,
        command,
        await options.port.getState({ projectId, worktreeId }),
        record.lapsed === true,
      );
      if ('answer' in preparation) return preparation.answer;
      ({ prepared } = preparation);
    }
  } catch (error) {
    logMainProcessWarn(
      "[chat-continue] Could not prepare another computer's continue:",
      error,
    );
    return refused(REMOTE_SWITCH_FAILED_REASON);
  }

  const { summary } = prepared;
  const save = (revision: number): void => {
    summary?.consume();
    delete record.unanswered;
    record.saved = {
      commandId,
      revision,
      outcome: 'already_applied',
      entityId: command.targetTabId,
    };
  };
  let result: ChatCommandResult;
  try {
    result = {
      ...(await sendSwitch(run, prepared, isPrimary)),
      commandId,
    };
  } catch (error) {
    if (summary) keepUnanswered(record, { ...prepared, summary });
    throw error;
  }
  const { APPROVAL_NOT_LOWERED_MESSAGE } =
    await import('./daemon-chat-harness-switch-route');
  if (
    result.outcome === 'applied' ||
    result.outcome === 'already_applied' ||
    result.reason === APPROVAL_NOT_LOWERED_MESSAGE
  ) {
    save(result.revision);
    return result;
  }
  if (!summary)
    return result.outcome === 'not_found'
      ? refused(CONTINUATION_SUMMARY_STALE_MESSAGE)
      : result;
  if (!record.unanswered) {
    summary.release();
    return result;
  }
  const exists = await targetExists(run);
  if (exists === true) save(result.revision);
  else if (exists === false) {
    summary.release();
    lapse(record);
  }
  return result;
}

function pruneSwitches(): void {
  for (const [key, { running }] of switches) {
    if (switches.size <= MAX_SWITCHES) break;
    if (!running) switches.delete(key);
  }
}

export async function dispatchRemoteHarnessSwitch(
  request: ChatCommandRequest,
  options: DispatchChatCommandOptions,
  dispatch: Dispatch,
): Promise<ChatCommandResult> {
  const { command, commandId, projectId, worktreeId } = request;
  const { executionOptions } = options;
  const refused = (reason: string): ChatCommandResult => ({
    commandId,
    revision: 0,
    outcome: 'rejected',
    reason,
  });
  if (
    command.type !== 'chat.fork_tab' ||
    !options.caller.grants.includes('core.chat.write')
  )
    return refused(REMOTE_SWITCH_GRANT_REASON);
  const paired = (): boolean => executionOptions?.canCommitCreate?.() === true;
  if (!paired()) return refused(REMOTE_SWITCH_REVOKED_REASON);
  if (isWorkflowChatScope(worktreeId))
    return refused(REMOTE_SWITCH_FAILED_REASON);

  const key = JSON.stringify([projectId, worktreeId, commandId]);
  const asked = sha256(command);
  const record: SwitchRecord = switches.get(key) ?? { asked };
  if (record.asked !== asked)
    return {
      ...refused(REMOTE_SWITCH_KEY_REUSED_REASON),
      outcome: 'conflict',
    };
  if (record.running) {
    const result = await record.running;
    return result.outcome === 'applied'
      ? { ...result, outcome: 'already_applied' }
      : result;
  }
  if (record.saved) return record.saved;
  const running = runSwitch(
    { request, command, options, dispatch, paired, refused },
    record,
  ).finally(() => {
    delete record.running;
    if (!record.unanswered && !record.lapsed && !record.saved)
      switches.delete(key);
  });
  record.running = running;
  switches.set(key, record);
  pruneSwitches();
  return running;
}
