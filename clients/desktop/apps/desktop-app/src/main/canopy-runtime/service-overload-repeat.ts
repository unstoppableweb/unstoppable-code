import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CANOPY_OVERLOAD_MESSAGE,
  isUnknownKeyedWriteOutcome,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { BackgroundServiceRefusedBeforeSaveError } from '../agent-runs/background-service-refusal';

export const SERVICE_BUSY_SEND_MESSAGE =
  "Couldn't send this because the background service is busy. Try again.";
export const SERVICE_BUSY_READ_MESSAGE =
  "Couldn't read this chat because the background service is busy. Try again.";
export const START_BUSY_MESSAGE =
  "Couldn't start a reply because the background service is busy. Your message is saved in the chat, so send a new one to continue.";
const SEND_STOPPED_MESSAGE = 'The message was stopped before it was sent.';

const REPEAT_LIMIT_MS = 10_000;
const FIRST_WAIT_MS = 100;

const BUSY = 'service_busy';
const WITHDRAWN = 'send_withdrawn';
const START_BUSY = 'start_service_busy';

function payloadOf(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function reasonOf(error: unknown): unknown {
  const details = payloadOf(error)?.details;
  return typeof details === 'object' && details !== null
    ? Reflect.get(details, 'reason')
    : undefined;
}

function overloadDelay(error: unknown): number | undefined {
  const payload = payloadOf(error);
  if (
    payload?.kind !== 'resource_exhausted' ||
    payload.message !== CANOPY_OVERLOAD_MESSAGE ||
    payload.code !== undefined
  )
    return undefined;
  const { retry } = payload;
  return retry.kind === 'same_request' || retry.kind === 'same_idempotency_key'
    ? (retry.delayMs ?? FIRST_WAIT_MS)
    : undefined;
}

export const isServiceBusy = (error: unknown): boolean =>
  reasonOf(error) === BUSY;

export const isBusyRefusal = (error: unknown): boolean =>
  isServiceBusy(error) || overloadDelay(error) !== undefined;

export const isSendNotTaken = (error: unknown): boolean =>
  reasonOf(error) === BUSY || reasonOf(error) === WITHDRAWN;

export const isStartBusy = (error: unknown): boolean =>
  reasonOf(error) === START_BUSY;

export const endedOnBusyStart = (error: unknown): boolean =>
  isStartBusy(error) ||
  (error instanceof Error && isStartBusy(Reflect.get(error, 'cause')));

function notTaken(
  reason: typeof BUSY | typeof WITHDRAWN,
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      message,
      details: { reason, operation: 'core.chat.message.send' },
      retry: { kind: 'never' },
    },
    cause,
  );
}

export const sendWithdrawn = (
  message: string = SEND_STOPPED_MESSAGE,
  cause?: unknown,
): CanopyOperationError => notTaken(WITHDRAWN, message, cause);

function pause(ms: number, signals: readonly AbortSignal[]): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      for (const signal of signals) signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    for (const signal of signals) signal.addEventListener('abort', end);
    if (signals.some(({ aborted }) => aborted)) end();
  });
}

interface WaitBudget {
  left: number;
  waitedUntil: number;
  open: boolean;
}

const newBudget = (): WaitBudget => ({
  left: REPEAT_LIMIT_MS,
  waitedUntil: 0,
  open: true,
});

const sendBudgets = new AsyncLocalStorage<WaitBudget>();

export const withOwnRepeats = <T>(run: () => Promise<T>): Promise<T> =>
  sendBudgets.run(newBudget(), run);

export async function asOneSend<T>(run: () => Promise<T>): Promise<T> {
  if (sendBudgets.getStore()?.open) return run();
  const budget = newBudget();
  try {
    return await sendBudgets.run(budget, run);
  } finally {
    budget.open = false;
  }
}

function currentBudget(): WaitBudget {
  const shared = sendBudgets.getStore();
  return shared?.open ? shared : newBudget();
}

interface RepeatRules {
  readonly signals: readonly AbortSignal[];
  readonly deadlineAt: string | undefined;
  readonly beforeRepeat: (refusal: unknown) => Promise<boolean>;
  readonly stillBusy: (refusal: unknown) => unknown;
}

