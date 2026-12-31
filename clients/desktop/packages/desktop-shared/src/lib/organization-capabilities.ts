import { z } from 'zod';
import { CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT } from '@canopy/protocol/canopy-core';
import {
  SelectionRefOwnerSchema,
  sameSelectionRefOwner,
  type SelectionRefOwner,
} from '@canopy/protocol/plugins';
import type { ChatTabPluginSelections } from '../types';

export const ORGANIZATION_SKILL_SOURCE_PREFIX = 'org:';

export function organizationSkillSourceId(organizationId: string): string {
  return `${ORGANIZATION_SKILL_SOURCE_PREFIX}${organizationId}`;
}

export function isOrganizationSkillSourceId(sourceId: string): boolean {
  return sourceId.startsWith(ORGANIZATION_SKILL_SOURCE_PREFIX);
}

export function organizationIdOfSkillSource(
  sourceId: string,
): string | undefined {
  if (!isOrganizationSkillSourceId(sourceId)) return undefined;
  const organizationId = sourceId.slice(
    ORGANIZATION_SKILL_SOURCE_PREFIX.length,
  );
  return organizationId.trim().length > 0 ? organizationId : undefined;
}

export function organizationSkillDisplayName(skillName: string): string {
  const dash = skillName.lastIndexOf('-');
  return dash > 0 ? skillName.slice(0, dash) : skillName;
}

export interface OrganizationCapabilityScope {
  readonly organizationId: string;
  readonly projectId: string | null;
}

export function organizationCapabilityScopeKey(
  scope: OrganizationCapabilityScope,
): string {
  return scope.projectId === null
    ? `organization:${scope.organizationId}`
    : `project:${scope.organizationId}:${scope.projectId}`;
}

export type InstalledOrganizationItem =
  | {
      readonly key: string;
      readonly name: string;
      readonly source: 'organization' | 'project';
      readonly status: 'installed';
      readonly skillRef?: { sourceId: string; skillName: string };
      readonly pluginRef?: { marketplaceId: string; pluginName: string };
      readonly agentRef?: { agentId: string; createdByOrganization: boolean };
      readonly pipelineRef?: { remoteId: string };
      readonly contentHash?: string;
    }
  | {
      readonly key: string;
      readonly name: string;
      readonly source: 'organization' | 'project';
      readonly status: 'failed' | 'unsupported';
    };

export interface OrganizationSharedConnection {
  readonly key: string;
  readonly connectionId: string;
  readonly name: string;
  readonly source: 'organization' | 'project';
  readonly serverKey: string;
  readonly configId: string;
  readonly identityKind: 'user' | 'bot';
  readonly status: 'pending' | 'connected' | 'needsSignIn' | 'disconnected';
}

export interface OrganizationCapabilitySnapshot {
  readonly scope: OrganizationCapabilityScope;
  readonly accountId: string;
  readonly setupRevision: number | null;
  readonly defaultsRevision: number;
  readonly fetchedAt: number;
  readonly items: readonly InstalledOrganizationItem[];
  readonly switchedOffPipelines?: readonly string[];
  readonly connections?: readonly OrganizationSharedConnection[];
}

export function organizationLayerSelections(
  snapshot: OrganizationCapabilitySnapshot,
): ChatTabPluginSelections {
  const owner: SelectionRefOwner = {
    type: 'organization',
    organizationId: snapshot.scope.organizationId,
  };
  const skillRefs: ChatTabPluginSelections['skillRefs'] = [];
  const pluginRefs: ChatTabPluginSelections['pluginRefs'] = [];
  for (const item of snapshot.items) {
    if (item.status !== 'installed') continue;
    if (item.skillRef) skillRefs.push({ ...item.skillRef, owner });
    if (item.pluginRef) pluginRefs.push({ ...item.pluginRef, owner });
  }
  const mcpServerRefs = (snapshot.connections ?? []).map((connection) => ({
    serverId: connection.serverKey,
    configId: connection.configId,
    owner,
  }));
  return { collectionIds: [], skillRefs, pluginRefs, mcpServerRefs };
}

