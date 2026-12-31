import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  assertWorkerAgentServedSelection,
  providerPlatformFailedError,
  type WorkerAgentServedSelection,
} from '@canopy/core-runtime/node/agent/providers';
import {
  CANOPY_IN_PROCESS_WORKER_TARGET_ID,
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_PROVIDER_IDS,
  WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS,
  type WorkerAgentProviderId,
  type WorkerAgentProviderPlatformGetResult,
} from '@canopy/protocol/canopy-core';

/*
 * Daemon worker-plane provider platform module (CAN-9909):
 * - `worker.agent.provider.platform.get`: answered natively in core-daemon from
 *   the pinned runtime artifacts and platform/architecture checks alone (no
 *   executable lookup, hashing, status read, rollout flag, or Electron round-trip).
 */

/** Grants held by the launching desktop's proven peer for provider platform queries. */
export const WORKER_AGENT_PROVIDERS_CALLER_GRANTS = [
  WORKER_AGENT_GRANTS.read,
] as const;

interface PinnedArtifactManifest {
  readonly artifacts?: Readonly<Record<string, unknown>>;
}

declare const __CANOPY_CURSOR_CLI__: PinnedArtifactManifest | undefined;
declare const __CANOPY_COPILOT_CLI__: PinnedArtifactManifest | undefined;
declare const __CANOPY_OPENCODE_CLI__: PinnedArtifactManifest | undefined;
declare const __CANOPY_ANTIGRAVITY_CLI__: PinnedArtifactManifest | undefined;
declare const __CANOPY_OLLAMA_ENABLED__: boolean | undefined;

const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set([
  'darwin',
  'linux',
  'win32',
]);
const SUPPORTED_ARCHS: ReadonlySet<string> = new Set(['arm64', 'x64']);
const CURSOR_TARGET_KEYS: ReadonlySet<string> = new Set([
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-x64',
  'win32-arm64',
]);

