import { createHash } from 'node:crypto';
import {
  readSelectionRefOwner,
  selectionRefOwnerKey,
  withSelectionRefOwner,
} from '@canopy/protocol/plugins';
import { isTryItCapabilityArray } from '@canopy/protocol/try-it';
import {
  type CatalogEntry,
  DeferredToolsLoadToolInputSchema,
  DeferredToolsSearchToolInputSchema,
  type DeferredToolsCatalogSnapshotEntry,
  type DeferredToolsEffectiveSelections,
  type DeferredToolsNormalizedSelections,
  type DeferredToolsPluginHarness,
  type DeferredToolsPluginMember,
  type DeferredToolsProvider,
  type DeferredToolsRecipient,
  type DeferredToolsReloadAdditions,
  type DeferredToolsResourceKind,
  type DeferredToolsResourceSummary,
  type DeferredToolsSearchToolInput,
  type DeferredToolsSession,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import { rankDeferredText, type DeferredMatchRank } from './match-rank';

export const searchDeferredToolsSchema = DeferredToolsSearchToolInputSchema;
export const loadDeferredToolsSchema = DeferredToolsLoadToolInputSchema;
export type SearchDeferredToolsInput = DeferredToolsSearchToolInput;

export type DeferredCatalogItemStatus =
  | 'available'
  | 'already_enabled'
  | 'unsupported'
  | 'disabled';

export interface DeferredCatalogItem {
  identityRef: string;
  ref: string;
  kind: DeferredToolsResourceKind;
  name: string;
  description: string;
  sourceLabel?: string;
  status: DeferredCatalogItemStatus;
  reason?: string;
  selection: DeferredToolsResourceSummary;
  pluginMembers?: DeferredToolsPluginMember[];
}

export interface DeferredCatalog {
  provider: DeferredToolsProvider;
  items: DeferredCatalogItem[];
  byRef: Map<string, DeferredCatalogItem>;
  additionsFor(
    items: readonly DeferredCatalogItem[],
  ): DeferredToolsReloadAdditions;
}

export interface DeferredToolMatchedMember {
  kind: 'skill' | 'command';
  name: string;
  description: string;
}

export interface DeferredToolMatch {
  ref: string;
  kind: DeferredToolsResourceKind;
  name: string;
  description: string;
  sourceLabel?: string;
  status: 'available' | 'already_enabled';
  reason?: string;
  matchedMembers?: DeferredToolMatchedMember[];
}

export interface DeferredCatalogSearchResult {
  matches: DeferredToolMatch[];
  unsupportedMatches: number;
}

export type LoadDeferredToolRejectionCode =
  | 'invalid_ref'
  | 'not_found'
  | 'already_enabled'
  | 'unsupported'
  | 'disabled'
  | 'missing_tool_call_id'
  | 'reload_in_progress';

export interface LoadDeferredToolRejection {
  ref: string;
  code: LoadDeferredToolRejectionCode;
  message: string;
}

export interface LoadDeferredToolsResult {
  status: 'success' | 'partial_success' | 'error';
  willEnable: DeferredToolsResourceSummary[];
  rejected: LoadDeferredToolRejection[];
  requestId?: string;
}

export interface LoadClassification {
  willEnable: DeferredToolsResourceSummary[];
  rejected: LoadDeferredToolRejection[];
  additions: DeferredToolsReloadAdditions;
}

export function deferredProvider(
  providerType: DeferredToolsSession['providerType'],
): DeferredToolsProvider {
  if (providerType === 'copilot') return 'copilot';
  if (providerType === 'codex') return 'codex';
  if (providerType === 'ollama') return 'ollama';
  if (providerType === 'opencode') return 'opencode';
  if (providerType === 'antigravity') return 'antigravity';
  return 'claude';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === 'string')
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

function normalizeSkillSourceId(
  sourceId: string,
  brandInternalName: string,
): string | undefined {
  if (!sourceId) return undefined;
  if (
    sourceId === 'builtin' ||
    sourceId === 'builtin:app' ||
    sourceId === 'builtin/app' ||
    sourceId === `builtin:${brandInternalName}` ||
    sourceId === `builtin/${brandInternalName}`
  ) {
    return 'builtin:app';
  }
  return isSafeReferenceSegment(sourceId) ? sourceId : undefined;
}

const VALID_MCP_HTTP_AUTH_HANDLERS: ReadonlySet<string> = new Set([
  'canopy',
  'provider',
  'account',
]);

function isValidMcpHttpAuthPreferences(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (!isRecord(entry)) return false;
    const { target, handler } = entry;
    if (
      typeof handler !== 'string' ||
      !VALID_MCP_HTTP_AUTH_HANDLERS.has(handler)
    )
      return false;
    if (!isRecord(target)) return false;
    if (target.kind === 'standalone') {
      return (
        typeof target.serverId === 'string' &&
        typeof target.configId === 'string'
      );
    }
    if (target.kind === 'plugin') {
      return (
        typeof target.marketplaceId === 'string' &&
        typeof target.pluginName === 'string' &&
        typeof target.serverName === 'string'
      );
    }
    return false;
  });
}