export const organizationConnectorRefKey = (ref: {
  serverId: string;
  configId: string;
}): string => JSON.stringify([ref.serverId, ref.configId]);

const skillKey = (ref: { sourceId: string; skillName: string }): string =>
  JSON.stringify([ref.sourceId, ref.skillName]);
const pluginKey = (ref: {
  marketplaceId: string;
  pluginName: string;
}): string => JSON.stringify([ref.marketplaceId, ref.pluginName]);

export interface AllowedOrganizationItems {
  readonly organizationId: string;
  readonly selections: ChatTabPluginSelections;
}

export function withOnlyAllowedOrganizationRefs(
  selections: ChatTabPluginSelections,
  allowed: AllowedOrganizationItems | undefined,
): { selections: ChatTabPluginSelections; dropped: ChatTabPluginSelections } {
  const allowedSkills = new Set(
    (allowed?.selections.skillRefs ?? []).map(skillKey),
  );
  const allowedPlugins = new Set(
    (allowed?.selections.pluginRefs ?? []).map(pluginKey),
  );
  const allowedConnectors = new Set(
    (allowed?.selections.mcpServerRefs ?? []).map(organizationConnectorRefKey),
  );
  const ownedByAllowed = (owner: SelectionRefOwner | undefined): boolean =>
    owner !== undefined &&
    allowed !== undefined &&
    owner.organizationId === allowed.organizationId;
  const keepSkill = (
    ref: ChatTabPluginSelections['skillRefs'][number],
  ): boolean =>
    ref.owner === undefined && !isOrganizationSkillSourceId(ref.sourceId)
      ? true
      : ownedByAllowed(ref.owner) && allowedSkills.has(skillKey(ref));
  const keepPlugin = (
    ref: ChatTabPluginSelections['pluginRefs'][number],
  ): boolean =>
    ref.owner === undefined
      ? true
      : ownedByAllowed(ref.owner) && allowedPlugins.has(pluginKey(ref));
  const keepConnector = (
    ref: NonNullable<ChatTabPluginSelections['mcpServerRefs']>[number],
  ): boolean =>
    ref.owner === undefined
      ? true
      : ownedByAllowed(ref.owner) &&
        allowedConnectors.has(organizationConnectorRefKey(ref));
  const skillRefs = selections.skillRefs.filter(keepSkill);
  const pluginRefs = selections.pluginRefs.filter(keepPlugin);
  const mcpServerRefs = (selections.mcpServerRefs ?? []).filter(keepConnector);
  return {
    selections: {
      ...selections,
      skillRefs,
      pluginRefs,
      ...(selections.mcpServerRefs ? { mcpServerRefs } : {}),
    },
    dropped: {
      collectionIds: [],
      skillRefs: selections.skillRefs.filter((ref) => !keepSkill(ref)),
      pluginRefs: selections.pluginRefs.filter((ref) => !keepPlugin(ref)),
      mcpServerRefs: (selections.mcpServerRefs ?? []).filter(
        (ref) => !keepConnector(ref),
      ),
    },
  };
}

export interface OrganizationLayerItem {
  readonly name: string;
  readonly source: 'organization' | 'project';
  readonly ref:
    | {
        readonly kind: 'skill';
        readonly sourceId: string;
        readonly skillName: string;
      }
    | {
        readonly kind: 'plugin';
        readonly marketplaceId: string;
        readonly pluginName: string;
      }
    | {
        readonly kind: 'connector';
        readonly serverId: string;
        readonly configId: string;
        readonly connectionId: string;
        readonly identityKind: 'user' | 'bot';
        readonly status:
          | 'pending'
          | 'connected'
          | 'needsSignIn'
          | 'disconnected';
      };
}

export interface OrganizationLayerView {
  readonly organizationId: string;
  readonly layer: ChatTabPluginSelections;
  readonly items: readonly OrganizationLayerItem[];
}