let cachedRootManifest: Readonly<Record<string, unknown>> | null | undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRootManifest(): Readonly<Record<string, unknown>> | null {
  if (cachedRootManifest !== undefined) return cachedRootManifest;
  try {
    const baseDir =
      typeof __dirname === 'string' ? __dirname : import.meta.dirname;
    const raw = readFileSync(
      resolve(baseDir, '../../..', 'package.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    cachedRootManifest = isRecord(parsed) ? parsed : null;
  } catch {
    cachedRootManifest = null;
  }
  return cachedRootManifest;
}

/**
 * Artifact fields the in-process loaders require of a manifest entry
 * (`@canopy/desktop-shared/node/{cursor,copilot,opencode,antigravity}`).
 */
const CURSOR_ARTIFACT_FIELDS = {
  url: 'string',
  sha256: 'string',
  archiveBytes: 'number',
  filesSha256: 'string',
} as const;
const EXECUTABLE_ARTIFACT_FIELDS = {
  url: 'string',
  integrity: 'string',
  archiveBytes: 'number',
  executableSha256: 'string',
} as const;

/**
 * Same shape check the in-process loaders apply to the root manifest entry:
 * a string version (semver for the executable runtimes) and every artifact
 * carrying the typed fields the installer reads.
 */
function isPinnedRuntimeConfig(
  value: unknown,
  fields: Readonly<Record<string, 'string' | 'number'>>,
  semverVersion: boolean,
): value is Required<PinnedArtifactManifest> {
  if (
    !isRecord(value) ||
    typeof value.version !== 'string' ||
    (semverVersion && !/^\d+\.\d+\.\d+$/.test(value.version)) ||
    !isRecord(value.artifacts)
  )
    return false;
  return Object.values(value.artifacts).every(
    (artifact) =>
      isRecord(artifact) &&
      Object.entries(fields).every(
        ([field, type]) => typeof artifact[field] === type,
      ),
  );
}

/**
 * Build-injected metadata is trusted as the in-process loaders trust it; the
 * source-mode manifest fallback must pass their shape check, and like them a
 * missing or malformed entry fails the read instead of reporting unsupported.
 */
function artifactsRecord(
  injected: PinnedArtifactManifest | undefined,
  manifestKey: string,
  fields: Readonly<Record<string, 'string' | 'number'>>,
  semverVersion: boolean,
): Readonly<Record<string, unknown>> {
  if (injected !== undefined) {
    return isRecord(injected) && isRecord(injected.artifacts)
      ? injected.artifacts
      : {};
  }
  const entry = readRootManifest()?.[manifestKey];
  if (!isPinnedRuntimeConfig(entry, fields, semverVersion))
    throw new Error(`The ${manifestKey} runtime metadata is missing.`);
  return entry.artifacts;
}

function hasPinnedArtifact(
  artifacts: Readonly<Record<string, unknown>>,
  key: string,
): boolean {
  return (
    Object.prototype.hasOwnProperty.call(artifacts, key) &&
    artifacts[key] !== undefined &&
    artifacts[key] !== null
  );
}

/** Fixed provider order, no repeats, so clients can compare answers. */
function orderedProviderIds(
  providerIds: readonly WorkerAgentProviderId[],
): WorkerAgentProviderId[] {
  let previous = -1;
  for (const providerId of providerIds) {
    const index = WORKER_AGENT_PROVIDER_IDS.indexOf(providerId);
    if (index <= previous)
      throw providerPlatformFailedError(
        new Error('Platform support is out of order or repeats a provider.'),
      );
    previous = index;
  }
  return [...providerIds];
}

/**
 * Providers this worker's platform can run, from pinned runtime artifacts and
 * platform checks alone, in canonical `WORKER_AGENT_PROVIDER_IDS` order.
 */
export function readDaemonProviderPlatformSupport(
  platform: string,
  arch: string = process.arch,
): WorkerAgentProviderId[] {
  const key = `${platform}-${arch}`;
  const validPlatformArch =
    SUPPORTED_PLATFORMS.has(platform) && SUPPORTED_ARCHS.has(arch);
  const ollamaEnabled =
    (typeof __CANOPY_OLLAMA_ENABLED__ !== 'boolean' ||
      __CANOPY_OLLAMA_ENABLED__) &&
    SUPPORTED_PLATFORMS.has(platform);

  const cursorArtifacts = artifactsRecord(
    typeof __CANOPY_CURSOR_CLI__ !== 'undefined'
      ? __CANOPY_CURSOR_CLI__
      : undefined,
    'cursor-cli',
    CURSOR_ARTIFACT_FIELDS,
    false,
  );
  const copilotArtifacts = artifactsRecord(
    typeof __CANOPY_COPILOT_CLI__ !== 'undefined'
      ? __CANOPY_COPILOT_CLI__
      : undefined,
    'copilot-cli',
    EXECUTABLE_ARTIFACT_FIELDS,
    true,
  );
  const antigravityArtifacts = artifactsRecord(
    typeof __CANOPY_ANTIGRAVITY_CLI__ !== 'undefined'
      ? __CANOPY_ANTIGRAVITY_CLI__
      : undefined,
    'antigravity-cli',
    EXECUTABLE_ARTIFACT_FIELDS,
    true,
  );
  const opencodeArtifacts = artifactsRecord(
    typeof __CANOPY_OPENCODE_CLI__ !== 'undefined'
      ? __CANOPY_OPENCODE_CLI__
      : undefined,
    'opencode-cli',
    EXECUTABLE_ARTIFACT_FIELDS,
    true,
  );

  const supported: Readonly<Record<WorkerAgentProviderId, boolean>> = {
    claude: true,
    codex: true,
    ollama: ollamaEnabled,
    cursor:
      CURSOR_TARGET_KEYS.has(key) && hasPinnedArtifact(cursorArtifacts, key),
    copilot: validPlatformArch && hasPinnedArtifact(copilotArtifacts, key),
    antigravity:
      validPlatformArch && hasPinnedArtifact(antigravityArtifacts, key),
    opencode: validPlatformArch && hasPinnedArtifact(opencodeArtifacts, key),
  };

  return WORKER_AGENT_PROVIDER_IDS.filter(
    (providerId) => supported[providerId],
  );
}

/** Host port for native `worker.agent.provider.platform.get`. */
export interface WorkerAgentProviderPlatformHost extends WorkerAgentServedSelection {
  platformSupport(
    context: CanopyHandlerContext,
  ): Promise<readonly WorkerAgentProviderId[]>;
}

export interface DaemonAgentProvidersOverrides {
  readonly providerHost?: WorkerAgentProviderPlatformHost;
}

export interface DaemonAgentProvidersOptions extends DaemonAgentProvidersOverrides {
  readonly authorityId: string;
  readonly os: PlatformOperatingSystem;
  readonly arch?: string;
}

const WORKER_AGENT_PROVIDER_PLATFORM_QUERY_DEFINITIONS = {
  'worker.agent.provider.platform.get':
    WORKER_AGENT_PROVIDER_QUERY_DEFINITIONS[
      'worker.agent.provider.platform.get'
    ],
};

/**
 * Composes native `worker.agent.provider.platform.get` on the daemon's worker
 * plane (CAN-9909).
 */
export function createDaemonAgentProvidersModule(
  options: DaemonAgentProvidersOptions,
): RuntimeModule {
  const { authorityId, os } = options;
  const arch = options.arch ?? process.arch;

  const platformHost: WorkerAgentProviderPlatformHost =
    options.providerHost ?? {
      authorityId,
      targetId: CANOPY_IN_PROCESS_WORKER_TARGET_ID,
      platformSupport: () =>
        Promise.resolve(readDaemonProviderPlatformSupport(os, arch)),
    };

  return defineRuntimeModule({
    name: 'worker.agent.providers',
    plane: 'worker',
    definitions: {
      queries: WORKER_AGENT_PROVIDER_PLATFORM_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'worker.agent.provider.platform.get': async (
          params,
          context,
        ): Promise<WorkerAgentProviderPlatformGetResult> => {
          assertWorkerAgentServedSelection(params.scope, platformHost);
          let providerIds: readonly WorkerAgentProviderId[];
          try {
            providerIds = await platformHost.platformSupport(context);
          } catch (error) {
            if (error instanceof CanopyOperationError) throw error;
            throw providerPlatformFailedError(error);
          }
          return {
            authorityId: platformHost.authorityId,
            targetId: platformHost.targetId,
            providerIds: orderedProviderIds(providerIds),
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
