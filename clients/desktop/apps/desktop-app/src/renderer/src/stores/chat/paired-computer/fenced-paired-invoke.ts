import type { PairedComputersApi } from '@canopy/desktop-shared/types';
import {
  isPairedAccountUnconfirmed,
  waitForPairedAccountSettled,
  type PairedFenceToken,
} from './account-generation';

const ACCOUNT_SETTLE_TIMEOUT_MS = 10_000;

export class PairedActionDroppedError extends Error {
  constructor() {
    super('Dropped: the account or pairing changed after it was pressed.');
    this.name = 'PairedActionDroppedError';
  }
}

export class PairedActionAccountCheckTimeoutError extends Error {
  constructor() {
    super("Not sent: couldn't confirm the account.");
    this.name = 'PairedActionAccountCheckTimeoutError';
  }
}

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
