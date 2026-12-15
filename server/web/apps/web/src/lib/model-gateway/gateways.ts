import { createHash, randomUUID } from 'node:crypto';
import {
  gatewayBaseUrlSchema,
  gatewayDisplayNameSchema,
  gatewayHostname,
  gatewayModelsSchema,
  type AiGatewayEntry,
  type AiGatewayList,
} from '@canopy/protocol/model-gateway';
import {
  MODEL_GATEWAY_MAX_GATEWAYS,
  type ModelGatewayModel,
} from '@canopy/protocol/canopy-server';
import {
  parseAiGatewayKind,
  type AiGatewayKind,
} from '@canopy/protocol/model-gateway/presets';
import { TeamServiceError } from '@/lib/teams/team-permissions';
import { validateGatewayState } from './validation';
import type { Prisma } from '../../../generated/client';

/**
 * An owner's AI gateway list (CAN-10011). The `ai_gateways` rows are the
 * authority; the owner's `modelGateway*` columns mirror the default, the first
 * gateway, for older clients and every default-only path (cloud chats, the
 * single-gateway operations). This module holds the list rules and the mirror;
 * callers run it inside their own locked, serializable write.
 */
export type GatewayOwnerKind = 'personal' | 'organization';

export interface OwnerGateway {
  readonly gatewayId: string;
  readonly displayName: string | null;
  readonly baseUrl: string;
  readonly kind: AiGatewayKind | null;
  readonly models: readonly ModelGatewayModel[];
  readonly enabled: boolean;
}

export const AI_GATEWAY_ROW_SELECT = {
  id: true,
  externalId: true,
  position: true,
  displayName: true,
  baseUrl: true,
  kind: true,
  models: true,
  enabled: true,
} as const satisfies Prisma.AiGatewaySelect;

export type AiGatewayRow = Prisma.AiGatewayGetPayload<{
  select: typeof AI_GATEWAY_ROW_SELECT;
}>;

/** Every owner column the list reads: the legacy mirror and the owner-level switches. */
export interface OwnerGatewayColumns {
  readonly externalId?: string;
  readonly enforceMemberModelGateway: boolean;
  readonly modelGatewayDisplayName?: string | null;
  readonly modelGatewayBaseUrl: string | null;
  readonly modelGatewayKind?: string | null;
  readonly modelGatewayModels: unknown;
  readonly modelGatewayEnforced: boolean;
  readonly modelGatewayPromptCachePassthrough?: boolean;
  readonly useModelGatewayInCloudChats?: boolean;
  readonly aiGateways?: readonly AiGatewayRow[];
}

/**
 * Only the default's row, for paths that use the default alone (cloud chat
 * routing and keys): `ownerGateways` then returns the default first.
 *
 * With one row, `ownerGateways` can't promote another gateway when the
 * legacy columns drifted from the rows, as pre-migration code still running
 * during a rollout can leave them. Those paths then see no active default and
 * fail closed (no cloud routing, no key) while the full list shows the
 * promoted default. The next write from current code reconciles the rows and
 * ends it; nothing routes to a gateway the owner didn't choose meanwhile.
 */
export const DEFAULT_AI_GATEWAY_INCLUDE: {
  select: typeof AI_GATEWAY_ROW_SELECT;
  orderBy: Prisma.AiGatewayOrderByWithRelationInput[];
  take: number;
} = {
  select: AI_GATEWAY_ROW_SELECT,
  orderBy: [{ position: 'asc' }, { id: 'asc' }],
  take: 1,
};

/** The `aiGateways` include every reader of the list adds to its config select. */
export const AI_GATEWAYS_INCLUDE: {
  select: typeof AI_GATEWAY_ROW_SELECT;
  orderBy: Prisma.AiGatewayOrderByWithRelationInput[];
} = {
  select: AI_GATEWAY_ROW_SELECT,
  orderBy: [{ position: 'asc' }, { id: 'asc' }],
};

const INVALID = (): TeamServiceError =>
  new TeamServiceError(400, 'AI gateway configuration is invalid.');

/** A stored row, or null when it no longer parses. */
function parseRow(row: AiGatewayRow): OwnerGateway | null {
  const baseUrl = gatewayBaseUrlSchema.safeParse(row.baseUrl);
  const displayName = gatewayDisplayNameSchema.safeParse(row.displayName);
  const models = gatewayModelsSchema.safeParse(row.models);
  if (!baseUrl.success || !displayName.success || !models.success) return null;
  return {
    gatewayId: row.externalId,
    displayName: displayName.data,
    baseUrl: baseUrl.data,
    kind: parseAiGatewayKind(row.kind),
    models: models.data,
    enabled: row.enabled,
  };
}

