// ---------------------------------------------------------------------------
// Computer connected notices (CAN-10425): when a controllable desktop
// registers, the relay tells the web app which account it belongs to, so
// Bot trigger events queued while the computer was away are delivered at
// once instead of at the next minute sweep.
//
// Account ids are coalesced and POSTed in batches of at most
// `DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX`, one batch in flight. A notice
// is a hint, never retried: a failed or refused POST is logged (status, count
// and error name only, never user ids) and the sweep delivers instead.
// Pending ids are capped and counted in the relay's memory budget.
// ---------------------------------------------------------------------------

import {
  DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX,
  type DeviceRelayComputerConnectedRequest,
} from '@canopy/protocol/device-relay';
import type { Logger } from './logger';

export const DEFAULT_COMPUTER_CONNECTED_FLUSH_MS = 500;
export const COMPUTER_CONNECTED_TIMEOUT_MS = 5_000;
/** The notice schema's id bound; a longer id is never sent. */
const MAX_USER_ID_LENGTH = 256;
/** Pending accounts held; more are dropped to the sweep. */
export const MAX_PENDING_COMPUTER_CONNECTED = 10_000;
/**
 * Reserved from the memory budget: the pending set (a 256-character id with
 * its set entry) and one batch body as a string and as sent bytes.
 */
export const COMPUTER_CONNECTED_BYTES =
  MAX_PENDING_COMPUTER_CONNECTED * 1_024 +
  4 * DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX * 1_024;

export interface ComputerConnectedOptions {
  /** The web app's internal computer-connected endpoint. */
  url: string;
  /** Bearer secret the endpoint checks. */
  secret: string;
  /** Injected in tests; the global `fetch` otherwise. */
  fetch?: typeof fetch;
  /** How long ids gather before a batch is sent. */
  flushMs?: number;
}

export interface ComputerConnectedNotice {
  /** The verified token `userId` of an account whose computer registered. */
  connected(userId: string): void;
  /** Drops pending ids and aborts the POST in flight. */
  stop(): void;
}

export function createComputerConnectedNotice(
  options: ComputerConnectedOptions,
  logger: Logger,
): ComputerConnectedNotice {
  const send = options.fetch ?? fetch;
  const flushMs = options.flushMs ?? DEFAULT_COMPUTER_CONNECTED_FLUSH_MS;
  const pending = new Set<string>();
  const stopping = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sending = false;
  let dropped = 0;

  const post = async (userIds: string[]): Promise<void> => {
    const body: DeviceRelayComputerConnectedRequest = { userIds };
    try {
      const response = await send(options.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.secret}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.any([
          stopping.signal,
          AbortSignal.timeout(COMPUTER_CONNECTED_TIMEOUT_MS),
        ]),
      });
      await response.body?.cancel();
      if (!response.ok)
        logger.warn('device relay computer connected notice refused', {
          status: response.status,
          count: userIds.length,
        });
    } catch (error) {
      if (stopping.signal.aborted) return;
      logger.warn('device relay computer connected notice failed', {
        count: userIds.length,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  const flush = async (): Promise<void> => {
    sending = true;
    try {
      if (dropped > 0) {
        logger.warn('device relay computer connected notices dropped', {
          count: dropped,
        });
        dropped = 0;
      }
      while (pending.size > 0 && !stopping.signal.aborted) {
        const batch: string[] = [];
        for (const userId of pending) {
          if (batch.length >= DEVICE_RELAY_COMPUTER_CONNECTED_BATCH_MAX) break;
          batch.push(userId);
        }
        for (const userId of batch) pending.delete(userId);
        await post(batch);
      }
    } finally {
      sending = false;
      arm();
    }
  };

  function arm(): void {
    if (timer !== null || sending || stopping.signal.aborted) return;
    if (pending.size === 0 && dropped === 0) return;
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, flushMs);
    timer.unref();
  }

  return {
    connected(userId) {
      // Longer ids fit neither the reservation nor the web app's schema.
      if (stopping.signal.aborted || userId.length > MAX_USER_ID_LENGTH) return;
      if (
        !pending.has(userId) &&
        pending.size >= MAX_PENDING_COMPUTER_CONNECTED
      )
        dropped += 1;
      else pending.add(userId);
      arm();
    },
    stop() {
      stopping.abort();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      pending.clear();
    },
  };
}