function isSkillRefArray(value: unknown, brandInternalName: string): boolean {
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
        normalizeSkillSourceId(sourceId, brandInternalName) !== undefined &&
        skillName.length > 0 &&
        isSafeReferenceSegment(skillName) &&
        readSelectionRefOwner(entry).ok
      );
    })
  );
}

function isPluginRefArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.marketplaceId === 'string' &&
        entry.marketplaceId.trim().length > 0 &&
        typeof entry.pluginName === 'string' &&
        entry.pluginName.trim().length > 0 &&
        readSelectionRefOwner(entry).ok,
    )
  );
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

function uniqueNonEmptyTrimmed(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const result: string[] = [];
  for (const entry of values) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    result.push(trimmed);
  }
  return result;
}

function invalidSelectionsError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message: 'The chat selections are not valid.',
    retry: { kind: 'never' },
  });
}

export function validateAndNormalizeDeferredToolsSelections(
  input: unknown,
  brandInternalName = 'canopy',
): DeferredToolsNormalizedSelections {
  if (!isRecord(input)) throw invalidSelectionsError();
  if (
    input.unresolvedCapabilities !== undefined &&
    !isTryItCapabilityArray(input.unresolvedCapabilities)
  ) {
    throw invalidSelectionsError();
  }
  if (input.collectionIds === undefined && input.bundleIds === undefined) {
    throw invalidSelectionsError();
  }
  if (
    input.collectionIds !== undefined &&
    !isStringArray(input.collectionIds)
  ) {
    throw invalidSelectionsError();
  }
  if (input.bundleIds !== undefined && !isStringArray(input.bundleIds)) {
    throw invalidSelectionsError();
  }
  if (!isSkillRefArray(input.skillRefs, brandInternalName)) {
    throw invalidSelectionsError();
  }
  if (!isPluginRefArray(input.pluginRefs)) {
    throw invalidSelectionsError();
  }
  if (
    input.mcpServerRefs !== undefined &&
    !isMcpServerRefArray(input.mcpServerRefs)
  ) {
    throw invalidSelectionsError();
  }
  if (
    input.mcpHttpAuthPreferences !== undefined &&
    !isValidMcpHttpAuthPreferences(input.mcpHttpAuthPreferences)
  ) {
    throw invalidSelectionsError();
  }

  const collectionSeen = new Set<string>();
  const collectionIds: string[] = [];
  for (const id of [
    ...uniqueNonEmptyTrimmed(input.collectionIds),
    ...uniqueNonEmptyTrimmed(input.bundleIds),
  ]) {
    if (collectionSeen.has(id)) continue;
    collectionSeen.add(id);
    collectionIds.push(id);
  }

  const skillSeen = new Set<string>();
  const skillRefs: DeferredToolsNormalizedSelections['skillRefs'] = [];
  if (Array.isArray(input.skillRefs)) {
    for (const entry of input.skillRefs) {
      if (!isRecord(entry)) continue;
      const sourceId = normalizeSkillSourceId(
        typeof entry.sourceId === 'string' ? entry.sourceId.trim() : '',
        brandInternalName,
      );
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
      if (skillSeen.has(key)) continue;
      skillSeen.add(key);
      skillRefs.push({ sourceId, skillName });
    }
  }

  const pluginSeen = new Set<string>();
  const pluginRefs: DeferredToolsNormalizedSelections['pluginRefs'] = [];
  if (Array.isArray(input.pluginRefs)) {
    for (const entry of input.pluginRefs) {
      if (!isRecord(entry)) continue;
      const marketplaceId =
        typeof entry.marketplaceId === 'string'
          ? entry.marketplaceId.trim()
          : '';
      const pluginName =
        typeof entry.pluginName === 'string' ? entry.pluginName.trim() : '';
      const owner = readSelectionRefOwner(entry);
      if (!marketplaceId || !pluginName || !owner.ok) continue;
      const key = `${marketplaceId}\0${pluginName}\0${selectionRefOwnerKey(owner.owner)}`;
      if (pluginSeen.has(key)) continue;
      pluginSeen.add(key);
      pluginRefs.push({ marketplaceId, pluginName });
    }
  }

  let mcpServerRefs: DeferredToolsNormalizedSelections['mcpServerRefs'];
  if (input.mcpServerRefs !== undefined && Array.isArray(input.mcpServerRefs)) {
    const mcpSeen = new Set<string>();
    mcpServerRefs = [];
    for (const entry of input.mcpServerRefs) {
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
      if (mcpSeen.has(key)) continue;
      mcpSeen.add(key);
      mcpServerRefs.push(
        withSelectionRefOwner({ serverId, configId }, owner.owner),
      );
    }
  }

  return {
    collectionIds,
    skillRefs,
    pluginRefs,
    ...(mcpServerRefs !== undefined ? { mcpServerRefs } : {}),
  };
}

