import type {
  AccountSettingsRoute,
  OrganizationSettingsPage,
  OrganizationSettingsRoute,
  SettingsRoute,
} from './routes';

/**
 * Web paths for settings routes. Kept free of runtime dependencies (zod and
 * the route schemas live in `routes.ts`), so a root-mounted host can build
 * settings links without adding schemas to every web route's first load.
 */

const segment = encodeURIComponent;

const ORGANIZATION_PAGE_SEGMENTS: Readonly<
  Record<Exclude<OrganizationSettingsPage, 'feed'>, string>
> = {
  statistics: 'statistics',
  digests: 'digests',
  members: 'members',
  groups: 'teams',
  projects: 'projects',
  memory: 'memory',
  transcripts: 'transcripts',
  settings: 'settings',
};

function accountRoutePath(route: AccountSettingsRoute): string {
  switch (route.page) {
    case 'account':
      return '/account';
    case 'digests':
      return route.digestId === undefined
        ? '/account/digests'
        : `/account/digests/${segment(route.digestId)}`;
    case 'billing':
      return route.invoiceId === undefined
        ? '/account/billing'
        : `/account/billing/invoices/${segment(route.invoiceId)}`;
    case 'profile':
    case 'notifications':
    case 'integrations':
    case 'git':
    case 'plugins':
    case 'mcp':
    case 'delegation':
    case 'security':
    case 'model-providers':
    case 'cloud-chats':
    case 'ai-gateway':
    case 'labs':
    case 'appearance':
      return `/account/${route.page}`;
  }
}

function organizationRoutePath(route: OrganizationSettingsRoute): string {
  const base = `/organization/${segment(route.organizationId)}`;
  switch (route.page) {
    case 'feed':
      return route.itemId === undefined
        ? base
        : `${base}/feed/${segment(route.itemId)}`;
    case 'digests':
      return route.digestId === undefined
        ? `${base}/digests`
        : `${base}/digests/${segment(route.digestId)}`;
    case 'members': {
      if (route.userId === undefined) return `${base}/members`;
      const member = `${base}/members/${segment(route.userId)}`;
      return route.digestId === undefined
        ? member
        : `${member}/digests/${segment(route.digestId)}`;
    }
    case 'memory':
      if (route.factId !== undefined)
        return `${base}/memory/fact/${segment(route.factId)}`;
      if (route.memoryView === 'graph' || route.memoryView === 'ops')
        return `${base}/memory/${route.memoryView}`;
      return `${base}/memory`;
    case 'transcripts':
      if (route.sessionId !== undefined)
        return `${base}/transcripts/sessions/${segment(route.sessionId)}`;
      if (
        route.transcriptsView === 'exports' ||
        route.transcriptsView === 'access'
      )
        return `${base}/transcripts/${route.transcriptsView}`;
      return `${base}/transcripts`;
    case 'settings':
      if (route.invoiceId !== undefined)
        return `${base}/billing/invoices/${segment(route.invoiceId)}`;
      return route.subtab === undefined
        ? `${base}/settings`
        : `${base}/settings?${new URLSearchParams({ tab: route.subtab }).toString()}`;
    case 'statistics':
    case 'groups':
    case 'projects':
      return `${base}/${ORGANIZATION_PAGE_SEGMENTS[route.page]}`;
  }
}

/**
 * The web path for a validated route. Desktop uses it only to open the
 * equivalent web page; it never fetches it.
 */
export function settingsRouteToPath(route: SettingsRoute): string {
  switch (route.scope) {
    case 'account':
      return accountRoutePath(route);
    case 'organizations':
      return '/organization';
    case 'organization':
      return organizationRoutePath(route);
  }
}

/**
 * Pages to read rather than settings to change (CAN-8439): an organization's
 * Timeline (and its item permalinks), Statistics and Digests (and a digest),
 * and your own Digests (and a digest). Both hosts show them in the app's main
 * window, with its sidebar, never in Settings; the scope switcher opens them.
 * Everything else under `/account` and `/organization` stays in Settings.
 */
export function isReadingSettingsRoute(route: SettingsRoute): boolean {
  switch (route.scope) {
    case 'account':
      return route.page === 'digests';
    case 'organizations':
      return false;
    case 'organization':
      return (
        route.page === 'feed' ||
        route.page === 'statistics' ||
        route.page === 'digests'
      );
  }
}

const READING_ORGANIZATION_SECTIONS: ReadonlySet<string> = new Set([
  'feed',
  'statistics',
  'digests',
]);

/**
 * {@link isReadingSettingsRoute} for a web pathname (any query or hash is
 * ignored), without parsing it into a route, so the app frame can decide its
 * rail with no schema in its first load. It answers by the path's shape
 * only: a reading path that names an unknown item still reads as one, and
 * its page owns the not-found state.
 */
export function isReadingSettingsPath(pathname: string): boolean {
  const path = pathname.split(/[?#]/, 1)[0] ?? '';
  const [root, second, third] = path.split('/').filter((part) => part !== '');
  if (root === 'account') return second === 'digests';
  if (root !== 'organization' || second === undefined) return false;
  // `/organization/<id>` is the organization's Timeline. This holds while
  // `[orgId]` is the only route under `/organization` (the Organizations
  // list's create dialog is `?create=1`, not a segment); a static sibling
  // such as `/organization/new` would need excluding here.
  return third === undefined || READING_ORGANIZATION_SECTIONS.has(third);
}
