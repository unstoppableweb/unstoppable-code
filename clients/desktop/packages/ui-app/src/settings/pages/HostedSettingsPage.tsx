'use client';

import { Suspense, useEffect, useState, type JSX, type ReactNode } from 'react';
import {
  settingsRouteKey,
  useSettingsPage,
  useSettingsStoreApi,
} from '@canopy/app-state/settings';
import {
  settingsPageDataKindForRoute,
  type OrganizationSettingsRoute,
  type SettingsErrorPayload,
  type SettingsPageData,
  type SettingsPageDataKind,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import {
  TRY_AGAIN_LABEL,
  useRetry,
} from '@canopy/ui-shared/primitives/useRetry';
import { LoadingHandoff } from '@canopy/ui-shared/components';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  useDelayedFlag,
} from '@canopy/ui-shared/lib';
import {
  AppErrorBoundary,
  type AppErrorBoundaryHost,
} from '../../feedback/AppErrorBoundary';
import { AccountSettingsFrame } from '../account/AccountSettingsFrame';
import { SettingsPageColumn } from '../layout/SettingsPageColumn';
import { OrganizationListHeader } from '../organization/organization-list-header';
import {
  OrganizationSettingsPlaceholder,
  organizationTabForRoute,
} from '../organization/organization-header';
import {
  HOSTED_SETTINGS_COPY,
  HostedSettingsErrorState,
  type HostedSettingsErrorStateProps,
} from './HostedSettingsStates';
import { settingsPageSkeleton } from './loading-skeletons';
import { HOSTED_SETTINGS_PAGES } from './registry';
import { useStalePage } from './use-stale-page';

/** Renders the registry entry for the page's kind; the switch keeps the
 * component and its data correlated without widening either. */