async function repeatWhileOverloaded<T>(
  ask: () => Promise<T>,
  { signals, deadlineAt, beforeRepeat, stillBusy }: RepeatRules,
): Promise<T> {
  const deadline = deadlineAt === undefined ? Infinity : Date.parse(deadlineAt);
  const budget = currentBudget();
  let waited = 0;
  let named = 0;
  let refusal: unknown;
  let mayAsk = true;
  for (;;) {
    if (mayAsk)
      try {
        return await ask();
      } catch (error) {
        const delay = overloadDelay(error);
        if (delay === undefined) throw error;
        named = delay;
        refusal = error;
      }
    const now = Date.now();
    const alreadyWaiting = Math.max(budget.waitedUntil - now, 0);
    const wait = Math.min(
      Math.max(named, waited * 2),
      budget.left + alreadyWaiting,
    );
    if (wait < named || now + wait >= deadline) throw stillBusy(refusal);
    budget.left -= Math.max(wait - alreadyWaiting, 0);
    budget.waitedUntil = Math.max(budget.waitedUntil, now + wait);
    waited = wait;
    await pause(wait, signals);
    mayAsk = await sendBudgets.run(budget, () => beforeRepeat(refusal));
    if (Date.now() >= deadline) throw stillBusy(refusal);
  }
}

export interface SendWithdrawal {
  readonly stopped?: AbortSignal;
  readonly assertWanted?: () => void;
  readonly recheck?: () => Promise<void>;
}

interface WithdrawalScope extends SendWithdrawal {
  readonly outer: WithdrawalScope | undefined;
  open: boolean;
  refusal?: { readonly error: unknown };
}

const withdrawals = new AsyncLocalStorage<WithdrawalScope>();

export async function whileSendIsWanted<T>(
  withdrawal: SendWithdrawal,
  send: () => Promise<T>,
): Promise<T> {
  const scope: WithdrawalScope = {
    ...withdrawal,
    outer: withdrawals.getStore(),
    open: true,
  };
  try {
    return await withdrawals.run(scope, send);
  } catch (error) {
    throw scope.refusal && isSendNotTaken(error) ? scope.refusal.error : error;
  } finally {
    scope.open = false;
  }
}

function openWithdrawals(): WithdrawalScope[] {
  const scopes: WithdrawalScope[] = [];
  let scope = withdrawals.getStore();
  while (scope) {
    if (scope.open) scopes.push(scope);
    scope = scope.outer;
  }
  return scopes;
}

function refuseScope(scope: WithdrawalScope, error: unknown): never {
  scope.refusal = { error };
  throw sendWithdrawn(
    (error instanceof Error && error.message) || undefined,
    error,
  );
}

function askScope(scope: WithdrawalScope): void {
  try {
    scope.assertWanted?.();
  } catch (error) {
    refuseScope(scope, error);
  }
}

function assertScopeWanted(scope: WithdrawalScope): void {
  if (scope.stopped?.aborted) throw sendWithdrawn();
  askScope(scope);
}

async function passesUnlessBusy(check: () => Promise<void>): Promise<boolean> {
  try {
    await check();
    return true;
  } catch (error) {
    if (isBusyRefusal(error)) return false;
    throw error;
  }
}

async function recheckScope(scope: WithdrawalScope): Promise<boolean> {
  try {
    return await passesUnlessBusy(async () => scope.recheck?.());
  } catch (error) {
    return refuseScope(scope, error);
  }
}

export const serviceBusySend = (refusal: unknown): CanopyOperationError =>
  Object.assign(notTaken(BUSY, SERVICE_BUSY_SEND_MESSAGE, refusal), {
    cause: new BackgroundServiceRefusedBeforeSaveError(refusal),
  });

const MAX_REMEMBERED_SENDS = 1_024;
const maybeSaved = new Set<string>();

interface SentMessage {
  readonly chatId: string;
  readonly messageId: string;
}

const sentKeyOf = ({ chatId, messageId }: SentMessage): string =>
  JSON.stringify([chatId, messageId]);

export const mayBeSavedBefore = (sent: SentMessage): boolean =>
  maybeSaved.has(sentKeyOf(sent));

