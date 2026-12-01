// ---------------------------------------------------------------------------
// "GitHub for cloud" browser contract (REG-3020).
//
// The contract now lives in `@canopy/protocol/settings` so the hosted
// settings table, desktop, and web share one definition. This module keeps
// the existing web import path working.
// ---------------------------------------------------------------------------

export {
  GITHUB_CLOUD_CONNECTION_STATES,
  GITHUB_CLOUD_TARGET_STATES,
  GITHUB_CLOUD_CONNECT_INTENTS,
  GITHUB_REPOSITORY_CREATION_CAPABILITY_STATES,
  GITHUB_REPOSITORY_CREATION_CAPABILITY_PRESENTATION,
  isCanonicalGitHubId,
  isGitHubCloudConnectIntent,
  isGitHubCloudContinuationGeneration,
  isGitHubCloudTargetDto,
  isGitHubCloudConnectionDto,
  isGitHubRepositoryCreationCapabilityDto,
  isGitHubCloudConnectResponse,
  type GitHubCloudConnectionState,
  type GitHubCloudTargetState,
  type GitHubCloudConnectIntent,
  type GitHubCloudTargetDto,
  type GitHubCloudConnectionDto,
  type GitHubCloudConnectResponse,
  type GitHubRepositoryCreationCapabilityState,
  type GitHubRepositoryCreationCapabilityDto,
} from '@canopy/protocol/settings/account-github';
