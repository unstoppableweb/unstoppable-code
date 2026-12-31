import {
  isDesktopInventoryPausedReason,
  parseWorktreeInventoryScopeKey,
  type DesktopInventoryDeviceSummary,
  type DesktopInventoryKind,
  type DesktopInventoryRelayMatch,
} from '@canopy/protocol/desktop-inventory';
import {
  isDeviceId,
  isDeviceRelayInstallId,
} from '@canopy/protocol/device-relay';
import {
  InstalledItemSnapshotSchema,
  type InstalledItemSnapshot,
} from '@canopy/protocol/installed-items';
import type {
  RemoteControlCollectionsListResult,
  RemoteControlMcpListServersResult,
  RemoteControlPipelineListResult,
  RemoteControlPipelineSummary,
  RemoteControlPluginsListMarketplacesResult,
  RemoteControlSkillsListResult,
} from '@canopy/protocol/remote-control/shell';
import { isSharedPipelineRow } from '@canopy/protocol/pipelines';
import { backendApiUrl } from '@/lib/backend-api/base';
import { DESKTOP_INVENTORY_PATH } from '@/lib/first-screen/first-screen-paths';
import {
  parseCollectionsListResult,
  parseMarketplacesListResult,
  parseMcpServersListResult,
  parsePipelinesListResult,
  parseSkillsListResult,
} from './inventory-result-parsers';

export interface SyncedWorktreePipelines {
  workspaceLocalId: string;
  worktreeLocalId: string;
  result: RemoteControlPipelineListResult;
}

export interface SyncedDesktopInventory {
  device: DesktopInventoryDeviceSummary | null;
  relayMatch?: DesktopInventoryRelayMatch;
  marketplaces: RemoteControlPluginsListMarketplacesResult | null;
  skills: RemoteControlSkillsListResult | null;
  mcpServers: RemoteControlMcpListServersResult | null;
  collections: RemoteControlCollectionsListResult | null;
  pipelines: SyncedWorktreePipelines[];
  installedItems: InstalledItemSnapshot | null;
  installedItemsSyncedAt: string | null;
  syncedAt: string | null;
  truncated: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDeviceSummary(
  value: unknown,
): value is DesktopInventoryDeviceSummary {
  return (
    isRecord(value) &&
    typeof value.clientDeviceId === 'string' &&
    typeof value.lastSyncedAt === 'string' &&
    (value.clientName === undefined || typeof value.clientName === 'string')
  );
}

function projectDeviceSummary(
  device: DesktopInventoryDeviceSummary,
): DesktopInventoryDeviceSummary {
  const { uploadsPaused, ...rest } = device;
  const raw: unknown = uploadsPaused;
  if (
    isRecord(raw) &&
    typeof raw.since === 'string' &&
    isDesktopInventoryPausedReason(raw.reason)
  ) {
    return { ...rest, uploadsPaused: { since: raw.since, reason: raw.reason } };
  }
  return rest;
}

interface StoredDocumentEnvelope {
  kind: string;
  scopeKey: string;
  syncedAt: string;
  payload: unknown;
}

function isStoredDocumentEnvelope(
  value: unknown,
): value is StoredDocumentEnvelope {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    typeof value.scopeKey === 'string' &&
    typeof value.syncedAt === 'string' &&
    'payload' in value
  );
}

