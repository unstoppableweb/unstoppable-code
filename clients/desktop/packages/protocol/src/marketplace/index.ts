import { isUuid } from '../uuid';

export const MARKETPLACE_PUBLIC_PATH = '/portal/plugins/marketplace';

export function accountMcpSettingsPath(
  serverKey: string,
  configId: string,
): string {
  const params = new URLSearchParams({
    mcpServer: serverKey,
    mcpConfig: configId,
  });
  return `${MARKETPLACE_PUBLIC_PATH}?${params.toString()}`;
}
export const MARKETPLACE_PUBLIC_SHARE_PREFIXES = {
  skill: '/portal/plugins/skills/shared',
  plugin: '/portal/plugins/plugins/shared',
  pipeline: '/portal/plugins/pipelines/shared',
  collection: '/portal/plugins/collections/shared',
  agent: '/portal/plugins/agents',
  bot: '/portal/bots',
  automation: '/portal/plugins/workflows',
  blueprint: '/portal/plugins/project-templates',
} as const;

export const LEGACY_PUBLIC_SKILL_SHARE_PATH_PREFIX = '/share/skills';
export const LEGACY_PUBLIC_PLUGIN_SHARE_PATH_PREFIX = '/share/plugins';
export const LEGACY_PUBLIC_PIPELINE_SHARE_PATH_PREFIX = '/share/pipelines';
export const LEGACY_PUBLIC_COLLECTION_SHARE_PATH_PREFIX = '/share/collections';
export const LEGACY_PUBLIC_AGENT_SHARE_PATH_PREFIX = '/share/agents';
export const LEGACY_PUBLIC_AUTOMATION_SHARE_PATH_PREFIX = '/share/automations';
export const LEGACY_PORTAL_AUTOMATION_DETAIL_PATH_PREFIX =
  '/portal/plugins/automations';
export const LEGACY_PORTAL_BOT_SHARE_PATH_PREFIX = '/portal/plugins/bots';
export const LEGACY_PUBLIC_WORKSPACE_TEMPLATE_SHARE_PATH_PREFIX =
  '/share/project-templates';

export const MARKETPLACE_SHARE_LINK_KINDS = [
  'skill',
  'plugin',
  'pipeline',
  'collection',
  'agent',
  'automation',
] as const;
export type MarketplaceShareLinkKind =
  (typeof MARKETPLACE_SHARE_LINK_KINDS)[number];
export function isMarketplaceShareLinkKind(
  value: unknown,
): value is MarketplaceShareLinkKind {
  return MARKETPLACE_SHARE_LINK_KINDS.some((kind) => kind === value);
}

export function marketplaceShareLinkPath(
  kind: MarketplaceShareLinkKind,
  itemExternalId: string,
): string {
  if (!isUuid(itemExternalId)) throw new Error('Invalid Marketplace item UUID');
  return `${MARKETPLACE_PUBLIC_SHARE_PREFIXES[kind]}/${itemExternalId.toLowerCase()}`;
}

export function marketplaceShareOrigin(origin: string): string | null {
  if (!/^https?:\/\/[^/?#@\\\s]+\/*$/.test(origin)) return null;
  try {
    const parsed = new URL(origin);
    if (parsed.username || parsed.password) return null;
    const local =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local))
      return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function marketplaceShareLinkUrl(
  origin: string,
  kind: MarketplaceShareLinkKind,
  itemExternalId: string,
): string | null {
  const path = marketplaceShareLinkPath(kind, itemExternalId);
  const normalized = marketplaceShareOrigin(origin);
  return normalized === null ? null : `${normalized}${path}`;
}

export function marketplacePublicLinkPinnedAt(
  value: unknown,
): string | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    )
  )
    return undefined;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (days[month - 1] ?? 0)) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