/**
 * The default as the legacy columns describe it, or null without a valid URL.
 * A name or kind the caller didn't select is left out, so it never overwrites
 * the stored row's.
 */
function legacyDefault(
  columns: OwnerGatewayColumns,
):
  | (Pick<OwnerGateway, 'baseUrl'> &
      Partial<Pick<OwnerGateway, 'displayName' | 'kind' | 'models'>>)
  | null {
  const baseUrl = gatewayBaseUrlSchema.safeParse(columns.modelGatewayBaseUrl);
  if (!baseUrl.success) return null;
  const models = gatewayModelsSchema.safeParse(
    columns.modelGatewayModels ?? [],
  );
  const displayName =
    columns.modelGatewayDisplayName === undefined
      ? undefined
      : gatewayDisplayNameSchema.safeParse(columns.modelGatewayDisplayName);
  return {
    baseUrl: baseUrl.data,
    // Models that no longer parse never replace the stored default's.
    ...(models.success ? { models: models.data } : {}),
    ...(displayName === undefined
      ? {}
      : { displayName: displayName.success ? displayName.data : null }),
    ...(columns.modelGatewayKind === undefined
      ? {}
      : { kind: parseAiGatewayKind(columns.modelGatewayKind) }),
  };
}

/**
 * Keep the default first: when it is switched off, the next switched-on
 * gateway moves to the top and the others keep their order. With none on, the
 * order stays and the owner has no active gateway.
 */
export function promoteDefault(
  gateways: readonly OwnerGateway[],
): OwnerGateway[] {
  const first = gateways[0];
  if (first === undefined || first.enabled) return [...gateways];
  const next = gateways.findIndex((gateway) => gateway.enabled);
  if (next < 0) return [...gateways];
  return [
    gateways[next],
    ...gateways.slice(0, next),
    ...gateways.slice(next + 1),
  ];
}

/**
 * The owner's gateways, the default first. Code that predates the list writes
 * only the legacy columns, so they win for the default here: a URL there with
 * no rows is the default (keyed by the config row's ID until a write stores
 * it), no URL there with rows means the default was removed, and different
 * values there replace the default's. Current code writes both together, so
 * this changes nothing for its own writes.
 *
 * `strict` refuses a row that no longer parses, for writes; reads skip it.
 */
export function ownerGateways(
  kind: GatewayOwnerKind,
  columns: OwnerGatewayColumns | null | undefined,
  { strict = false }: { strict?: boolean } = {},
): OwnerGateway[] {
  if (!columns) return [];
  const stored = columns.aiGateways ?? [];
  const parsed = stored.map(parseRow);
  if (strict && parsed.includes(null)) throw INVALID();
  const valid = (list: readonly (OwnerGateway | null)[]): OwnerGateway[] =>
    list.filter((gateway): gateway is OwnerGateway => gateway !== null);
  // Positions come from the stored rows, so a row that no longer parses never
  // shifts which gateway is the default.
  if (columns.modelGatewayBaseUrl === null)
    return promoteDefault(valid(parsed.slice(1)));
  const legacy = legacyDefault(columns);
  if (legacy === null) return promoteDefault(valid(parsed));
  const storedDefault = stored[0];
  if (storedDefault === undefined) {
    if (columns.externalId === undefined) return [];
    return [
      {
        gatewayId: columns.externalId,
        displayName: null,
        kind: null,
        models: [],
        ...legacy,
        enabled: kind === 'personal' ? columns.enforceMemberModelGateway : true,
      },
    ];
  }
  // A default row that no longer parses is rebuilt from the mirror.
  const current: OwnerGateway = parsed[0] ?? {
    gatewayId: storedDefault.externalId,
    displayName: null,
    kind: null,
    baseUrl: legacy.baseUrl,
    models: [],
    enabled: storedDefault.enabled,
  };
  return promoteDefault([
    {
      ...current,
      ...legacy,
      enabled:
        kind === 'personal'
          ? columns.enforceMemberModelGateway
          : current.enabled,
    },
    ...valid(parsed.slice(1)),
  ]);
}

/**
 * A single-gateway write from an older client or the flat organization
 * fields: it edits the default only. Clearing the URL removes the default and
 * the next switched-on gateway takes its place; other gateways are untouched.
 * `enabled` undefined keeps the default's switch.
 */
