import {
  conversationRequestBound,
  ConversationTransportError,
  type ConversationRequestBound,
} from '../transport/conversation-v2-transport-contract';
import type { QueuedTurnEditHoldReceipt } from '@/lib/cloud/conversation-v2-wire';

export const EDIT_HOLD_LOST_NOTICE =
  'This message is no longer held for editing. Copy your changes before closing.';

export interface QueuedEditHoldClient {
  acquire(): Promise<void>;
  beginSave(): string;
  saved(): void;
  release(): Promise<void>;
  dispose(): void;
  checkExpiry(): void;
  lose(): void;
}

interface EditHoldOptions {
  readonly acquire: () => Promise<QueuedTurnEditHoldReceipt>;
  readonly renew: (holdId: string) => Promise<QueuedTurnEditHoldReceipt>;
  readonly release: (holdId: string) => Promise<void>;
  readonly onLost: () => void;
}

type HoldState =
  | 'acquiring'
  | 'held'
  | 'saving'
  | 'lost'
  | 'released'
  | 'disposed';

export function isUncertainEditFailure(error: unknown): boolean {
  return (
    !(error instanceof ConversationTransportError) ||
    error.uncertain ||
    (error.status === 0 && !error.stale)
  );
}

/** Bound a response without dropping a late acquisition's cleanup callback. */
export async function boundedEditRequest<T>(
  request: Promise<T>,
  bound: ConversationRequestBound = conversationRequestBound('edit'),
  clientRequestId?: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new ConversationTransportError(bound.timeoutNotice, {
                retryable: true,
                uncertain: true,
                clientRequestId,
              }),
            ),
          bound.timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function createQueuedEditHoldClient(
  options: EditHoldOptions,
): QueuedEditHoldClient {
  let state: HoldState = 'acquiring';
  let holdId: string | undefined;
  let wallDeadline = 0;
  let monotonicDeadline = 0;
  let lastWall = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let acquisition: Promise<void> | undefined;
  let cleanup: Promise<void> | undefined;
  let sequence = 0;
  const active = (): boolean => state === 'held' || state === 'saving';
  const stop = (): void => {
    clearTimeout(expiryTimer);
    clearTimeout(timer);
    timer = undefined;
    sequence += 1;
  };
  const clean = (id: string): Promise<void> =>
    boundedEditRequest(options.release(id)).catch(() => undefined);
  const lose = (): void => {
    if (state !== 'acquiring' && !active()) return;
    state = 'lost';
    stop();
    options.onLost();
    if (holdId !== undefined) void clean(holdId);
    holdId = undefined;
  };
  const expired = (): boolean => {
    const wall = Date.now();
    // A wall clock moving backwards cannot safely extend a lease. Checking
    // both clocks covers platforms whose monotonic clock pauses during sleep.
    const discontinuity = wall < lastWall;
    lastWall = wall;
    return (
      discontinuity ||
      wall >= wallDeadline ||
      performance.now() >= monotonicDeadline
    );
  };
  const checkExpiry = (): void => {
    if (active() && expired()) lose();
  };
  const install = (
    receipt: QueuedTurnEditHoldReceipt,
    wall: number,
    mono: number,
  ): void => {
    const duration =
      Date.parse(receipt.expiresAt) - Date.parse(receipt.serverTime) - 1_000;
    if (
      !Number.isFinite(duration) ||
      duration <= 0 ||
      duration > 59_000 ||
      Date.now() < wall ||
      Date.now() >= wall + duration ||
      performance.now() >= mono + duration
    ) {
      throw new Error(EDIT_HOLD_LOST_NOTICE);
    }
    if (holdId !== undefined && holdId !== receipt.holdId)
      throw new Error(EDIT_HOLD_LOST_NOTICE);
    holdId = receipt.holdId;
    wallDeadline = wall + duration;
    monotonicDeadline = mono + duration;
    lastWall = Date.now();
    clearTimeout(expiryTimer);
    expiryTimer = setTimeout(
      checkExpiry,
      Math.max(
        0,
        Math.min(
          wallDeadline - Date.now(),
          monotonicDeadline - performance.now(),
        ),
      ),
    );
  };
  const schedule = (ms: number): void => {
    clearTimeout(timer);
    const remaining = Math.min(
      wallDeadline - Date.now(),
      monotonicDeadline - performance.now(),
    );
    timer = setTimeout(
      () => {
        void renew();
      },
      Math.max(0, Math.min(ms, remaining)),
    );
  };
  const renew = async (): Promise<void> => {
    checkExpiry();
    if (!active() || holdId === undefined) return;
    const requestSequence = ++sequence;
    const wall = Date.now();
    const mono = performance.now();
    try {
      const receipt = await boundedEditRequest(options.renew(holdId));
      if (!active() || requestSequence !== sequence) return;
      checkExpiry();
      if (!active()) return;
      install(receipt, wall, mono);
      schedule(20_000);
    } catch (error) {
      if (!active() || requestSequence !== sequence) return;
      checkExpiry();
      if (!active()) return;
      if (
        error instanceof ConversationTransportError &&
        error.retryable &&
        !error.stale
      )
        schedule(2_000);
      else lose();
    }
  };
  const acquire = async (): Promise<void> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (state !== 'acquiring') throw new Error(EDIT_HOLD_LOST_NOTICE);
      const wall = Date.now();
      const mono = performance.now();
      try {
        const receipt = await boundedEditRequest(
          options.acquire().then((value) => {
            if (state !== 'acquiring' && !active()) void clean(value.holdId);
            return value;
          }),
        );
        if (state !== 'acquiring') throw new Error(EDIT_HOLD_LOST_NOTICE);
        holdId = receipt.holdId;
        install(receipt, wall, mono);
        state = 'held';
        schedule(20_000);
        return;
      } catch (error) {
        if (state !== 'acquiring') throw error;
        if (
          attempt === 2 ||
          !(error instanceof ConversationTransportError) ||
          !error.retryable ||
          error.stale ||
          error.status === 409
        ) {
          state = 'lost';
          stop();
          if (holdId !== undefined) void clean(holdId);
          throw error;
        }
        await delay(attempt === 0 ? 250 : 750);
      }
    }
  };
  return {
    acquire: () => {
      checkExpiry();
      if (state !== 'acquiring' && state !== 'held')
        return Promise.reject(new Error(EDIT_HOLD_LOST_NOTICE));
      return (acquisition ??= acquire());
    },
    beginSave(): string {
      checkExpiry();
      if (state !== 'held' || holdId === undefined)
        throw new Error(EDIT_HOLD_LOST_NOTICE);
      state = 'saving';
      return holdId;
    },
    saved(): void {
      state = 'released';
      stop();
      holdId = undefined;
    },
    release(): Promise<void> {
      if (state === 'disposed') return cleanup ?? Promise.resolve();
      state = 'released';
      stop();
      if (holdId !== undefined) cleanup ??= clean(holdId);
      holdId = undefined;
      return cleanup ?? Promise.resolve();
    },
    dispose(): void {
      if (state === 'disposed') return;
      stop();
      state = 'disposed';
      if (holdId !== undefined) cleanup ??= clean(holdId);
      holdId = undefined;
    },
    checkExpiry,
    lose,
  };
}