export function organizationLayerItems(
  snapshot: OrganizationCapabilitySnapshot,
): OrganizationLayerItem[] {
  const items: OrganizationLayerItem[] = [];
  for (const item of snapshot.items) {
    if (item.status !== 'installed') continue;
    if (item.skillRef)
      items.push({
        name: item.name,
        source: item.source,
        ref: { kind: 'skill', ...item.skillRef },
      });
    if (item.pluginRef)
      items.push({
        name: item.name,
        source: item.source,
        ref: { kind: 'plugin', ...item.pluginRef },
      });
  }
  for (const connection of snapshot.connections ?? [])
    items.push({
      name: connection.name,
      source: connection.source,
      ref: {
        kind: 'connector',
        serverId: connection.serverKey,
        configId: connection.configId,
        connectionId: connection.connectionId,
        identityKind: connection.identityKind,
        status: connection.status,
      },
    });
  return items;
}

export function allowedOrganizationItemsOf(
  view: OrganizationLayerView,
): AllowedOrganizationItems {
  return { organizationId: view.organizationId, selections: view.layer };
}

const OrganizationLayerViewSchema = z.object({
  organizationId: z.string().min(1),
  layer: z.object({
    collectionIds: z.array(z.string()),
    skillRefs: z.array(
      z.object({
        sourceId: z.string(),
        skillName: z.string(),
        owner: SelectionRefOwnerSchema,
      }),
    ),
    pluginRefs: z.array(
      z.object({
        marketplaceId: z.string(),
        pluginName: z.string(),
        owner: SelectionRefOwnerSchema,
      }),
    ),
    mcpServerRefs: z
      .array(
        z.object({
          serverId: z.string(),
          configId: z.string(),
          owner: SelectionRefOwnerSchema,
        }),
      )
      .optional(),
  }),
  items: z.array(
    z.object({
      name: z.string(),
      source: z.enum(['organization', 'project']),
      ref: z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('skill'),
          sourceId: z.string(),
          skillName: z.string(),
        }),
        z.object({
          kind: z.literal('plugin'),
          marketplaceId: z.string(),
          pluginName: z.string(),
        }),
        z.object({
          kind: z.literal('connector'),
          serverId: z.string(),
          configId: z.string(),
          connectionId: z.string(),
          identityKind: z.enum(['user', 'bot']),
          status: z.enum([
            'pending',
            'connected',
            'needsSignIn',
            'disconnected',
          ]),
        }),
      ]),
    }),
  ),
});

