import { isOwnerConnectionLate } from '@canopy/core-runtime/node/operations/remote';

/** The composer's sentence for a send no background service could admit. */
export const BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE =
  "The background service isn't running. Try again.";

/** How deep a cause chain is read before giving up. */
const CAUSE_DEPTH = 4;

function causes(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current = error;
  for (let level = 0; level <= CAUSE_DEPTH; level++) {
    chain.push(current);
    if (
      typeof current !== 'object' ||
      current === null ||
      !('cause' in current)
    )
      break;
    current = current.cause;
  }
  return chain;
}

/**
 * Whether a send failed because no background service answered its turn's
 * admission (CAN-6986), before or after its prompt was saved. Reads the
 * error's cause chain.
 */
export function isBackgroundServiceNotRunning(error: unknown): boolean {
  return causes(error).some(isOwnerConnectionLate);
}

/**
 * A send refused before anything about it was saved, because the background
 * service holding the operation ledger didn't answer in time (CAN-6986).
 */
export class BackgroundServiceRefusedBeforeSaveError extends Error {
  declare readonly cause?: unknown;

  constructor(cause: unknown) {
    super(BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE);
    this.name = 'BackgroundServiceRefusedBeforeSaveError';
    this.cause = cause;
  }
}

/**
 * Whether nothing about a refused send was saved, so its composer can take
 * the draft back. A refusal after the prompt was saved is not one.
 */
export function isRefusedBeforeSave(error: unknown): boolean {
  return causes(error).some(
    (cause) => cause instanceof BackgroundServiceRefusedBeforeSaveError,
  );
}

export interface BackgroundServiceReach {
  /**
   * Whether main's health reports the background service anything but ok.
   * An owner session can stay cached after its daemon died (its lease
   * decides, not liveness), so then the session must also answer.
   */
  readonly degraded?: () => Promise<boolean>;
  /**
   * Waits as a turn's admission would for its session, refusing late as it
   * would; with `live`, the session must also answer a ledger read in the
   * same deadline. Resolves at once where the ledger is in this process.
   */
  readonly admitting: (options: { readonly live: boolean }) => Promise<void>;
}

const DEFAULT_REACH: BackgroundServiceReach = {
  degraded: async () =>
    (await import('../canopy-runtime/electron-daemon-health'))
      .getElectronDaemonHealth()
      .getStatus().state !== 'ok',
  admitting: async (options) =>
    (
      await import('../canopy-runtime/core-operation-adapter')
    ).daemonOperationServiceAdmitting(options),
};

/**
 * Refuses a send before anything is saved when the background service that
 * would admit its turn isn't answering (CAN-6986), within the admission's own
 * deadline. While main's health reports it degraded, the session must also
 * answer, so a session cached past its daemon refuses too. Any other failure
 * is left to the send, as before.
 */
export async function assertBackgroundServiceReachable(
  reach: BackgroundServiceReach = DEFAULT_REACH,
): Promise<void> {
  const live = (await reach.degraded?.()) === true;
  try {
    await reach.admitting({ live });
  } catch (error) {
    if (isOwnerConnectionLate(error))
      throw new BackgroundServiceRefusedBeforeSaveError(error);
  }
}
