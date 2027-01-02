import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isOrganizationSkillSourceId } from '@canopy/desktop-shared/lib/organization-capabilities';
import type { ChatTabPluginSelections } from '@canopy/desktop-shared/types';
import {
  isMcpServersIndexFile,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  installedItemKey,
  type InstalledItemRef,
} from '@canopy/protocol/installed-items';
import { isDeviceMcpServerId } from '@canopy/protocol/mcp-servers';
import {
  isCuratedPluginMarketplaceId,
  type MarketplaceInfo,
} from '@canopy/protocol/plugins';
import {
  SKIPPED_PICK_NAME_MAX,
  SKIPPED_PICK_REASON_MAX,
  SKIPPED_PICK_SOURCES_MAX,
  SKIPPED_PICKS_MAX,
  type SkippedPick,
  type SkippedPickKind,
  type SkippedPickPlace,
  type SkippedPickSource,
} from '@canopy/protocol/skipped-picks';
import { readCollectionConfig } from '../collections/collection-store';
import { getMcpServersIndexFilePath } from '../lib/paths';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException, isRecord } from '../lib/type-guards';
import {
  getSkillDir,
  getSkillsRootDir,
  isBuiltinSourceId,
} from '../skills/paths';
import { curatedCatalogDropped } from './curated-plugin-sync';

type GoneRef = Exclude<InstalledItemRef, { kind: 'account-mcp' }>;

export interface GonePick {
  readonly ref: GoneRef;
  readonly reason: string;
  readonly login?: { readonly name: string };
}

export interface PickLayers {
  readonly project?: ChatTabPluginSelections;
  readonly global?: ChatTabPluginSelections;
  readonly organization?: ChatTabPluginSelections;
}

type Read =
  | { readonly state: 'absent' | 'unreadable' }
  | { readonly state: 'read'; readonly value: unknown };

async function readJson(file: string): Promise<Read> {
  try {
    return {
      state: 'read',
      value: JSON.parse(await fs.readFile(file, 'utf8')),
    };
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT')
      return { state: 'absent' };
    logMainProcessWarn(
      "[plugins] Couldn't check whether a selected item still exists",
      error instanceof Error ? error.name : 'unknown',
    );
    return { state: 'unreadable' };
  }
}

async function isAbsent(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return false;
  } catch (error) {
    if (isErrnoException(error)) return error.code === 'ENOENT';
    throw error;
  }
}

export async function isGoneMcpServer(
  {
    serverId,
    configId,
  }: { readonly serverId: string; readonly configId: string },
  saved: { readonly file?: McpServerFile; readonly absent?: boolean },
): Promise<boolean> {
  if (!isDeviceMcpServerId(serverId)) return false;
  if (saved.file)
    return !saved.file.server.configs.some(({ id }) => id === configId);
  if (!saved.absent) return false;
  const index = await readJson(getMcpServersIndexFilePath());
  return (
    index.state === 'read' &&
    isMcpServersIndexFile(index.value) &&
    !index.value.servers.some(({ id }) => id === serverId)
  );
}

export async function isGoneSkill({
  sourceId,
  skillName,
}: {
  readonly sourceId: string;
  readonly skillName: string;
}): Promise<boolean> {
  if (isBuiltinSourceId(sourceId) || isOrganizationSkillSourceId(sourceId))
    return false;
  return (
    !(await isAbsent(getSkillsRootDir())) &&
    (await isAbsent(getSkillDir(sourceId, skillName)))
  );
}

function listsPlugin(manifest: unknown, pluginName: string): boolean | null {
  if (!isRecord(manifest) || !Array.isArray(manifest.plugins)) return null;
  return manifest.plugins.some(
    (entry: unknown) =>
      isRecord(entry) &&
      typeof entry.name === 'string' &&
      entry.name.toLowerCase() === pluginName.toLowerCase(),
  );
}

export async function isGonePlugin(
  {
    marketplaceId,
    pluginName,
  }: { readonly marketplaceId: string; readonly pluginName: string },
  marketplaces: readonly MarketplaceInfo[],
): Promise<boolean> {
  const marketplace = marketplaces.find(({ id }) => id === marketplaceId);
  if (
    !marketplace ||
    marketplace.builtIn ||
    marketplace.plugins.some(
      ({ name }) => name.toLowerCase() === pluginName.toLowerCase(),
    )
  )
    return false;
  const roots = new Set(
    [
      marketplace.installLocation,
      marketplace.providerStatus.claude.installLocation,
      marketplace.providerStatus.codex.installLocation,
    ].filter((root): root is string => !!root && path.isAbsolute(root)),
  );
  const manifests = await Promise.all(
    [...roots].flatMap((root) => [
      readJson(path.join(root, '.claude-plugin', 'marketplace.json')),
      readJson(path.join(root, '.agents', 'plugins', 'marketplace.json')),
    ]),
  );
  const found = manifests.filter(({ state }) => state !== 'absent');
  if (
    found.length === 0 ||
    !found.every(
      (manifest) =>
        manifest.state === 'read' &&
        listsPlugin(manifest.value, pluginName) === false,
    )
  )
    return false;
  return (
    !isCuratedPluginMarketplaceId(marketplaceId) ||
    curatedCatalogDropped(pluginName)
  );
}

export const goneKey = ({ ref }: GonePick): string => installedItemKey(ref);

