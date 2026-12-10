import { sanitizeCallbackURL } from '@/lib/callback-url';
import { PUBLIC_SHARE_CATEGORY_PAGE_SIZE } from '@/lib/public-share-paths';
import {
  marketplaceShareLinkPath,
  isMarketplaceShareLinkKind,
  MARKETPLACE_PUBLIC_PATH,
  MARKETPLACE_PUBLIC_SHARE_PREFIXES,
} from '@canopy/protocol';

export const MARKETPLACE_PATH = MARKETPLACE_PUBLIC_PATH;
export const MARKETPLACE_TABS = [
  'marketplace',
  'skills',
  'plugins',
  'mcp',
  'pipelines',
  'workflows',
  'collections',
  'agents',
  'automations',
  'project-templates',
] as const;
export type MarketplaceTab = (typeof MARKETPLACE_TABS)[number];
export type MarketplaceSearchParams = Record<
  string,
  string | string[] | undefined
>;

/**
 * `/portal/plugins/pipelines` is the signed-in Pipelines home (owned
 * pipelines, then templates). Legacy `?view=discover` links redirect to
 * the combined public Workflows directory.
 */
export const PIPELINES_VIEW_PARAM = 'view';
export const PIPELINES_DISCOVER_VIEW = 'discover';

export function normalizeMarketplaceParams(
  tab: string,
  params: MarketplaceSearchParams,
) {
  const validTab = MARKETPLACE_TABS.find((candidate) => candidate === tab);
  if (validTab === undefined) return null;
  const query =
    typeof params.q === 'string' ? params.q.trim().slice(0, 100) : '';
  const raw = typeof params.page === 'string' ? params.page : '';
  const parsed = /^[1-9]\d*$/.test(raw) ? Number(raw) : 1;
  // Bound the offset too, so the Prisma skip remains a safe integer.
  const page =
    tab !== 'marketplace' &&
    tab !== 'mcp' &&
    Number.isSafeInteger(parsed) &&
    parsed <=
      Math.floor(Number.MAX_SAFE_INTEGER / PUBLIC_SHARE_CATEGORY_PAGE_SIZE)
      ? parsed
      : 1;
  return {
    tab: validTab,
    query,
    page,
    discover:
      validTab === 'pipelines' &&
      params[PIPELINES_VIEW_PARAM] === PIPELINES_DISCOVER_VIEW,
  };
}

export interface MarketplaceListPathOptions {
  /** Legacy Pipelines discovery intent, canonicalized to Workflows. */
  readonly discover?: boolean;
  /** Legacy ownership links now focus the matching section. */
  readonly ownership?: 'all' | 'shared-by-me';
}

export function marketplaceListPath(
  tab: MarketplaceTab,
  query = '',
  page = 1,
  { discover = false, ownership }: MarketplaceListPathOptions = {},
): string {
  const normalized = normalizeMarketplaceParams(tab, {
    q: query,
    page: String(page),
  })!;
  const canonicalTab =
    tab === 'automations' || (tab === 'pipelines' && discover)
      ? 'workflows'
      : tab;
  const path =
    canonicalTab === 'marketplace'
      ? MARKETPLACE_PATH
      : `/portal/plugins/${canonicalTab}`;
  const params = new URLSearchParams();
  if (normalized.query) params.set('q', normalized.query);
  if (normalized.page > 1) params.set('page', String(normalized.page));
  const list = params.size ? `${path}?${params}` : path;
  return ownership === 'shared-by-me'
    ? `${list}#customize-section-shared-by-me`
    : list;
}

/**
 * New Customize's landing (CAN-6809): `?show=collections` (Only collections) or
 * `?show=agents` on All turns that filter on, then leaves the URL.
 */
export const CUSTOMIZE_ALSO_SHOW_PARAM = 'show';
export type CustomizeAlsoShow = 'collections' | 'agents';

export function parseCustomizeAlsoShow(
  value: string | null | undefined,
): CustomizeAlsoShow | null {
  return value === 'collections' || value === 'agents' ? value : null;
}

/**
 * The params a list path is built from (`q`, `page`, the legacy Pipelines
 * `view`) or a legacy landing consumes (`show`). Every other param a link
 * carries (`installed`, `section`, `ownership` and any added later) is the
 * list's own state.
 */
const REBUILT_LIST_PARAMS: ReadonlySet<string> = new Set([
  'q',
  'page',
  PIPELINES_VIEW_PARAM,
  CUSTOMIZE_ALSO_SHOW_PARAM,
]);

/**
 * `path` with every param of `from` that `path` doesn't rebuild. A param
 * `path` already sets keeps the path's value.
 */
function withForwardedListParams(
  path: string,
  from: MarketplaceSearchParams | URLSearchParams,
): string {
  const hashAt = path.indexOf('#');
  const head = hashAt < 0 ? path : path.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : path.slice(hashAt);
  const queryAt = head.indexOf('?');
  const pathname = queryAt < 0 ? head : head.slice(0, queryAt);
  const params = new URLSearchParams(queryAt < 0 ? '' : head.slice(queryAt));
  const own = new Set(params.keys());
  const entries: [string, string][] =
    from instanceof URLSearchParams
      ? [...from.entries()]
      : Object.entries(from).flatMap(([key, value]): [string, string][] =>
          value === undefined
            ? []
            : (Array.isArray(value) ? value : [value]).map((item) => [
                key,
                item,
              ]),
        );
  for (const [key, value] of entries)
    if (!REBUILT_LIST_PARAMS.has(key) && !own.has(key))
      params.append(key, value);
  return `${pathname}${params.size > 0 ? `?${params}` : ''}${hash}`;
}

/**
 * A pager link (Previous and Next): the list path for `page`, keeping the
 * current link's own state (`installed`, `section`, …) through
 * {@link withForwardedListParams}, so a legacy kind route such as Collections
 * or Project templates keeps it from page to page (CAN-9812).
 */
export function marketplacePagerPath(
  tab: MarketplaceTab,
  query: string,
  page: number,
  options: MarketplaceListPathOptions,
  current: MarketplaceSearchParams | URLSearchParams,
): string {
  return withForwardedListParams(
    marketplaceListPath(tab, query, page, options),
    current,
  );
}

/** Where Settings hands off to Customize; see `useMarketplaceUiState`. */
export function customizeManagementPath(target: 'active' | 'mcp'): string {
  return target === 'active'
    ? `${marketplaceListPath('marketplace')}?installed=active`
    : `${marketplaceListPath('mcp')}?section=installed`;
}

export type MarketplaceShareKind =
  keyof typeof MARKETPLACE_PUBLIC_SHARE_PREFIXES;

/** Destination contract only; existing share helpers switch at integration. */
export function marketplaceSharePath(
  kind: MarketplaceShareKind,
  id: string,
): string {
  return isMarketplaceShareLinkKind(kind)
    ? marketplaceShareLinkPath(kind, id)
    : `${MARKETPLACE_PUBLIC_SHARE_PREFIXES[kind]}/${encodeURIComponent(id)}`;
}

export function marketplaceLoginPath(returnPath: string): string {
  return `/login?${new URLSearchParams({ callbackURL: sanitizeCallbackURL(returnPath) })}`;
}

/** Canonical directory aliases; account-owned Pipelines home stays separate. */
export function marketplaceDirectoryRedirect(
  tab: string,
  params: MarketplaceSearchParams,
): string | null {
  const normalized = normalizeMarketplaceParams(tab, params);
  if (!normalized || (tab !== 'automations' && !normalized.discover))
    return null;
  return marketplaceListPath('workflows', normalized.query, normalized.page);
}
