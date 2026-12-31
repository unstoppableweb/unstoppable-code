import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';

export class TurnAuthPreflightBlockedError extends Error {
  public readonly failures: readonly AuthDependencyFailure[];

  public constructor(failures: readonly AuthDependencyFailure[]) {
    super(buildBlockedMessage(failures));
    this.name = 'TurnAuthPreflightBlockedError';
    this.failures = failures;
  }
}

function buildBlockedMessage(
  failures: readonly AuthDependencyFailure[],
): string {
  const names = failures.map((failure) => failure.displayName);
  const subject =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const verb = names.length === 1 ? 'needs' : 'need';
  return `${subject} ${verb} to be reconnected before this message can run.`;
}

export function isTurnAuthPreflightRefusal(error: unknown): boolean {
  return error instanceof TurnAuthPreflightBlockedError;
}
