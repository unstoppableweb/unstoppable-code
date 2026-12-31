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

export const DEFAULT_AI_GATEWAY_INCLUDE: {
  select: typeof AI_GATEWAY_ROW_SELECT;
  orderBy: Prisma.AiGatewayOrderByWithRelationInput[];
  take: number;
} = {
  select: AI_GATEWAY_ROW_SELECT,
  orderBy: [{ position: 'asc' }, { id: 'asc' }],
  take: 1,
};

export const AI_GATEWAYS_INCLUDE: {
  select: typeof AI_GATEWAY_ROW_SELECT;
  orderBy: Prisma.AiGatewayOrderByWithRelationInput[];
} = {
  select: AI_GATEWAY_ROW_SELECT,
  orderBy: [{ position: 'asc' }, { id: 'asc' }],
};

const INVALID = (): TeamServiceError =>
  new TeamServiceError(400, 'AI gateway configuration is invalid.');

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
    ...(models.success ? { models: models.data } : {}),
    ...(displayName === undefined
      ? {}
      : { displayName: displayName.success ? displayName.data : null }),
    ...(columns.modelGatewayKind === undefined
      ? {}
      : { kind: parseAiGatewayKind(columns.modelGatewayKind) }),
  };
}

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

export interface OwnerGatewaySwitches {
  readonly onlyThisGateway: boolean;
  readonly promptCachePassthrough: boolean;
  readonly useInCloudChats?: boolean;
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

function gatewayNameKey(gateway: OwnerGateway): string {
  return (gateway.displayName ?? gatewayHostname(gateway.baseUrl))
    .trim()
    .toLowerCase();
}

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
    enforceMemberModelGateway:
      kind === 'personal'
        ? (first?.enabled ?? false)
        : first !== undefined && offeredToMembers,
  } satisfies Prisma.OrganizationConfigUpdateInput;
}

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
