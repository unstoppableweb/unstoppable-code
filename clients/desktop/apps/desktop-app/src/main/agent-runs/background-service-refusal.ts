import { isOwnerConnectionLate } from '@canopy/core-runtime/node/operations/remote';

/** The composer's sentence for a send no background service could admit. */
export const BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE =
  "The background service isn't running. Try again.";

/**
 * The composer's sentence while the computer's security policy blocks the
 * background service: Try again can't help until IT allows the app.
 */
export const BACKGROUND_SERVICE_SECURITY_POLICY_MESSAGE =
  "Your computer's security policy is blocking the app's background service. Ask your IT team to allow the app.";

/**
 * The composer's sentence while the only evidence is the background service
 * being killed as it started and no security tool was found: a security
 * policy is likely, but memory pressure can do the same, so Try again stays.
 */
export const BACKGROUND_SERVICE_SECURITY_POLICY_LIKELY_MESSAGE =
  "Something stopped the app's background service, most likely your computer's security policy. Try again, or ask your IT team to allow the app.";

/**
 * What main's health says about a security policy: `blocked`, `likely`
 * (killed before ready, no tool named), or `none`.
 */
export type SecurityPolicyRefusal = 'blocked' | 'likely' | 'none';

/** The refusal sentence for main's current health. */
export function backgroundServiceRefusalMessage(
  securityPolicy: SecurityPolicyRefusal,
): string {
  switch (securityPolicy) {
    case 'blocked':
      return BACKGROUND_SERVICE_SECURITY_POLICY_MESSAGE;
    case 'likely':
      return BACKGROUND_SERVICE_SECURITY_POLICY_LIKELY_MESSAGE;
    case 'none':
      return BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE;
  }
}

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

  constructor(
    cause: unknown,
    message: string = BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE,
  ) {
    super(message);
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
  /** What main's health says about a security policy block. */
  readonly securityPolicy?: () => Promise<SecurityPolicyRefusal>;
  /**
   * Waits as a turn's admission would for its session, refusing late as it
   * would; with `live`, the session must also answer a ledger read in the
   * same deadline. Resolves at once where the ledger is in this process.
   */
  readonly admitting: (options: { readonly live: boolean }) => Promise<void>;
}

/**
 * What main's health currently says about a security policy block. Never
 * throws: a refusal must reach the composer even when health can't be read.
 */
export async function currentSecurityPolicy(): Promise<SecurityPolicyRefusal> {
  try {
    const status = (await import('../canopy-runtime/electron-daemon-health'))
      .getElectronDaemonHealth()
      .getStatus();
    if (status.reason !== 'security_policy_blocked') return 'none';
    return status.securityPolicyLikely === true &&
      status.securityTools === undefined
      ? 'likely'
      : 'blocked';
  } catch {
    return 'none';
  }
}

const DEFAULT_REACH: BackgroundServiceReach = {
  degraded: async () =>
    (await import('../canopy-runtime/electron-daemon-health'))
      .getElectronDaemonHealth()
      .getStatus().state !== 'ok',
  securityPolicy: currentSecurityPolicy,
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
      throw new BackgroundServiceRefusedBeforeSaveError(
        error,
        backgroundServiceRefusalMessage(
          // The refusal holds whatever this read does.
          (await reach
            .securityPolicy?.()
            .catch((): SecurityPolicyRefusal => 'none')) ?? 'none',
        ),
      );
  }
}

/**
 * Whether the background service takes admissions again (CAN-10252): main's
 * health reports it ok and one live ledger read answers in time, as a send's
 * check would. Never throws; any failure reads as not ready.
 */
export async function backgroundServiceReady(
  reach: BackgroundServiceReach = DEFAULT_REACH,
): Promise<boolean> {
  try {
    if ((await reach.degraded?.()) === true) return false;
    await reach.admitting({ live: true });
    return true;
  } catch {
    return false;
  }
}
