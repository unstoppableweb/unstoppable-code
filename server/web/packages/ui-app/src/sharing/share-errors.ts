import { parseShareFailure, type ShareFailure } from '@canopy/protocol/sharing';

export class ShareFailureError extends Error {
  constructor(readonly failure: ShareFailure) {
    super(failure.message);
    this.name = 'ShareFailureError';
  }
}

export function classifyShareFailure(error: unknown): ShareFailure | null {
  if (error instanceof ShareFailureError) return error.failure;
  const direct = parseShareFailure(error);
  if (direct) return direct;
  if (typeof error === 'object' && error !== null && 'failure' in error) {
    return parseShareFailure(error.failure) ?? null;
  }
  return null;
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0].toUpperCase() + value.slice(1);
}

export function shareFailureCopy(noun: string, failure: ShareFailure): string {
  if (failure.commitState === 'committed')
    return `${capitalize(noun)} shared, but finishing up failed.`;
  switch (failure.kind) {
    case 'authentication':
      return `Log in again to share this ${noun}.`;
    case 'organization-plan':
      return `This organization has no active plan, so this ${noun} can't be shared with it.`;
    case 'permission':
      return failure.reason === 'publisher_role_required'
        ? "Your account can view shared items but can't publish them."
        : `You don't have permission to share this ${noun} with this audience.`;
    case 'conflict':
    case 'unavailable':
      return failure.message;
    case 'dependency-review':
      return 'Review the updated dependencies, then share again.';
    case 'connection':
      if (failure.stage === 'access')
        return "Couldn't check access. Check your connection and try again.";
      if (failure.commitState === 'unknown')
        return `Couldn't confirm whether this ${noun} was shared. Check its current sharing status before trying again.`;
      return "Couldn't upload the included files. Check your connection and try again.";
    case 'unknown':
      if (failure.commitState === 'unknown')
        return `Couldn't confirm whether this ${noun} was shared. Check its current sharing status before trying again.`;
      if (isClientErrorStatus(failure.httpStatus))
        return `Couldn't share this ${noun}. ${failure.message}`;
      return `Couldn't share this ${noun}. Try again.`;
  }
}

function isClientErrorStatus(status: number | undefined): boolean {
  return status !== undefined && status >= 400 && status < 500;
}

export type ShareFailureRecovery =
  | 'sign-in'
  | 'choose-plan'
  | 'review-files'
  | 'try-again'
  | 'none';

export function shareFailureRecovery(
  failure: ShareFailure,
): ShareFailureRecovery {
  if (failure.commitState !== 'not-committed') return 'none';
  switch (failure.kind) {
    case 'authentication':
      return 'sign-in';
    case 'organization-plan':
      return 'choose-plan';
    case 'dependency-review':
      return 'review-files';
    case 'connection':
      return failure.retryable ? 'try-again' : 'none';
    case 'unknown':
      return isClientErrorStatus(failure.httpStatus) ? 'none' : 'try-again';
    case 'conflict':
      return 'try-again';
    case 'permission':
    case 'unavailable':
      return 'none';
  }
}
