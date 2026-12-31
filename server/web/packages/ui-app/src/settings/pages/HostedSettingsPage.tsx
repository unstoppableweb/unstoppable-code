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
  readonly errorBoundaryHost: AppErrorBoundaryHost;
  readonly recovery?: Omit<HostedSettingsErrorStateProps, 'code' | 'onRetry'>;
  readonly renderFrame?: (
    route: SettingsRoute,
    content: ReactNode,
  ) => ReactNode;
}

const renderBare = (_route: SettingsRoute, content: ReactNode): ReactNode =>
  content;

function organizationTabRoute(
  route: SettingsRoute,
): OrganizationSettingsRoute | null {
  return route.scope === 'organization' &&
    organizationTabForRoute(route) !== null
    ? route
    : null;
}

let shownRouteSkeleton: {
  readonly routeKey: string;
  readonly hiddenAt: number | null;
} | null = null;

const HANDOFF_WINDOW_MS = 1_000;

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

function routeSkeletonWasShown(routeKey: string): boolean {
  if (shownRouteSkeleton?.routeKey !== routeKey) return false;
  const { hiddenAt } = shownRouteSkeleton;
  return hiddenAt === null || Date.now() - hiddenAt < HANDOFF_WINDOW_MS;
}

const WIDE_DRILL_DOWN_KINDS: ReadonlySet<SettingsPageDataKind> = new Set([
  'organization.member',
  'organization.transcripts.session',
]);

export function HostedSettingsRouteLoading({
  route,
  immediate = false,
}: {
  readonly route: SettingsRoute;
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
  const routeKey = settingsRouteKey(route);
  const [lastFailure, setLastFailure] = useState<{
    readonly routeKey: string;
    readonly error: SettingsErrorPayload;
  } | null>(null);
  if (view.status === 'error' && lastFailure?.error !== view.error)
    setLastFailure({ routeKey, error: view.error });
  const [retryRouteKey, setRetryRouteKey] = useState<string | null>(null);
  const retryingHere = reload.retrying && retryRouteKey === routeKey;
  const retryHere = (): void => {
    setRetryRouteKey(routeKey);
    reload.retry();
  };
  const retry = (): void => {
    void store.getState().loadPage(route, { force: true });
  };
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
  readonly accountFrameAfter?: ReactNode;
}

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
