import {
  cancelTerminalPresentationTurn,
  presentationChatKey,
  stageTerminalPresentationTurn,
} from '@canopy/desktop-shared/node/lib/presentation-state';
import {
  IPC_CHANNELS,
  isTrackedPlanData,
  type ClaudeTerminalScheduledPromptEvent,
} from '@canopy/desktop-shared/types';
import { CORE_TERMINAL_CLAUDE_NO_SESSION_KEY } from '@canopy/protocol/canopy-core';
import { app, type BrowserWindow } from 'electron';
import { MAIN_PROCESS_ID } from '../lib/main-process-id';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToWindowDetailed } from '../lib/window-send';
import {
  terminalMayBeWorking,
  terminalTypingMark,
  terminalUsedSince,
  wasTerminalInputSubmitted,
} from '../remote-control/host/terminal-typing';
import {
  gaveNoAnswer,
  sweepPlanRows,
  TERMINAL_PLAN_REVISION,
} from './claude-terminal-plan-sweep';
import {
  recordClaudeTerminalOutcome,
  type ClaudeTerminalChatTarget,
} from './daemon-claude-terminal-chat-record';
import { refuseTerminalInputOnDaemon } from './daemon-claude-terminal-chat-route';

export interface PlanInputRequest {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly chatId: string;
  readonly inputId: string;
  readonly mutationId: string;
  readonly mainProcessId: string;
  readonly input:
    | { readonly action: 'claim' }
    | { readonly action: 'cancel'; readonly attemptId: string };
}

export interface PlanInputLedger {
  readonly schemaRevision: () => number;
  readonly leaseId: () => string | undefined;
  readonly send: (
    request: PlanInputRequest,
  ) => Promise<{ readonly outcome: 'applied' | 'not-applied' }>;
}

export type SavedPlanMessage = ClaudeTerminalChatTarget & {
  readonly reviewedPlanId?: string;
} & Pick<
    ClaudeTerminalScheduledPromptEvent,
    | 'userMessageId'
    | 'text'
    | 'fileReferences'
    | 'attachmentPaths'
    | 'attachmentPromptContexts'
    | 'inputMode'
  >;

export type PlanDelivery =
  | { readonly status: 'handedOver' | 'alreadyHandedOver' }
  | { readonly status: 'notSent'; readonly message: string };

const BUSY = 'Not sent: the terminal is busy';
const NO_WINDOW = "Not sent: this chat's window isn't open";
const NOT_TAKEN = "Not sent: this chat's window couldn't be reached";
const OLD_SERVICE =
  "Update the app's background service to approve plans in terminal chats";

interface Delivery {
  readonly reviewedPlanId?: string;
  readonly chat: ClaudeTerminalChatTarget;
  readonly inputId: string;
  readonly ledger: PlanInputLedger;
  claim?: Promise<string>;
  deadline?: ReturnType<typeof setTimeout>;
  disarm?: () => void;
  claimed?: true;
  submitted?: true;
  started?: true;
  ended?: true;
  reports: Promise<void>;
  readonly waiters: Set<() => void>;
  isAway: boolean;
}

const deliveries = new Map<string, Delivery>();

const runs = (delivery: Delivery): boolean =>
  delivery.started === true ||
  wasTerminalInputSubmitted(delivery.chat, delivery.inputId);

const isChat = (
  { chat }: Delivery,
  { projectId, worktreeId, chatId }: ClaudeTerminalChatTarget,
): boolean =>
  chat.projectId === projectId &&
  chat.worktreeId === worktreeId &&
  chat.chatId === chatId;

const FIRST_RETRY_MS = 1_000;
const LAST_RETRY_MS = 60_000;

let quit: Promise<void> | undefined;
let hasQuit = false;

function whenQuit(): Promise<void> {
  quit ??= new Promise((resolve) => {
    app.once('will-quit', () => {
      hasQuit = true;
      resolve();
    });
  });
  return quit;
}

async function untilAnswered(
  send: () => Promise<unknown>,
  onNoAnswer: () => void = () => undefined,
): Promise<void> {
  const quitting = whenQuit();
  for (
    let delay = FIRST_RETRY_MS;
    !hasQuit;
    delay = Math.min(delay * 2, LAST_RETRY_MS)
  ) {
    try {
      await send();
      return;
    } catch (error) {
      if (!gaveNoAnswer(error)) throw error;
    }
    onNoAnswer();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      quitting,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, delay);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }
}

