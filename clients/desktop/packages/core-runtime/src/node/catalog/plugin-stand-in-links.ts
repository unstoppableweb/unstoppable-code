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

// ---------------------------------------------------------------------------
// The publisher's MCP server standing in for a plugin's ChatGPT app (CAN-6818;
// the renderer sends a candidate with an Add). Portable since CAN-9911: the
// core daemon writes the link file with the install records; Electron main
// only reads it for the rows it serves.
//
// After one Add records a plugin for every harness (CAN-6816), each harness
// where its ChatGPT app doesn't run is checked: when the copy that harness's
// session reads bundles an MCP server on the candidate's host (read from the
// installed copy itself), the publisher's server already loads there and the
// row says so. Nothing is installed or written to a harness or an MCP server;
// only the link file (`plugin-stand-ins.json`) changes. A harness without one
// reads "ChatGPT app only.".
// ---------------------------------------------------------------------------

/** The link file's name under the data root. */
export const PLUGIN_STAND_INS_FILE = 'plugin-stand-ins.json';

/** A newer app wrote the link file; this one only reads around it. */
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

/** A reader of the link file, for a process that never writes it. */
export function createPluginStandInReader(
  filePath: () => string,
): PluginStandInReader {
  return createHarnessInstallRecordReader({
    path: filePath,
    collection: 'items',
    parse: parsePluginStandInLink,
  });
}

/**
 * The host of one bundled MCP declaration as a session loads it, or
 * `undefined` when the session does not load it as an http server: the
 * plugin resolver starts a declaration with a `command` as stdio, skips one
 * the manifest turns off (`enabled: false`), and loads a `url` only with no
 * type or `type: "http"`. A URL it can't parse (an unexpanded placeholder)
 * has no host.
 */
export function sessionHttpMcpHost(
  server: Readonly<Record<string, unknown>>,
): string | undefined {
  if (server.enabled === false) return undefined;
  if (typeof server.command === 'string') return undefined;
  if (typeof server.url !== 'string') return undefined;
  // As the resolver reads it: any falsy type is no type.
  if (Boolean(server.type) && server.type !== 'http') return undefined;
  return standInEndpointHost(server.url);
}

/**
 * Whether the copy a harness's recorded state reads (as `harnessCopy` picks
 * it) loads an MCP server on `host`: installed there, MCP servers not left
 * out, and the installed copy bundling a server on that host.
 */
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

/**
 * The harnesses where the plugin's ChatGPT app doesn't run and its own
 * installed copy loads an MCP server on the candidate's host.
 */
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

/**
 * The link writer's hooks for one Add, Try again and a sync, with the
 * removals it has seen, per link key: an install, Try again or sync that
 * started before one never writes a link after it. `log` hears what a
 * failed refresh could not record. Forget reports disk confirmation.
 */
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
        // The row then shows the plugin's own note for that harness.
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

/**
 * The stand-ins served with a plugin's record, worked out from that record
 * and the plugin as its sessions find it now, with the link's candidate:
 * the stored harness list is only the last result, never trusted on its
 * own, so a write that raced another can't hide or claim a harness. Without
 * the plugin as it is now, nothing is claimed. Never saved.
 */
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
