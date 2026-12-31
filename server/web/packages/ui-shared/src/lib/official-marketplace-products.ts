export const OPENAI_PLUGIN_MARKETPLACE_ID = 'openai-curated';
const OPENAI_API_PLUGIN_MARKETPLACE_ID = 'openai-api-curated';
export const CLAUDE_PLUGIN_MARKETPLACE_ID = 'claude-plugins-official';

const PUBLISHER_NAMES = new Map([
  ['anthropic', 'Anthropic'],
  ['anthropics', 'Anthropic'],
  ['asana', 'Asana'],
  ['atlassian', 'Atlassian'],
  ['aws', 'AWS'],
  ['awslabs', 'AWS Labs'],
  ['getsentry', 'Sentry'],
  ['github', 'GitHub'],
  ['google', 'Google'],
  ['grafana', 'Grafana'],
  ['microsoft', 'Microsoft'],
  ['mongodb', 'MongoDB'],
  ['openai', 'OpenAI'],
  ['pendo-io', 'Pendo'],
  ['shopify', 'Shopify'],
  ['spotify', 'Spotify'],
  ['unstoppabledomains', 'Unstoppable Domains'],
  ['upstash', 'Upstash'],
  ['vercel', 'Vercel'],
]);

export function marketplacePublisherDisplayName(name: string): string {
  const trimmed = name.trim();
  return PUBLISHER_NAMES.get(trimmed.toLowerCase()) ?? trimmed;
}

const OFFICIAL_MARKETPLACE_NAMES: ReadonlyMap<string, string> = new Map([
  [CLAUDE_PLUGIN_MARKETPLACE_ID, 'Claude official'],
]);

export function marketplaceDisplayName(name: string): string {
  return OFFICIAL_MARKETPLACE_NAMES.get(name) ?? name;
}

export interface OfficialMarketplaceProduct {
  logoKey?: string;
  vendor?: string;
}

export interface OfficialProductLookup {
  name: string;
  author?: string;
}

const OPENAI_CURATED_PRODUCTS: Readonly<
  Record<string, OfficialMarketplaceProduct>
> = {
  airtable: { logoKey: 'airtable', vendor: 'Airtable' },
  asana: { logoKey: 'asana', vendor: 'Asana' },
  'atlassian-rovo': { logoKey: 'atlassian', vendor: 'Atlassian' },
  box: { logoKey: 'box', vendor: 'Box' },
  canva: { logoKey: 'canva', vendor: 'Canva' },
  clickup: { logoKey: 'clickup', vendor: 'ClickUp' },
  cloudflare: { logoKey: 'cloudflare', vendor: 'Cloudflare' },
  'codex-security': { logoKey: 'openai', vendor: 'OpenAI' },
  datadog: { logoKey: 'datadog', vendor: 'Datadog' },
  dropbox: { logoKey: 'dropbox', vendor: 'Dropbox' },
  figma: { logoKey: 'figma', vendor: 'Figma' },
  fireflies: { logoKey: 'fireflies', vendor: 'Fireflies' },
  github: { logoKey: 'github', vendor: 'GitHub' },
  gmail: { logoKey: 'gmail-gmailmcp', vendor: 'Google' },
  'google-calendar': {
    logoKey: 'google-calendar-calendarmcp',
    vendor: 'Google',
  },
  'google-drive': { logoKey: 'google-drive-drivemcp', vendor: 'Google' },
  granola: { logoKey: 'granola', vendor: 'Granola' },
  linear: { logoKey: 'linear', vendor: 'Linear' },
  'mixpanel-headless': { logoKey: 'mixpanel', vendor: 'Mixpanel' },
  notion: { logoKey: 'notion', vendor: 'Notion' },
  'openai-ads-conversions': { logoKey: 'openai', vendor: 'OpenAI' },
  'openai-developers': { logoKey: 'openai', vendor: 'OpenAI' },
  'otter-ai': { logoKey: 'otter-ai', vendor: 'Otter.ai' },
  'outlook-calendar': { logoKey: 'microsoft-365', vendor: 'Microsoft' },
  'outlook-email': { logoKey: 'microsoft-365', vendor: 'Microsoft' },
  plaud: { logoKey: 'plaud', vendor: 'Plaud' },
  posthog: { logoKey: 'posthog', vendor: 'PostHog' },
  reclaim: { logoKey: 'reclaim', vendor: 'Reclaim' },
  sentry: { logoKey: 'sentry', vendor: 'Sentry' },
  sharepoint: { logoKey: 'microsoft-365', vendor: 'Microsoft' },
  shopify: { logoKey: 'shopify', vendor: 'Shopify' },
  slack: { logoKey: 'slack', vendor: 'Slack' },
  stripe: { logoKey: 'stripe', vendor: 'Stripe' },
  supabase: { logoKey: 'supabase', vendor: 'Supabase' },
  teams: { logoKey: 'microsoft-365', vendor: 'Microsoft' },
  todoist: { logoKey: 'todoist', vendor: 'Todoist' },
  trello: { logoKey: 'trello', vendor: 'Trello' },
  'twilio-developer-kit': { logoKey: 'twilio', vendor: 'Twilio' },
  vercel: { logoKey: 'vercel', vendor: 'Vercel' },
  zoom: { logoKey: 'zoom-for-claude', vendor: 'Zoom' },
  zotero: { vendor: 'Zotero' },
};

const OPENAI_PUBLISHER_NAMES: ReadonlySet<string> = new Set([
  'openai',
  'openai codex',
]);

function officialProduct(
  marketplaceId: string | undefined,
  plugin: OfficialProductLookup,
): OfficialMarketplaceProduct | undefined {
  if (
    marketplaceId !== OPENAI_PLUGIN_MARKETPLACE_ID &&
    marketplaceId !== OPENAI_API_PLUGIN_MARKETPLACE_ID
  )
    return undefined;
  const key = plugin.name.toLowerCase();
  return Object.prototype.hasOwnProperty.call(OPENAI_CURATED_PRODUCTS, key)
    ? OPENAI_CURATED_PRODUCTS[key]
    : undefined;
}

export function officialProductLogoKey(
  marketplaceId: string | undefined,
  plugin: OfficialProductLookup,
): string | undefined {
  if (marketplaceId === CLAUDE_PLUGIN_MARKETPLACE_ID) {
    const publisher = marketplacePublisherDisplayName(plugin.author ?? '');
    if (plugin.name.toLowerCase() === 'asana' && publisher === 'Asana')
      return 'asana';
    if (plugin.name.toLowerCase() === 'context7' && publisher === 'Upstash')
      return 'context7';
  }
  return officialProduct(marketplaceId, plugin)?.logoKey;
}

export function officialProductVendor(
  marketplaceId: string | undefined,
  plugin: OfficialProductLookup,
): string | undefined {
  const vendor = officialProduct(marketplaceId, plugin)?.vendor;
  if (vendor === undefined) return undefined;
  const author = plugin.author?.trim().toLowerCase() ?? '';
  return OPENAI_PUBLISHER_NAMES.has(author) ? vendor : undefined;
}

export function pluginDisplayAuthor(
  marketplaceId: string | undefined,
  plugin: OfficialProductLookup,
): string | undefined {
  return (
    officialProductVendor(marketplaceId, plugin) ??
    (marketplacePublisherDisplayName(plugin.author ?? '') || undefined)
  );
}
