import { checkWindowSend } from '../canopy-runtime/window-send-admission';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CanopyOutcomeUnknownError,
  isCanopyAnswer,
} from '@canopy/core-client/outcome';
import type {
  ChatCommandRequest,
  ChatCommandResult,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REVISION,
  CORE_CHAT_TERMINAL_REVIEW_REVISION,
  CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_TEXT_MAX_BYTES,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { desktopChatReader } from '../canopy-runtime/desktop-runtime-identity';
import type {
  TerminalPlanLedger,
  TerminalPlanRequest,
} from '../canopy-runtime/daemon-terminal-plan-ledger';
import { beginChatTurnPreparation } from '../lib/chat-turn-preparation';
import { MAIN_PROCESS_ID } from '../lib/main-process-id';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  isTerminalBackedClaudeTab,
  type TerminalDrivenChatTab,
} from '../lib/terminal-driven-chat';
import { isRemoteControlChatAgentProviderType } from '@canopy/protocol/remote-control/shell';
import {
  terminalPlanConnection,
  type TerminalPlanConnection,
  type TerminalPlanDelivery,
} from '../terminal/terminal-plan-connection';

const REMOTE = 'Approve this plan on the computer running the chat.';
const NOT_CONNECTED =
  "An approved plan can't be typed into a terminal chat yet. The plan wasn't approved.";
const OLD_SERVICE =
  "Update the app's background service to approve plans in terminal chats";
const TOO_LONG = 'This plan is too long to type into the terminal.';
const OTHER_SETTINGS =
  "This plan was sent with settings its terminal can't take.";
const READ_ONLY = 'This chat is read-only.';
const NOT_AVAILABLE = 'This chat is not available.';
const UNREAD =
  'This chat could not be read just now, so its plan was not approved. Try again.';
const NOT_SAVED = "The plan couldn't be saved. Try again.";
const NO_ANSWER =
  "The background service didn't answer, so the plan wasn't sent. Try again.";
const NOT_TYPED = "The plan couldn't be sent to the terminal. Try again.";
const STOPPED = 'Stopped before the plan was sent to the terminal.';

export const TERMINAL_PLAN_REFUSALS: readonly string[] = [
  REMOTE,
  NOT_CONNECTED,
  OLD_SERVICE,
  OTHER_SETTINGS,
  READ_ONLY,
  NOT_AVAILABLE,
  UNREAD,
  NO_ANSWER,
  NOT_TYPED,
];

const CARRIED_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'chatId',
  'userMessageId',
  'text',
  'trackedPlanImplementation',
  'planReviewApproval',
]);

export type TerminalPlanAnswer =
  | { readonly kind: 'ordinary' }
  | { readonly kind: 'answered'; readonly result: ChatCommandResult };

export interface TerminalPlanDependencies {
  readonly connection: () => TerminalPlanConnection | undefined;
  readonly readTab: (chat: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly chatId: string;
  }) => Promise<
    (TerminalDrivenChatTab & { readonly readOnly?: boolean }) | undefined
  >;
  readonly pause: (ms: number) => Promise<void>;
}

const DEPENDENCIES: TerminalPlanDependencies = {
  connection: terminalPlanConnection,
  readTab: async ({ projectId, worktreeId, chatId }) => {
    const { readChatSnapshot } = await import('../lib/chat-snapshot-reader');
    const { tabs } = await readChatSnapshot(
      { projectId, worktreeId },
      desktopChatReader('terminal-plan'),
      chatId,
    );
    const tab = tabs.items.find((item) => item.chatId === chatId);
    if (!tab) return undefined;
    const { kind, readOnly, settings } = tab;
    const provider = settings?.providerId ?? tab.providerId;
    return {
      kind,
      readOnly,
      model: settings?.model ?? tab.modelId ?? undefined,
      providerType: isRemoteControlChatAgentProviderType(provider)
        ? provider
        : undefined,
      interfaceMode: settings?.interfaceMode ?? undefined,
    };
  },
  pause: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    }),
};

