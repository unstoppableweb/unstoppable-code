import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  getCursorRuntimeTarget,
  type CursorRuntimeTarget,
} from '../../lib/cursor-runtime-targets';

export interface CursorRuntimeArtifact {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly archiveBytes: number;
  readonly filesSha256: string;
}

type CursorRuntimeConfig = typeof __CANOPY_CURSOR_CLI__;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCursorRuntimeConfig(value: unknown): value is CursorRuntimeConfig {
  if (
    !isRecord(value) ||
    typeof value.version !== 'string' ||
    !isRecord(value.artifacts)
  )
    return false;
  return Object.values(value.artifacts).every(
    (artifact) =>
      isRecord(artifact) &&
      typeof artifact.url === 'string' &&
      typeof artifact.sha256 === 'string' &&
      typeof artifact.archiveBytes === 'number' &&
      typeof artifact.filesSha256 === 'string',
  );
}

function loadCursorRuntimeConfig(): CursorRuntimeConfig {
  if (typeof __CANOPY_CURSOR_CLI__ !== 'undefined') {
    return __CANOPY_CURSOR_CLI__;
  }

  const packageJsonPath = path.resolve(
    __dirname,
    '../../../../../package.json',
  );
  const packageJson: unknown = JSON.parse(
    readFileSync(packageJsonPath, 'utf8'),
  );
  const entry = isRecord(packageJson) ? packageJson['cursor-cli'] : undefined;
  if (!isCursorRuntimeConfig(entry)) {
    throw new Error(`Cursor runtime metadata missing from ${packageJsonPath}`);
  }
  return entry;
}

const cursorRuntimeConfig = loadCursorRuntimeConfig();
export const CURSOR_RUNTIME_VERSION: string = cursorRuntimeConfig.version;

export function getCursorRuntimeTargetForHost(
  platform: string = process.platform,
  arch: string = process.arch,
): CursorRuntimeTarget | undefined {
  const target = getCursorRuntimeTarget(platform, arch);
  if (!target || !cursorRuntimeConfig.artifacts[target.key]) return undefined;
  return target;
}

export function getCursorRuntimeArtifact(
  platform: string = process.platform,
  arch: string = process.arch,
): CursorRuntimeArtifact | undefined {
  const target = getCursorRuntimeTarget(platform, arch);
  if (!target) return undefined;
  const artifact = cursorRuntimeConfig.artifacts[target.key];
  return artifact
    ? { version: CURSOR_RUNTIME_VERSION, ...artifact }
    : undefined;
}
