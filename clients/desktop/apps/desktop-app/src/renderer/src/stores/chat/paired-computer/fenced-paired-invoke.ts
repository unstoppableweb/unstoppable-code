import type { PairedComputersApi } from '@canopy/desktop-shared/types';
import {
  isPairedAccountUnconfirmed,
  waitForPairedAccountSettled,
  type PairedFenceToken,
} from './account-generation';

/** As long as a paired chat's send waits for the account check. */
const ACCOUNT_SETTLE_TIMEOUT_MS = 10_000;

/**
 * An action on a paired computer dropped because the account or the pairing
 * changed after it was pressed (CAN-8093). Nobody is told: the person who
 * pressed it may no longer be the one signed in.
 */
export class PairedActionDroppedError extends Error {
  constructor() {
    super('Dropped: the account or pairing changed after it was pressed.');
    this.name = 'PairedActionDroppedError';
  }
}

/** The account check didn't settle in time, so the action never went out. */
export class PairedActionAccountCheckTimeoutError extends Error {
  constructor() {
    super("Not sent: couldn't confirm the account.");
    this.name = 'PairedActionAccountCheckTimeoutError';
  }
}

/**
 * Calls `channel` on a paired computer under the fence minted when the
 * person pressed the action (CAN-8093), as a paired chat's Send is fenced
 * (CAN-8042). The fence is checked before the call, again after an account
 * check it waits for, and once the call settles: a sign-out, another
 * account's sign-in, an unpair or One Window turned off at any point drops
 * it with `PairedActionDroppedError`, its result or failure unseen. Another
 * account's sign-in moves the fence only once its account read confirms it,
 * so an outcome that lands while that read is pending waits for it too, and
 * is dropped if it doesn't settle in time.
 */
export async function fencedPairedInvoke(
  fence: PairedFenceToken | undefined,
  api: PairedComputersApi,
  deviceId: string,
  channel: string,
  args: unknown[],
): Promise<unknown> {
  const current = (): boolean =>
    fence !== undefined && fence.deviceId === deviceId && fence.isCurrent();
  if (!current()) throw new PairedActionDroppedError();
  if (isPairedAccountUnconfirmed()) {
    const settled = await waitForPairedAccountSettled(
      ACCOUNT_SETTLE_TIMEOUT_MS,
    );
    if (!current()) throw new PairedActionDroppedError();
    if (!settled) throw new PairedActionAccountCheckTimeoutError();
  }
  const release = async (): Promise<void> => {
    if (
      isPairedAccountUnconfirmed() &&
      !(await waitForPairedAccountSettled(ACCOUNT_SETTLE_TIMEOUT_MS))
    )
      throw new PairedActionDroppedError();
    if (!current()) throw new PairedActionDroppedError();
  };
  let result: unknown;
  try {
    result = await api.invoke(deviceId, channel, args);
  } catch (error) {
    await release();
    throw error;
  }
  await release();
  return result;
}
