import { z } from 'zod';
import {
  remoteInventoryItemSchema,
  type RemoteInventoryItem,
  type RemoteInventoryKind,
  type RemoteInventoryResult,
} from '@canopy/protocol/portable-tasks';
import {
  decodeDesktopInventoryReadCursor,
  readDesktopInventory,
} from '@/lib/desktop-inventory/desktop-inventory-service';
import type {
  DesktopInventoryKind,
  DesktopInventoryStoredDocument,
} from '@canopy/protocol/desktop-inventory';
import type { ToolServiceOutcome } from '../../define-tool';
import { mintRemoteEntityIds } from '../../remotes/entity-identities';
import type { ResolvedRemote } from '../../remotes/types';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { remoteNotFound, name } from './projection';
import { pageFrozenSnapshot } from './target';

const inputSchema = z.strictObject({
  remoteId: z.uuid(),
  kind: z.enum(['plugin', 'skill', 'collection', 'mcp_server']).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(),
  noCache: z.boolean().default(false),
});

const documentKindByInventoryKind = {
  plugin: 'marketplaces',
  skill: 'skills',
  collection: 'collections',
  mcp_server: 'mcp_servers',
} as const satisfies Record<RemoteInventoryKind, DesktopInventoryKind>;

const inventoryLanes = [
  { kind: 'plugin', entityKind: 'PLUGIN' },
  { kind: 'skill', entityKind: 'SKILL' },
  { kind: 'collection', entityKind: 'COLLECTION' },
  { kind: 'mcp_server', entityKind: 'MCP_SERVER' },
] as const satisfies readonly {
  kind: RemoteInventoryKind;
  entityKind: 'PLUGIN' | 'SKILL' | 'COLLECTION' | 'MCP_SERVER';
}[];

const INVENTORY_READ_PAGE_LIMIT = 16;
// A worst-case row (255 three-byte name characters and a 128-character
// version) is about 1.3 KB, so this many rows stay under the 64 KiB result
// limit; cursors still return every row.
const MAX_RESULT_PAGE_ITEMS = 48;
const MAX_LOCAL_ID_CODE_POINTS = 2048;

type InventoryCandidate = {
  kind: RemoteInventoryKind;
  localId: string;
  name: string;
  version: string | null;
};

type InventorySource = {
  documents: DesktopInventoryStoredDocument[];
  cut: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function arrayField(record: Record<string, unknown>, key: string): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function withinLocalIdLimit(value: string): boolean {
  return (
    value.length <= MAX_LOCAL_ID_CODE_POINTS * 2 &&
    Array.from(value).length <= MAX_LOCAL_ID_CODE_POINTS
  );
}

function announcedVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const bounded = name(value, '', 128);
  return bounded.length > 0 ? bounded : null;
}

function addCandidate(
  candidates: InventoryCandidate[],
  kind: RemoteInventoryKind,
  localId: string,
  displayName: string,
  version: string | null = null,
): void {
  if (!withinLocalIdLimit(localId)) return;
  candidates.push({
    kind,
    localId,
    name: name(displayName, 'Untitled item', 255),
    version,
  });
}