export function encodeDeferredCatalogRef(identityRef: string): string {
  const digest = createHash('sha256').update(identityRef).digest('base64url');
  return `deferred:v1:${digest}`;
}

function encodePart(value: string): string {
  return encodeURIComponent(value);
}

export function encodeSkillRef(sourceId: string, skillName: string): string {
  return `skill:${encodePart(sourceId)}:${encodePart(skillName)}`;
}

export function encodePluginRef(
  marketplaceId: string,
  pluginName: string,
): string {
  return `plugin:${encodePart(marketplaceId)}:${encodePart(pluginName)}`;
}

export function encodeMcpRef(serverId: string, configId: string): string {
  return `mcp:${encodePart(serverId)}:${encodePart(configId)}`;
}

function skillKey(ref: { sourceId: string; skillName: string }): string {
  return `${ref.sourceId}\u0000${ref.skillName}`;
}

function pluginKey(ref: { marketplaceId: string; pluginName: string }): string {
  return `${ref.marketplaceId}\u0000${ref.pluginName.toLowerCase()}`;
}

function mcpKey(ref: { serverId: string; configId: string }): string {
  return `${ref.serverId}\u0000${ref.configId}`;
}

function itemSummary(item: DeferredCatalogItem): DeferredToolsResourceSummary {
  return {
    ref: item.ref,
    kind: item.kind,
    name: item.name,
    ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
  };
}

function pluginListed(
  harness: DeferredToolsPluginHarness,
  provider: DeferredToolsProvider,
): boolean {
  return provider === 'copilot'
    ? harness.installed
    : !harness.supported || harness.installed;
}

function compareCatalogItems(
  a: DeferredCatalogItem,
  b: DeferredCatalogItem,
): number {
  return (
    a.kind.localeCompare(b.kind) ||
    a.name.localeCompare(b.name) ||
    a.identityRef.localeCompare(b.identityRef)
  );
}

