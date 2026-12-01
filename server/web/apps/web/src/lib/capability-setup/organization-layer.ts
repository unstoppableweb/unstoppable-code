import 'server-only';
import {
  CLOUD_CURATED_SKILL_SOURCE_ID,
  CLOUD_CUSTOM_SKILL_SOURCE_ID,
} from '@canopy/protocol/canopy-core';
import {
  normalizeShareablePluginRef,
  withSelectionRefOwner,
  type SelectionRefOwner,
  type ShareablePluginRef,
} from '@canopy/protocol/plugins';
import type { RemoteControlChatTabPluginSelections } from '@canopy/protocol/remote-control/shell';
import { prisma } from '@/lib/prisma';
import { CLOUD_CURATED_PLUGIN_MARKETPLACE_ID } from '@/lib/capabilities/cloud-capability-ids';
import type { OrganizationDefaultsLayer } from '@/lib/capabilities/plugin-selection-overrides';
import {
  matchCloudPluginDefault,
  type CloudRunCapabilityCatalog,
} from '@/lib/web-core/cloud-plugin-default-match';
import type { Prisma } from '../../../generated/client';
import {
  organizationDefaultsInUse,
  type CapabilitySetupStore,
} from './service';

// ---------------------------------------------------------------------------
// The organization layer of a cloud chat (CAN-6237 web reader, CAN-6240).
//
// A cloud workspace an organization owns (`CloudWorkspace.ownerOrganizationId`)
// gives its chats the organization's default skills and plugins beside the
// workspace's own defaults. Cloud workspaces are not linked to organization
// projects, so the layer is the organization's defaults only: no project
// additions or switch-offs.
//
// Each item becomes a cloud selection ref the bundle producer understands,
// owned by the organization:
//
// - a skill is its `CustomSkill`: `cloud-custom/<externalId>`;
// - a shared plugin's portable ref is matched, read-only, the way a cloud
//   run's collection default is (`matchCloudPluginDefault`): a built-in
//   plugin or skill is the curated catalog's, a GitHub-hosted one is the one a
//   marketplace of the organization (or the system's) synced from that
//   repository serves. One that matches nothing is left out;
// - agents and pipelines are not selections.
//
// Whether the chat's owner may load each ref stays with the producer's
// visibility rules; which items are the organization's stays with the
// capability setup service, so neither rule is repeated here.
// ---------------------------------------------------------------------------

/** The workspace owner, as the cloud chat reads carry it. */
export interface OrganizationLayerOwner {
  readonly id: number;
  readonly externalId: string;
}

/** Marketplaces read to match GitHub-hosted plugins, at most. */
const MARKETPLACES_LIMIT = 50;
/** Plugins read per marketplace, at most. */
const MARKETPLACE_PLUGINS_LIMIT = 500;

/**
 * The organization layer for a workspace `owner` owns, or null for a Personal
 * workspace (`owner` null) and an organization that never set defaults.
 * `db` is the shared client or the caller's transaction.
 */
export async function readOrganizationCapabilityLayer(
  owner: OrganizationLayerOwner | null,
  db: Prisma.TransactionClient = prisma,
  store?: CapabilitySetupStore,
): Promise<OrganizationDefaultsLayer | null> {
  if (owner === null) return null;
  // Loaded on first use: the store module binds the shared client when it
  // loads, and the cloud service that imports this loads with every route.
  const setupStore =
    store ??
    (await import('./prisma-store')).createPrismaCapabilitySetupStore(db);
  const defaults = await organizationDefaultsInUse(setupStore, owner.id);
  if (defaults === null) return null;
  const organizationOwner: SelectionRefOwner = {
    type: 'organization',
    organizationId: owner.externalId,
  };
  const selections: RemoteControlChatTabPluginSelections = {
    collectionIds: [],
    skillRefs: [],
    pluginRefs: [],
    mcpServerRefs: [],
  };
  const pluginIds: string[] = [];
  for (const item of defaults.items) {
    if (item.kind === 'skill')
      selections.skillRefs.push({
        sourceId: CLOUD_CUSTOM_SKILL_SOURCE_ID,
        skillName: item.id,
        owner: organizationOwner,
      });
    else if (item.kind === 'plugin') pluginIds.push(item.id);
  }
  if (pluginIds.length > 0) {
    const refs = await sharedPluginRefs(db, pluginIds);
    const catalog = await pluginCatalog(db, owner.id, [...refs.values()]);
    for (const id of pluginIds) {
      const ref = refs.get(id);
      if (ref === undefined) continue;
      const match = matchCloudPluginDefault(ref, catalog);
      if (match?.kind === 'plugin')
        selections.pluginRefs.push(
          withSelectionRefOwner(
            {
              marketplaceId: match.marketplaceId,
              pluginName: match.pluginName,
            },
            organizationOwner,
          ),
        );
      else if (match?.kind === 'skill')
        selections.skillRefs.push(
          withSelectionRefOwner(
            { sourceId: match.sourceId, skillName: match.skillName },
            organizationOwner,
          ),
        );
    }
  }
  return {
    organizationId: owner.externalId,
    selections,
    revision: defaults.revision,
  };
}