function keysOf(
  picks: Pick<ChatTabPluginSelections, 'skillRefs' | 'pluginRefs'> &
    Partial<Pick<ChatTabPluginSelections, 'mcpServerRefs' | 'collectionIds'>>,
): Set<string> {
  return new Set([
    ...picks.skillRefs.map(({ sourceId, skillName }) =>
      installedItemKey({ kind: 'skill', sourceId, skillName }),
    ),
    ...picks.pluginRefs.map(({ marketplaceId, pluginName }) =>
      installedItemKey({ kind: 'plugin', marketplaceId, pluginName }),
    ),
    ...(picks.mcpServerRefs ?? [])
      .filter(({ owner }) => owner === undefined)
      .map(({ serverId, configId }) =>
        installedItemKey({ kind: 'mcp-config', serverId, configId }),
      ),
    ...(picks.collectionIds ?? []).map((collectionId) =>
      installedItemKey({ kind: 'collection', collectionId }),
    ),
  ]);
}

interface Holder {
  readonly source: SkippedPickSource;
  readonly keys: ReadonlySet<string>;
}

async function holdersOf(
  place: SkippedPickPlace,
  picks: ChatTabPluginSelections,
  gone: ReadonlySet<string>,
  readCollection: typeof readCollectionConfig = readCollectionConfig,
): Promise<Holder[]> {
  const holders: Holder[] = [{ source: { place }, keys: keysOf(picks) }];
  for (const id of picks.collectionIds) {
    if (gone.has(installedItemKey({ kind: 'collection', collectionId: id })))
      continue;
    const collection = (await readCollection(id))?.collection;
    if (!collection) continue;
    const name = collection.name.trim().slice(0, SKIPPED_PICK_NAME_MAX);
    holders.push({
      source: { place, collection: { id, ...(name && { name }) } },
      keys: keysOf({
        skillRefs: collection.skills,
        pluginRefs: collection.plugins,
        mcpServerRefs: collection.mcpServers ?? [],
      }),
    });
  }
  return holders;
}

const readableCollection: typeof readCollectionConfig = (id) =>
  readCollectionConfig(id).catch((error: unknown) => {
    logMainProcessWarn(
      "[plugins] Couldn't read a collection of the defaults",
      error,
    );
    return null;
  });

const KINDS: Readonly<Record<GoneRef['kind'], SkippedPickKind>> = {
  skill: 'skill',
  plugin: 'plugin',
  collection: 'collection',
  'mcp-config': 'mcp-server',
};

function nameOf(ref: GoneRef): string | undefined {
  if (ref.kind === 'skill') return ref.skillName;
  return ref.kind === 'plugin' ? ref.pluginName : undefined;
}

export async function skippablePicks(
  gone: readonly GonePick[],
  chosen: {
    readonly place: SkippedPickPlace;
    readonly picks: ChatTabPluginSelections;
  },
  layers: PickLayers = {},
  skipsLogins = false,
): Promise<SkippedPick[]> {
  if (gone.length === 0) return [];
  const keys = new Set(gone.map(goneKey));
  const { project, global, organization } = layers;
  const holders = [
    ...(await holdersOf(chosen.place, chosen.picks, keys)),
    ...(project
      ? await holdersOf('project', project, keys, readableCollection)
      : []),
    ...(global
      ? await holdersOf('global', global, keys, readableCollection)
      : []),
  ];
  const required = organization
    ? await holdersOf('project', organization, keys)
    : [];
  return gone.flatMap((pick) => {
    const key = goneKey(pick);
    const from = holders
      .filter((holder) => holder.keys.has(key))
      .map(({ source }) => source);
    if (from.length === 0 || required.some((holder) => holder.keys.has(key)))
      return [];
    if (
      pick.login &&
      (!skipsLogins || !from.some(({ place }) => place === 'chat'))
    )
      return [];
    const name = (pick.login?.name.trim() || nameOf(pick.ref))?.slice(
      0,
      SKIPPED_PICK_NAME_MAX,
    );
    return [
      {
        key,
        kind: KINDS[pick.ref.kind],
        ...(name && { name }),
        ...(pick.login && { cause: 'login' as const }),
        from: from.slice(0, SKIPPED_PICK_SOURCES_MAX),
        reason: pick.reason.slice(0, SKIPPED_PICK_REASON_MAX),
      },
    ];
  });
}

export async function organizationNeeds(
  keys: ReadonlySet<string>,
  organization: ChatTabPluginSelections | undefined,
): Promise<boolean> {
  if (!organization) return false;
  const needed = await holdersOf('project', organization, new Set());
  return needed.some((holder) => [...keys].some((key) => holder.keys.has(key)));
}

export async function withoutGonePicks<
  T extends { readonly unprepared: string[]; readonly gone?: GonePick[] },
>(
  resolve: (leaveOut?: ReadonlySet<string>) => Promise<T>,
  skippable: (gone: readonly GonePick[]) => Promise<SkippedPick[]>,
): Promise<{ readonly sources: T; readonly skipped: SkippedPick[] }> {
  let sources = await resolve();
  const skipped = new Map<string, SkippedPick>();
  while (sources.gone?.length) {
    const more = (await skippable(sources.gone))
      .filter(({ key }) => !skipped.has(key))
      .slice(0, SKIPPED_PICKS_MAX - skipped.size);
    if (more.length === 0) break;
    for (const pick of more) skipped.set(pick.key, pick);
    sources = await resolve(new Set(skipped.keys()));
  }
  return { sources, skipped: [...skipped.values()] };
}