export function buildDeferredToolsCatalogFromSnapshot(options: {
  readonly provider: DeferredToolsProvider;
  readonly entries: readonly DeferredToolsCatalogSnapshotEntry[];
  readonly effectiveSelections: DeferredToolsEffectiveSelections;
}): DeferredCatalog {
  const enabledSkillKeys = new Set(
    options.effectiveSelections.skillRefs.map(skillKey),
  );
  const enabledPluginKeys = new Set(
    options.effectiveSelections.pluginRefs.map(pluginKey),
  );
  const enabledMcpKeys = new Set(
    options.effectiveSelections.mcpServerRefs.map(mcpKey),
  );

  const items: DeferredCatalogItem[] = [];
  for (const entry of options.entries) {
    if (entry.kind === 'skill') {
      if (entry.availability === 'disabled') continue;
      const identityRef = encodeSkillRef(
        entry.selectionRef.sourceId,
        entry.selectionRef.skillName,
      );
      const deferredRef = encodeDeferredCatalogRef(identityRef);
      const enabled = enabledSkillKeys.has(skillKey(entry.selectionRef));
      const sourceLabel = entry.sourceLabel ?? '';
      items.push({
        identityRef,
        ref: deferredRef,
        kind: 'skill',
        name: entry.name,
        description: entry.description,
        sourceLabel,
        status: enabled ? 'already_enabled' : 'available',
        ...(enabled ? { reason: 'Already enabled in this chat.' } : {}),
        selection: {
          ref: deferredRef,
          kind: 'skill',
          name: entry.name,
          sourceLabel,
        },
      });
    } else if (entry.kind === 'plugin') {
      if (
        entry.availability === 'disabled' ||
        !pluginListed(entry.harness, options.provider)
      ) {
        continue;
      }
      const identityRef = encodePluginRef(
        entry.selectionRef.marketplaceId,
        entry.selectionRef.pluginName,
      );
      const deferredRef = encodeDeferredCatalogRef(identityRef);
      const enabled = enabledPluginKeys.has(pluginKey(entry.selectionRef));
      const sourceLabel = entry.sourceLabel ?? '';
      const supported =
        entry.harness.supported &&
        (options.provider === 'copilot' || entry.harness.enabled);
      const unsupportedReason =
        options.provider === 'copilot'
          ? 'This plugin has no installed skills, commands, or MCP servers supported by Copilot.'
          : `Plugin is not supported by ${options.provider}.`;
      items.push({
        identityRef,
        ref: deferredRef,
        kind: 'plugin',
        name: entry.name,
        description: entry.description,
        sourceLabel,
        status: !supported
          ? 'unsupported'
          : enabled
            ? 'already_enabled'
            : 'available',
        ...(!supported
          ? { reason: unsupportedReason }
          : enabled
            ? { reason: 'Already enabled in this chat.' }
            : {}),
        selection: {
          ref: deferredRef,
          kind: 'plugin',
          name: entry.name,
          sourceLabel,
        },
        pluginMembers: entry.harness.members,
      });
    } else {
      const identityRef = encodeMcpRef(
        entry.selectionRef.serverId,
        entry.selectionRef.configId,
      );
      const deferredRef = encodeDeferredCatalogRef(identityRef);
      const selected = enabledMcpKeys.has(mcpKey(entry.selectionRef));
      const serverName = entry.name;
      const name =
        entry.configName && entry.configName !== serverName
          ? `${serverName} / ${entry.configName}`
          : serverName;
      const unsupportedReason =
        options.provider === 'antigravity' && entry.transport === 'sse'
          ? 'Antigravity does not support SSE MCP servers.'
          : undefined;
      items.push({
        identityRef,
        ref: deferredRef,
        kind: 'mcp',
        name,
        description: entry.description,
        sourceLabel: serverName,
        status: unsupportedReason
          ? 'unsupported'
          : selected
            ? 'already_enabled'
            : 'available',
        ...(unsupportedReason
          ? { reason: unsupportedReason }
          : selected
            ? { reason: 'Already enabled in this chat.' }
            : {}),
        selection: {
          ref: deferredRef,
          kind: 'mcp',
          name,
          sourceLabel: serverName,
        },
      });
    }
  }

  items.sort(compareCatalogItems);
  const byRef = new Map(items.map((item) => [item.ref, item]));
  return {
    provider: options.provider,
    items,
    byRef,
    additionsFor(selectedItems): DeferredToolsReloadAdditions {
      const additions: DeferredToolsReloadAdditions = {
        skillRefs: [],
        pluginRefs: [],
        mcpServerRefs: [],
      };
      for (const item of selectedItems) {
        if (item.kind === 'skill') {
          const [, sourceId = '', skillName = ''] = item.identityRef.split(':');
          additions.skillRefs.push({
            sourceId: decodeURIComponent(sourceId),
            skillName: decodeURIComponent(skillName),
          });
        } else if (item.kind === 'plugin') {
          const [, marketplaceId = '', pluginName = ''] =
            item.identityRef.split(':');
          additions.pluginRefs.push({
            marketplaceId: decodeURIComponent(marketplaceId),
            pluginName: decodeURIComponent(pluginName),
          });
        } else {
          const [, serverId = '', configId = ''] = item.identityRef.split(':');
          additions.mcpServerRefs.push({
            serverId: decodeURIComponent(serverId),
            configId: decodeURIComponent(configId),
          });
        }
      }
      return additions;
    },
  };
}

