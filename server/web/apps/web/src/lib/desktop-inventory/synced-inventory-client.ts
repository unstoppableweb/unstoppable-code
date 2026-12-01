/**
 * Browser-side reader for the synced desktop inventory (CAN-2830).
 *
 * Fetches `GET /api/account/desktop-inventory` (CAN-6037) and turns the
 * opaque stored documents into the same typed list results the live
 * `portal.*` browse commands produce, using the same structural guards, so
 * the Plugins pages render one shape whichever path fed them. A document
 * that fails its guard is dropped (that kind reads as "not synced"), never
 * trusted.
 *
 * No Prisma, no server imports: this module is shared by client components.
 */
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
  /** `null` when the account has no synced device at all. */
  device: DesktopInventoryDeviceSummary | null;
  /** Validated against both the explicit relay request and the device. */
  relayMatch?: DesktopInventoryRelayMatch;
  /** Each kind is `null` when no valid document was synced for it. */
  marketplaces: RemoteControlPluginsListMarketplacesResult | null;
  skills: RemoteControlSkillsListResult | null;
  mcpServers: RemoteControlMcpListServersResult | null;
  collections: RemoteControlCollectionsListResult | null;
  pipelines: SyncedWorktreePipelines[];
  /**
   * The desktop's installed-item status snapshot (CAN-6037); `null` when
   * none was synced (an older desktop) or it failed its schema.
   */
  installedItems: InstalledItemSnapshot | null;
  /** When `installedItems` was synced; `null` alongside it. */
  installedItemsSyncedAt: string | null;
  /** Latest `syncedAt` across the returned documents; `null` when none. */
  syncedAt: string | null;
  /** The read route cut the document list to its bounds. */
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

/**
 * The device summary with `uploadsPaused` kept only when it is well formed
 * and names a known reason (CAN-7262). A malformed or unknown value drops
 * just that field, never the device; a server without the field yields no
 * pause.
 */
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

/**
 * Project the raw read response into typed per-kind results. Exported for
 * tests and for the `/chat` pipelines panel (slice 7).
 */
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

/** What the paused notice shows for a synced device (CAN-7262). */
export interface SyncedInventoryPause {
  /** The computer's name; `null` when the desktop synced none. */
  deviceName: string | null;
}

/**
 * The pause the web should surface for the synced inventory: set while the
 * desktop reports that it holds its uploads back, so the lists shown may be
 * out of date. `null` when there is no device or it is not paused.
 */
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
  /**
   * The selected computer's relay device (CAN-7441). Ignored when
   * `deviceId` is set: the route rejects a request that sends both.
   */
  relayDeviceId?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * Read the synced inventory. Returns `null` on a transport or HTTP failure
 * (and on an unreadable body) so callers render a retryable error rather
 * than a misleading empty state; a genuinely empty store comes back with
 * `device: null`.
 */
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

/**
 * The pipelines the Plugins page should list: the documents of the selected
 * workspace when one is known, otherwise every synced worktree. The page
 * addresses a pipeline by its id alone (its detail route and run command
 * carry no workspace), so the list is deduplicated by pipeline id in both
 * cases: sibling worktrees of one workspace discover the same files, and
 * without a workspace selection an id that recurs across workspaces can
 * only be shown once — the selected workspace disambiguates it.
 *
 * Shared (cloud) pipelines are dropped (CAN-3021). The Plugins page manages
 * the desktop's local capability inventory, and a shared pipeline has no local
 * file behind it. The id-alone dedupe below is also why this matters: a shared
 * row and a local row that happened to share an id would collide. The plan
 * picker is unaffected — `synced-pipeline-descriptors` reads
 * `inventory.pipelines` directly rather than through this helper.
 */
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
      // Id as well as origin: the metadata projector drops an unrecognized
      // origin, so a rolled-back web build would otherwise read a shared row
      // as a project pipeline. The `shared:` id cannot be dropped.
      if (isSharedPipelineRow(pipeline)) continue;
      if (seen.has(pipeline.pipelineId)) continue;
      seen.add(pipeline.pipelineId);
      pipelines.push(pipeline);
    }
  }
  return { pipelines, truncated };
}
