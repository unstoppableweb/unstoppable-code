/**
 * Main-process gates for hosted features that used to be hidden in a
 * local-only build only because their LaunchDarkly flag defaulted off there
 * (docs/local-only-build.md). Each feature needs the hosted Canopy service,
 * so a local-only build keeps it off; self-host and hosted builds keep it on.
 * The renderer gates the same features on `capabilities.cloudAccount`.
 */
import { isLocalOnlyBuild } from './profile';

function hostedFeaturesAvailable(): boolean {
  return !isLocalOnlyBuild();
}

/** Account-level MCP server connections stored with the hosted account. */
export function accountMcpConnectionsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

/** The activation journey, whose campaigns are served by the hosted app. */
export function activationJourneyAvailable(): boolean {
  return hostedFeaturesAvailable();
}

/** Release notes, read from the hosted app. */
export function releaseNotesAvailable(): boolean {
  return hostedFeaturesAvailable();
}

/**
 * Messaging channels with no rollout flag of their own (Telegram, Discord):
 * requests arrive through the hosted relay.
 */
export function hostedMessagingChannelsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

/** Guest sessions, minted by the hosted service. */
export function guestSessionsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

/** Organization projects, stored with the hosted organization. */
export function organizationProjectsAvailable(): boolean {
  return hostedFeaturesAvailable();
}
