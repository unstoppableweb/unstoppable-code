import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface AccountProxyRuntimeArtifact {
  readonly version: string;
  readonly url: string;
  readonly archive: 'tgz' | 'zip';
  readonly integrity: string;
  readonly archiveBytes: number;
  readonly executableSha256: string;
}

interface AccountProxyRuntimeConfig {
  version: string;
  artifacts: Record<
    string,
    Omit<AccountProxyRuntimeArtifact, 'version'> & { version?: string }
  >;
}

declare const __CANOPY_CLIPROXYAPI__: AccountProxyRuntimeConfig | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRuntimeConfig(value: unknown): value is AccountProxyRuntimeConfig {
  if (
    !isRecord(value) ||
    typeof value.version !== 'string' ||
    !/^\d+\.\d+\.\d+$/.test(value.version) ||
    !isRecord(value.artifacts)
  )
    return false;
  return Object.values(value.artifacts).every(
    (artifact) =>
      isRecord(artifact) &&
      (artifact.version === undefined ||
        (typeof artifact.version === 'string' &&
          /^\d+\.\d+\.\d+$/.test(artifact.version))) &&
      typeof artifact.url === 'string' &&
      (artifact.archive === 'tgz' || artifact.archive === 'zip') &&
      typeof artifact.integrity === 'string' &&
      typeof artifact.archiveBytes === 'number' &&
      typeof artifact.executableSha256 === 'string',
  );
}

function config(): AccountProxyRuntimeConfig {
  if (
    typeof __CANOPY_CLIPROXYAPI__ !== 'undefined' &&
    isRuntimeConfig(__CANOPY_CLIPROXYAPI__)
  )
    return __CANOPY_CLIPROXYAPI__;
  const manifest: unknown = JSON.parse(
    readFileSync(resolve(__dirname, '../../../../../package.json'), 'utf8'),
  );
  const entry = isRecord(manifest) ? manifest.cliproxyapi : undefined;
  if (!isRuntimeConfig(entry))
    throw new Error('Account proxy runtime metadata is missing.');
  return entry;
}

let metadata: AccountProxyRuntimeConfig | null = null;

export function getAccountProxyRuntimeArtifact(
  platform: string,
  arch: string,
): AccountProxyRuntimeArtifact | undefined {
  metadata ??= config();
  const artifact = metadata.artifacts[`${platform}-${arch}`];
  return artifact
    ? { ...artifact, version: artifact.version ?? metadata.version }
    : undefined;
}

export function accountProxyExecutableName(
  platform: string,
): 'cli-proxy-api' | 'cli-proxy-api.exe' {
  return platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api';
}
