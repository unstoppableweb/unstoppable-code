import { classifyError } from '@canopy/protocol/app-errors/classification';
import type { GitHubAuthFailureCode } from '@canopy/desktop-shared/types/github';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isGitHubBrokerError } from './github-broker/errors';

/**
 * Evidence that a push, fetch or clone did not authenticate to GitHub. The
 * name ends in `Error` so the renderer can recognise it across IPC.
 */
export class GitHubAuthFailureError extends Error {
  // `declare`: only some programs' libs (via type-fest) give Error a `cause`.
  declare readonly cause: Error;
  constructor(error: unknown) {
    const cause = error instanceof Error ? error : new Error(String(error));
    super(cause.message);
    this.cause = cause;
    this.name = 'GitHubAuthFailureError';
    classifyError(this, 'external.sign_in_required');
  }
}

/**
 * A daemon push refused because the vault holding the saved GitHub token is
 * locked (CAN-4731). It never falls back to another credential.
 */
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

/** Whether a routed push was refused for a locked vault (CAN-4731). */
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
  // CAN-9827: a pull request write the daemon sent, refused by GitHub,
  // arrives as its typed code, without the host error's shape.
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

/**
 * The `gitFailure` a Git write's typed error carries. A daemon-routed write
 * sends no Git text, only this host-side classification (CAN-7113).
 */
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

/**
 * Credential failures on HTTPS github.com for push, fetch or clone. Credential
 * failures alone are eligible; permission and transport errors are not. A
 * failure that names another remote, such as a manifest repository cloned
 * after a GitHub source, is not GitHub's.
 */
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