function rememberMaybeSaved(sent: SentMessage): void {
  const key = sentKeyOf(sent);
  maybeSaved.delete(key);
  maybeSaved.add(key);
  if (maybeSaved.size <= MAX_REMEMBERED_SENDS) return;
  const oldest = maybeSaved.values().next();
  if (!oldest.done) maybeSaved.delete(oldest.value);
}

export function resetMaybeSavedSendsForTests(): void {
  maybeSaved.clear();
}

function wasSaved(answer: unknown): boolean {
  if (typeof answer !== 'object' || answer === null) return false;
  const outcome: unknown = Reflect.get(answer, 'outcome');
  return outcome === 'applied' || outcome === 'already_applied';
}

function outcomeIsUnknown(error: unknown): boolean {
  if (overloadDelay(error) !== undefined) return false;
  const { payload } = toCanopyClientError(error);
  return payload.kind === 'cancelled' || isUnknownKeyedWriteOutcome(payload);
}

export interface RepeatedSend extends SentMessage {
  readonly signal?: AbortSignal;
  readonly deadlineAt?: string;
  readonly assertWanted?: () => void;
}

export async function sendRepeatingWhileBusy<T>(
  { chatId, messageId, signal, deadlineAt, assertWanted }: RepeatedSend,
  send: () => Promise<T>,
): Promise<T> {
  const sent = { chatId, messageId };
  const scopes = openWithdrawals();
  if (currentBudget().waitedUntil > 0 && !mayBeSavedBefore(sent))
    for (const scope of scopes) askScope(scope);
  const rechecked = scopes.filter(({ recheck }) => recheck);
  const assertStillWanted = (): void => {
    if (signal?.aborted) throw sendWithdrawn();
    assertWanted?.();
    for (const scope of scopes) assertScopeWanted(scope);
  };
  const ask = async (): Promise<T> => {
    try {
      const answer = await send();
      if (wasSaved(answer)) rememberMaybeSaved(sent);
      return answer;
    } catch (error) {
      if (outcomeIsUnknown(error)) rememberMaybeSaved(sent);
      throw error;
    }
  };
  return repeatWhileOverloaded(ask, {
    signals: [signal, ...scopes.map(({ stopped }) => stopped)].filter(
      (each) => each !== undefined,
    ),
    deadlineAt,
    beforeRepeat: async (refusal) => {
      try {
        assertStillWanted();
        if (!rechecked.length) return true;
        for (const scope of rechecked)
          if (!(await recheckScope(scope))) return false;
        assertStillWanted();
        return true;
      } catch (withdrawn) {
        throw mayBeSavedBefore(sent) ? refusal : withdrawn;
      }
    },
    stillBusy: (refusal) =>
      mayBeSavedBefore(sent) ? refusal : serviceBusySend(refusal),
  });
}

export interface RepeatedStart {
  readonly stopped: readonly AbortSignal[];
  readonly assertWanted: () => Promise<void>;
  readonly busyMessage?: string;
}

export function startRepeatingWhileBusy<T>(
  { stopped, assertWanted, busyMessage = START_BUSY_MESSAGE }: RepeatedStart,
  start: () => Promise<T>,
): Promise<T> {
  return withOwnRepeats(() =>
    repeatWhileOverloaded(start, {
      signals: stopped,
      deadlineAt: undefined,
      beforeRepeat: () => passesUnlessBusy(assertWanted),
      stillBusy: (refusal) =>
        new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.chat.turn.launch.refused',
            message: busyMessage,
            details: { reason: START_BUSY },
            retry: { kind: 'never' },
          },
          refusal,
        ),
    }),
  );
}

export function readRepeatingWhileBusy<T>(
  read: () => Promise<T>,
  deadlineAt?: string,
): Promise<T> {
  return repeatWhileOverloaded(read, {
    signals: [],
    deadlineAt,
    beforeRepeat: () => Promise.resolve(true),
    stillBusy: (refusal) =>
      new CanopyOperationError(
        {
          kind: 'resource_exhausted',
          message: SERVICE_BUSY_READ_MESSAGE,
          details: { reason: BUSY },
          retry: { kind: 'never' },
        },
        refusal,
      ),
  });
}