export function deferredToolsCatalogEntry(
  entry: CatalogEntry,
  provider: DeferredToolsProvider,
): DeferredToolsCatalogSnapshotEntry | null {
  const content = entry.content;
  if (content.kind === 'skill') {
    if (!content.selectionRef) return null;
    return {
      kind: 'skill',
      name: entry.name,
      description: entry.description,
      ...(entry.sourceLabel !== undefined
        ? { sourceLabel: entry.sourceLabel }
        : {}),
      availability: entry.availability,
      selectionRef: content.selectionRef,
    };
  }
  if (content.kind === 'plugin') {
    const harness = content.harnesses?.[provider];
    if (!content.selectionRef || !harness) return null;
    return {
      kind: 'plugin',
      name: entry.name,
      description: entry.description,
      ...(entry.sourceLabel !== undefined
        ? { sourceLabel: entry.sourceLabel }
        : {}),
      availability: entry.availability,
      selectionRef: content.selectionRef,
      harness: {
        supported: harness.supported,
        enabled: harness.enabled,
        installed: harness.installed,
        members: harness.members.map((member) => ({
          kind: member.kind,
          name: member.name,
          description: member.description,
        })),
      },
    };
  }
  if (content.kind === 'mcp_server') {
    if (!content.selectionRef) return null;
    return {
      kind: 'mcp_server',
      name: entry.name,
      description: entry.description,
      ...(entry.sourceLabel !== undefined
        ? { sourceLabel: entry.sourceLabel }
        : {}),
      ...(content.configName !== undefined
        ? { configName: content.configName }
        : {}),
      ...(content.transport !== undefined
        ? { transport: content.transport }
        : {}),
      selectionRef: content.selectionRef,
    };
  }
  return null;
}

function rankItem(
  item: DeferredCatalogItem,
  query: string,
): DeferredMatchRank | null {
  return rankDeferredText(
    [item.name],
    [item.description, item.sourceLabel, item.kind],
    query,
  );
}

interface QualifiedPluginMemberQuery {
  plugin: string;
  member: string;
}

function parseQualifiedPluginMemberQuery(
  query: string,
): QualifiedPluginMemberQuery | null {
  const trimmed = query.trim();
  const separator = trimmed.indexOf(':');
  if (separator <= 0 || separator === trimmed.length - 1) return null;
  const plugin = trimmed.slice(0, separator).trim();
  const member = trimmed.slice(separator + 1).trim();
  return plugin && member ? { plugin, member } : null;
}

