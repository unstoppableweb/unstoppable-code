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

export function contentRevision(value: unknown): number {
  return Number.parseInt(
    createHash('sha256')
      .update(JSON.stringify(value))
      .digest('hex')
      .slice(0, 13),
    16,
  );
}

function clip(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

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

const UNSUPPORTED_HARNESS: CatalogPluginHarness = {
  supported: false,
  enabled: true,
  installed: false,
  members: [],
};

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
    server.connectionState === 'not_connected' ||
    server.description.endsWith(CAPABILITY_CATALOG_AUTH_REQUIRED_SUFFIX)
  )
    return 'auth_required';
  return 'available';
}

const refPart = (value: string): boolean =>
  value.length >= 1 && value.length <= 512;

function selectionRef<T extends Record<string, string>>(
  ref: T,
): { selectionRef: T } | Record<string, never> {
  return Object.values(ref).every(refPart) ? { selectionRef: ref } : {};
}

export function capabilityEntries(
  catalog: RemoteControlPluginCatalog,
  at: string,
  options: { readonly servedBy: boolean; readonly compatibility?: boolean } = {
    servedBy: false,
  },
): CatalogEntry[] {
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
    ...catalog.skills.map((skill): CatalogEntry => ({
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
    })),
    ...catalog.plugins.map((plugin): CatalogEntry => ({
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
    })),
    ...catalog.mcpServers.map((server): CatalogEntry => ({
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
    })),
  ];
}