function RenderHostedPage({
  route,
  page,
}: {
  route: SettingsRoute;
  page: SettingsPageData;
}): JSX.Element {
  switch (page.kind) {
    case 'account.account': {
      const Page = HOSTED_SETTINGS_PAGES['account.account'];
      return <Page route={route} page={page} />;
    }
    case 'account.profile': {
      const Page = HOSTED_SETTINGS_PAGES['account.profile'];
      return <Page route={route} page={page} />;
    }
    case 'account.digests': {
      const Page = HOSTED_SETTINGS_PAGES['account.digests'];
      return <Page route={route} page={page} />;
    }
    case 'account.digest': {
      const Page = HOSTED_SETTINGS_PAGES['account.digest'];
      return <Page route={route} page={page} />;
    }
    case 'account.notifications': {
      const Page = HOSTED_SETTINGS_PAGES['account.notifications'];
      return <Page route={route} page={page} />;
    }
    case 'account.plugins': {
      const Page = HOSTED_SETTINGS_PAGES['account.plugins'];
      return <Page route={route} page={page} />;
    }
    case 'account.mcp': {
      const Page = HOSTED_SETTINGS_PAGES['account.mcp'];
      return <Page route={route} page={page} />;
    }
    case 'account.delegation': {
      const Page = HOSTED_SETTINGS_PAGES['account.delegation'];
      return <Page route={route} page={page} />;
    }
    case 'account.labs': {
      const Page = HOSTED_SETTINGS_PAGES['account.labs'];
      return <Page route={route} page={page} />;
    }
    case 'account.appearance': {
      const Page = HOSTED_SETTINGS_PAGES['account.appearance'];
      return <Page route={route} page={page} />;
    }
    case 'account.integrations': {
      const Page = HOSTED_SETTINGS_PAGES['account.integrations'];
      return <Page route={route} page={page} />;
    }
    case 'account.git': {
      const Page = HOSTED_SETTINGS_PAGES['account.git'];
      return <Page route={route} page={page} />;
    }
    case 'account.security': {
      const Page = HOSTED_SETTINGS_PAGES['account.security'];
      return <Page route={route} page={page} />;
    }
    case 'account.model-providers': {
      const Page = HOSTED_SETTINGS_PAGES['account.model-providers'];
      return <Page route={route} page={page} />;
    }
    case 'account.cloud-chats': {
      const Page = HOSTED_SETTINGS_PAGES['account.cloud-chats'];
      return <Page route={route} page={page} />;
    }
    case 'account.ai-gateway': {
      const Page = HOSTED_SETTINGS_PAGES['account.ai-gateway'];
      return <Page route={route} page={page} />;
    }
    case 'account.billing': {
      const Page = HOSTED_SETTINGS_PAGES['account.billing'];
      return <Page route={route} page={page} />;
    }
    case 'account.invoice': {
      const Page = HOSTED_SETTINGS_PAGES['account.invoice'];
      return <Page route={route} page={page} />;
    }
    case 'organization.list': {
      const Page = HOSTED_SETTINGS_PAGES['organization.list'];
      return <Page route={route} page={page} />;
    }
    case 'organization.feed': {
      const Page = HOSTED_SETTINGS_PAGES['organization.feed'];
      return <Page route={route} page={page} />;
    }
    case 'organization.feedItem': {
      const Page = HOSTED_SETTINGS_PAGES['organization.feedItem'];
      return <Page route={route} page={page} />;
    }
    case 'organization.statistics': {
      const Page = HOSTED_SETTINGS_PAGES['organization.statistics'];
      return <Page route={route} page={page} />;
    }
    case 'organization.digests': {
      const Page = HOSTED_SETTINGS_PAGES['organization.digests'];
      return <Page route={route} page={page} />;
    }
    case 'organization.digest': {
      const Page = HOSTED_SETTINGS_PAGES['organization.digest'];
      return <Page route={route} page={page} />;
    }
    case 'organization.members': {
      const Page = HOSTED_SETTINGS_PAGES['organization.members'];
      return <Page route={route} page={page} />;
    }
    case 'organization.member': {
      const Page = HOSTED_SETTINGS_PAGES['organization.member'];
      return <Page route={route} page={page} />;
    }
    case 'organization.memberDigest': {
      const Page = HOSTED_SETTINGS_PAGES['organization.memberDigest'];
      return <Page route={route} page={page} />;
    }
    case 'organization.groups': {
      const Page = HOSTED_SETTINGS_PAGES['organization.groups'];
      return <Page route={route} page={page} />;
    }
    case 'organization.projects': {
      const Page = HOSTED_SETTINGS_PAGES['organization.projects'];
      return <Page route={route} page={page} />;
    }
    case 'organization.memory.facts': {
      const Page = HOSTED_SETTINGS_PAGES['organization.memory.facts'];
      return <Page route={route} page={page} />;
    }
    case 'organization.memory.graph': {
      const Page = HOSTED_SETTINGS_PAGES['organization.memory.graph'];
      return <Page route={route} page={page} />;
    }
    case 'organization.memory.ops': {
      const Page = HOSTED_SETTINGS_PAGES['organization.memory.ops'];
      return <Page route={route} page={page} />;
    }
    case 'organization.memory.fact': {
      const Page = HOSTED_SETTINGS_PAGES['organization.memory.fact'];
      return <Page route={route} page={page} />;
    }
    case 'organization.transcripts': {
      const Page = HOSTED_SETTINGS_PAGES['organization.transcripts'];
      return <Page route={route} page={page} />;
    }
    case 'organization.transcripts.session': {
      const Page = HOSTED_SETTINGS_PAGES['organization.transcripts.session'];
      return <Page route={route} page={page} />;
    }
    case 'organization.settings': {
      const Page = HOSTED_SETTINGS_PAGES['organization.settings'];
      return <Page route={route} page={page} />;
    }
    case 'organization.invoice': {
      const Page = HOSTED_SETTINGS_PAGES['organization.invoice'];
      return <Page route={route} page={page} />;
    }
  }
}

export interface HostedSettingsPageContentProps {
  readonly route: SettingsRoute;
  /** Records a page chunk that failed to load or threw while rendering. */
  readonly errorBoundaryHost: AppErrorBoundaryHost;
  /** Recovery actions the host offers around a failed page. */
  readonly recovery?: Omit<HostedSettingsErrorStateProps, 'code' | 'onRetry'>;
  /**
   * Wraps what this renders, given the route it shows: the current route, or
   * the previous one while that page is held. A host that keys its own frame
   * by page (desktop's replay classification) keys it by this route, so a
   * held page keeps its frame and its state.
   */
  readonly renderFrame?: (
    route: SettingsRoute,
    content: ReactNode,
  ) => ReactNode;
}

const renderBare = (_route: SettingsRoute, content: ReactNode): ReactNode =>
  content;

/** The organization tab a route loads under the organization header. */
function organizationTabRoute(
  route: SettingsRoute,
): OrganizationSettingsRoute | null {
  return route.scope === 'organization' &&
    organizationTabForRoute(route) !== null
    ? route
    : null;
}

/**
 * The route whose loading skeleton was last on screen, and when it left
 * (`null` while it still shows). Module state because hosts draw the route
 * skeleton on their own (desktop, while its account loads) as well as from
 * {@link HostedSettingsPageContent}, and the page that replaces it must know.
 * One slot is enough: only one settings page is on screen at a time, and a
 * stale or shared record matches only the same route, where the worst case is
 * that page's section skeletons showing without their delay.
 */
