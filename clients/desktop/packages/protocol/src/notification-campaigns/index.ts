export const NOTIFICATION_CAMPAIGN_CONFIG_VERSION = 1;

export const CAMPAIGN_COPY_TOKENS = ['{appName}'] as const;

export type CampaignCopyToken = (typeof CAMPAIGN_COPY_TOKENS)[number];

export const SERVED_CAMPAIGN_IDS = [
  'activation-first-task',
  'activation-role-branch',
  'activation-marketplace',
  'activation-mobile',
] as const;

export type ServedCampaignId = (typeof SERVED_CAMPAIGN_IDS)[number];

export const REQUIRED_CAMPAIGN_VARIANT_KEYS: Readonly<
  Record<ServedCampaignId, readonly string[]>
> = {
  'activation-first-task': ['default', 'offer'],
  'activation-role-branch': ['developer', 'business'],
  'activation-marketplace': ['default'],
  'activation-mobile': ['default'],
};

export const SERVED_CAMPAIGN_PAGES = [
  'home',
  'main',
  'plugins',
  'pipelines',
  'automations',
] as const;

export const SERVED_CAMPAIGN_SETTINGS_SECTIONS = [
  'mcp',
  'plugins',
  'account',
  'harnesses',
] as const;

export const SERVED_CAMPAIGN_ANCHORS = ['first-open', 'abandonment'] as const;

export type ServedCampaignAnchor = (typeof SERVED_CAMPAIGN_ANCHORS)[number];

export type ServedCampaignDestination =
  | { kind: 'page'; page: string }
  | { kind: 'canopy-portal' }
  | { kind: 'add-workspace' }
  | { kind: 'settings'; section: string };

export type ServedCampaignVariant = {
  title: string;
  body: string;
  destination: ServedCampaignDestination;
};

export type ServedCampaign = {
  id: ServedCampaignId;
  anchor: ServedCampaignAnchor;
  offsetMs: number;
  maxLatenessMs: number;
  variants: Record<string, ServedCampaignVariant>;
};

export type ServedCampaignConfig = {
  version: number;
  revision: string;
  campaigns: ServedCampaign[];
};

const MAX_CAMPAIGNS = 32;
const MAX_VARIANTS_PER_CAMPAIGN = 16;
const MAX_COPY_LENGTH = 240;
const MIN_OFFSET_MS = 1_000;
const MAX_OFFSET_MS = 365 * 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isBoundedDuration(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= MIN_OFFSET_MS &&
    value <= MAX_OFFSET_MS
  );
}

function parseDestination(value: unknown): ServedCampaignDestination | null {
  if (!isRecord(value)) return null;
  switch (value.kind) {
    case 'page':
      return typeof value.page === 'string' &&
        (SERVED_CAMPAIGN_PAGES as readonly string[]).includes(value.page)
        ? { kind: 'page', page: value.page }
        : null;
    case 'settings':
      return typeof value.section === 'string' &&
        (SERVED_CAMPAIGN_SETTINGS_SECTIONS as readonly string[]).includes(
          value.section,
        )
        ? { kind: 'settings', section: value.section }
        : null;
    case 'canopy-portal':
      return { kind: 'canopy-portal' };
    case 'add-workspace':
      return { kind: 'add-workspace' };
    default:
      return null;
  }
}

function hasOnlyKnownTokens(text: string): boolean {
  const tokens = text.match(/\{[^{}]*\}/g);
  if (tokens === null) return true;
  return tokens.every((token) =>
    (CAMPAIGN_COPY_TOKENS as readonly string[]).includes(token),
  );
}

function parseVariant(value: unknown): ServedCampaignVariant | null {
  if (!isRecord(value)) return null;
  if (!isBoundedString(value.title, MAX_COPY_LENGTH)) return null;
  if (!isBoundedString(value.body, MAX_COPY_LENGTH)) return null;
  if (!hasOnlyKnownTokens(value.title)) return null;
  if (!hasOnlyKnownTokens(value.body)) return null;
  const destination = parseDestination(value.destination);
  if (destination === null) return null;
  return { title: value.title, body: value.body, destination };
}

function isServedCampaignId(value: unknown): value is ServedCampaignId {
  return (
    typeof value === 'string' &&
    (SERVED_CAMPAIGN_IDS as readonly string[]).includes(value)
  );
}

function isAnchor(value: unknown): value is ServedCampaignAnchor {
  return (
    typeof value === 'string' &&
    (SERVED_CAMPAIGN_ANCHORS as readonly string[]).includes(value)
  );
}

const FORBIDDEN_VARIANT_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

function parseCampaign(value: unknown): ServedCampaign | null {
  if (!isRecord(value)) return null;
  const campaignId = value.id;
  if (!isServedCampaignId(campaignId)) return null;
  const anchor = value.anchor;
  if (!isAnchor(anchor)) return null;
  if (!isBoundedDuration(value.offsetMs)) return null;
  if (!isBoundedDuration(value.maxLatenessMs)) return null;
  if (!isRecord(value.variants)) return null;

  const entries = Object.entries(value.variants);
  if (entries.length === 0 || entries.length > MAX_VARIANTS_PER_CAMPAIGN) {
    return null;
  }
  const parsedEntries: [string, ServedCampaignVariant][] = [];
  for (const [key, raw] of entries) {
    if (!isBoundedString(key, 64)) return null;
    if (FORBIDDEN_VARIANT_KEYS.has(key)) return null;
    const variant = parseVariant(raw);
    if (variant === null) return null;
    parsedEntries.push([key, variant]);
  }
  const variants: Record<string, ServedCampaignVariant> =
    Object.fromEntries(parsedEntries);

  for (const required of REQUIRED_CAMPAIGN_VARIANT_KEYS[campaignId]) {
    if (variants[required] === undefined) return null;
  }

  return {
    id: campaignId,
    anchor,
    offsetMs: value.offsetMs,
    maxLatenessMs: value.maxLatenessMs,
    variants,
  };
}

export function parseServedCampaignConfig(
  value: unknown,
): ServedCampaignConfig | null {
  if (!isRecord(value)) return null;
  if (value.version !== NOTIFICATION_CAMPAIGN_CONFIG_VERSION) return null;
  if (!isBoundedString(value.revision, 128)) return null;
  if (!Array.isArray(value.campaigns)) return null;
  if (value.campaigns.length > MAX_CAMPAIGNS) return null;

  const campaigns: ServedCampaign[] = [];
  const seen = new Set<string>();
  for (const raw of value.campaigns) {
    const campaign = parseCampaign(raw);
    if (campaign === null) return null;
    if (seen.has(campaign.id)) return null;
    seen.add(campaign.id);
    campaigns.push(campaign);
  }

  return {
    version: NOTIFICATION_CAMPAIGN_CONFIG_VERSION,
    revision: value.revision,
    campaigns,
  };
}