/** Each shared plugin's portable ref, by its external id; unreadable ones out. */
async function sharedPluginRefs(
  db: Prisma.TransactionClient,
  ids: readonly string[],
): Promise<Map<string, ShareablePluginRef>> {
  const rows = await db.sharedPlugin.findMany({
    where: { externalId: { in: [...new Set(ids)] } },
    select: { externalId: true, ref: true },
  });
  const refs = new Map<string, ShareablePluginRef>();
  for (const row of rows) {
    try {
      refs.set(row.externalId, normalizeShareablePluginRef(row.ref));
    } catch {
      // A stored ref this version cannot read names nothing to load.
    }
  }
  return refs;
}

/** `owner/repo` of a marketplace's stored GitHub source, or undefined. */
function githubRepoOf(sourceSpec: unknown): string | undefined {
  if (typeof sourceSpec !== 'object' || sourceSpec === null) return undefined;
  const type: unknown = Reflect.get(sourceSpec, 'type');
  const owner: unknown = Reflect.get(sourceSpec, 'owner');
  const repo: unknown = Reflect.get(sourceSpec, 'repo');
  return type === 'github' &&
    typeof owner === 'string' &&
    typeof repo === 'string'
    ? `${owner}/${repo}`
    : undefined;
}

/** The member skill names a marketplace plugin's stored inventory lists. */
function memberSkillNames(inventory: unknown): string[] {
  if (typeof inventory !== 'object' || inventory === null) return [];
  const skills: unknown = Reflect.get(inventory, 'skills');
  if (!Array.isArray(skills)) return [];
  return skills.flatMap((skill: unknown) => {
    if (typeof skill !== 'object' || skill === null) return [];
    const name: unknown = Reflect.get(skill, 'name');
    return typeof name === 'string' ? [name] : [];
  });
}

function namesOf(refs: readonly ShareablePluginRef[]): string[] {
  const names = refs.map((ref) =>
    ref.type === 'skill' ? ref.skill_name : ref.plugin_name,
  );
  return [...new Set([...names, ...names.map((name) => name.toLowerCase())])];
}

/**
 * The part of a cloud catalog these refs can match: curated rows by name,
 * and the plugins of the organization's and the system's synced
 * marketplaces when a ref is GitHub-hosted. Read-only; the producer still
 * decides what the chat's owner may load.
 */
async function pluginCatalog(
  db: Prisma.TransactionClient,
  organizationId: number,
  refs: readonly ShareablePluginRef[],
): Promise<CloudRunCapabilityCatalog> {
  const builtin = refs.filter((ref) =>
    ref.type === 'skill'
      ? ref.source.type === 'builtin'
      : ref.marketplace.type === 'builtin',
  );
  const github = refs.some((ref) =>
    ref.type === 'skill'
      ? ref.source.type === 'github'
      : ref.marketplace.type === 'github',
  );
  const builtinNames = namesOf(builtin);
  const [curatedSkills, curatedPlugins, marketplaces] = await Promise.all([
    builtinNames.length === 0
      ? []
      : db.curatedSkill.findMany({
          where: { key: { in: builtinNames } },
          select: { key: true },
        }),
    builtinNames.length === 0
      ? []
      : db.curatedPlugin.findMany({
          where: { key: { in: builtinNames } },
          select: { key: true },
        }),
    github
      ? db.pluginMarketplace.findMany({
          where: {
            pinnedRevision: { not: null },
            OR: [
              {
                ownerType: 'ORGANIZATION',
                ownerOrganizationId: organizationId,
              },
              { ownerType: 'SYSTEM' },
            ],
          },
          select: {
            externalId: true,
            sourceSpec: true,
            plugins: {
              select: { pluginKey: true, memberInventory: true },
              take: MARKETPLACE_PLUGINS_LIMIT,
            },
          },
          take: MARKETPLACES_LIMIT,
        })
      : [],
  ]);
  return {
    // A cloud chat's runner does not stage `builtin:app` skills.
    builtinSkills: new Set<string>(),
    skills: curatedSkills.map((row) => ({
      sourceId: CLOUD_CURATED_SKILL_SOURCE_ID,
      skillName: row.key,
    })),
    plugins: [
      ...curatedPlugins.map((row) => ({
        marketplaceId: CLOUD_CURATED_PLUGIN_MARKETPLACE_ID,
        pluginName: row.key,
      })),
      ...marketplaces.flatMap((marketplace) => {
        const marketplaceRepo = githubRepoOf(marketplace.sourceSpec);
        if (marketplaceRepo === undefined) return [];
        return marketplace.plugins.map((plugin) => ({
          marketplaceId: `marketplace:${marketplace.externalId}`,
          pluginName: plugin.pluginKey,
          marketplaceRepo,
          skills: memberSkillNames(plugin.memberInventory),
        }));
      }),
    ],
  };
}
