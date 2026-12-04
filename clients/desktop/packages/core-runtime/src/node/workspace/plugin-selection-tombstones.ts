import {
  readSelectionRefOwner,
  selectionRefOwnerKey,
  withSelectionRefOwner,
  type SelectionRefOwner,
} from '@canopy/protocol/plugins';
import type { PluginSelectionTombstones } from '@canopy/protocol/plugins/selections';

export function hasAnyTombstones(
  tombstones: PluginSelectionTombstones | undefined,
): boolean {
  if (!tombstones) return false;
  return (
    (tombstones.collectionIds?.length ?? 0) > 0 ||
    (tombstones.skillRefs?.length ?? 0) > 0 ||
    (tombstones.pluginRefs?.length ?? 0) > 0 ||
    (tombstones.mcpServerRefs?.length ?? 0) > 0
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizePluginSelectionTombstones(
  input: unknown,
): PluginSelectionTombstones | undefined {
  if (!isRecord(input)) {
    return undefined;
  }
  const source = input;
  const result: PluginSelectionTombstones = {};
  const collectionIds = normalizeStringArray(source.collectionIds);
  if (collectionIds.length > 0) result.collectionIds = collectionIds;
  const skillRefs = normalizeRefArray(
    source.skillRefs,
    'sourceId',
    'skillName',
  ).map(([sourceId, skillName, owner]) =>
    withSelectionRefOwner({ sourceId, skillName }, owner),
  );
  if (skillRefs.length > 0) result.skillRefs = skillRefs;
  const pluginRefs = normalizeRefArray(
    source.pluginRefs,
    'marketplaceId',
    'pluginName',
  ).map(([marketplaceId, pluginName, owner]) =>
    withSelectionRefOwner({ marketplaceId, pluginName }, owner),
  );
  if (pluginRefs.length > 0) result.pluginRefs = pluginRefs;
  const mcpServerRefs = normalizeRefArray(
    source.mcpServerRefs,
    'serverId',
    'configId',
  ).map(([serverId, configId, owner]) =>
    withSelectionRefOwner({ serverId, configId }, owner),
  );
  if (mcpServerRefs.length > 0) result.mcpServerRefs = mcpServerRefs;
  return hasAnyTombstones(result) ? result : undefined;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeRefArray(
  value: unknown,
  firstField: string,
  secondField: string,
): [string, string, SelectionRefOwner | undefined][] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: [string, string, SelectionRefOwner | undefined][] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const firstRaw = entry[firstField];
    const secondRaw = entry[secondField];
    const first = typeof firstRaw === 'string' ? firstRaw.trim() : '';
    const second = typeof secondRaw === 'string' ? secondRaw.trim() : '';
    const owner = readSelectionRefOwner(entry);
    if (!first || !second || !owner.ok) continue;
    const key = `${first}\0${second}\0${selectionRefOwnerKey(owner.owner)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push([first, second, owner.owner]);
  }
  return result;
}
