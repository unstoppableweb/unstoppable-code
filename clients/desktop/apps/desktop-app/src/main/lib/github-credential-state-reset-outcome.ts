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
  reset: () => void;
  resolveToken: () => Promise<unknown>;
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

function gitHubCredentialStateResetFailure(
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

export function unwrapGitHubCredentialStateResetOutcome(
  outcome: GitHubCredentialStateResetOutcome,
): void {
  if (!outcome.ok) throw outcome.legacyError;
}
