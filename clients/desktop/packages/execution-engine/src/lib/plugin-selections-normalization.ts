import {
  isTryItCapabilityArray,
  normalizeTryItCapabilities,
} from '@canopy/protocol/try-it';
import { BRAND } from '@canopy/brand/current';
import {
  readSelectionRefOwner,
  selectionRefOwnerKey,
  withSelectionRefOwner,
  type SelectionRefOwner,
} from '@canopy/protocol/plugins';
import type { ChatTabPluginSelections } from '../execution-types';
import type {
  McpHttpAuthHandler,
  McpHttpAuthPreference,
} from '../types/mcp-servers';

export type ChatTabPluginSelectionsReadInput = Omit<
  ChatTabPluginSelections,
  'collectionIds'
> & { collectionIds?: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
  );
}

function isRefArray(
  value: unknown,
  firstKey: string,
  secondKey: string,
): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry[firstKey] === 'string' &&
        entry[firstKey].trim().length > 0 &&
        typeof entry[secondKey] === 'string' &&
        entry[secondKey].trim().length > 0 &&
        readSelectionRefOwner(entry).ok,
    )
  );
}

function isSafeReferenceSegment(value: string): boolean {
  return (
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('\0')
  );
}

function normalizeSkillSourceId(sourceId: string): string | undefined {
  if (!sourceId) {
    return undefined;
  }
  if (
    sourceId === 'builtin' ||
    sourceId === 'builtin:app' ||
    sourceId === 'builtin/app' ||
    sourceId === `builtin:${BRAND.internalName}` ||
    sourceId === `builtin/${BRAND.internalName}`
  ) {
    return 'builtin:app';
  }
  return isSafeReferenceSegment(sourceId) ? sourceId : undefined;
}

function isSkillRefArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => {
      if (
        !isRecord(entry) ||
        typeof entry.sourceId !== 'string' ||
        typeof entry.skillName !== 'string'
      ) {
        return false;
      }
      const sourceId = entry.sourceId.trim();
      const skillName = entry.skillName.trim();
      return (
        normalizeSkillSourceId(sourceId) !== undefined &&
        skillName.length > 0 &&
        isSafeReferenceSegment(skillName) &&
        readSelectionRefOwner(entry).ok
      );
    })
  );
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function arrayOfStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    result.push(trimmed);
  }
  return result;
}

function normalizeSkillRefs(
  value: unknown,
): ChatTabPluginSelections['skillRefs'] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: ChatTabPluginSelections['skillRefs'] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const rawSourceId =
      typeof entry.sourceId === 'string' ? entry.sourceId.trim() : '';
    const sourceId = normalizeSkillSourceId(rawSourceId);
    const skillName =
      typeof entry.skillName === 'string' ? entry.skillName.trim() : '';
    const owner = readSelectionRefOwner(entry);
    if (
      sourceId === undefined ||
      !skillName ||
      !isSafeReferenceSegment(skillName) ||
      !owner.ok
    ) {
      continue;
    }
    const key = `${sourceId}\0${skillName}\0${selectionRefOwnerKey(owner.owner)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(withSelectionRefOwner({ sourceId, skillName }, owner.owner));
  }
  return result;
}

function normalizePluginRefs(
  value: unknown,
): ChatTabPluginSelections['pluginRefs'] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: ChatTabPluginSelections['pluginRefs'] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const marketplaceId =
      typeof entry.marketplaceId === 'string' ? entry.marketplaceId.trim() : '';
    const pluginName =
      typeof entry.pluginName === 'string' ? entry.pluginName.trim() : '';
    const owner = readSelectionRefOwner(entry);
    if (!marketplaceId || !pluginName || !owner.ok) continue;
    const key = `${marketplaceId}\0${pluginName}\0${selectionRefOwnerKey(owner.owner)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(
      withSelectionRefOwner({ marketplaceId, pluginName }, owner.owner),
    );
  }
  return result;
}

