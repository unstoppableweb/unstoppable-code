import { z } from 'zod';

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

export const CORE_INTEGRATION_GITHUB_CREDENTIAL_STATE_RESET_ERROR_CODES = [
  'core.integration.github.resetFailed',
  'core.integration.github.tokenResolutionFailed',
  'core.integration.github.resumeFailed',
] as const;
export type CoreIntegrationGitHubCredentialStateResetCode =
  (typeof CORE_INTEGRATION_GITHUB_CREDENTIAL_STATE_RESET_ERROR_CODES)[number];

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