function collectDocumentCandidates(
  document: DesktopInventoryStoredDocument,
  candidates: InventoryCandidate[],
): boolean {
  if (!isRecord(document.payload)) return false;
  const payload = document.payload;
  const truncated = payload.truncated === true;

  switch (document.kind) {
    case 'marketplaces':
      for (const marketplaceValue of arrayField(payload, 'marketplaces')) {
        if (!isRecord(marketplaceValue)) continue;
        for (const pluginValue of arrayField(marketplaceValue, 'plugins')) {
          if (!isRecord(pluginValue) || pluginValue.installed !== true)
            continue;
          const marketplaceId = nonEmptyString(pluginValue.marketplaceId);
          const pluginName = nonEmptyString(pluginValue.name);
          if (marketplaceId === null || pluginName === null) continue;
          addCandidate(
            candidates,
            'plugin',
            JSON.stringify([marketplaceId, pluginName]),
            nonEmptyString(pluginValue.displayName) ?? pluginName,
            announcedVersion(pluginValue.version),
          );
        }
      }
      return truncated;
    case 'skills':
      for (const skillValue of arrayField(payload, 'skills')) {
        if (!isRecord(skillValue)) continue;
        const sourceId = nonEmptyString(skillValue.sourceId);
        const skillName = nonEmptyString(skillValue.name);
        if (sourceId === null || skillName === null) continue;
        addCandidate(
          candidates,
          'skill',
          JSON.stringify([sourceId, skillName]),
          skillName,
        );
      }
      return truncated;
    case 'collections':
      for (const collectionValue of arrayField(payload, 'collections')) {
        if (!isRecord(collectionValue)) continue;
        const collectionId = nonEmptyString(collectionValue.id);
        const collectionName = nonEmptyString(collectionValue.name);
        if (collectionId === null || collectionName === null) continue;
        addCandidate(
          candidates,
          'collection',
          JSON.stringify([collectionId]),
          collectionName,
        );
      }
      return truncated;
    case 'mcp_servers':
      for (const serverValue of arrayField(payload, 'servers')) {
        if (!isRecord(serverValue) || serverValue.scope === 'account') continue;
        const serverId = nonEmptyString(serverValue.id);
        const serverName = nonEmptyString(serverValue.name);
        if (serverId === null || serverName === null) continue;
        for (const configValue of arrayField(serverValue, 'configs')) {
          if (!isRecord(configValue) || configValue.enabled !== true) continue;
          const configId = nonEmptyString(configValue.id);
          if (configId === null) continue;
          const configName = nonEmptyString(configValue.name) ?? serverName;
          // A server can have multiple independently enabled configurations, so
          // each selection is identified by its stable (server, config) pair.
          addCandidate(
            candidates,
            'mcp_server',
            JSON.stringify([serverId, configId]),
            configName,
          );
        }
      }
      return truncated;
    case 'pipelines':
    case 'installed_items':
      return false;
  }
}

async function readAllInventoryDocuments(
  context: ServerAuthorizedToolContext,
  clientDeviceId: string,
  kinds: readonly DesktopInventoryKind[],
): Promise<InventorySource> {
  const documents: DesktopInventoryStoredDocument[] = [];
  const seenCursors = new Set<string>();
  let cursor: { clientDeviceId: string; afterId: number } | undefined;

  for (let page = 0; page < INVENTORY_READ_PAGE_LIMIT; page += 1) {
    const response = await readDesktopInventory({
      userId: context.user.id,
      clientDeviceId,
      kinds,
      ...(cursor === undefined ? {} : { cursor }),
    });
    documents.push(...response.documents);
    if (response.truncated !== true) return { documents, cut: false };

    const nextCursor = response.nextCursor;
    if (nextCursor === undefined || seenCursors.has(nextCursor)) {
      return { documents, cut: true };
    }
    seenCursors.add(nextCursor);
    const decoded = decodeDesktopInventoryReadCursor(nextCursor);
    if (decoded === null || decoded.clientDeviceId !== clientDeviceId) {
      return { documents, cut: true };
    }
    if (page + 1 === INVENTORY_READ_PAGE_LIMIT) {
      return { documents, cut: true };
    }
    cursor = decoded;
  }

  return { documents, cut: true };
}

