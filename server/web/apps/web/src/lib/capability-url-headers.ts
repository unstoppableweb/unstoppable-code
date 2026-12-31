export const NO_REFERRER_PATH_PREFIXES: readonly string[] = [
  '/share/view',
  '/share/artifacts',
  '/portal/bots',
  '/portal/plugins/bots',
];

export const NO_REFERRER_AUTH_BOUNCE_PATHS: readonly string[] = [
  '/login',
  '/two-factor',
];

export interface CapabilityUrlHeaderRule {
  source: string;
  has?: Array<{ type: 'query'; key: string; value: string }>;
  headers: Array<{ key: string; value: string }>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NESTED_SEPARATOR = '(?:[/\\\\]|%(?:25)*(?:2[fF]|5[cC]))';
const NESTED_PREFIX_END = `(?:${NESTED_SEPARATOR}|\\?|%(?:25)*3[fF]|#|%(?:25)*23)`;
const ANY_TEXT = '[\\s\\S]*';

export const NO_REFERRER_CALLBACK_PATTERN = `${ANY_TEXT}(?:${NO_REFERRER_PATH_PREFIXES.map(
  (prefix) => prefix.split('/').map(escapeRegExp).join(NESTED_SEPARATOR),
).join('|')})(?:${NESTED_PREFIX_END}${ANY_TEXT})?`;

export function buildNoReferrerHeaderRules(): CapabilityUrlHeaderRule[] {
  const headers = [{ key: 'Referrer-Policy', value: 'no-referrer' }];
  return [
    ...NO_REFERRER_PATH_PREFIXES.map((prefix) => ({
      source: `${prefix}/:path*`,
      headers,
    })),
    ...NO_REFERRER_AUTH_BOUNCE_PATHS.map((path) => ({
      source: path,
      has: [
        {
          type: 'query' as const,
          key: 'callbackURL',
          value: NO_REFERRER_CALLBACK_PATTERN,
        },
      ],
      headers,
    })),
  ];
}
