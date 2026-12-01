import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
  requiredPipelinePackageClientVersion as requiredClientVersionForManifest,
} from '@canopy/protocol/pipelines';

export type PipelinePackageClientVersion =
  | 1
  | 2
  | 3
  | 4
  | 5
  | typeof PIPELINE_PACKAGE_CLIENT_VERSION;

const KNOWN_PIPELINE_PACKAGE_CLIENT_VERSIONS: readonly PipelinePackageClientVersion[] =
  [1, 2, 3, 4, 5, PIPELINE_PACKAGE_CLIENT_VERSION];

export function pipelinePackageUpgradeRequiredResponse(
  requiredVersion: PipelinePackageClientVersion = PIPELINE_PACKAGE_CLIENT_VERSION,
): Response {
  return Response.json(
    {
      error: 'Update the desktop app to install this workflow package.',
      code: 'pipeline_package_client_upgrade_required',
      // The desktop reads this to decide whether a retry can succeed: a
      // minimum of 1 means "ask again as a version-1 client and you will be
      // served the projection you understand". Reporting the constant here
      // instead of this endpoint's real minimum would tell every client the
      // retry is hopeless.
      requiredPackageVersion: requiredVersion,
    },
    { status: 426 },
  );
}

/** Version the caller declared, or `null` when the header is absent or malformed. */
export function readPipelinePackageClientVersion(
  request: Request,
): PipelinePackageClientVersion | null {
  const rawVersion = request.headers.get(PIPELINE_PACKAGE_VERSION_HEADER);
  if (rawVersion === null) return null;
  const parsed = Number(rawVersion);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  // A newer client than this deployment knows about still reads everything
  // this deployment can publish, so clamp rather than reject.
  if (parsed >= PIPELINE_PACKAGE_CLIENT_VERSION)
    return PIPELINE_PACKAGE_CLIENT_VERSION;
  // Every version below the constant maps to itself, so a gate at version N
  // never mistakes an N client for an older one.
  return (
    KNOWN_PIPELINE_PACKAGE_CLIENT_VERSIONS.find(
      (version) => version === parsed,
    ) ?? null
  );
}

export function requirePipelinePackageVersion(
  request: Request,
  minimumVersion: PipelinePackageClientVersion = 1,
): Response | null {
  const version = readPipelinePackageClientVersion(request);
  return version !== null && version >= minimumVersion
    ? null
    : pipelinePackageUpgradeRequiredResponse(minimumVersion);
}

/**
 * Whether this caller can read every field of `manifest` without losing one.
 *
 * Read routes use this to project a share down to a shape an older desktop
 * understands rather than refusing it: a new share has to degrade on an old
 * client, never error.
 */
export function pipelinePackageIsReadableByClient(
  request: Request,
  manifest: unknown,
): boolean {
  const version = readPipelinePackageClientVersion(request);
  return (
    version !== null && version >= requiredClientVersionForManifest(manifest)
  );
}

export function requiredPipelinePackageClientVersion(
  value: unknown,
): PipelinePackageClientVersion {
  return requiredClientVersionForManifest(value);
}
