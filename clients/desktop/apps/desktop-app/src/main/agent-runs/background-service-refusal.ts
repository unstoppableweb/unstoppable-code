import {
  CanopyOutcomeUnknownError,
  isCanopyAnswer,
  isCanopyInvalidResult,
} from '@canopy/core-client/outcome';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isOwnerConnectionLate } from '@canopy/core-runtime/node/operations/remote';

export const BACKGROUND_SERVICE_NOT_RUNNING_MESSAGE =
  "The background service isn't running. Try again.";

export const BACKGROUND_SERVICE_SECURITY_POLICY_MESSAGE =
  "Your computer's security policy is blocking the app's background service. Ask your IT team to allow the app.";

export const BACKGROUND_SERVICE_SECURITY_POLICY_LIKELY_MESSAGE =
  "Something stopped the app's background service, most likely your computer's security policy. Try again, or ask your IT team to allow the app.";

export type SecurityPolicyRefusal = 'blocked' | 'likely' | 'none';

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

export function isDisconnectedChatRead(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const { kind, code, details } = error.payload;
  const cause = error.runtimeCause;
  return (
    kind === 'unavailable' &&
    code === undefined &&
    (details === undefined ||
      (typeof details === 'object' &&
        details !== null &&
        'reason' in details &&
        details.reason === 'host_unavailable')) &&
    !(cause instanceof CanopyOutcomeUnknownError) &&
    !isCanopyAnswer(error) &&
    !isCanopyAnswer(cause) &&
    !isCanopyInvalidResult(cause)
  );
}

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

export function isBackgroundServiceNotRunning(error: unknown): boolean {
  return causes(error).some(isOwnerConnectionLate);
}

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

export function isRefusedBeforeSave(error: unknown): boolean {
  return causes(error).some(
    (cause) => cause instanceof BackgroundServiceRefusedBeforeSaveError,
  );
}

export interface BackgroundServiceReach {
  readonly degraded?: () => Promise<boolean>;
  readonly securityPolicy?: () => Promise<SecurityPolicyRefusal>;
  readonly admitting: (options: { readonly live: boolean }) => Promise<void>;
}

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

export async function isBackgroundServiceDown(): Promise<boolean> {
  try {
    return (await DEFAULT_REACH.degraded?.()) === true;
  } catch {
    return true;
  }
}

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
          (await reach
            .securityPolicy?.()
            .catch((): SecurityPolicyRefusal => 'none')) ?? 'none',
        ),
      );
  }
}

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