let shownRouteSkeleton: {
  readonly routeKey: string;
  readonly hiddenAt: number | null;
} | null = null;

/**
 * How long after a route skeleton leaves its page still counts as taking
 * over. The page mounts a render or two after its skeleton goes; the rest is
 * margin for a slow frame. Unrelated to `LOADING_PLACEHOLDER_DELAY_MS`, which
 * the handoff skips.
 */
const HANDOFF_WINDOW_MS = 1_000;

/** Records the route skeleton once it is visible, and when it leaves. */
function useRecordRouteSkeletonShown(
  routeKey: string,
  immediate: boolean,
): void {
  const shown =
    useDelayedFlag(!immediate, LOADING_PLACEHOLDER_DELAY_MS) || immediate;
  useEffect(() => {
    if (!shown) return undefined;
    shownRouteSkeleton = { routeKey, hiddenAt: null };
    return (): void => {
      if (shownRouteSkeleton?.routeKey === routeKey)
        shownRouteSkeleton = { routeKey, hiddenAt: Date.now() };
    };
  }, [routeKey, shown]);
}

/** Whether `routeKey`'s skeleton is on screen or left it just now. */
function routeSkeletonWasShown(routeKey: string): boolean {
  if (shownRouteSkeleton?.routeKey !== routeKey) return false;
  const { hiddenAt } = shownRouteSkeleton;
  return hiddenAt === null || Date.now() - hiddenAt < HANDOFF_WINDOW_MS;
}

/** Drill-downs whose loaded page draws the wide column. */
const WIDE_DRILL_DOWN_KINDS: ReadonlySet<SettingsPageDataKind> = new Set([
  'organization.member',
  'organization.transcripts.session',
]);

/**
 * A route that is not ready yet: its page's loading skeleton where the
 * page's body will be.
 *
 * - Account routes render inside the account frame, which already draws the
 *   page header, so only the body stands in. The skeleton keeps its own
 *   height there, so this computer's sections after it stay in place.
 * - Organization tabs keep the organization header and their page header in
 *   place ({@link OrganizationSettingsPlaceholder}).
 * - The Organizations list keeps its page header above the skeleton,
 *   without its "New organization" action.
 * - Other routes (drill-downs with their own back-link header) show the
 *   skeleton in the settings column.
 */
export function HostedSettingsRouteLoading({
  route,
  immediate = false,
}: {
  readonly route: SettingsRoute;
  /**
   * Show the skeleton at once: the previous page already held the screen
   * for the loading delay.
   */
  readonly immediate?: boolean;
}): JSX.Element {
  const kind = settingsPageDataKindForRoute(route);
  const delayMs = immediate ? 0 : undefined;
  useRecordRouteSkeletonShown(settingsRouteKey(route), immediate);
  if (route.scope === 'account')
    return (
      <div
        className="flex flex-col"
        data-testid="hosted-settings-route-loading"
      >
        {settingsPageSkeleton(route, delayMs)}
      </div>
    );
  const tabRoute = organizationTabRoute(route);
  if (tabRoute !== null)
    return (
      <OrganizationSettingsPlaceholder
        route={tabRoute}
        skeletonDelayMs={delayMs}
      />
    );
  return (
    <SettingsPageColumn
      width={WIDE_DRILL_DOWN_KINDS.has(kind) ? 'wide' : 'settings'}
    >
      {route.scope === 'organizations' ? <OrganizationListHeader /> : null}
      <div className="contents" data-testid="hosted-settings-route-loading">
        {settingsPageSkeleton(route, delayMs)}
      </div>
    </SettingsPageColumn>
  );
}

/**
 * The body of one hosted settings route from the shared store, without the
 * account frame: loads its page data, shows the host state while it loads or
 * fails, then renders the route's shared page from its own lazy chunk inside
 * an error boundary. Hosts that draw the account frame themselves (so it
 * stays mounted across loading, ready and error) render this inside it.
 *
 * Moving to another route of the same scope keeps the previous page in
 * place, inert, until the next one is ready or the loading delay passes
 * ({@link useStalePage}). Organization tabs load under the organization
 * header ({@link OrganizationSettingsPlaceholder}), failures included.
 */