function report(
  delivery: Delivery,
  send: () => Promise<boolean>,
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const goOn = (): void => resolve(true);
    if (delivery.isAway) goOn();
    delivery.waiters.add(goOn);
    delivery.reports = delivery.reports
      .then(() =>
        untilAnswered(
          async () => resolve(await send()),
          () => {
            delivery.isAway = true;
            for (const waiter of Array.from(delivery.waiters)) waiter();
          },
        ),
      )
      .catch(reject)
      .finally(() => {
        delivery.isAway = false;
        delivery.waiters.delete(goOn);
      });
  });
}

type PlanPhase = 'started' | 'completed' | 'failed' | 'cancelled';

async function settlePlan(
  { chat, inputId }: Delivery,
  phase: PlanPhase,
): Promise<boolean> {
  const { planMatched } = await recordClaudeTerminalOutcome(
    chat,
    CORE_TERMINAL_CLAUDE_NO_SESSION_KEY,
    { kind: 'plan', phase, planImplementationUserMessageId: inputId },
  );
  return planMatched === true;
}

function shortenHold({ chat, inputId }: Delivery): void {
  if (!terminalMayBeWorking(chat)) refuseTerminalInputOnDaemon(chat, inputId);
}

function endNotSubmitted(delivery: Delivery): Promise<boolean> {
  if (delivery.ended || delivery.submitted || runs(delivery))
    return Promise.resolve(false);
  delivery.disarm?.();
  delivery.ended = true;
  shortenHold(delivery);
  const { chat, inputId, ledger } = delivery;
  const { projectId, worktreeId, chatId } = chat;
  return report(delivery, async () => {
    if (!delivery.claimed) {
      await sweepPlanRows(chat, ledger);
      const { outcome } = await ledger.send({
        scope: { projectId, worktreeId },
        chatId,
        inputId,
        mutationId: `plan-terminal-cancel:${inputId}`,
        mainProcessId: MAIN_PROCESS_ID,
        input: { action: 'cancel', attemptId: inputId },
      });
      if (outcome === 'applied') return true;
    }
    return settlePlan(delivery, 'failed');
  });
}

function refuse(delivery: Delivery): void {
  void endNotSubmitted(delivery).catch((error: unknown) => {
    logMainProcessWarn(
      '[claude-terminal] Could not record that a plan was not sent:',
      error,
    );
  });
}

export function reportSavedPlan(
  chat: ClaudeTerminalChatTarget,
  inputId: string,
  phase: PlanPhase,
): Promise<boolean> | undefined {
  const delivery = deliveries.get(inputId);
  if (!delivery || !isChat(delivery, chat)) return undefined;
  if (phase === 'started') {
    delivery.started = true;
    delivery.disarm?.();
  } else if (!delivery.submitted && !runs(delivery))
    return endNotSubmitted(delivery);
  return report(delivery, () => settlePlan(delivery, phase));
}

function watchHandoff(
  delivery: Delivery,
  window: BrowserWindow | null,
  release: () => void,
): void {
  const contents = window?.webContents;
  const { chat, inputId, ledger } = delivery;
  const expire = (): void => {
    if (!delivery.disarm || delivery.claimed) return;
    void untilAnswered(async () => {
      const { outcome } = await ledger.send({
        scope: { projectId: chat.projectId, worktreeId: chat.worktreeId },
        chatId: chat.chatId,
        inputId,
        mutationId: `plan-terminal-cancel:${inputId}`,
        mainProcessId: MAIN_PROCESS_ID,
        input: { action: 'cancel', attemptId: inputId },
      });
      if (outcome !== 'applied' || delivery.ended) return;
      delivery.disarm?.();
      delivery.ended = true;
      shortenHold(delivery);
      release();
    }).catch((error: unknown) => {
      logMainProcessWarn(
        '[claude-terminal] Could not withdraw a lost handoff:',
        error,
      );
    });
  };
  const lost = (): void => {
    delivery.disarm?.();
    if (delivery.submitted || runs(delivery) || delivery.ended) return;
    refuse(delivery);
    release();
  };
  const onNavigation = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ): void => {
    if (details.isMainFrame && !details.isSameDocument) lost();
  };
  delivery.deadline = setTimeout(expire, 30_000);
  delivery.deadline.unref?.();
  delivery.disarm = (): void => {
    delete delivery.disarm;
    clearTimeout(delivery.deadline);
    delete delivery.deadline;
    contents?.off('destroyed', lost);
    contents?.off('render-process-gone', lost);
    contents?.off('did-start-navigation', onNavigation);
  };
  contents?.once('destroyed', lost);
  contents?.once('render-process-gone', lost);
  contents?.on('did-start-navigation', onNavigation);
}

