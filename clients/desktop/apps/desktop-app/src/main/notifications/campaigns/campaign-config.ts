import type {
  ActivationCampaignId,
  ActivationJourneyPersistedState,
  CampaignDestination,
} from '@canopy/desktop-shared/types';

export type CampaignAnchor = 'first-open' | 'abandonment';

export interface CampaignVariant {
  title: string;
  body: string;
  destination: CampaignDestination;
}

export const DEFAULT_VARIANT_KEY = 'default';

export interface CampaignDefinition {
  id: ActivationCampaignId;
  anchor: CampaignAnchor;
  offsetMs: number;
  maxLatenessMs: number;
  variants: Record<string, CampaignVariant>;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export const ACTIVATION_CAMPAIGNS: readonly CampaignDefinition[] = [
  {
    id: 'activation-first-task',
    anchor: 'abandonment',
    offsetMs: 10 * MINUTE_MS,
    maxLatenessMs: 12 * HOUR_MS,
    variants: {
      [DEFAULT_VARIANT_KEY]: {
        title: 'Ready when you are',
        body: 'Start your first task and put an agent to work.',
        destination: { kind: 'page', page: 'home' },
      },
    },
  },
  {
    id: 'activation-role-branch',
    anchor: 'abandonment',
    offsetMs: HOUR_MS,
    maxLatenessMs: 12 * HOUR_MS,
    variants: {
      developer: {
        title: 'Put an agent on real code',
        body: 'Add a repository and let an agent work in it.',
        destination: { kind: 'add-workspace' },
      },
      business: {
        title: 'Connect the tools you already use',
        body: 'Hook up your accounts and start working with AI.',
        destination: { kind: 'settings', section: 'mcp' },
      },
    },
  },
  {
    id: 'activation-marketplace',
    anchor: 'first-open',
    offsetMs: 8 * HOUR_MS,
    maxLatenessMs: 48 * HOUR_MS,
    variants: {
      [DEFAULT_VARIANT_KEY]: {
        title: 'Ready-made workflows are waiting',
        body: 'Discover plugins and workflows to get started faster.',
        destination: { kind: 'page', page: 'plugins' },
      },
    },
  },
  {
    id: 'activation-mobile',
    anchor: 'first-open',
    offsetMs: 24 * HOUR_MS,
    maxLatenessMs: 72 * HOUR_MS,
    variants: {
      [DEFAULT_VARIANT_KEY]: {
        title: 'Keep work moving from your phone',
        body: 'Set up Remote control to check on agents while you are away.',
        destination: { kind: 'canopy-portal' },
      },
    },
  },
];

export function resolveDueAt(
  definition: CampaignDefinition,
  state: ActivationJourneyPersistedState,
): number | null {
  const anchorValue =
    definition.anchor === 'first-open' ? state.firstOpenAt : state.lastActiveAt;
  if (anchorValue === null) return null;
  const anchoredAt = Date.parse(anchorValue);
  if (Number.isNaN(anchoredAt)) return null;
  return anchoredAt + definition.offsetMs;
}

export const PROMOTIONAL_SEND_INTERVAL_MS = 24 * HOUR_MS;

export function resolveLastPromotionalSendMs(
  state: ActivationJourneyPersistedState,
): number | null {
  const stamps: Array<string | undefined> = [
    ...Object.values(state.campaigns).map((record) => record?.sentAt),
    ...Object.values(state.gettingStarted?.steps ?? {}).map(
      (record) => record?.sentAt,
    ),
  ];
  let latest: number | null = null;
  for (const stamp of stamps) {
    if (stamp === undefined) continue;
    const parsed = Date.parse(stamp);
    if (Number.isNaN(parsed)) continue;
    if (latest === null || parsed > latest) latest = parsed;
  }
  return latest;
}

export function resolvePromotionalCapLiftsAt(
  state: ActivationJourneyPersistedState,
): number | null {
  const lastSendMs = resolveLastPromotionalSendMs(state);
  return lastSendMs === null ? null : lastSendMs + PROMOTIONAL_SEND_INTERVAL_MS;
}
