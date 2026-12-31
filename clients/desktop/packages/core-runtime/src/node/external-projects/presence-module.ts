import { join } from 'node:path';
import {
  CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS,
  type CoreWorkspaceExternalProviderPresence,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { readNodeW5File } from '../w5/file-store';
import { createW5RecordImageReaders } from '../w5/record-image-repositories';
import type { WorkspaceConfigNormalizer } from '../workspace/workspace-config-normalizer';
import { collectExcludedRoots } from './excluded-roots';
import { detectProviderStorePresenceByProvider } from './provider-presence';

export const EXTERNAL_PROVIDER_PRESENCE_TTL_MS = 5 * 60 * 1000;

type WorkspaceConfigReader = Pick<
  WorkspaceConfigNormalizer,
  'normalizeWorkspaceConfig'
>;

export function createCoworkExternalFolderReader(options: {
  readonly dataRoot: string;
  readonly normalizer: WorkspaceConfigReader;
}): () => Promise<string[]> {
  const readers = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  });
  const manifests = readers.manifest();
  const index = readers.index(() => undefined);
  return async () => {
    try {
      const snapshot = await index.readStored();
      if (snapshot.authority !== 'ok') return [];
      const folders: string[] = [];
      for (const entry of snapshot.entries) {
        if (entry.type !== 'cowork') continue;
        const read = await manifests.read(entry.id);
        if (read.authority !== 'ok') continue;
        const detail = options.normalizer.normalizeWorkspaceConfig(read);
        if (detail.authority !== 'ok') continue;
        const { externalPath } = detail.config;
        if (externalPath) folders.push(externalPath);
      }
      return folders;
    } catch {
      return [];
    }
  };
}

export interface ExternalProviderPresenceOptions {
  readonly dataRoot: string;
  readonly ownDataRoots: readonly string[];
  readonly ownOpenCodeDataDirs: readonly string[];
  readonly ownOriginators: readonly string[];
  readonly excludeTemporaryRoots: boolean;
  readonly normalizer: WorkspaceConfigReader;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

export function createExternalProviderPresenceReader(
  options: ExternalProviderPresenceOptions,
): () => Promise<CoreWorkspaceExternalProviderPresence> {
  const now = options.now ?? Date.now;
  const coworkFolders = createCoworkExternalFolderReader(options);
  let cache: {
    value: CoreWorkspaceExternalProviderPresence;
    checkedAt: number;
  } | null = null;
  let inFlight: Promise<CoreWorkspaceExternalProviderPresence> | null = null;
  const probe = async (): Promise<CoreWorkspaceExternalProviderPresence> =>
    detectProviderStorePresenceByProvider({
      excludedRoots: await collectExcludedRoots({
        dataRoots: options.ownDataRoots,
        excludeTemporaryRoots: options.excludeTemporaryRoots,
      }),
      extraExcludedRoots: await coworkFolders(),
      ownOriginators: options.ownOriginators,
      ownOpenCodeDataDirs: options.ownOpenCodeDataDirs,
      ...(options.env && { env: options.env }),
    });
  return () => {
    if (cache && now() - cache.checkedAt < EXTERNAL_PROVIDER_PRESENCE_TTL_MS)
      return Promise.resolve(cache.value);
    if (inFlight) return inFlight;
    inFlight = probe()
      .then((value) => {
        cache = { value, checkedAt: now() };
        return value;
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}

export function createCoreExternalProviderPresenceModule(
  options: ExternalProviderPresenceOptions,
): RuntimeModule {
  const read = createExternalProviderPresenceReader(options);
  return defineRuntimeModule({
    name: 'core.workspace.externalProviderPresence',
    plane: 'core',
    definitions: {
      queries: CORE_WORKSPACE_EXTERNAL_PROVIDER_PRESENCE_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    handlers: {
      queries: {
        'core.workspace.externalProviderPresence.get': async () => {
          const providers = await read();
          return {
            providerStoresPresent: Object.values(providers).some(Boolean),
            providers,
          };
        },
      },
      instructions: {},
      streams: {},
    },
  });
}