export async function deliverSavedPlanToTerminal(
  plan: SavedPlanMessage,
  {
    ledger,
    getWindow,
  }: {
    readonly ledger: PlanInputLedger;
    readonly getWindow: () => BrowserWindow | null;
  },
): Promise<PlanDelivery> {
  const { projectId, worktreeId, chatId, userMessageId, text } = plan;
  if (ledger.schemaRevision() < TERMINAL_PLAN_REVISION)
    return { status: 'notSent', message: OLD_SERVICE };
  const chat = { projectId, worktreeId, chatId };
  const { getClaudeTerminalSessionService } =
    await import('../integration/claude-terminal-session-service');
  const service = getClaudeTerminalSessionService();
  if (deliveries.has(userMessageId)) return { status: 'alreadyHandedOver' };
  const delivery: Delivery = {
    chat,
    inputId: userMessageId,
    reviewedPlanId: plan.reviewedPlanId,
    ledger,
    reports: Promise.resolve(),
    waiters: new Set(),
    isAway: false,
  };
  deliveries.set(userMessageId, delivery);
  const notSent = (message: string): PlanDelivery => {
    refuse(delivery);
    return { status: 'notSent', message };
  };
  const state = service.getState(projectId, worktreeId, chatId);
  if (
    service.isLaunching(projectId, worktreeId, chatId) ||
    (state !== undefined &&
      !['idle', 'exited', 'error'].includes(state.turnState))
  )
    return notSent(BUSY);
  const presentation = presentationChatKey({
    projectId,
    worktreeId,
    chatTabId: chatId,
  });
  service.retainPlanImplementationDelivery({ ...chat, userMessageId });
  stageTerminalPresentationTurn(presentation, userMessageId, 'user');
  const event: ClaudeTerminalScheduledPromptEvent = {
    ...chat,
    terminalPlanImplementation: true,
    userMessageId,
    text,
    ...(plan.fileReferences?.length && { fileReferences: plan.fileReferences }),
    ...(plan.attachmentPaths?.length && {
      attachmentPaths: plan.attachmentPaths,
    }),
    ...(plan.attachmentPromptContexts?.length && {
      attachmentPromptContexts: plan.attachmentPromptContexts,
    }),
    ...(plan.inputMode && { inputMode: plan.inputMode }),
  };
  let reason = NO_WINDOW;
  try {
    const window = getWindow();
    watchHandoff(delivery, window, () => {
      cancelTerminalPresentationTurn(presentation, userMessageId);
      service.releasePlanImplementationDelivery({ ...chat, userMessageId });
    });
    const sent = sendToWindowDetailed(
      window,
      IPC_CHANNELS.claudeTerminalScheduledPrompt,
      event,
    );
    if (sent.delivered) return { status: 'handedOver' };
  } catch (error) {
    reason = NOT_TAKEN;
    logMainProcessWarn(
      '[claude-terminal] Could not hand a plan to its window:',
      error,
    );
  }
  cancelTerminalPresentationTurn(presentation, userMessageId);
  service.releasePlanImplementationDelivery({ ...chat, userMessageId });
  return notSent(reason);
}

async function announceReviewedPlan(
  { projectId, worktreeId }: ClaudeTerminalChatTarget,
  planId: string,
): Promise<void> {
  const scope = { projectId, worktreeId };
  const { getPlanInDaemon } = await import('../lib/daemon-plan-read-route');
  const { plan } = await getPlanInDaemon(scope, planId, () =>
    Promise.resolve({ plan: null }),
  );
  if (
    !isTrackedPlanData(plan) ||
    plan.id !== planId ||
    plan.projectId !== projectId ||
    plan.worktreeId !== worktreeId
  )
    return;
  const { outsideTrackedPlansIpcProjection, publishDispatchedPlanChange } =
    await import('../canopy-runtime/plan-update-publisher');
  outsideTrackedPlansIpcProjection(() =>
    publishDispatchedPlanChange({ kind: 'upserted', scope, plan }),
  );
}

function claimRow(delivery: Delivery): Promise<string> {
  const { chat, inputId, ledger } = delivery;
  const { projectId, worktreeId, chatId } = chat;
  delivery.claim ??= (async (): Promise<string> => {
    await sweepPlanRows(chat, ledger);
    const leaseId = ledger.leaseId();
    const send = (): ReturnType<PlanInputLedger['send']> =>
      ledger.send({
        scope: { projectId, worktreeId },
        chatId,
        inputId,
        mutationId: `plan-terminal-claim:${inputId}`,
        mainProcessId: MAIN_PROCESS_ID,
        input: { action: 'claim' },
      });
    const { outcome } = await send().catch((error: unknown) => {
      if (!gaveNoAnswer(error) || ledger.leaseId() !== leaseId) throw error;
      return send();
    });
    if (outcome === 'applied') {
      clearTimeout(delivery.deadline);
      delete delivery.deadline;
      delivery.claimed = true;
      if (delivery.reviewedPlanId)
        void announceReviewedPlan(chat, delivery.reviewedPlanId).catch(
          (error: unknown) => {
            logMainProcessWarn(
              '[tracked-plans] Could not announce a reviewed plan',
              error,
            );
          },
        );
    }
    if (
      outcome !== 'applied' ||
      leaseId === undefined ||
      ledger.leaseId() !== leaseId
    )
      throw new Error('This plan may not be typed any more.');
    return leaseId;
  })();
  return delivery.claim;
}

