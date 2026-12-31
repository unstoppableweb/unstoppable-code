import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import type {
  DetectedMcpServerInfo,
  McpServerIndexEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  InstalledItemSnapshotEntry,
  InstalledItemStatus,
} from '@canopy/protocol/installed-items';
import { aggregateInstalledItemStatus } from '@canopy/protocol/installed-items';
import type { InstalledItemSnapshotState } from '@canopy/ui-shared';
import {
  mcpAuthConnectLabel,
  mcpRequirementUnknown,
} from '@canopy/ui-shared/lib/mcp-card-display';

/**
 * Whether agents can reach Linear through its MCP server, and which server
 * answers for it:
 *
 * - `connected`: a server is on and signed in (or needs no sign-in).
 * - `sign-in`: a server is on but needs the person to sign in.
 * - `off`: a server is installed but turned off.
 * - `missing`: no Linear server is installed.
 * - `unknown`: not read yet, or the read failed.
 *
 * `server` is the server a Manage button opens; `null` when only the
 * installed-item snapshot named it.
 */
export type LinearAgentAccess =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'missing' }
  | { readonly kind: 'off'; readonly server: DetectedMcpServerInfo | null }
  | { readonly kind: 'sign-in'; readonly server: DetectedMcpServerInfo }
  | { readonly kind: 'connected'; readonly server: DetectedMcpServerInfo };

/** The curated catalog key of Linear's MCP server. */
export const LINEAR_CURATED_KEY = 'linear';

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * The names Linear's server goes by once case and separators are dropped:
 * the curated server and the Linear plugin (`linear`), and the usual names a
 * person gives it ("Linear App", "linear-mcp").
 */
const LINEAR_NAMES: ReadonlySet<string> = new Set([
  'linear',
  'linearapp',
  'linearmcp',
]);

/**
 * Names Linear: an exact match on those names, so a server that only
 * starts with "linear" ("linear-algebra") isn't taken for it. A heuristic
 * for servers added by hand; a curated server is matched by its key.
 */
function namesLinear(...names: readonly (string | undefined)[]): boolean {
  return names.some(
    (name) => name !== undefined && LINEAR_NAMES.has(normalized(name)),
  );
}

/** A saved server that is Linear's: the curated one or one named for it. */
export function isLinearIndexEntry(entry: McpServerIndexEntry): boolean {
  return entry.curatedKey === LINEAR_CURATED_KEY || namesLinear(entry.name);
}

function isLinearServer(server: DetectedMcpServerInfo): boolean {
  return (
    server.curatedKey === LINEAR_CURATED_KEY ||
    namesLinear(server.serverName, server.displayName)
  );
}

function isLinearPluginEntry(entry: InstalledItemSnapshotEntry): boolean {
  return entry.target.kind === 'plugin' && namesLinear(entry.target.pluginName);
}

/**
 * The selections that bring every Linear server on this computer: each
 * configuration of a saved Linear server (an account-scoped one is a saved
 * server too), each account connection the snapshot selects for one, and
 * each installed Linear plugin.
 */
export function linearServerSelections(
  index: readonly McpServerIndexEntry[],
  snapshot: InstalledItemSnapshotState,
): ChatTabPluginSelections {
  const linearIds = new Set(
    index.filter(isLinearIndexEntry).map((entry) => entry.id),
  );
  const refs = new Map<string, { serverId: string; configId: string }>();
  const addRef = (serverId: string, configId: string): void => {
    refs.set(JSON.stringify([serverId, configId]), { serverId, configId });
  };
  for (const entry of index)
    if (linearIds.has(entry.id))
      for (const config of entry.configs) addRef(entry.id, config.id);
  const items = snapshot.kind === 'ready' ? snapshot.snapshot.items : [];
  for (const entry of items) {
    const ref = entry.target.kind === 'account-mcp' ? entry.selectionRef : null;
    // A connection to a server this computer hasn't saved yet names the
    // server by its id alone; a Linear one may be saved under its name.
    if (ref && (linearIds.has(ref.serverId) || namesLinear(ref.serverId)))
      addRef(ref.serverId, ref.configId);
  }
  const pluginRefs = items.flatMap((entry) =>
    entry.target.kind === 'plugin' && isLinearPluginEntry(entry)
      ? [
          {
            marketplaceId: entry.target.marketplaceId,
            pluginName: entry.target.pluginName,
          },
        ]
      : [],
  );
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs,
    mcpServerRefs: [...refs.values()],
  };
}

/**
 * What the Linear read depends on in the snapshot: its MCP servers and
 * connections (a Linear one may be saved under any id) and the Linear
 * plugins, with their status. A refresh that changes none of them (a
 * preference saved, another plugin turned on) keeps the same key, so the
 * Settings row doesn't read the servers again.
 */
export function linearReadKey(snapshot: InstalledItemSnapshotState): string {
  if (snapshot.kind !== 'ready') return snapshot.kind;
  return JSON.stringify(
    snapshot.snapshot.items.flatMap((entry) =>
      entry.target.kind === 'mcp-server' ||
      entry.target.kind === 'mcp-config' ||
      entry.target.kind === 'account-mcp' ||
      isLinearPluginEntry(entry)
        ? [[entry.target, entry.selectionRef ?? null, entry.status]]
        : [],
    ),
  );
}

/** Signed in, or a server that needs no sign-in. A token that renews on its own counts. */
function signedIn(server: DetectedMcpServerInfo): boolean {
  return (
    mcpAuthConnectLabel(server.authStatus, server.canRefresh) === undefined &&
    !mcpRequirementUnknown(server)
  );
}

function pluginTurnedOff(
  server: DetectedMcpServerInfo,
  snapshot: InstalledItemSnapshotState,
): boolean {
  if (server.source !== 'plugin' || snapshot.kind !== 'ready') return false;
  return snapshot.snapshot.items.some(
    (entry) =>
      entry.target.kind === 'plugin' &&
      entry.target.marketplaceId === server.marketplaceId &&
      normalized(entry.target.pluginName) ===
        normalized(server.pluginName ?? '') &&
      entry.status === 'disabled',
  );
}

/**
 * Linear's agent access from the Linear servers this computer resolves
 * (`servers`, `null` until read or when the read failed) and the
 * installed-item snapshot, which says whether a plugin is turned off.
 */
export function linearAgentAccess(
  servers: readonly DetectedMcpServerInfo[] | null,
  snapshot: InstalledItemSnapshotState,
): LinearAgentAccess {
  if (servers === null) return { kind: 'unknown' };
  const linear = servers.filter(isLinearServer);
  const on = linear.filter(
    (server) => server.enabled && !pluginTurnedOff(server, snapshot),
  );
  const connected = on.find(signedIn);
  if (connected) return { kind: 'connected', server: connected };
  const [needsSignIn] = on;
  if (needsSignIn) return { kind: 'sign-in', server: needsSignIn };
  const [off] = linear;
  if (off) return { kind: 'off', server: off };
  // A Linear plugin that brings no server this computer resolves.
  if (snapshot.kind !== 'ready') return { kind: 'unknown' };
  const pluginStatuses = snapshot.snapshot.items
    .filter(isLinearPluginEntry)
    .map((entry) => entry.status)
    .filter((status): status is InstalledItemStatus => status !== null);
  const pluginStatus = aggregateInstalledItemStatus(pluginStatuses);
  if (pluginStatus === null) return { kind: 'missing' };
  // A plugin that is on but whose server didn't resolve: its state isn't
  // known, so the row doesn't claim it's missing.
  return pluginStatus === 'disabled'
    ? { kind: 'off', server: null }
    : { kind: 'unknown' };
}