function approvedChatId({ command }: ChatCommandRequest): string | undefined {
  if (command.type === 'chat.send_message')
    return command.trackedPlanImplementation && command.chatId;
  return command.type === 'chat.patch_tab_settings' &&
    command.patch.pendingPlanExit === null &&
    command.patch.trackedPlanReviewStatus === 'approved' &&
    command.expectedTrackedPlanRevision !== undefined
    ? command.tabId
    : undefined;
}

const isOwnWindowPress = (
  { origin }: ChatCommandRequest,
  caller: CanopyCallerDescriptor | undefined,
  executionOptions: object | undefined,
): boolean =>
  isDaemonRoutableCaller(caller) &&
  origin === undefined &&
  executionOptions === undefined;

async function unavailable(
  connection: TerminalPlanConnection | undefined,
): Promise<string | undefined> {
  if (!connection) return NOT_CONNECTED;
  const { ledger } = connection;
  try {
    await ledger.connect();
  } catch (error) {
    logMainProcessWarn('[plan-terminal] No session to save a plan on:', error);
    return NO_ANSWER;
  }
  if (ledger.schemaRevision() < CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REVISION)
    return OLD_SERVICE;
  return ledger.leaseId() === undefined ? NO_ANSWER : undefined;
}

export async function checkTerminalPlanTarget(
  target: { projectId: string; worktreeId: string; chatId: string },
  caller: CanopyCallerDescriptor,
  paired: boolean,
  expectedRevision: number | undefined,
): Promise<void> {
  const tab = await DEPENDENCIES.readTab(target).catch((error: unknown) => {
    logMainProcessWarn('[plan-terminal] A chat could not be read', {
      kind:
        error instanceof CanopyOperationError ? error.payload.kind : 'other',
    });
    throw new Error(UNREAD);
  });
  if (!tab || tab.kind === 'file' || tab.readOnly) {
    if (paired && expectedRevision !== undefined) return;
    throw new Error(tab ? READ_ONLY : NOT_AVAILABLE);
  }
  if (!isTerminalBackedClaudeTab(tab)) return;
  if (paired || !isDaemonRoutableCaller(caller)) throw new Error(REMOTE);
  if (expectedRevision === undefined) throw new Error(OTHER_SETTINGS);
  const connection = DEPENDENCIES.connection();
  const reason = await unavailable(connection);
  if (reason || !connection) throw new Error(reason ?? NOT_CONNECTED);
  try {
    await connection.prepare(target.projectId, target);
  } catch (error) {
    logMainProcessWarn('[plan-terminal] No terminal to type a plan in:', error);
    throw new Error(NOT_TYPED);
  }
}

const RETRY_DELAYS_MS = [250, 1_000] as const;

type Sent =
  | { readonly answer: Awaited<ReturnType<TerminalPlanLedger['send']>> }
  | { readonly error: unknown; readonly mayHaveRun: boolean };

async function sendUntilAnswered(
  ledger: TerminalPlanLedger,
  request: TerminalPlanRequest,
  pause: TerminalPlanDependencies['pause'],
): Promise<Sent> {
  let mayHaveRun = false;
  for (const delay of [...RETRY_DELAYS_MS, undefined]) {
    try {
      return { answer: await ledger.send(request) };
    } catch (error) {
      mayHaveRun ||= error instanceof CanopyOutcomeUnknownError;
      if (!mayHaveRun || isCanopyAnswer(error) || delay === undefined)
        return { error, mayHaveRun };
      await pause(delay);
    }
  }
  throw new Error('Expected a last try.');
}

const FIRST_TAKE_BACK_MS = 250;
const LAST_TAKE_BACK_MS = 5_000;
const TAKE_BACK_WAIT_MS = 1_500;
const LATE_SAVE_MS = 3_000;

const isFinalRefusal = (error: unknown): boolean =>
  isCanopyAnswer(error) &&
  !(error instanceof CanopyClientError && error.payload.retry.kind !== 'never');