function newestCapturedAt(
  documents: readonly DesktopInventoryStoredDocument[],
): string | null {
  let newestTime = Number.NEGATIVE_INFINITY;
  let observedAt: string | null = null;
  for (const document of documents) {
    const capturedAt = Date.parse(document.capturedAt);
    if (Number.isFinite(capturedAt) && capturedAt > newestTime) {
      newestTime = capturedAt;
      observedAt = new Date(capturedAt).toISOString();
    }
  }
  return observedAt;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function projectInventory(
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
  clientDeviceId: string,
  kind: RemoteInventoryKind | undefined,
): Promise<{
  ok: true;
  items: RemoteInventoryItem[];
  metadata: {
    source: 'cached';
    observationKind: 'server_held';
    observedAt: string | null;
    repliedAt: null;
  };
  cut: boolean;
}> {
  const documentKinds: readonly DesktopInventoryKind[] =
    kind === undefined
      ? ['marketplaces', 'skills', 'collections', 'mcp_servers']
      : [documentKindByInventoryKind[kind]];
  const source = await readAllInventoryDocuments(
    context,
    clientDeviceId,
    documentKinds,
  );

  const candidates: InventoryCandidate[] = [];
  let cut = source.cut;
  for (const document of source.documents) {
    if (collectDocumentCandidates(document, candidates)) cut = true;
  }

  const uniqueCandidates = new Map<string, InventoryCandidate>();
  for (const candidate of candidates) {
    if (kind !== undefined && candidate.kind !== kind) continue;
    const key = JSON.stringify([candidate.kind, candidate.localId]);
    if (!uniqueCandidates.has(key)) uniqueCandidates.set(key, candidate);
  }

  const items: RemoteInventoryItem[] = [];
  for (const lane of inventoryLanes) {
    const laneCandidates = [...uniqueCandidates.values()].filter(
      (candidate) => candidate.kind === lane.kind,
    );
    if (laneCandidates.length === 0) continue;
    const parentNamespace = JSON.stringify(['inventory', lane.kind]);
    const itemIds = await mintRemoteEntityIds(context, remote, {
      entityKind: lane.entityKind,
      parentNamespace,
      localIds: laneCandidates.map((candidate) => candidate.localId),
    });
    for (const candidate of laneCandidates) {
      const itemId = itemIds.get(candidate.localId);
      if (itemId === undefined) continue;
      items.push({
        itemId,
        kind: candidate.kind,
        name: candidate.name,
        version: candidate.version,
      });
    }
  }

  items.sort(
    (left, right) =>
      compareStrings(left.kind, right.kind) ||
      compareStrings(left.name, right.name) ||
      compareStrings(left.itemId, right.itemId),
  );

  return {
    ok: true,
    items,
    metadata: {
      source: 'cached',
      observationKind: 'server_held',
      observedAt: newestCapturedAt(source.documents),
      repliedAt: null,
    },
    cut,
  };
}

export async function runConnectedHostInventoryGet(
  input: Omit<z.infer<typeof inputSchema>, 'remoteId'>,
  context: ServerAuthorizedToolContext,
  remote: ResolvedRemote,
): Promise<ToolServiceOutcome<RemoteInventoryResult>> {
  try {
    // The inventory is server-held desktop sync, keyed by the computer's
    // install identity; a direct remote knows it from its pairing.
    const clientDeviceId = remote.direct.stableDeviceIdentity;
    if (clientDeviceId.trim().length === 0) {
      return remoteNotFound();
    }
    if (input.noCache) {
      return {
        ok: false,
        error: toolError(
          'capability_missing',
          'A live inventory read is not available for this host yet.',
        ),
      };
    }

    const page = await pageFrozenSnapshot(context, {
      toolName: 'host_inventory_get',
      binding: {
        remoteId: remote.remoteId,
        projectId: null,
        worktreeId: null,
        noCache: false,
        filters: { kind: input.kind ?? null },
      },
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
      limit: Math.min(input.limit, MAX_RESULT_PAGE_ITEMS),
      itemSchema: remoteInventoryItemSchema,
      load: async () =>
        projectInventory(context, remote, clientDeviceId, input.kind),
    });
    if (!page.ok) return page;

    return {
      ok: true,
      output: {
        items: page.items,
        nextCursor: page.nextCursor,
        ...page.metadata,
      },
      text: page.cut
        ? 'Some inventory entries were omitted because a source or snapshot limit was reached.'
        : 'Loaded host inventory.',
    };
  } catch {
    return {
      ok: false,
      error: toolError(
        'unavailable',
        'The host inventory could not be loaded.',
      ),
    };
  }
}
