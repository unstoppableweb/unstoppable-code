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
      requiredPackageVersion: requiredVersion,
    },
    { status: 426 },
  );
}

export function readPipelinePackageClientVersion(
  request: Request,
): PipelinePackageClientVersion | null {
  const rawVersion = request.headers.get(PIPELINE_PACKAGE_VERSION_HEADER);
  if (rawVersion === null) return null;
  const parsed = Number(rawVersion);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  if (parsed >= PIPELINE_PACKAGE_CLIENT_VERSION)
    return PIPELINE_PACKAGE_CLIENT_VERSION;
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