async function takeBack(
  ledger: TerminalPlanLedger,
  request: TerminalPlanRequest,
  mayComeLate: boolean,
  pause: TerminalPlanDependencies['pause'],
): Promise<void> {
  const ask = async (): Promise<boolean> => {
    let delay = FIRST_TAKE_BACK_MS;
    for (;;) {
      try {
        const { outcome } = await ledger.send(request);
        return outcome === 'applied';
      } catch (error) {
        if (isFinalRefusal(error)) {
          logMainProcessWarn(
            '[plan-terminal] core-daemon refused to take a plan back:',
            error,
          );
          return true;
        }
      }
      await pause(delay);
      delay = Math.min(delay * 2, LAST_TAKE_BACK_MS);
    }
  };
  const answered = ask();
  if (mayComeLate)
    void answered.then(async (settled) => {
      if (settled) return;
      await pause(LATE_SAVE_MS);
      await ask();
    });
  await Promise.race([answered, pause(TAKE_BACK_WAIT_MS)]);
}

const takenBack = new Map<string, string>();
const MAX_TAKEN_BACK = 500;

type SendCommand = Extract<
  ChatCommandRequest['command'],
  { type: 'chat.send_message' }
>;

async function saveAndType(
  { projectId, worktreeId }: ChatCommandRequest,
  command: SendCommand,
  connection: TerminalPlanConnection,
  pause: TerminalPlanDependencies['pause'],
): Promise<Pick<ChatCommandResult, 'outcome' | 'reason'>> {
  const { chatId, userMessageId, text, trackedPlanImplementation } = command;
  if (!trackedPlanImplementation) throw new Error('Expected a plan.');
  const refused = (
    reason: string,
  ): Pick<ChatCommandResult, 'outcome' | 'reason'> => ({
    outcome: 'rejected',
    reason,
  });
  const { ledger } = connection;
  const chat = { projectId, worktreeId, chatId };
  const row = {
    scope: { projectId, worktreeId },
    chatId,
    inputId: userMessageId,
    mainProcessId: MAIN_PROCESS_ID,
  };
  const known = takenBack.get(userMessageId);
  if (known !== undefined) return refused(known);
  const refuseSaved = (reason: string): ReturnType<typeof refused> => {
    takenBack.set(userMessageId, reason);
    for (const oldest of takenBack.keys()) {
      if (takenBack.size <= MAX_TAKEN_BACK) break;
      takenBack.delete(oldest);
    }
    return refused(reason);
  };
  const withdraw = async (
    reason: string,
    mayComeLate = false,
  ): Promise<ReturnType<typeof refused>> => {
    await takeBack(
      ledger,
      {
        ...row,
        mutationId: `plan-terminal-cancel:${userMessageId}`,
        input: { action: 'cancel', attemptId: userMessageId },
      },
      mayComeLate,
      pause,
    );
    return refuseSaved(reason);
  };
  const preparation = beginChatTurnPreparation({ ...chat, userMessageId });
  try {
    try {
      await connection.prepare(projectId, chat);
    } catch (error) {
      logMainProcessWarn('[plan-terminal] No window to type a plan in:', error);
      return refused(NOT_TYPED);
    }
    if (preparation.cancelled) return refused(STOPPED);
    const leaseId = ledger.leaseId();
    if (leaseId === undefined) return refused(NO_ANSWER);
    const { planId, revisionNumber, startedAt } = trackedPlanImplementation;
    const approval = command.planReviewApproval;
    if (
      approval &&
      (approval.planId !== planId || approval.revisionNumber !== revisionNumber)
    )
      return refused(OTHER_SETTINGS);
    if (
      approval &&
      ledger.schemaRevision() < CORE_CHAT_TERMINAL_REVIEW_REVISION
    )
      return refused(OLD_SERVICE);
    checkWindowSend(userMessageId, true);
    const sent = await sendUntilAnswered(
      ledger,
      {
        ...row,
        mutationId: `plan-terminal-retain:${userMessageId}`,
        input: {
          action: 'retain',
          text,
          plan: {
            planId,
            revisionNumber,
            startedAt,
            ...(approval && { reviewRequestId: approval.requestId }),
          },
        },
      },
      pause,
    );
    if ('error' in sent) {
      logMainProcessWarn('[plan-terminal] A plan was not saved:', sent.error);
      if (sent.mayHaveRun) return await withdraw(NO_ANSWER, true);
      return refused(isCanopyAnswer(sent.error) ? NOT_SAVED : NO_ANSWER);
    }
    const { outcome, refusal } = sent.answer;
    if (outcome !== 'applied') return refused(refusal?.message ?? NOT_SAVED);
    if (preparation.cancelled) return await withdraw(STOPPED);
    if (ledger.leaseId() !== leaseId) return await withdraw(NO_ANSWER);
    if (
      ledger.schemaRevision() < CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_REVISION
    )
      return await withdraw(OLD_SERVICE);
    let delivery: TerminalPlanDelivery;
    try {
      delivery = await connection.deliver({
        ...chat,
        userMessageId,
        text,
        ...(approval && { reviewedPlanId: planId }),
      });
    } catch (error) {
      logMainProcessWarn('[plan-terminal] A plan was not handed over:', error);
      return await withdraw(NOT_TYPED);
    }
    return delivery.status === 'notSent'
      ? refuseSaved(delivery.message)
      : {
          outcome:
            delivery.status === 'handedOver' ? 'applied' : 'already_applied',
        };
  } finally {
    preparation.finish();
  }
}