function normalizeMcpServerRefs(
  value: unknown,
): NonNullable<ChatTabPluginSelections['mcpServerRefs']> {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: NonNullable<ChatTabPluginSelections['mcpServerRefs']> = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const serverId =
      typeof entry.serverId === 'string' ? entry.serverId.trim() : '';
    const configId =
      typeof entry.configId === 'string' ? entry.configId.trim() : '';
    const owner = readSelectionRefOwner(entry);
    if (
      !serverId ||
      !isSafeReferenceSegment(serverId) ||
      !configId ||
      !owner.ok
    ) {
      continue;
    }
    const key = `${serverId}\0${configId}\0${selectionRefOwnerKey(owner.owner)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(withSelectionRefOwner({ serverId, configId }, owner.owner));
  }
  return result;
}

function isMcpServerRefArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.serverId === 'string' &&
        entry.serverId.trim().length > 0 &&
        isSafeReferenceSegment(entry.serverId) &&
        typeof entry.configId === 'string' &&
        entry.configId.trim().length > 0 &&
        readSelectionRefOwner(entry).ok,
    )
  );
}

const VALID_HANDLERS: ReadonlySet<string> = new Set([
  'canopy',
  'provider',
  'account',
]);

function isMcpHttpAuthHandler(value: unknown): value is McpHttpAuthHandler {
  return typeof value === 'string' && VALID_HANDLERS.has(value);
}

function normalizeAuthPreferences(value: unknown): McpHttpAuthPreference[] {
  if (!Array.isArray(value)) return [];
  const result: McpHttpAuthPreference[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const { target, handler } = entry;
    if (!isMcpHttpAuthHandler(handler)) continue;
    if (!isRecord(target)) continue;
    if (target.kind === 'standalone') {
      if (
        typeof target.serverId !== 'string' ||
        typeof target.configId !== 'string'
      ) {
        continue;
      }
      result.push({
        target: {
          kind: 'standalone',
          serverId: target.serverId,
          configId: target.configId,
        },
        handler,
      });
      continue;
    }
    if (target.kind === 'plugin') {
      if (
        typeof target.marketplaceId !== 'string' ||
        typeof target.pluginName !== 'string' ||
        typeof target.serverName !== 'string'
      ) {
        continue;
      }
      result.push({
        target: {
          kind: 'plugin',
          marketplaceId: target.marketplaceId,
          pluginName: target.pluginName,
          serverName: target.serverName,
        },
        handler,
      });
      continue;
    }
  }
  return result;
}

export function normalizePluginSelections(
  input: unknown,
): ChatTabPluginSelections {
  const source = isRecord(input) ? input : {};
  const collectionIds = arrayOfStrings(source.collectionIds);
  const legacyBundleIds = arrayOfStrings(source.bundleIds);
  const skillRefs = normalizeSkillRefs(source.skillRefs);
  const pluginRefs = normalizePluginRefs(source.pluginRefs);
  const mcpServerRefs =
    source.mcpServerRefs === undefined
      ? undefined
      : normalizeMcpServerRefs(source.mcpServerRefs);
  const mcpHttpAuthPreferences =
    source.mcpHttpAuthPreferences === undefined
      ? undefined
      : normalizeAuthPreferences(source.mcpHttpAuthPreferences);
  const merged = uniqueStrings([...collectionIds, ...legacyBundleIds]);
  const result: ChatTabPluginSelections = {
    collectionIds: merged,
    skillRefs,
    pluginRefs,
  };
  if (mcpServerRefs !== undefined) {
    result.mcpServerRefs = mcpServerRefs;
  }
  if (mcpHttpAuthPreferences !== undefined) {
    result.mcpHttpAuthPreferences = mcpHttpAuthPreferences;
  }
  if (
    isTryItCapabilityArray(source.unresolvedCapabilities) &&
    source.unresolvedCapabilities.length > 0
  ) {
    result.unresolvedCapabilities = normalizeTryItCapabilities(
      source.unresolvedCapabilities,
    );
  }
  return result;
}

export function isChatTabPluginSelections(
  input: unknown,
): input is ChatTabPluginSelectionsReadInput {
  if (!isRecord(input)) return false;
  if (
    input.unresolvedCapabilities !== undefined &&
    !isTryItCapabilityArray(input.unresolvedCapabilities)
  )
    return false;
  if (input.collectionIds === undefined && input.bundleIds === undefined) {
    return false;
  }
  if (
    input.collectionIds !== undefined &&
    !isStringArray(input.collectionIds)
  ) {
    return false;
  }
  if (input.bundleIds !== undefined && !isStringArray(input.bundleIds)) {
    return false;
  }
  if (!isSkillRefArray(input.skillRefs)) return false;
  if (!isRefArray(input.pluginRefs, 'marketplaceId', 'pluginName'))
    return false;
  if (
    input.mcpServerRefs !== undefined &&
    !isMcpServerRefArray(input.mcpServerRefs)
  ) {
    return false;
  }
  if (input.mcpHttpAuthPreferences !== undefined) {
    if (!Array.isArray(input.mcpHttpAuthPreferences)) return false;
    const normalized = normalizeAuthPreferences(input.mcpHttpAuthPreferences);
    if (normalized.length !== input.mcpHttpAuthPreferences.length) return false;
  }
  return true;
}

export function emptyPluginSelections(): ChatTabPluginSelections {
  return {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
  };
}

export function countPluginSelections(input: unknown): number {
  const selections = normalizePluginSelections(input);
  return (
    selections.collectionIds.length +
    selections.skillRefs.length +
    selections.pluginRefs.length +
    (selections.unresolvedCapabilities?.length ?? 0) +
    (selections.mcpServerRefs?.length ?? 0)
  );
}

function withSavedMcpHttpAuthPreferences(
  next: ChatTabPluginSelections,
  saved: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections {
  if (
    next.mcpHttpAuthPreferences !== undefined ||
    !saved?.mcpHttpAuthPreferences?.length
  )
    return next;
  return { ...next, mcpHttpAuthPreferences: saved.mcpHttpAuthPreferences };
}

function withSavedOwners<R extends { owner?: SelectionRefOwner }>(
  refs: R[],
  saved: readonly R[] | undefined,
  key: (ref: R) => string,
): R[] {
  const variants = new Map<string, R[]>();
  for (const ref of saved ?? [])
    variants.set(key(ref), [...(variants.get(key(ref)) ?? []), ref]);
  const seen = new Set<string>();
  return refs
    .flatMap((ref) =>
      ref.owner === undefined ? (variants.get(key(ref)) ?? [ref]) : [ref],
    )
    .filter((ref) => {
      const id = `${key(ref)}\u0000${JSON.stringify(ref.owner ?? null)}`;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

export function withSavedRemoteSelectionFields(
  next: ChatTabPluginSelections,
  saved: ChatTabPluginSelections | undefined,
): ChatTabPluginSelections {
  const merged = withSavedMcpHttpAuthPreferences(next, saved);
  if (saved === undefined) return merged;
  return {
    ...merged,
    skillRefs: withSavedOwners(
      merged.skillRefs,
      saved.skillRefs,
      (ref) => `${ref.sourceId}\u0000${ref.skillName}`,
    ),
    pluginRefs: withSavedOwners(
      merged.pluginRefs,
      saved.pluginRefs,
      (ref) => `${ref.marketplaceId}\u0000${ref.pluginName}`,
    ),
    ...(merged.mcpServerRefs === undefined
      ? {}
      : {
          mcpServerRefs: withSavedOwners(
            merged.mcpServerRefs,
            saved.mcpServerRefs,
            (ref) => `${ref.serverId}\u0000${ref.configId}`,
          ),
        }),
    ...(merged.unresolvedCapabilities === undefined &&
    saved.unresolvedCapabilities?.length
      ? { unresolvedCapabilities: saved.unresolvedCapabilities }
      : {}),
  };
}

type McpHttpAuthPreferences = ChatTabPluginSelections['mcpHttpAuthPreferences'];

export const DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE =
  '<system_instruction>Requested items now enabled, continue the interrupted request.</system_instruction>';

export function mergeChatPluginSelections(
  base: ChatTabPluginSelections,
  incoming: ChatTabPluginSelections,
): ChatTabPluginSelections {
  const normalizedBase = normalizePluginSelections(base);
  const normalizedIncoming = normalizePluginSelections(incoming);
  const join = (left: string, right: string): string =>
    `${encodeURIComponent(left)}/${encodeURIComponent(right)}`;
  const skillKey = (r: { sourceId: string; skillName: string }): string =>
    join(r.sourceId, r.skillName);
  const pluginKey = (r: {
    marketplaceId: string;
    pluginName: string;
  }): string => join(r.marketplaceId, r.pluginName);
  const mcpKey = (r: { serverId: string; configId: string }): string =>
    join(r.serverId, r.configId);

  const collectionIds = unionBy(
    normalizedBase.collectionIds,
    normalizedIncoming.collectionIds,
    (id) => id,
  );
  const skillRefs = unionBy(
    normalizedBase.skillRefs,
    normalizedIncoming.skillRefs,
    skillKey,
  );
  const pluginRefs = unionBy(
    normalizedBase.pluginRefs,
    normalizedIncoming.pluginRefs,
    pluginKey,
  );
  const mcpServerRefs = unionBy(
    normalizedBase.mcpServerRefs ?? [],
    normalizedIncoming.mcpServerRefs ?? [],
    mcpKey,
  );

  const mcpHttpAuthPreferences: McpHttpAuthPreferences =
    normalizedBase.mcpHttpAuthPreferences;

  const merged: ChatTabPluginSelections = {
    collectionIds,
    skillRefs,
    pluginRefs,
  };
  if (mcpServerRefs.length > 0) {
    merged.mcpServerRefs = mcpServerRefs;
  }
  if (mcpHttpAuthPreferences && mcpHttpAuthPreferences.length > 0) {
    merged.mcpHttpAuthPreferences = mcpHttpAuthPreferences;
  }
  if (normalizedBase.unresolvedCapabilities) {
    merged.unresolvedCapabilities = normalizedBase.unresolvedCapabilities;
  }
  return merged;
}

function unionBy<T>(base: T[], incoming: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>(base.map(key));
  const result = [...base];
  for (const item of incoming) {
    const k = key(item);
    if (seen.has(k)) continue;
    seen.add(k);
    result.push(item);
  }
  return result;
}