function rankPluginMember(
  plugin: DeferredCatalogItem,
  member: DeferredToolsPluginMember,
  query: string,
): DeferredMatchRank | null {
  const trimmed = query.trim();
  const names = trimmed.includes(' ')
    ? [
        member.name,
        `${plugin.name}:${member.name}`,
        `${plugin.name} ${member.name}`,
      ]
    : [member.name];
  return rankDeferredText(names, [member.description], trimmed);
}

interface RankedPluginMember {
  member: DeferredToolsPluginMember;
  rank: DeferredMatchRank;
}

function comparePluginMembers(
  a: RankedPluginMember,
  b: RankedPluginMember,
): number {
  return (
    (a.member.kind === 'skill' ? 0 : 1) - (b.member.kind === 'skill' ? 0 : 1) ||
    a.rank - b.rank ||
    a.member.name.localeCompare(b.member.name)
  );
}

interface RankedCatalogMatch {
  item: DeferredCatalogItem;
  rank: number;
  pluginRank: number;
  pluginMemberMatch: boolean;
  matchedMembers?: RankedPluginMember[];
}

export function searchDeferredCatalogResult(
  catalog: DeferredCatalog,
  query: string,
  options: { kinds?: DeferredToolsResourceKind[]; limit?: number } = {},
): DeferredCatalogSearchResult {
  const allowedKinds = options.kinds?.length
    ? new Set(options.kinds)
    : undefined;
  const qualified = parseQualifiedPluginMemberQuery(query);
  const rankedByRef = new Map<string, RankedCatalogMatch>();
  for (const item of catalog.items) {
    if (!qualified && (!allowedKinds || allowedKinds.has(item.kind))) {
      const rank = rankItem(item, query);
      if (rank !== null) {
        rankedByRef.set(item.ref, {
          item,
          rank,
          pluginRank: 0,
          pluginMemberMatch: false,
        });
      }
    }

    const deepPluginSearchAllowed =
      item.kind === 'plugin' &&
      (!allowedKinds ||
        allowedKinds.has('skill') ||
        allowedKinds.has('plugin'));
    if (!deepPluginSearchAllowed || !item.pluginMembers?.length) {
      continue;
    }

    const pluginRank = qualified ? rankItem(item, qualified.plugin) : 0;
    if (qualified && pluginRank === null) continue;
    const memberQuery = qualified?.member ?? query;
    const matchedMembers = item.pluginMembers
      .map((member): RankedPluginMember | null => {
        const rank = rankPluginMember(item, member, memberQuery);
        return rank === null ? null : { member, rank };
      })
      .filter((match): match is RankedPluginMember => match !== null)
      .sort(comparePluginMembers);
    if (matchedMembers.length === 0) continue;

    const existing = rankedByRef.get(item.ref);
    if (existing) {
      existing.matchedMembers = matchedMembers;
      continue;
    }
    rankedByRef.set(item.ref, {
      item,
      rank: matchedMembers[0]?.rank ?? 3,
      pluginRank: pluginRank ?? 0,
      pluginMemberMatch: true,
      matchedMembers,
    });
  }
  let ranked = Array.from(rankedByRef.values());
  if (qualified && ranked.some((match) => match.pluginRank === 0)) {
    ranked = ranked.filter((match) => match.pluginRank === 0);
  }
  ranked.sort(
    (a, b) =>
      Number(a.pluginMemberMatch) - Number(b.pluginMemberMatch) ||
      a.pluginRank - b.pluginRank ||
      a.rank - b.rank ||
      compareCatalogItems(a.item, b.item),
  );
  const unsupportedMatches = ranked.filter(
    ({ item }) => item.status === 'unsupported' || item.status === 'disabled',
  ).length;
  const matches = ranked
    .filter(
      ({ item }) => item.status !== 'unsupported' && item.status !== 'disabled',
    )
    .slice(0, options.limit ?? 10)
    .map(({ item, matchedMembers }): DeferredToolMatch => ({
      ref: item.ref,
      kind: item.kind,
      name: item.name,
      description: item.description,
      ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
      status:
        item.status === 'already_enabled' ? 'already_enabled' : 'available',
      ...(item.reason ? { reason: item.reason } : {}),
      ...(matchedMembers
        ? {
            matchedMembers: matchedMembers.slice(0, 10).map(({ member }) => ({
              kind: member.kind,
              name: `${item.name}:${member.name}`,
              description: member.description,
            })),
          }
        : {}),
    }));
  return { matches, unsupportedMatches };
}

