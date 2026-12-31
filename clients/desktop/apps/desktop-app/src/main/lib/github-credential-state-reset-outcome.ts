import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import type {
  CoreIntegrationGitHubCredentialStateResetCode,
  CoreIntegrationGitHubCredentialStateResetFailureDetails,
  CoreIntegrationGitHubCredentialStateResetResult,
} from '@canopy/protocol/canopy-core/core';

export type GitHubCredentialStateResetOutcome =
  | { ok: true; value: CoreIntegrationGitHubCredentialStateResetResult }
  | { ok: false; error: CanopyErrorPayload; legacyError: unknown };

export interface GitHubCredentialStateResetStages {
  /** The synchronous cache and read-model invalidations. */
  reset: () => void;
  /** Resolves the token now in effect; a falsy result skips the resume. */
  resolveToken: () => Promise<unknown>;
  /** Resumes the chats an auth failure parked; may stop partway. */
  resume: () => Promise<unknown>;
}

const STAGE_MESSAGES: Record<
  CoreIntegrationGitHubCredentialStateResetCode,
  string
> = {
  'core.integration.github.resetFailed':
    "Couldn't reset the GitHub credential state.",
  'core.integration.github.tokenResolutionFailed':
    "The GitHub credential state was reset, but the token couldn't be resolved.",
  'core.integration.github.resumeFailed':
    "The GitHub credential state was reset, but chats waiting on GitHub couldn't all resume.",
};

/** A fixed message and closed details: never the cause's text, which can
 * carry a path or the token. */
export function gitHubCredentialStateResetFailure(
  code: CoreIntegrationGitHubCredentialStateResetCode,
  details: CoreIntegrationGitHubCredentialStateResetFailureDetails,
): CanopyErrorPayload {
  return {
    kind: 'unavailable',
    message: STAGE_MESSAGES[code],
    code,
    details: { ...details },
    retry: { kind: 'never' },
  };
}

/** Runs the three stages in today's order; each stage's own catch names it. */
export async function captureGitHubCredentialStateReset(
  stages: GitHubCredentialStateResetStages,
): Promise<GitHubCredentialStateResetOutcome> {
  try {
    stages.reset();
  } catch (legacyError) {
    return {
      ok: false,
      legacyError,
      error: gitHubCredentialStateResetFailure(
        'core.integration.github.resetFailed',
        { effects: 'unknown' },
      ),
    };
  }
  let token: unknown;
  try {
    token = await stages.resolveToken();
  } catch (legacyError) {
    return {
      ok: false,
      legacyError,
      error: gitHubCredentialStateResetFailure(
        'core.integration.github.tokenResolutionFailed',
        { completedStages: ['reset'] },
      ),
    };
  }
  if (token) {
    try {
      await stages.resume();
    } catch (legacyError) {
      return {
        ok: false,
        legacyError,
        error: gitHubCredentialStateResetFailure(
          'core.integration.github.resumeFailed',
          { completedStages: ['reset', 'tokenResolution'], effects: 'unknown' },
        ),
      };
    }
  }
  return { ok: true, value: { reset: true } };
}

/** The retained channel resolves `void` or rejects with the stage's own error. */
export function unwrapGitHubCredentialStateResetOutcome(
  outcome: GitHubCredentialStateResetOutcome,
): void {
  if (!outcome.ok) throw outcome.legacyError;
}
