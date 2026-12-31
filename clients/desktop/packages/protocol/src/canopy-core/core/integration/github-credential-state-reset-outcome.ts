import { z } from 'zod';

// Internal outcome of `core.integration.github.credentialState.reset`: a
// schema and code literals only. It is not registered on any dispatcher; the
// desktop maps it behind the retained refresh and GitHub save channels.
export const CoreIntegrationGitHubCredentialStateResetResultSchema =
  z.strictObject({ reset: z.literal(true) });
export type CoreIntegrationGitHubCredentialStateResetResult = z.output<
  typeof CoreIntegrationGitHubCredentialStateResetResultSchema
>;

export const GITHUB_CREDENTIAL_STATE_RESET_STAGES = [
  'reset',
  'tokenResolution',
  'resume',
] as const;
export type GitHubCredentialStateResetStage =
  (typeof GITHUB_CREDENTIAL_STATE_RESET_STAGES)[number];

/** One code per stage, each raised only by that stage's own catch. */
export const CORE_INTEGRATION_GITHUB_CREDENTIAL_STATE_RESET_ERROR_CODES = [
  'core.integration.github.resetFailed',
  'core.integration.github.tokenResolutionFailed',
  'core.integration.github.resumeFailed',
] as const;
export type CoreIntegrationGitHubCredentialStateResetCode =
  (typeof CORE_INTEGRATION_GITHUB_CREDENTIAL_STATE_RESET_ERROR_CODES)[number];

/**
 * `completedStages` shows a later failure still ran the reset. `committed`
 * marks a reset that failed after a GitHub save had already committed.
 */
export const CoreIntegrationGitHubCredentialStateResetFailureDetailsSchema =
  z.strictObject({
    completedStages: z
      .array(z.enum(GITHUB_CREDENTIAL_STATE_RESET_STAGES))
      .optional(),
    committed: z.literal(true).optional(),
    effects: z.literal('unknown').optional(),
  });
export type CoreIntegrationGitHubCredentialStateResetFailureDetails = z.output<
  typeof CoreIntegrationGitHubCredentialStateResetFailureDetailsSchema
>;