export function HostedSettingsPageContent({
  route,
  errorBoundaryHost,
  recovery,
  renderFrame = renderBare,
}: HostedSettingsPageContentProps): JSX.Element {
  const store = useSettingsStoreApi();
  const entry = useSettingsPage(route);
  const view = useStalePage(route, entry);
  const reload = useRetry(() =>
    store.getState().loadPage(route, { force: true }),
  );
  // Try again keeps the failure on screen, its capsule spinning, until the
  // reload settles, instead of blanking to the page skeleton.
  const routeKey = settingsRouteKey(route);
  const [lastFailure, setLastFailure] = useState<{
    readonly routeKey: string;
    readonly error: SettingsErrorPayload;
  } | null>(null);
  if (view.status === 'error' && lastFailure?.error !== view.error)
    setLastFailure({ routeKey, error: view.error });
  // The content stays mounted across organization tabs: a retry belongs to
  // the route it was started on, and only that route's failure spins.
  const [retryRouteKey, setRetryRouteKey] = useState<string | null>(null);
  const retryingHere = reload.retrying && retryRouteKey === routeKey;
  const retryHere = (): void => {
    setRetryRouteKey(routeKey);
    reload.retry();
  };
  const retry = (): void => {
    void store.getState().loadPage(route, { force: true });
  };
  // Decided once per page that comes on screen: whether its route skeleton
  // was visible just before, so the page's own section skeletons take over
  // without a blank pause.
  const pageKey = view.status === 'page' && !view.held ? routeKey : null;
  const [handoff, setHandoff] = useState<{
    readonly routeKey: string | null;
    readonly active: boolean;
  }>({ routeKey: null, active: false });
  if (handoff.routeKey !== pageKey)
    setHandoff({
      routeKey: pageKey,
      active: pageKey !== null && routeSkeletonWasShown(pageKey),
    });
  const renderFailure = (error: SettingsErrorPayload): JSX.Element => {
    const failure = (
      <HostedSettingsErrorState
        code={error.code}
        scope={route.scope === 'account' ? 'account' : 'organization'}
        onRetry={retryHere}
        retrying={retryingHere}
        {...recovery}
      />
    );
    const tabRoute = organizationTabRoute(route);
    return (
      <>
        {renderFrame(
          route,
          tabRoute === null ? (
            failure
          ) : (
            <OrganizationSettingsPlaceholder route={tabRoute} body={failure} />
          ),
        )}
      </>
    );
  };

  switch (view.status) {
    case 'loading':
      if (retryingHere && lastFailure?.routeKey === routeKey)
        return renderFailure(lastFailure.error);
      return (
        <>
          {renderFrame(
            route,
            <HostedSettingsRouteLoading
              route={route}
              immediate={view.waited}
            />,
          )}
        </>
      );
    case 'error':
      return renderFailure(view.error);
    case 'page': {
      const resetKey = `${view.data.kind}:${view.revision}`;
      return (
        <>
          {renderFrame(
            view.route,
            // Always this wrapper, held or not, so a page that becomes held
            // keeps its instance. `contents` adds no box to the layout.
            <div className="contents" inert={view.held}>
              <AppErrorBoundary
                host={errorBoundaryHost}
                resetKey={resetKey}
                layout="inline"
                message={HOSTED_SETTINGS_COPY.offline}
                recoveryLabel={TRY_AGAIN_LABEL}
                testId="hosted-settings-failed"
                onRecover={retry}
                renderFrame={(fallback) => (
                  <SettingsPageColumn>{fallback}</SettingsPageColumn>
                )}
              >
                <Suspense
                  fallback={<HostedSettingsRouteLoading route={view.route} />}
                >
                  <LoadingHandoff
                    active={handoff.routeKey === pageKey && handoff.active}
                  >
                    <RenderHostedPage route={view.route} page={view.data} />
                  </LoadingHandoff>
                </Suspense>
              </AppErrorBoundary>
            </div>,
          )}
        </>
      );
    }
  }
}

export interface HostedSettingsPageProps extends HostedSettingsPageContentProps {
  /** Host content rendered after an account page, in every page state.
   * Organization routes have no account frame and never render it. */
  readonly accountFrameAfter?: ReactNode;
}

/**
 * Renders one hosted settings route: {@link HostedSettingsPageContent}, inside
 * the account frame for account routes.
 */
export function HostedSettingsPage({
  route,
  errorBoundaryHost,
  recovery,
  renderFrame,
  accountFrameAfter,
}: HostedSettingsPageProps): JSX.Element {
  const content = (
    <HostedSettingsPageContent
      route={route}
      errorBoundaryHost={errorBoundaryHost}
      recovery={recovery}
      renderFrame={renderFrame}
    />
  );
  if (route.scope === 'account')
    return (
      <AccountSettingsFrame after={accountFrameAfter}>
        {content}
      </AccountSettingsFrame>
    );
  return content;
}
