export type WatchedInput =
  | { kind: 'turn'; turnId: string }
  | { kind: 'pending' }
  | { kind: 'never_ran' }
  | { kind: 'credit_refused'; turnId: string }
  | { kind: 'unknown' };

export type CurrentTurn =
  | { kind: 'turn'; turnId: string }
  | { kind: 'pending' }
  | { kind: 'none' }
  | { kind: 'unknown' };

export interface TurnSettlement {
  outcome: 'pending' | 'completed' | 'failed' | 'cancelled';
  endedTurnId: string;
  abandoned: boolean;
}

export interface AgentReplyWaitDeps {
  locateInput(messageId: string): Promise<WatchedInput>;
  currentTurn(): Promise<CurrentTurn>;
  settle(turnId: string): Promise<TurnSettlement>;
  onChange(listener: () => void): () => void;
  creditRefused?(endedTurnId: string): Promise<boolean>;
  refusalSignInProvider?(
    endedTurnId: string,
  ): Promise<'claude' | 'codex' | undefined>;
  refusalBillingOwner?(endedTurnId: string): Promise<string | undefined>;
}

export type SettledReplyState =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type AgentReplyWaitResult =
  | {
      kind: 'settled';
      turnId: string;
      endedTurnId: string;
      state: SettledReplyState;
    }
  | { kind: 'none' }
  | { kind: 'never_ran' }
  | { kind: 'credit_refused'; turnId: string }
  | { kind: 'unknown_message' }
  | { kind: 'timed_out'; turnId?: string };

export interface AgentReplyWaitOptions {
  messageId?: string;
  pinnedTurnId?: string;
  deadlineAt: number;
  signal: AbortSignal;
  onPinned?(turnId: string): Promise<void>;
  coalesceMs?: number;
  recheckMs?: number;
}

const DEFAULT_COALESCE_MS = 250;
const DEFAULT_RECHECK_MS = 30_000;

function replyStateOf(settlement: TurnSettlement): SettledReplyState | null {
  switch (settlement.outcome) {
    case 'pending':
      return null;
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return settlement.abandoned ? 'interrupted' : 'cancelled';
  }
}

export function abortReasonError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new Error('The wait was cancelled.');
}

export function waitForAgentReplyTurn(
  deps: AgentReplyWaitDeps,
  options: AgentReplyWaitOptions,
): Promise<AgentReplyWaitResult> {
  return new Promise((resolve, reject) => {
    if (options.signal.aborted) {
      reject(abortReasonError(options.signal));
      return;
    }
    if (options.deadlineAt <= Date.now()) {
      resolve(
        options.pinnedTurnId !== undefined
          ? { kind: 'timed_out', turnId: options.pinnedTurnId }
          : { kind: 'timed_out' },
      );
      return;
    }

    let turnId = options.pinnedTurnId;
    let done = false;
    let running = false;
    let again = false;
    let coalesce: ReturnType<typeof setTimeout> | undefined;

    const evaluateOnce = async (): Promise<AgentReplyWaitResult | null> => {
      if (turnId === undefined) {
        let bound: string;
        if (options.messageId !== undefined) {
          const input = await deps.locateInput(options.messageId);
          if (done) return null;
          if (input.kind === 'unknown') return { kind: 'unknown_message' };
          if (input.kind === 'never_ran') return { kind: 'never_ran' };
          if (input.kind === 'credit_refused')
            return { kind: 'credit_refused', turnId: input.turnId };
          if (input.kind === 'pending') return null;
          bound = input.turnId;
        } else {
          const current = await deps.currentTurn();
          if (done) return null;
          if (current.kind === 'none') return { kind: 'none' };
          if (current.kind !== 'turn') return null;
          bound = current.turnId;
        }
        await options.onPinned?.(bound);
        if (done) return null;
        turnId = bound;
      }
      const settlement = await deps.settle(turnId);
      if (done) return null;
      const state = replyStateOf(settlement);
      return state === null
        ? null
        : {
            kind: 'settled',
            turnId,
            endedTurnId: settlement.endedTurnId,
            state,
          };
    };

    const evaluate = async (): Promise<void> => {
      if (done) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          const result = await evaluateOnce();
          if (done) return;
          if (result) {
            finish({ result });
            return;
          }
        } while (again);
      } catch (error) {
        finish({
          error: error instanceof Error ? error : new Error(String(error)),
        });
      } finally {
        running = false;
      }
    };

    const schedule = (): void => {
      if (done || coalesce !== undefined) return;
      coalesce = setTimeout(() => {
        coalesce = undefined;
        void evaluate();
      }, options.coalesceMs ?? DEFAULT_COALESCE_MS);
    };

    const onAbort = (): void => {
      finish({ error: abortReasonError(options.signal) });
    };
    const unsubscribe = deps.onChange(schedule);
    options.signal.addEventListener('abort', onAbort, { once: true });
    const recheck = setInterval(
      schedule,
      options.recheckMs ?? DEFAULT_RECHECK_MS,
    );
    const deadline = setTimeout(
      () => {
        finish({
          result:
            turnId !== undefined
              ? { kind: 'timed_out', turnId }
              : { kind: 'timed_out' },
        });
      },
      Math.max(0, options.deadlineAt - Date.now()),
    );

    function finish(
      outcome: { result: AgentReplyWaitResult } | { error: Error },
    ): void {
      if (done) return;
      done = true;
      unsubscribe();
      clearInterval(recheck);
      clearTimeout(deadline);
      if (coalesce !== undefined) clearTimeout(coalesce);
      options.signal.removeEventListener('abort', onAbort);
      if ('result' in outcome) resolve(outcome.result);
      else reject(outcome.error);
    }

    void evaluate();
  });
}
