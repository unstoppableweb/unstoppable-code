import { createHash } from 'node:crypto';
import {
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  type CanopyCallerDescriptor,
  type CatalogEntry,
  type CatalogPluginHarness,
} from '@canopy/protocol/canopy-core';
import type {
  ChatTabPluginSelections,
  DeferredResourceKind,
  DeferredResourceSummary,
  DeferredToolMatch,
  DeferredToolProvider,
  DeferredToolsReloadAdditions,
  LoadDeferredToolRejection,
} from '@canopy/desktop-shared/types';
import {
  pluginInstalledFor,
  rankDeferredText,
  unsupportedDeferredMatches,
  unsupportedPluginReason,
  unusableMcpServerReason,
  type DeferredMatchRank,
  type DeferredUnsupportedMatch,
} from '@canopy/core-runtime/node/agent/deferred-tools';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import {
  deferredToolsUnusableError,
  resolveDeferredToolSelections,
} from './selections';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';

const DEFERRED_TOOLS_CATALOG_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-agent-deferred-tools',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants: [CORE_AGENT_DEFERRED_TOOLS_GRANTS.search],
};

export type DeferredCatalogItemStatus =
  | 'available'
  | 'already_enabled'
  | 'unsupported'
  | 'disabled';

export interface DeferredCatalogItem {
  identityRef: string;
  ref: string;
  kind: DeferredResourceKind;
  name: string;
  description: string;
  sourceLabel?: string;
  status: DeferredCatalogItemStatus;
  reason?: string;
  selection: DeferredResourceSummary;
  pluginMembers?: DeferredPluginMember[];
}

interface DeferredPluginMember {
  kind: 'skill' | 'command';
  name: string;
  description: string;
}

export interface DeferredCatalog {
  provider: DeferredToolProvider;
  items: DeferredCatalogItem[];
  byRef: Map<string, DeferredCatalogItem>;
  additionsFor(
    items: readonly DeferredCatalogItem[],
  ): DeferredToolsReloadAdditions;
}

export interface LoadClassification {
  willEnable: DeferredResourceSummary[];
  rejected: LoadDeferredToolRejection[];
  additions: DeferredToolsReloadAdditions;
}

export interface BuildDeferredToolsCatalogOptions {
  provider: DeferredToolProvider;
  pluginSelections?: ChatTabPluginSelections;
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

function itemSummary(item: DeferredCatalogItem): DeferredResourceSummary {
  return {
    ref: item.ref,
    kind: item.kind,
    name: item.name,
    ...(item.sourceLabel ? { sourceLabel: item.sourceLabel } : {}),
  };
}

type EntryLabels = Pick<CatalogEntry, 'name' | 'description' | 'sourceLabel'>;

function skillItem(
  entry: EntryLabels,
  ref: { sourceId: string; skillName: string },
  enabledKeys: ReadonlySet<string>,
): DeferredCatalogItem {
  const identityRef = encodeSkillRef(ref.sourceId, ref.skillName);
  const deferredRef = encodeDeferredCatalogRef(identityRef);
  const enabled = enabledKeys.has(skillKey(ref));
  const sourceLabel = entry.sourceLabel ?? '';
  return {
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
  };
}

function pluginItem(
  entry: EntryLabels,
  ref: { marketplaceId: string; pluginName: string },
  harness: CatalogPluginHarness,
  provider: DeferredToolProvider,
  enabledKeys: ReadonlySet<string>,
): DeferredCatalogItem {
  const identityRef = encodePluginRef(ref.marketplaceId, ref.pluginName);
  const deferredRef = encodeDeferredCatalogRef(identityRef);
  const enabled = enabledKeys.has(pluginKey(ref));
  const sourceLabel = entry.sourceLabel ?? '';
  const supported =
    harness.supported && (provider === 'copilot' || harness.enabled);
  return {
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
      ? { reason: unsupportedPluginReason(provider, harness) }
      : enabled
        ? { reason: 'Already enabled in this chat.' }
        : {}),
    selection: {
      ref: deferredRef,
      kind: 'plugin',
      name: entry.name,
      sourceLabel,
    },
    pluginMembers: harness.members,
  };
}

