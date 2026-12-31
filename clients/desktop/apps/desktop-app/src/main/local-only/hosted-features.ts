import { isLocalOnlyBuild } from './profile';

function hostedFeaturesAvailable(): boolean {
  return !isLocalOnlyBuild();
}

export function accountMcpConnectionsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

export function activationJourneyAvailable(): boolean {
  return hostedFeaturesAvailable();
}

export function releaseNotesAvailable(): boolean {
  return hostedFeaturesAvailable();
}

export function hostedMessagingChannelsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

export function guestSessionsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

export function organizationProjectsAvailable(): boolean {
  return hostedFeaturesAvailable();
}

export function crashReportUploadsAvailable(): boolean {
  return hostedFeaturesAvailable();
}