export function parseOrganizationLayerView(
  value: unknown,
): OrganizationLayerView | null {
  const parsed = OrganizationLayerViewSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function withSelectionOwnersRestored(
  chosen: ChatTabPluginSelections,
  context: {
    readonly previous?: ChatTabPluginSelections;
    readonly organization?: OrganizationLayerView;
  },
): ChatTabPluginSelections {
  type Owners = (SelectionRefOwner | undefined)[];
  const collect = <T extends { owner?: SelectionRefOwner }>(
    refs: readonly T[] | undefined,
    key: (ref: T) => string,
  ): Map<string, Owners> => {
    const owners = new Map<string, Owners>();
    for (const ref of refs ?? []) {
      const list = owners.get(key(ref)) ?? [];
      if (!list.some((owner) => sameSelectionRefOwner(owner, ref.owner)))
        list.push(ref.owner);
      owners.set(key(ref), list);
    }
    return owners;
  };
  const mcpKey = (ref: { serverId: string; configId: string }): string =>
    JSON.stringify([ref.serverId, ref.configId]);
  const previousSkills = collect(context.previous?.skillRefs, skillKey);
  const previousPlugins = collect(context.previous?.pluginRefs, pluginKey);
  const previousMcp = collect(context.previous?.mcpServerRefs, mcpKey);
  const organizationSkills = collect(
    context.organization?.layer.skillRefs,
    skillKey,
  );
  const organizationPlugins = collect(
    context.organization?.layer.pluginRefs,
    pluginKey,
  );
  const organizationConnectors = collect(
    context.organization?.layer.mcpServerRefs,
    mcpKey,
  );
  const expand = <T extends { owner?: SelectionRefOwner }>(
    ref: T,
    owners: Owners | undefined,
  ): T[] => {
    if (!owners?.length) return [ref];
    return owners.map((owner) => {
      const copy = { ...ref };
      delete copy.owner;
      return owner ? { ...copy, owner } : copy;
    });
  };
  return {
    ...chosen,
    skillRefs: chosen.skillRefs.flatMap((ref) => {
      const organizationId = organizationIdOfSkillSource(ref.sourceId);
      return expand(
        ref,
        previousSkills.get(skillKey(ref)) ??
          organizationSkills.get(skillKey(ref)) ??
          (organizationId === undefined
            ? undefined
            : [{ type: 'organization', organizationId }]),
      );
    }),
    pluginRefs: chosen.pluginRefs.flatMap((ref) =>
      expand(
        ref,
        previousPlugins.get(pluginKey(ref)) ??
          organizationPlugins.get(pluginKey(ref)),
      ),
    ),
    ...(chosen.mcpServerRefs
      ? {
          mcpServerRefs: chosen.mcpServerRefs.flatMap((ref) =>
            expand(
              ref,
              previousMcp.get(mcpKey(ref)) ??
                organizationConnectors.get(mcpKey(ref)),
            ),
          ),
        }
      : {}),
  };
}

export interface OrganizationSuggestedBot {
  readonly botId: string;
  readonly name: string;
  readonly description: string | null;
  readonly contentHash: string;
}

export interface OrganizationSuggestedBotsView {
  readonly accountId: string | null;
  readonly organizationId: string | null;
  readonly organizationName: string | null;
  readonly revision: number;
  readonly bots: readonly OrganizationSuggestedBot[];
  readonly hiddenBotIds: readonly string[];
}

export const NO_ORGANIZATION_SUGGESTED_BOTS: OrganizationSuggestedBotsView = {
  accountId: null,
  organizationId: null,
  organizationName: null,
  revision: 0,
  bots: [],
  hiddenBotIds: [],
};

export interface MemberSuggestedBotsView extends OrganizationSuggestedBotsView {
  readonly sequence: number;
}

const SuggestedBotEntrySchema = z.object({
  ref: z.object({ kind: z.literal('suggestedBot'), botId: z.string().min(1) }),
  name: z.string().min(1).max(200),
  description: z.string().max(200).nullable(),
  contentHash: z.string().min(1).max(64),
});

export function parseOrganizationSuggestedBots(
  items: unknown,
): OrganizationSuggestedBot[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const bots: OrganizationSuggestedBot[] = [];
  for (const entry of items) {
    const parsed = SuggestedBotEntrySchema.safeParse(entry);
    if (!parsed.success || seen.has(parsed.data.ref.botId)) continue;
    seen.add(parsed.data.ref.botId);
    bots.push({
      botId: parsed.data.ref.botId,
      name: parsed.data.name,
      description: parsed.data.description,
      contentHash: parsed.data.contentHash,
    });
  }
  return bots;
}

const SuggestedBotIdSchema = z.string().uuid();

export function parseHiddenSuggestedBotIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = new Set<string>();
  for (const entry of value) {
    const parsed = SuggestedBotIdSchema.safeParse(entry);
    if (parsed.success) ids.add(parsed.data.toLowerCase());
    if (ids.size >= CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT) break;
  }
  return [...ids];
}

export function memberSuggestedBots(
  view: OrganizationSuggestedBotsView,
  added: ReadonlySet<string> | null,
): OrganizationSuggestedBotsView {
  if (added === null) return { ...view, bots: [] };
  const hidden = new Set(view.hiddenBotIds.map((id) => id.toLowerCase()));
  return {
    ...view,
    bots: view.bots.filter((bot) => {
      const id = bot.botId.toLowerCase();
      return !hidden.has(id) && !added.has(id);
    }),
  };
}