function mcpItem(
  entry: EntryLabels,
  configName: string | undefined,
  ref: { serverId: string; configId: string },
  enabledKeys: ReadonlySet<string>,
  unsupportedReason?: string,
): DeferredCatalogItem {
  const identityRef = encodeMcpRef(ref.serverId, ref.configId);
  const deferredRef = encodeDeferredCatalogRef(identityRef);
  const selected = enabledKeys.has(mcpKey(ref));
  const serverName = entry.name;
  const name =
    configName && configName !== serverName
      ? `${serverName} / ${configName}`
      : serverName;
  return {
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
    selection: { ref: deferredRef, kind: 'mcp', name, sourceLabel: serverName },
  };
}

async function readCatalogSnapshotEntries(): Promise<readonly CatalogEntry[]> {
  const { getActiveDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  const { entries } = await getActiveDesktopRuntime().query(
    'core.catalog.snapshot.get',
    {
      scope: {},
      kinds: ['skill', 'plugin', 'mcp_server'],
      includeUnavailable: true,
    },
    { caller: DEFERRED_TOOLS_CATALOG_CALLER },
  );
  return entries;
}

export async function assertMcpServersUsable(
  refs: DeferredToolsReloadAdditions['mcpServerRefs'],
): Promise<void> {
  if (refs.length === 0) return;
  const asked = new Set(refs.map(mcpKey));
  const reasons = (await readCatalogSnapshotEntries()).flatMap((entry) => {
    const { content } = entry;
    const reason =
      content.kind === 'mcp_server' &&
      content.selectionRef &&
      asked.has(mcpKey(content.selectionRef))
        ? unusableMcpServerReason(entry)
        : undefined;
    return reason === undefined ? [] : [reason];
  });
  if (reasons.length > 0) throw deferredToolsUnusableError(reasons);
}

export async function buildDeferredToolsCatalog(
  options: BuildDeferredToolsCatalogOptions,
): Promise<DeferredCatalog> {
  const effective = await resolveDeferredToolSelections(
    normalizePluginSelections(options.pluginSelections),
  );
  const enabledSkillKeys = new Set(effective.skillRefs.map(skillKey));
  const enabledPluginKeys = new Set(effective.pluginRefs.map(pluginKey));
  const enabledMcpKeys = new Set(effective.mcpServerRefs.map(mcpKey));

  const items: DeferredCatalogItem[] = [];
  for (const entry of await readCatalogSnapshotEntries()) {
    const content = entry.content;
    if (content.kind === 'skill') {
      if (entry.availability === 'disabled' || !content.selectionRef) continue;
      items.push(skillItem(entry, content.selectionRef, enabledSkillKeys));
    } else if (content.kind === 'plugin') {
      const harness = content.harnesses?.[options.provider];
      if (
        entry.availability === 'disabled' ||
        !content.selectionRef ||
        !content.harnesses ||
        !harness ||
        !pluginInstalledFor(content.harnesses, options.provider)
      )
        continue;
      items.push(
        pluginItem(
          entry,
          content.selectionRef,
          harness,
          options.provider,
          enabledPluginKeys,
        ),
      );
    } else if (content.kind === 'mcp_server') {
      if (!content.selectionRef) continue;
      items.push(
        mcpItem(
          entry,
          content.configName,
          content.selectionRef,
          enabledMcpKeys,
          options.provider === 'antigravity' && content.transport === 'sse'
            ? 'Antigravity does not support SSE MCP servers.'
            : undefined,
        ),
      );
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
  member: DeferredPluginMember,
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
  member: DeferredPluginMember;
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

export interface DeferredCatalogSearchResult {
  matches: DeferredToolMatch[];
  unsupportedMatches: number;
  unsupported: DeferredUnsupportedMatch[];
}

export function searchDeferredCatalogResult(
  catalog: DeferredCatalog,
  query: string,
  options: { kinds?: DeferredResourceKind[]; limit?: number } = {},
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
  return {
    matches,
    unsupportedMatches,
    unsupported: unsupportedDeferredMatches(ranked.map(({ item }) => item)),
  };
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
