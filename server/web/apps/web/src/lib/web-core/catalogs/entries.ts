// ---------------------------------------------------------------------------
// Web core catalog entries (CAN-4161).
//
// Projects the hosted model and capability catalogs onto
// `core.catalog.snapshot.get` entries, and selections onto the same entry ids,
// so a client reads one closed catalog whichever core serves it. The hosted
// catalogs keep no per-entry history: entries carry revision 0 and the
// snapshot's time, and the snapshot revision is a hash of its entries.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  CatalogEntrySchema,
  mcpServerEntryId,
  modelEntryId,
  pluginEntryId,
  skillEntryId,
  type CatalogEntry,
  type CatalogPluginHarness,
  type CatalogPluginHarnesses,
} from '@canopy/protocol/canopy-core';
import {
  remoteControlCatalogEntryBlocker,
  type RemoteControlPluginCatalog,
  type RemoteControlPluginCatalogMcpServer,
} from '@canopy/protocol/remote-control/shell';
import type { CloudModelCatalogResponse } from '@/lib/cloud/model-catalog';
import { parseHarnessCompatibility } from '@canopy/protocol/plugins';
import {
  CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from '@/lib/capabilities/capability-catalog-service';

export {
  modelEntryId,
  skillEntryId,
  pluginEntryId,
  mcpServerEntryId,
  collectionEntryId,
  selectionEntryIds,
} from '@canopy/protocol/canopy-core';

/** A deterministic non-negative revision for a JSON value: 52 safe bits. */
export function contentRevision(value: unknown): number {
  return Number.parseInt(
    createHash('sha256')
      .update(JSON.stringify(value))
      .digest('hex')
      .slice(0, 13),
    16,
  );
}

/** `text` within `max` UTF-16 units, never splitting a surrogate pair. */
function clip(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

/**
 * An entry's name and description, clipped to the schema: they come from
 * user and marketplace content, and one oversized row would fail the snapshot.
 */
const labels = (
  name: string,
  description: string,
): Pick<CatalogEntry, 'name' | 'description'> => ({
  name: clip(name, CatalogEntrySchema.shape.name.maxLength),
  description: clip(
    description,
    CatalogEntrySchema.shape.description.maxLength,
  ),
});

const sourceLabel = (
  label: string | undefined,
): Pick<CatalogEntry, 'sourceLabel'> =>
  label
    ? { sourceLabel: clip(label, CatalogEntrySchema.shape.name.maxLength) }
    : {};

/** A harness the cloud runtime doesn't run. */
const UNSUPPORTED_HARNESS: CatalogPluginHarness = {
  supported: false,
  enabled: true,
  installed: false,
  members: [],
};

/**
 * The cloud runtime runs Claude and Codex and installs a plugin on demand, so
 * a plugin it supports there counts as installed. The catalog lists plugins
 * without their skills and commands. The other harnesses run on the desktop
 * only, and an explicit false keeps a client from reading them as unknown.
 */
const cloudHarnesses = (plugin: {
  claudeSupported: boolean;
  codexSupported: boolean;
}): CatalogPluginHarnesses => ({
  claude: {
    supported: plugin.claudeSupported,
    enabled: true,
    installed: true,
    members: [],
  },
  codex: {
    supported: plugin.codexSupported,
    enabled: true,
    installed: true,
    members: [],
  },
  ollama: UNSUPPORTED_HARNESS,
  copilot: UNSUPPORTED_HARNESS,
  opencode: UNSUPPORTED_HARNESS,
  // Google subscription chats run only on the desktop.
  antigravity: UNSUPPORTED_HARNESS,
});

type Stamped = Pick<CatalogEntry, 'revision' | 'createdAt' | 'updatedAt'>;
const stamp = (at: string): Stamped => ({
  revision: 0,
  createdAt: at,
  updatedAt: at,
});

export function modelEntries(
  catalog: CloudModelCatalogResponse,
  at: string,
): CatalogEntry[] {
  return catalog.models.map((model) => ({
    entryId: modelEntryId(model.id),
    kind: 'model',
    ...labels(model.label, model.description ?? ''),
    source: 'remote',
    content: {
      kind: 'model',
      providerId: model.provider ?? 'unknown',
      modelName: model.gatewayId ?? model.id,
      contextWindow: model.contextWindow ?? null,
      capabilities: [],
      ...(model.harness === undefined ? {} : { harness: model.harness }),
      ...(model.thinkingLevels === undefined
        ? {}
        : { thinkingLevels: [...model.thinkingLevels] }),
      ...(model.fastModeSupported === undefined
        ? {}
        : { fastMode: model.fastModeSupported }),
    },
    // A locked model is listed so the picker can offer the upgrade.
    availability:
      model.libraryEligibility === 'locked' ? 'disabled' : 'available',
    ...stamp(at),
  }));
}

function mcpAvailability(
  server: RemoteControlPluginCatalogMcpServer,
): CatalogEntry['availability'] {
  if (server.connectionState === 'desktop_only') return 'incompatible';
  if (server.connectionEnabled === false) return 'disabled';
  if (
    server.connectionState === 'reauth_required' ||
    // The producer bundles no unconnected account server, credentials or not.
    server.connectionState === 'not_connected' ||
    // Without account connections the catalog marks such servers in their
    // description, and the bundle producer skips them.
    server.description.endsWith(CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX)
  )
    return 'auth_required';
  return 'available';
}

/** A ref part the schema accepts; a ref with any other part is not sent. */
const refPart = (value: string): boolean =>
  value.length >= 1 && value.length <= 512;

/** The entry's selection ref, when every part fits the schema (CAN-5972). */
function selectionRef<T extends Record<string, string>>(
  ref: T,
): { selectionRef: T } | Record<string, never> {
  return Object.values(ref).every(refPart) ? { selectionRef: ref } : {};
}

export function capabilityEntries(
  catalog: RemoteControlPluginCatalog,
  at: string,
  /**
   * Whether the caller reads `core.catalog.snapshot.get` revision 3, the
   * first whose `mcp_server` entries may carry `servedBy` (CAN-6659).
   */
  options: { readonly servedBy: boolean; readonly compatibility?: boolean } = {
    servedBy: false,
  },
): CatalogEntry[] {
  // The unified rows the cloud picker blocks by; their plugin ids are ours.
  const unified = new Map(
    (catalog.entries ?? []).map((entry) => [entry.id, entry]),
  );
  const pluginBlocked = (id: string) => {
    const entry = unified.get(id);
    return (
      entry !== undefined && remoteControlCatalogEntryBlocker(entry) !== null
    );
  };
  return [
    ...catalog.skills.map(
      (skill): CatalogEntry => ({
        ...(options.compatibility
          ? {
              harnessCompatibility: parseHarnessCompatibility(
                skill.harnessCompatibility,
              ),
            }
          : {}),
        entryId: skillEntryId(skill),
        kind: 'skill',
        ...labels(skill.name, skill.description),
        ...sourceLabel(skill.source),
        source:
          skill.builtIn === true
            ? 'bundled'
            : skill.sourceId === CLOUD_CUSTOM_SKILL_SOURCE_ID
              ? 'user'
              : 'remote',
        // The catalog lists skills without their bodies.
        content: {
          kind: 'skill',
          entrypoint: null,
          ...selectionRef({
            sourceId: skill.sourceId,
            skillName: skill.skillName,
          }),
        },
        availability: 'available',
        ...stamp(at),
      }),
    ),
    ...catalog.plugins.map(
      (plugin): CatalogEntry => ({
        ...(options.compatibility
          ? {
              harnessCompatibility: parseHarnessCompatibility(
                plugin.harnessCompatibility,
              ),
            }
          : {}),
        entryId: pluginEntryId(plugin),
        kind: 'plugin',
        ...labels(plugin.name, plugin.description),
        ...sourceLabel(plugin.marketplaceName),
        source: 'remote',
        content: {
          kind: 'plugin',
          manifest: {
            name: plugin.pluginName,
            version: '',
            capabilities: [],
            dependencies: [],
            providerSupport: {
              claude: plugin.claudeSupported,
              codex: plugin.codexSupported,
            },
          },
          harnesses: cloudHarnesses(plugin),
          ...selectionRef({
            marketplaceId: plugin.marketplaceId,
            pluginName: plugin.pluginName,
          }),
        },
        availability:
          (plugin.claudeSupported || plugin.codexSupported) &&
          !pluginBlocked(pluginEntryId(plugin))
            ? 'available'
            : 'incompatible',
        ...stamp(at),
      }),
    ),
    ...catalog.mcpServers.map(
      (server): CatalogEntry => ({
        ...(options.compatibility
          ? {
              harnessCompatibility: parseHarnessCompatibility(
                server.harnessCompatibility,
              ),
            }
          : {}),
        entryId: mcpServerEntryId(server),
        kind: 'mcp_server',
        ...labels(server.serverName, server.description),
        ...sourceLabel(server.serverName),
        source: 'remote',
        content: {
          kind: 'mcp_server',
          transport: server.transport === 'command' ? 'stdio' : 'http',
          commandRef: null,
          // The bundle reaches a server through a private proxy route only.
          url: null,
          authIntegrationId: server.connectionId ?? null,
          ...(server.connectionState === undefined
            ? {}
            : { connectionState: server.connectionState }),
          ...(server.enabledTools === undefined
            ? {}
            : { enabledTools: server.enabledTools }),
          ...(server.servedBy === undefined || !options.servedBy
            ? {}
            : {
                servedBy: {
                  ...server.servedBy,
                  label: clip(server.servedBy.label, 256),
                },
              }),
          ...(server.configName
            ? {
                configName: clip(
                  server.configName,
                  CatalogEntrySchema.shape.name.maxLength,
                ),
              }
            : {}),
          ...selectionRef({
            serverId: server.serverId,
            configId: server.configId,
          }),
        },
        availability: mcpAvailability(server),
        ...stamp(at),
      }),
    ),
    // `catalog.collections` stays empty: the bundle producer cannot resolve
    // collection selections yet (see `buildCapabilityCatalog`).
  ];
}