const underWay = new Map<string, ReturnType<typeof saveAndType>>();

export async function takeTerminalPlanCommand(
  request: ChatCommandRequest,
  caller: CanopyCallerDescriptor | undefined,
  executionOptions: object | undefined,
  releaseAdmission: () => void,
  dependencies: TerminalPlanDependencies = DEPENDENCIES,
): Promise<TerminalPlanAnswer> {
  const { command, commandId, projectId, worktreeId } = request;
  const chatId = approvedChatId(request);
  if (chatId === undefined) return { kind: 'ordinary' };
  const tab = await dependencies
    .readTab({ projectId, worktreeId, chatId })
    .catch((error: unknown) => {
      logMainProcessWarn('[plan-terminal] A chat could not be read:', error);
      return undefined;
    });
  if (!tab || tab.kind === 'file' || !isTerminalBackedClaudeTab(tab))
    return { kind: 'ordinary' };
  const answered = (
    answer: Pick<ChatCommandResult, 'outcome' | 'reason'>,
  ): TerminalPlanAnswer => ({
    kind: 'answered',
    result: {
      commandId,
      revision: 0,
      entityId: chatId,
      ...(command.type === 'chat.send_message' && {
        messageId: command.userMessageId,
      }),
      ...answer,
    },
  });
  const refuse = (reason: string): TerminalPlanAnswer =>
    answered({ outcome: 'rejected', reason });
  if (!isOwnWindowPress(request, caller, executionOptions))
    return refuse(REMOTE);
  if (tab.readOnly) return refuse(READ_ONLY);
  if (command.type === 'chat.send_message') {
    if (
      Object.entries(command).some(
        ([field, value]) => value !== undefined && !CARRIED_FIELDS.has(field),
      )
    )
      return refuse(OTHER_SETTINGS);
    if (
      Buffer.byteLength(command.text, 'utf8') >
      CORE_CHAT_INPUT_DELIVERY_TERMINAL_PLAN_TEXT_MAX_BYTES
    )
      return refuse(TOO_LONG);
  }
  const connection = dependencies.connection();
  const reason = await unavailable(connection);
  if (reason !== undefined || !connection)
    return refuse(reason ?? NOT_CONNECTED);
  if (command.type !== 'chat.send_message') {
    if (connection.ledger.schemaRevision() < CORE_CHAT_TERMINAL_REVIEW_REVISION)
      return refuse(OLD_SERVICE);
    if (command.type !== 'chat.patch_tab_settings')
      return refuse(OTHER_SETTINGS);
    if (!command.expectedPendingPlanExitRequestId)
      return refuse(
        "This older review can't be identified. Turn off Plan mode, then choose Implement in the Plans panel.",
      );
    return {
      kind: 'answered',
      result: {
        commandId,
        revision: 0,
        entityId: chatId,
        outcome: 'applied',
        messageId: commandId,
      },
    };
  }
  releaseAdmission();
  const key = JSON.stringify([
    projectId,
    worktreeId,
    chatId,
    command.userMessageId,
    command.text,
    command.trackedPlanImplementation,
    command.planReviewApproval,
  ]);
  const approval =
    underWay.get(key) ??
    saveAndType(request, command, connection, dependencies.pause).finally(() =>
      underWay.delete(key),
    );
  underWay.set(key, approval);
  return answered(await approval);
}
