import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { GitHubAuthFailureCode } from '@canopy/desktop-shared/types/github';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isGitHubBrokerError } from '@canopy/core-runtime/node/github/broker/errors';

export class GitHubAuthFailureError extends Error {
  declare readonly cause: Error;
  constructor(error: unknown) {
    const cause = error instanceof Error ? error : new Error(String(error));
    super(cause.message);
    this.cause = cause;
    this.name = 'GitHubAuthFailureError';
    classifyError(this, 'external.sign_in_required');
  }
}

export class GitHubTokenLockedError extends Error {
  declare readonly cause: Error;
  constructor(error: unknown) {
    const cause = error instanceof Error ? error : new Error(String(error));
    super(
      "Couldn't read your saved GitHub token because your system's credential store is locked. Unlock it, then push again.",
    );
    this.cause = cause;
    this.name = 'GitHubTokenLockedError';
    classifyError(this, 'external.github_token_locked');
  }
}

export function isLockedVaultRefusal(error: unknown): boolean {
  if (
    !(error instanceof CanopyClientError) &&
    !(error instanceof CanopyOperationError)
  )
    return false;
  const { details } = error.payload;
  return (
    error.payload.kind === 'failed_precondition' &&
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    details.credential === 'locked'
  );
}

export function githubAuthFailureCode(
  error: unknown,
): GitHubAuthFailureCode | undefined {
  if (
    error instanceof GitHubAuthFailureError ||
    (isGitHubBrokerError(error) && error.code === 'not_authenticated')
  ) {
    return 'github_not_authenticated';
  }
  if (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.code === 'core.pullRequest.notAuthenticated'
  )
    return 'github_not_authenticated';
  return undefined;
}

function isHttpsGitHubUrl(url: string): boolean {
  try {
    const remote = new URL(url);
    return (
      remote.protocol === 'https:' &&
      remote.hostname === 'github.com' &&
      !remote.port
    );
  } catch {
    return false;
  }
}

function gitWriteFailureOf(error: unknown): unknown {
  if (
    !(error instanceof CanopyClientError) &&
    !(error instanceof CanopyOperationError)
  )
    return undefined;
  const { details } = error.payload;
  return details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details)
    ? details.gitFailure
    : undefined;
}

export function classifyGitHubAuthFailure(
  remoteUrl: string | null,
  error: unknown,
): GitHubAuthFailureCode | undefined {
  if (!remoteUrl || !isHttpsGitHubUrl(remoteUrl)) return undefined;
  const message = error instanceof Error ? error.message : '';
  const stderr =
    error !== null &&
    typeof error === 'object' &&
    'stderr' in error &&
    typeof error.stderr === 'string'
      ? error.stderr
      : '';
  const text = `${message}\n${stderr}`;
  const namedRemote = /\bfor '(https?:\/\/[^']+)'/i.exec(text)?.[1];
  if (namedRemote !== undefined && !isHttpsGitHubUrl(namedRemote))
    return undefined;
  if (gitWriteFailureOf(error) === 'authFailed')
    return 'github_not_authenticated';
  if (
    /could not read (?:Username|Password)|authentication failed|invalid username(?: (?:or|and) |\/)(?:password|token)/i.test(
      text,
    )
  ) {
    return 'github_not_authenticated';
  }
  return undefined;
}
