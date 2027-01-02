import {
  PLUGIN_STAND_IN_LINK_VERSION,
  chatGptAppMissingHarnesses,
  parsePluginStandInLink,
  standInEndpointHost,
  type HarnessCompatibilityHarness,
  type ItemHarnessInstalls,
  type ItemHarnessStandIn,
  type PluginStandInCandidate,
  type PluginStandInLink,
} from '@canopy/protocol/plugins';
import {
  createHarnessInstallRecordReader,
  createHarnessInstallRecordStore,
  type HarnessInstallRecordReader,
  type HarnessInstallRecordStore,
  type HarnessInstallStoreDisk,
} from './harness-install-record-store';
import {
  harnessCopy,
  type ItemStandInHooks,
  type StagedPlugin,
} from './plugin-harness-install';

export const PLUGIN_STAND_INS_FILE = 'plugin-stand-ins.json';

export class PluginStandInsNewerError extends Error {
  constructor() {
    super('A newer version of the app saved these stand-in records.');
    this.name = 'PluginStandInsNewerError';
  }
}

export type PluginStandInStore = HarnessInstallRecordStore<PluginStandInLink>;
export type PluginStandInReader = HarnessInstallRecordReader<PluginStandInLink>;

export function createPluginStandInStore(
  filePath: () => string,
  disk: HarnessInstallStoreDisk,
): PluginStandInStore {
  return createHarnessInstallRecordStore({
    path: filePath,
    collection: 'items',
    parse: parsePluginStandInLink,
    newerError: () => new PluginStandInsNewerError(),
    disk,
  });
}

export function createPluginStandInReader(
  filePath: () => string,
): PluginStandInReader {
  return createHarnessInstallRecordReader({
    path: filePath,
    collection: 'items',
    parse: parsePluginStandInLink,
  });
}

export function sessionHttpMcpHost(
  server: Readonly<Record<string, unknown>>,
): string | undefined {
  if (server.enabled === false) return undefined;
  if (typeof server.command === 'string') return undefined;
  if (typeof server.url !== 'string') return undefined;
  if (Boolean(server.type) && server.type !== 'http') return undefined;
  return standInEndpointHost(server.url);
}

function readsOwnMcpOnHost(
  staged: StagedPlugin,
  record: ItemHarnessInstalls,
  harness: HarnessCompatibilityHarness,
  host: string,
): boolean {
  const state = record.harnesses[harness];
  if (state?.status !== 'installed') return false;
  if (state.leftOut?.includes('mcpServers') === true) return false;
  const provider = harnessCopy(staged, harness, state.via)?.provider;
  if (provider !== 'claude' && provider !== 'codex') return false;
  return (staged.mcpHosts?.[provider] ?? []).includes(host);
}

export function pluginStandInHarnesses(
  staged: StagedPlugin,
  record: ItemHarnessInstalls,
  candidate: PluginStandInCandidate,
): HarnessCompatibilityHarness[] {
  const host = standInEndpointHost(candidate.endpoint);
  if (host === undefined) return [];
  return chatGptAppMissingHarnesses(staged.compatibility).filter((harness) =>
    readsOwnMcpOnHost(staged, record, harness, host),
  );
}

export interface PluginStandInDeps {
  readonly store: PluginStandInStore;
  readonly now: () => string;
}

export function createPluginStandInHooks(
  deps: PluginStandInDeps,
  log: (message: string) => void,
): ItemStandInHooks {
  const removals = new Map<string, number>();
  const removal = (key: string): number => removals.get(key) ?? 0;
  const refresh = async (
    key: string,
    record: ItemHarnessInstalls,
    staged: StagedPlugin,
    candidate: PluginStandInCandidate | undefined,
    token: number,
  ): Promise<void> => {
    if (removal(key) !== token) return;
    if (chatGptAppMissingHarnesses(staged.compatibility).length === 0) return;
    const stored = (await deps.store.read())[key];
    const chosen = candidate ?? stored?.candidate;
    if (chosen === undefined) return;
    const harnesses = pluginStandInHarnesses(staged, record, chosen);
    const now = deps.now();
    await deps.store.update(key, (latest) =>
      removal(key) !== token
        ? latest
        : {
            version: PLUGIN_STAND_IN_LINK_VERSION,
            candidate: chosen,
            harnesses,
            createdAt: latest?.createdAt ?? now,
            updatedAt: now,
          },
    );
  };
  return {
    begin: removal,
    afterInstall: async (key, record, staged, candidate, token) => {
      try {
        await refresh(key, record, staged, candidate, token);
      } catch (error) {
        log(
          `Could not record a ChatGPT app's stand-in: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
    forget: async (key) => {
      removals.set(key, removal(key) + 1);
      return deps.store.remove(key);
    },
  };
}

export function servedStandIns(
  record: ItemHarnessInstalls,
  link: PluginStandInLink,
  staged: StagedPlugin | undefined,
): Partial<Record<HarnessCompatibilityHarness, ItemHarnessStandIn>> {
  const served: Partial<
    Record<HarnessCompatibilityHarness, ItemHarnessStandIn>
  > = {};
  if (staged === undefined) return served;
  for (const harness of pluginStandInHarnesses(staged, record, link.candidate))
    served[harness] = { name: link.candidate.name };
  return served;
}