export function projectSyncedDesktopInventory(
  body: unknown,
  requestedRelayDeviceId?: string,
): SyncedDesktopInventory | null {
  if (!isRecord(body) || !Array.isArray(body.documents)) return null;
  const device =
    body.device === null
      ? null
      : isDeviceSummary(body.device)
        ? projectDeviceSummary(body.device)
        : undefined;
  if (device === undefined) return null;

  const match = body.relayMatch;
  const relayMatch =
    device !== null &&
    isRecord(match) &&
    isDeviceId(match.relayDeviceId) &&
    match.relayDeviceId === requestedRelayDeviceId &&
    isDeviceRelayInstallId(match.clientDeviceId) &&
    match.clientDeviceId === device.clientDeviceId
      ? {
          relayDeviceId: match.relayDeviceId,
          clientDeviceId: match.clientDeviceId,
        }
      : undefined;
  const inventory: SyncedDesktopInventory = {
    device,
    ...(relayMatch && { relayMatch }),
    marketplaces: null,
    skills: null,
    mcpServers: null,
    collections: null,
    pipelines: [],
    installedItems: null,
    installedItemsSyncedAt: null,
    syncedAt: null,
    truncated: body.truncated === true,
  };
  for (const candidate of body.documents) {
    if (!isStoredDocumentEnvelope(candidate)) continue;
    if (
      inventory.syncedAt === null ||
      candidate.syncedAt > inventory.syncedAt
    ) {
      inventory.syncedAt = candidate.syncedAt;
    }
    switch (candidate.kind) {
      case 'marketplaces':
        inventory.marketplaces = parseMarketplacesListResult(candidate.payload);
        break;
      case 'skills':
        inventory.skills = parseSkillsListResult(candidate.payload);
        break;
      case 'mcp_servers':
        inventory.mcpServers = parseMcpServersListResult(candidate.payload);
        break;
      case 'collections':
        inventory.collections = parseCollectionsListResult(candidate.payload);
        break;
      case 'pipelines': {
        const scope = parseWorktreeInventoryScopeKey(candidate.scopeKey);
        const result = parsePipelinesListResult(candidate.payload);
        if (scope && result) {
          inventory.pipelines.push({ ...scope, result });
        }
        break;
      }
      case 'installed_items': {
        const parsed = InstalledItemSnapshotSchema.safeParse(candidate.payload);
        if (parsed.success) {
          inventory.installedItems = parsed.data;
          inventory.installedItemsSyncedAt = candidate.syncedAt;
        }
        break;
      }
      default:
        break;
    }
  }
  return inventory;
}

export interface SyncedInventoryPause {
  deviceName: string | null;
}

export function syncedInventoryPause(
  inventory: Pick<SyncedDesktopInventory, 'device'> | null | undefined,
): SyncedInventoryPause | null {
  const device = inventory?.device;
  if (!device?.uploadsPaused) return null;
  const name = device.clientName?.trim();
  return { deviceName: name ? name : null };
}

export interface FetchSyncedDesktopInventoryOptions {
  kinds?: readonly DesktopInventoryKind[];
  deviceId?: string;
  relayDeviceId?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function fetchSyncedDesktopInventory(
  options: FetchSyncedDesktopInventoryOptions = {},
): Promise<SyncedDesktopInventory | null> {
  const params = new URLSearchParams();
  for (const kind of options.kinds ?? []) params.append('kind', kind);
  if (options.deviceId) params.set('deviceId', options.deviceId);
  else if (options.relayDeviceId)
    params.set('relayDeviceId', options.relayDeviceId);
  const query = params.toString();
  const url = backendApiUrl(
    `${DESKTOP_INVENTORY_PATH}${query ? `?${query}` : ''}`,
  );
  try {
    const response = await (options.fetchImpl ?? fetch)(url, {
      credentials: 'include',
      cache: 'no-store',
      signal: options.signal,
    });
    if (!response.ok) return null;
    return projectSyncedDesktopInventory(
      await response.json(),
      params.get('relayDeviceId') ?? undefined,
    );
  } catch {
    return null;
  }
}

export function selectSyncedPipelines(
  inventory: Pick<SyncedDesktopInventory, 'pipelines'>,
  workspaceLocalId: string | null,
): { pipelines: RemoteControlPipelineSummary[]; truncated: boolean } {
  const scoped = workspaceLocalId
    ? inventory.pipelines.filter(
        (entry) => entry.workspaceLocalId === workspaceLocalId,
      )
    : inventory.pipelines;
  const seen = new Set<string>();
  const pipelines: RemoteControlPipelineSummary[] = [];
  let truncated = false;
  for (const entry of scoped) {
    if (entry.result.truncated === true) truncated = true;
    for (const pipeline of entry.result.pipelines) {
      if (isSharedPipelineRow(pipeline)) continue;
      if (seen.has(pipeline.pipelineId)) continue;
      seen.add(pipeline.pipelineId);
      pipelines.push(pipeline);
    }
  }
  return { pipelines, truncated };
}
