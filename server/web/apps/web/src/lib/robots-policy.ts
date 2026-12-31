import type { MetadataRoute } from 'next';

export const NOINDEX_PATH_PREFIXES: readonly string[] = [
  '/s',
  '/invite',
  '/share/digests',
  '/share/view',
  '/share/artifacts',
  '/portal/bots',
  '/portal/plugins/bots',
  '/api',
];

export const X_ROBOTS_TAG_NOINDEX = 'noindex, nofollow, noarchive';

export interface NoindexHeaderRule {
  source: string;
  headers: Array<{ key: string; value: string }>;
}

export function buildNoindexHeaderRules(): NoindexHeaderRule[] {
  return NOINDEX_PATH_PREFIXES.map((prefix) => ({
    source: `${prefix}/:path*`,
    headers: [{ key: 'X-Robots-Tag', value: X_ROBOTS_TAG_NOINDEX }],
  }));
}

const AI_TRAINING_CRAWLER_USER_AGENTS: readonly string[] = [
  'GPTBot',
  'OAI-SearchBot',
  'ClaudeBot',
  'anthropic-ai',
  'PerplexityBot',
  'CCBot',
  'Google-Extended',
  'Applebot-Extended',
  'Bytespider',
  'meta-externalagent',
];

const AI_CRAWLER_DISALLOW: readonly string[] = [
  '/share/',
  '/portal/plugins/',
  '/portal/bots/',
  '/s/',
  '/invite/',
  '/api/',
];

const LINK_UNFURL_USER_AGENTS: readonly string[] = [
  'Slackbot-LinkExpanding',
  'Twitterbot',
  'facebookexternalhit',
  'LinkedInBot',
  'Discordbot',
  'TelegramBot',
  'WhatsApp',
  'iMessageBot',
];

export function isSearchIndexingEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.CANOPY_WEB_SEARCH_INDEXING === 'true';
}

export const SITEMAP_PATH = '/sitemap.xml';

export interface BuildRobotsPolicyOptions {
  indexingEnabled: boolean;
  origin: URL;
}

export interface RobotsPolicyRule {
  userAgent: string | string[];
  allow?: string | string[];
  disallow?: string | string[];
}

export interface RobotsPolicy extends MetadataRoute.Robots {
  rules: RobotsPolicyRule[];
}

export function buildRobotsPolicy({
  indexingEnabled,
  origin,
}: BuildRobotsPolicyOptions): RobotsPolicy {
  if (!indexingEnabled) {
    return {
      rules: [
        { userAgent: '*', disallow: '/' },
        { userAgent: [...LINK_UNFURL_USER_AGENTS], allow: '/' },
      ],
    };
  }

  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/api/'],
      },
      {
        userAgent: [...AI_TRAINING_CRAWLER_USER_AGENTS],
        disallow: [...AI_CRAWLER_DISALLOW],
      },
    ],
    sitemap: new URL(SITEMAP_PATH, origin).toString(),
  };
}