const PLAN_KEY = /^(.+)-(clear|guarded|undo|forced|paste|submit)(?:-\d+)?$/;

function planOfKey(
  idempotencyKey: string,
): { readonly delivery: Delivery; readonly step: string } | undefined {
  const match = PLAN_KEY.exec(idempotencyKey);
  const delivery = match ? deliveries.get(match[1]) : undefined;
  return match && delivery ? { delivery, step: match[2] } : undefined;
}

export function planWriteRefusal(
  chat: ClaudeTerminalChatTarget,
  idempotencyKey: string,
  awaitedPlanId: string | undefined,
): Error | undefined {
  const plan = planOfKey(idempotencyKey);
  if (!plan) return undefined;
  const { delivery, step } = plan;
  if (isChat(delivery, chat)) {
    if (step === 'undo' && delivery.ended && !delivery.submitted)
      return undefined;
    if (step === 'submit' && runs(delivery)) return undefined;
    if (
      awaitedPlanId === delivery.inputId &&
      !delivery.submitted &&
      !delivery.ended &&
      !runs(delivery)
    )
      return undefined;
  }
  return new Error('This terminal is not waiting for this plan.');
}

export function isKeyOfRunningPlan(
  chat: ClaudeTerminalChatTarget,
  idempotencyKey: string,
): boolean {
  const plan = planOfKey(idempotencyKey);
  return (
    plan !== undefined && isChat(plan.delivery, chat) && runs(plan.delivery)
  );
}

export function authorizePlanWrite(
  idempotencyKey: string,
  authorize: () => Promise<void> | undefined,
  isIdle: () => boolean,
): Promise<'allowed' | 'already_written'> | undefined {
  const plan = planOfKey(idempotencyKey);
  if (!plan || plan.step === 'undo') return undefined;
  const { delivery, step } = plan;
  const { chat } = delivery;
  const submits = step === 'submit';
  return (async (): Promise<'allowed' | 'already_written'> => {
    try {
      if (submits && runs(delivery)) return 'already_written';
      if (!delivery.claim) {
        const mark = terminalTypingMark();
        if (!isIdle()) throw new Error(BUSY);
        await claimRow(delivery);
        if (!isIdle() || terminalUsedSince(chat, mark)) throw new Error(BUSY);
      }
      if (submits) assertHeld(delivery, await claimRow(delivery));
      await authorize();
      if (submits && runs(delivery)) return 'already_written';
      assertHeld(delivery, await claimRow(delivery));
      if (submits) {
        delivery.submitted = true;
        delivery.disarm?.();
      }
      return 'allowed';
    } catch (error) {
      if (submits && runs(delivery)) return 'already_written';
      refuse(delivery);
      if (!delivery.submitted && !runs(delivery)) shortenHold(delivery);
      throw error;
    }
  })();
}

function assertHeld(delivery: Delivery, leaseId: string): void {
  if (
    delivery.ended ||
    delivery.submitted ||
    delivery.ledger.leaseId() !== leaseId
  )
    throw new Error('This plan may not be typed any more.');
}

export async function claimPlanLaunch(
  chat: ClaudeTerminalChatTarget,
  inputId: string,
): Promise<void> {
  const delivery = deliveries.get(inputId);
  if (!delivery) return;
  if (!isChat(delivery, chat) || delivery.submitted || delivery.ended)
    throw new Error('This terminal is not waiting for this plan.');
  try {
    await claimRow(delivery);
    delivery.disarm?.();
  } catch (error) {
    refuse(delivery);
    throw error;
  }
}

export async function startPlanLaunch(inputId: string): Promise<void> {
  const delivery = deliveries.get(inputId);
  if (!delivery) return;
  assertHeld(delivery, await claimRow(delivery));
  delivery.submitted = true;
  delivery.disarm?.();
}

export function savedPlanMayRun(
  chat: ClaudeTerminalChatTarget,
  inputId: string,
): boolean {
  const delivery = deliveries.get(inputId);
  return (
    !delivery ||
    !isChat(delivery, chat) ||
    delivery.submitted === true ||
    runs(delivery)
  );
}

export function refuseSavedPlan(
  chat: ClaudeTerminalChatTarget,
  inputId: string,
): void {
  const delivery = deliveries.get(inputId);
  if (delivery && isChat(delivery, chat)) refuse(delivery);
}
