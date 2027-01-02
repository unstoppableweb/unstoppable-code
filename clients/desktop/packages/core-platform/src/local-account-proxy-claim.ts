import { join } from 'node:path';
import { withOwnerLockFile } from './owner-lock-file';

const CLAIM_WAIT_MS = 1_000;
const HELD_ELSEWHERE = 'The account proxy on this device has another owner.';

export function claimLocalAccountProxy(
  directory: string,
): Promise<(() => Promise<void>) | null> {
  return new Promise((resolve, reject) => {
    const held: Promise<void> = withOwnerLockFile(
      join(directory, 'owner.lock'),
      () =>
        new Promise<void>((release) => {
          resolve(() => {
            release();
            return held;
          });
        }),
      { maxWaitMs: CLAIM_WAIT_MS, timeoutMessage: HELD_ELSEWHERE },
    );
    held.catch((error: unknown) => {
      if (error instanceof Error && error.message === HELD_ELSEWHERE)
        resolve(null);
      else reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}
