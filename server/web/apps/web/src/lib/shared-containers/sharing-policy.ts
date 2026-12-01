type SharingPolicy = {
  allowExternalContainerSharing?: boolean | null;
  enforceMemberDataSharing: boolean | null;
  enforceSyncTranscripts: boolean | null;
  enforceSyncPlans: boolean | null;
  enforceSyncMetadata: boolean | null;
  enforceSyncSummaries: boolean | null;
} | null;

export function sharingPolicyProhibitsArtifactTransfer(
  config: SharingPolicy,
): boolean {
  return Boolean(
    config?.enforceMemberDataSharing === true &&
    (config.enforceSyncTranscripts === false ||
      config.enforceSyncPlans === false ||
      config.enforceSyncMetadata === false ||
      config.enforceSyncSummaries === false),
  );
}

export function organizationSharingPolicyAllowsRecipient(
  config: SharingPolicy,
  direct: boolean,
): boolean {
  return (
    !sharingPolicyProhibitsArtifactTransfer(config) &&
    (!direct || config?.allowExternalContainerSharing === true)
  );
}
