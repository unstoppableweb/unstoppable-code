import { PIPELINE_PACKAGE_CLIENT_VERSION } from '@canopy/protocol/pipelines';
import { CanopyCloudClientError } from './client';

function legacyPackageVersionRequired(error: unknown): number | null {
  if (
    !(error instanceof CanopyCloudClientError) ||
    error.code !== 'http-error' ||
    error.status !== 426 ||
    error.serverCode !== 'pipeline_package_client_upgrade_required'
  ) {
    return null;
  }
  const required = error.requiredPackageVersion;
  return typeof required === 'number' &&
    Number.isInteger(required) &&
    required >= 1 &&
    required < PIPELINE_PACKAGE_CLIENT_VERSION
    ? required
    : null;
}

export async function withPackageVersionNegotiation<T>(
  send: (version: number) => Promise<T>,
): Promise<T> {
  try {
    return await send(PIPELINE_PACKAGE_CLIENT_VERSION);
  } catch (error) {
    const required = legacyPackageVersionRequired(error);
    if (required === null) throw error;
    return await send(required);
  }
}