export function legacyDefaultWrite(
  before: readonly OwnerGateway[],
  next: {
    readonly baseUrl: string | null;
    readonly displayName: string | null;
    readonly kind: AiGatewayKind | null;
    readonly models: readonly ModelGatewayModel[];
    readonly enabled: boolean | undefined;
  },
): OwnerGateway[] {
  if (next.baseUrl === null) return promoteDefault(before.slice(1));
  const current = before[0];
  return promoteDefault([
    {
      gatewayId: current?.gatewayId ?? randomUUID(),
      displayName: next.displayName,
      baseUrl: next.baseUrl,
      kind: next.kind,
      models: next.models,
      enabled: next.enabled ?? current?.enabled ?? true,
    },
    ...before.slice(1),
  ]);
}

/** Whether a gateway reaches anyone: an organization's also needs Offer to members. */
export function gatewayActive(
  kind: GatewayOwnerKind,
  gateway: OwnerGateway,
  offeredToMembers: boolean,
): boolean {
  return gateway.enabled && (kind === 'personal' || offeredToMembers);
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** One gateway's revision: everything an update or removal could overwrite. */
export function aiGatewayRevision(gateway: OwnerGateway): string {
  return sha256([
    gateway.gatewayId,
    gateway.displayName,
    gateway.baseUrl,
    gateway.kind,
    gateway.models,
    gateway.enabled,
  ]);
}

/** The owner-level switches every gateway shares. */
export interface OwnerGatewaySwitches {
  readonly onlyThisGateway: boolean;
  readonly promptCachePassthrough: boolean;
  /** Personal only. */
  readonly useInCloudChats?: boolean;
  /** Organization only. */
  readonly offeredToMembers?: boolean;
}

export function ownerGatewaySwitches(
  kind: GatewayOwnerKind,
  columns: OwnerGatewayColumns | null | undefined,
): OwnerGatewaySwitches {
  const onlyThisGateway = columns?.modelGatewayEnforced === true;
  const promptCachePassthrough =
    columns?.modelGatewayPromptCachePassthrough !== false;
  return kind === 'personal'
    ? {
        onlyThisGateway,
        promptCachePassthrough,
        // Only-mode applies everywhere, so it keeps cloud chats on.
        useInCloudChats:
          !columns ||
          onlyThisGateway ||
          columns.useModelGatewayInCloudChats !== false,
      }
    : {
        onlyThisGateway,
        promptCachePassthrough,
        offeredToMembers: columns?.enforceMemberModelGateway === true,
      };
}

/** The list's revision: its order, so adding, removing or making default, and the owner-level switches. */
export function aiGatewayListRevision(
  gateways: readonly OwnerGateway[],
  switches: OwnerGatewaySwitches,
): string {
  return sha256({
    gateways: gateways.map((gateway) => gateway.gatewayId),
    onlyThisGateway: switches.onlyThisGateway,
    promptCachePassthrough: switches.promptCachePassthrough,
    useInCloudChats: switches.useInCloudChats ?? null,
    offeredToMembers: switches.offeredToMembers ?? null,
  });
}

export function aiGatewayEntry(
  gateway: OwnerGateway,
  index: number,
): AiGatewayEntry {
  return {
    gatewayId: gateway.gatewayId,
    displayName: gateway.displayName,
    baseUrl: gateway.baseUrl,
    kind: gateway.kind,
    models: gateway.models.map((model) => ({
      ...model,
      supportedThinkingLevels: [...model.supportedThinkingLevels],
    })),
    enabled: gateway.enabled,
    isDefault: index === 0,
    revision: aiGatewayRevision(gateway),
  };
}

export function aiGatewayList(
  organizationId: string,
  gateways: readonly OwnerGateway[],
  switches: OwnerGatewaySwitches,
): AiGatewayList {
  return {
    organizationId,
    gateways: gateways.map(aiGatewayEntry),
    revision: aiGatewayListRevision(gateways, switches),
    ...switches,
    canAddGateway: gateways.length < MODEL_GATEWAY_MAX_GATEWAYS,
  };
}

/** The name a gateway is told apart by: its display name, else its host. */
function gatewayNameKey(gateway: OwnerGateway): string {
  return (gateway.displayName ?? gatewayHostname(gateway.baseUrl))
    .trim()
    .toLowerCase();
}

/**
 * The list rules every write path checks, legacy single-gateway writes
 * included: at most 10 gateways, unique names, and model IDs unique across
 * the owner, so `<id>@<orgId>` selections and saved chats name one model.
 * Each gateway's own models are already capped at 100 with unique labels.
 */
export function assertOwnerGatewayRules(
  kind: GatewayOwnerKind,
  gateways: readonly OwnerGateway[],
  offeredToMembers: boolean,
): void {
  if (gateways.length > MODEL_GATEWAY_MAX_GATEWAYS)
    throw new TeamServiceError(
      409,
      `You can add up to ${MODEL_GATEWAY_MAX_GATEWAYS} AI gateways.`,
      { code: 'gateway_limit' },
    );
  const names = new Set<string>();
  const modelIds = new Set<string>();
  for (const gateway of gateways) {
    const name = gatewayNameKey(gateway);
    if (names.has(name))
      throw new TeamServiceError(
        409,
        'Another AI gateway already has this name. Give this one a different name.',
        { code: 'gateway_name_taken' },
      );
    names.add(name);
    for (const model of gateway.models) {
      if (modelIds.has(model.id))
        throw new TeamServiceError(
          409,
          'Another AI gateway already uses one of these model IDs.',
          { code: 'model_id_conflict' },
        );
      modelIds.add(model.id);
    }
    if (
      gatewayActive(kind, gateway, offeredToMembers) &&
      gateway.models.length === 0
    )
      throw new TeamServiceError(
        400,
        'An enabled AI gateway requires a URL and at least one model.',
      );
  }
}

/**
 * Check the mirror with the single-gateway rule: an active default needs a URL
 * and models. An organization's `enforceMemberModelGateway` is Offer to
 * members, so it counts as active only while the default is also switched on.
 */
export function validateLegacyMirror(
  kind: GatewayOwnerKind,
  gateways: readonly OwnerGateway[],
  offeredToMembers: boolean,
): void {
  const mirror = legacyMirrorColumns(kind, gateways, offeredToMembers);
  const first = gateways[0];
  validateGatewayState({
    ...mirror,
    enforceMemberModelGateway:
      first !== undefined && gatewayActive(kind, first, offeredToMembers),
  });
}

/** The legacy columns as they mirror the default. */
export function legacyMirrorColumns(
  kind: GatewayOwnerKind,
  gateways: readonly OwnerGateway[],
  offeredToMembers: boolean,
) {
  const first = gateways[0];
  return {
    modelGatewayBaseUrl: first?.baseUrl ?? null,
    modelGatewayDisplayName: first?.displayName ?? null,
    modelGatewayKind: first?.kind ?? null,
    modelGatewayModels: (first?.models ?? []).map((model) => ({
      ...model,
      supportedThinkingLevels: [...model.supportedThinkingLevels],
    })),
    // Personal: the default's switch. Organization: Offer to members, which
    // needs a gateway to offer.
    enforceMemberModelGateway:
      kind === 'personal'
        ? (first?.enabled ?? false)
        : first !== undefined && offeredToMembers,
  } satisfies Prisma.OrganizationConfigUpdateInput;
}

/**
 * Store `next` as the owner's rows, in order, and return the IDs of removed
 * gateways. The config row must exist. Positions stay dense; a row whose
 * stored values already match is left alone.
 */
export async function saveOwnerGatewayRows(
  tx: Pick<Prisma.TransactionClient, 'aiGateway'>,
  organizationId: number,
  stored: readonly AiGatewayRow[],
  next: readonly OwnerGateway[],
): Promise<string[]> {
  const storedById = new Map(stored.map((row) => [row.externalId, row]));
  const keep = new Set(next.map((gateway) => gateway.gatewayId));
  const removed = stored.filter((row) => !keep.has(row.externalId));
  if (removed.length > 0)
    await tx.aiGateway.deleteMany({
      where: { organizationId, id: { in: removed.map((row) => row.id) } },
    });
  for (const [position, gateway] of next.entries()) {
    const data = {
      position,
      displayName: gateway.displayName,
      baseUrl: gateway.baseUrl,
      kind: gateway.kind,
      models: gateway.models.map((model) => ({
        ...model,
        supportedThinkingLevels: [...model.supportedThinkingLevels],
      })),
      enabled: gateway.enabled,
    };
    const row = storedById.get(gateway.gatewayId);
    if (row === undefined) {
      await tx.aiGateway.create({
        data: { externalId: gateway.gatewayId, organizationId, ...data },
      });
    } else if (
      row.position !== data.position ||
      row.displayName !== data.displayName ||
      row.baseUrl !== data.baseUrl ||
      row.kind !== data.kind ||
      row.enabled !== data.enabled ||
      JSON.stringify(parseRow(row)?.models ?? null) !==
        JSON.stringify(gateway.models)
    ) {
      await tx.aiGateway.update({ where: { id: row.id }, data });
    }
  }
  return removed.map((row) => row.externalId);
}
