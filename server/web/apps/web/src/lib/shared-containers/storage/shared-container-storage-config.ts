const DEFAULT_SIGNED_URL_TTL_SECONDS = 300;
const MIN_SIGNED_URL_TTL_SECONDS = 30;
const MAX_SIGNED_URL_TTL_SECONDS = 600;

/**
 * Lifetime of shared-container upload and download URLs, on every backend.
 * The setting keeps its `GCS_`-prefixed name off GCS too, because deployments
 * already set it (CAN-7960).
 */
export function getSharedContainerSignedUrlTtlSeconds(): number {
  const rawTtl = process.env.GCS_SHARED_CONTAINERS_SIGNED_URL_TTL_SECONDS;
  const signedUrlTtlSeconds = rawTtl
    ? Number(rawTtl)
    : DEFAULT_SIGNED_URL_TTL_SECONDS;
  if (
    !Number.isInteger(signedUrlTtlSeconds) ||
    signedUrlTtlSeconds < MIN_SIGNED_URL_TTL_SECONDS ||
    signedUrlTtlSeconds > MAX_SIGNED_URL_TTL_SECONDS
  ) {
    throw new Error(
      `GCS_SHARED_CONTAINERS_SIGNED_URL_TTL_SECONDS must be an integer between ${MIN_SIGNED_URL_TTL_SECONDS} and ${MAX_SIGNED_URL_TTL_SECONDS}.`,
    );
  }
  // Keep this strictly below the avatar subsystem's 15-minute URL lifetime.
  return signedUrlTtlSeconds;
}