export const DEFERRED_REF_NOT_ISSUED_MESSAGE =
  'This chat has not been given that ref. Search with SearchDeferredTools in this chat, then load a ref it returned.';

export function classifyLoadItems(
  catalog: DeferredCatalog,
  refs: readonly string[],
  issued: (ref: string) => boolean,
): LoadClassification {
  const seen = new Set<string>();
  const selected: DeferredCatalogItem[] = [];
  const rejected: LoadDeferredToolRejection[] = [];
  for (const ref of refs) {
    const trimmed = ref.trim();
    if (!trimmed || seen.has(trimmed)) {
      if (!trimmed) {
        rejected.push({
          ref,
          code: 'invalid_ref',
          message: 'Load item ref must be a non-empty string.',
        });
      }
      continue;
    }
    seen.add(trimmed);
    if (!issued(trimmed)) {
      rejected.push({
        ref: trimmed,
        code: 'not_found',
        message: DEFERRED_REF_NOT_ISSUED_MESSAGE,
      });
      continue;
    }
    const item = catalog.byRef.get(trimmed);
    if (!item) {
      rejected.push({
        ref: trimmed,
        code: 'not_found',
        message: 'Catalog item was not found.',
      });
      continue;
    }
    if (item.status === 'already_enabled') {
      rejected.push({
        ref: trimmed,
        code: 'already_enabled',
        message: item.reason ?? 'Item is already enabled.',
      });
      continue;
    }
    if (item.status === 'unsupported') {
      rejected.push({
        ref: trimmed,
        code: 'unsupported',
        message: item.reason ?? 'Item is unsupported by this provider.',
      });
      continue;
    }
    if (item.status === 'disabled') {
      rejected.push({
        ref: trimmed,
        code: 'disabled',
        message: item.reason ?? 'Item is disabled.',
      });
      continue;
    }
    selected.push(item);
  }

  return {
    willEnable: selected.map(itemSummary),
    rejected,
    additions: catalog.additionsFor(selected),
  };
}

export const MAX_ISSUED_DEFERRED_SCOPES = 256;
export const MAX_ISSUED_DEFERRED_REFS_PER_SCOPE = 2_000;

export class IssuedDeferredRefs {
  private readonly issued = new Map<string, Set<string>>();

  private scopeKey(recipient: DeferredToolsRecipient): string {
    return JSON.stringify([
      recipient.workspaceId,
      recipient.worktreeId,
      recipient.chatId,
    ]);
  }

  record(recipient: DeferredToolsRecipient, refs: readonly string[]): void {
    if (refs.length === 0) return;
    const key = this.scopeKey(recipient);
    const current = this.issued.get(key) ?? new Set<string>();
    this.issued.delete(key);
    for (const ref of refs) {
      current.delete(ref);
      current.add(ref);
    }
    for (const ref of current) {
      if (current.size <= MAX_ISSUED_DEFERRED_REFS_PER_SCOPE) break;
      current.delete(ref);
    }
    this.issued.set(key, current);
    for (const oldest of this.issued.keys()) {
      if (this.issued.size <= MAX_ISSUED_DEFERRED_SCOPES) break;
      this.issued.delete(oldest);
    }
  }

  wasIssued(recipient: DeferredToolsRecipient, ref: string): boolean {
    return this.issued.get(this.scopeKey(recipient))?.has(ref) === true;
  }

  clear(): void {
    this.issued.clear();
  }
}
