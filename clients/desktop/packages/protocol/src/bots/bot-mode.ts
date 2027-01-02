import { z } from 'zod';
import type { WorkspaceContext } from '../workspace-context';

export const BOT_MODES = [
  'read-only',
  'asks-first',
  'decides-small-things',
  'autopilot',
] as const;

export type BotMode = (typeof BOT_MODES)[number];

export const BOT_MODE_LABELS: Readonly<Record<BotMode, string>> = {
  'read-only': 'Read-only',
  'asks-first': 'Asks first',
  'decides-small-things': 'Decides small things',
  autopilot: 'Autopilot',
};

export const BOT_MODE_DEFAULT: BotMode = 'autopilot';

export const BOT_MODE_WHEN_UNKNOWN: BotMode = 'decides-small-things';

export const BotModeSchema = z.enum(BOT_MODES);

export function parseBotMode(value: unknown): BotMode | undefined {
  return BOT_MODES.find((mode) => mode === value);
}

export function parseStoredBotMode(value: unknown): BotMode | undefined {
  return value === undefined || value === null
    ? undefined
    : (parseBotMode(value) ?? BOT_MODES[0]);
}

export function hasInvalidDefaultBotMode(patch: object): boolean {
  return (
    Object.prototype.hasOwnProperty.call(patch, 'defaultBotMode') &&
    parseBotMode(Reflect.get(patch, 'defaultBotMode')) === undefined
  );
}

function botModeRank(mode: BotMode): number {
  return BOT_MODES.indexOf(mode);
}

export function isBotModeAbove(mode: BotMode, max: BotMode): boolean {
  return botModeRank(mode) > botModeRank(max);
}

export function capMode(
  mode: BotMode,
  max: BotMode | null | undefined,
): BotMode {
  return max !== null && max !== undefined && isBotModeAbove(mode, max)
    ? max
    : mode;
}

export interface OrgBotModePolicy {
  readonly defaultMode: BotMode | null;
  readonly maxMode: BotMode | null;
}

export function orgBotModePolicyFromConfig(config: {
  botDefaultMode?: unknown;
  botMaxMode?: unknown;
}): OrgBotModePolicy {
  return {
    defaultMode: parseStoredBotMode(config.botDefaultMode) ?? null,
    maxMode: parseStoredBotMode(config.botMaxMode) ?? null,
  };
}

export const UNKNOWN_ORG_BOT_MODE_POLICY: OrgBotModePolicy = {
  defaultMode: null,
  maxMode: BOT_MODE_WHEN_UNKNOWN,
};

export type BotModeSource =
  | 'bot'
  | 'personal-default'
  | 'org-default'
  | 'built-in';

export interface EffectiveBotMode {
  readonly mode: BotMode;
  readonly source: BotModeSource;
  readonly cappedByOrg: boolean;
  readonly orgMaxMode: BotMode | null;
  readonly unconfirmed?: true;
}

export function lowerEffectiveBotMode(
  own: EffectiveBotMode,
  other: EffectiveBotMode,
): EffectiveBotMode {
  const limits = [own.orgMaxMode, other.orgMaxMode].filter(
    (mode) => mode !== null,
  );
  return {
    ...(isBotModeAbove(other.mode, own.mode) ? own : other),
    cappedByOrg: own.cappedByOrg || other.cappedByOrg,
    orgMaxMode: limits.reduce<BotMode | null>(
      (lowest, mode) =>
        lowest === null || isBotModeAbove(lowest, mode) ? mode : lowest,
      null,
    ),
  };
}

export interface BotModeResolverInput {
  readonly context: WorkspaceContext;
  readonly botMode: unknown;
  readonly personalDefault: unknown;
  readonly orgPolicy: OrgBotModePolicy | undefined;
  readonly readFailed?: boolean;
}

export function resolveBotMode(input: BotModeResolverInput): EffectiveBotMode {
  const received = input.orgPolicy ?? UNKNOWN_ORG_BOT_MODE_POLICY;
  const policy =
    input.context.kind === 'organization'
      ? orgBotModePolicyFromConfig({
          botDefaultMode: received.defaultMode,
          botMaxMode: received.maxMode,
        })
      : undefined;
  const botMode = parseStoredBotMode(input.botMode);
  const orgDefault = policy?.defaultMode ?? undefined;
  const personalDefault = parseStoredBotMode(input.personalDefault);
  const [chosen, source]: readonly [BotMode, BotModeSource] =
    botMode !== undefined
      ? [botMode, 'bot']
      : orgDefault !== undefined
        ? [orgDefault, 'org-default']
        : personalDefault !== undefined
          ? [personalDefault, 'personal-default']
          : [
              input.readFailed === true
                ? BOT_MODE_WHEN_UNKNOWN
                : BOT_MODE_DEFAULT,
              'built-in',
            ];
  const mode = capMode(chosen, policy?.maxMode);
  return {
    mode,
    source,
    cappedByOrg: mode !== chosen,
    orgMaxMode: policy?.maxMode ?? null,
    ...(source === 'built-in' && input.readFailed === true
      ? { unconfirmed: true }
      : {}),
  };
}

const OrganizationList = z.object({ data: z.array(z.unknown()) });
const OrganizationPolicy = z.object({
  id: z.string(),
  botDefaultMode: BotModeSchema.nullable(),
  botMaxMode: BotModeSchema.nullable(),
});

export function orgBotModePoliciesFromResponse(
  response: unknown,
): ReadonlyMap<string, OrgBotModePolicy> {
  const policies = new Map<string, OrgBotModePolicy>();
  const list = OrganizationList.safeParse(response);
  if (!list.success) return policies;
  for (const item of list.data.data) {
    const row = OrganizationPolicy.safeParse(item);
    if (row.success)
      policies.set(
        row.data.id.toLowerCase(),
        orgBotModePolicyFromConfig(row.data),
      );
  }
  return policies;
}
