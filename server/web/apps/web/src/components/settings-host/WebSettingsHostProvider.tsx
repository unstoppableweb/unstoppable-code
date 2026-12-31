'use client';

import {
  createContext,
  useContext,
  useMemo,
  type JSX,
  type ReactNode,
} from 'react';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import type { SettingsNavigationPort } from '@canopy/app-core/settings';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import {
  SettingsHostProvider,
  type SettingsBrand,
  type SettingsFileDownload,
  type SettingsImageProps,
  type SettingsLinkProps,
  type SettingsRouter,
  type SettingsSearchParams,
  type SettingsUiHost,
  type SettingsWorkspaceContext,
} from '@canopy/ui-app/settings/host/settings-host';
import {
  issueTrackerOffers,
  type IssueTrackerOffer,
} from '@canopy/ui-app/issue-trackers';
import { WebCreditsPurchaseProvider } from '@/components/billing/web-credits-purchase-provider';
import { STORAGE_PUBLIC_PATH_PREFIX } from '@/lib/object-storage/paths';
import { useBrand } from '@/components/brand-provider';
import { useAppContentScrollElement } from '@/components/remote-control/app-content-scroll';
import { useTopUpFeePercent } from '@/components/top-up-fee-provider';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import { lazyWebSettingsClient } from '@/lib/canopy-client/lazy-web-settings-client';
import { clientLoggerFor } from '@/lib/client-logger';

function WebSettingsLink({
  href,
  prefetch,
  replace,
  scroll,
  children,
  ...rest
}: SettingsLinkProps): JSX.Element {
  return (
    <Link
      href={href}
      prefetch={prefetch}
      replace={replace}
      scroll={scroll}
      {...rest}
    >
      {children}
    </Link>
  );
}

function isSelfHostedStorageSrc(src: string): boolean {
  if (src.startsWith(STORAGE_PUBLIC_PATH_PREFIX)) return true;
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    url.pathname.startsWith(STORAGE_PUBLIC_PATH_PREFIX)
  );
}

function WebSettingsImage({
  src,
  alt,
  width,
  height,
  fill,
  sizes,
  className,
  style,
  unoptimized,
  priority,
  referrerPolicy,
  onError,
  'data-testid': testId,
}: SettingsImageProps): JSX.Element {
  return (
    <Image
      src={src}
      alt={alt}
      width={width}
      height={height}
      fill={fill}
      sizes={sizes}
      className={className}
      style={style}
      unoptimized={unoptimized === true || isSelfHostedStorageSrc(src)}
      priority={priority}
      referrerPolicy={referrerPolicy}
      onError={onError}
      data-testid={testId}
    />
  );
}

function useWebSettingsRouter(): SettingsRouter {
  return useRouter();
}

function useWebSettingsPathname(): string {
  return usePathname() ?? '';
}

function useWebSettingsSearchParams(): SettingsSearchParams {
  return useSearchParams() ?? new URLSearchParams();
}

function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

function useWebSettingsNavigation(): SettingsNavigationPort {
  const router = useRouter();
  return useMemo<SettingsNavigationPort>(
    () => ({
      navigate: (route) => router.push(settingsRouteToPath(route)),
      replaceQuery: (route) =>
        router.replace(settingsRouteToPath(route), { scroll: false }),
      back: () => router.back(),
      href: settingsRouteToPath,
      openExternal,
      openOAuth: (provider) => {
        void import('@/lib/auth-client').then(({ authClient }) =>
          import('@/lib/account-api-contracts').then(
            ({ AUTH_NAV_ROUTES, absoluteFrontendAuthCallback }) => {
              const callbackURL = absoluteFrontendAuthCallback(
                AUTH_NAV_ROUTES.account,
                window.location.origin,
              );
              void authClient.linkSocial({
                provider,
                callbackURL,
                errorCallbackURL: callbackURL,
              });
            },
          ),
        );
      },
    }),
    [router],
  );
}

function useWebSettingsBrand(): SettingsBrand {
  const brand = useBrand();
  return {
    id: brand.id,
    displayName: brand.displayName,
    internalName: brand.internalName,
  };
}

function useWebSettingsWorkspaceContext(): SettingsWorkspaceContext {
  const {
    enabled,
    accountId,
    workspaceContext,
    selectOrganizationWhenListed,
    setWorkspaceContext,
  } = useWorkspaceContextOrganizations();
  return {
    enabled,
    accountKey: accountId === null ? null : String(accountId),
    workspaceContext,
    selectOrganization: selectOrganizationWhenListed,
    selectPersonal: () => setWorkspaceContext({ kind: 'personal' }),
  };
}

const webDownloadFile: SettingsFileDownload = ({ path, suggestedName }) => {
  if (
    typeof document === 'undefined' ||
    !path.startsWith('/') ||
    path.startsWith('//')
  )
    return Promise.resolve({ ok: false, reason: 'invalid' });
  const anchor = document.createElement('a');
  anchor.href = path;
  anchor.download = suggestedName;
  anchor.rel = 'noopener';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  return Promise.resolve({ ok: true, saved: true });
};

function useWebDownloadFile(): SettingsFileDownload {
  return webDownloadFile;
}

const IssueTrackerChoiceEnabledContext = createContext(false);

function useWebIssueTrackerOffers(): readonly IssueTrackerOffer[] {
  const enabled = useContext(IssueTrackerChoiceEnabledContext);
  return useMemo(() => issueTrackerOffers(enabled), [enabled]);
}

const WEB_SETTINGS_HOST: SettingsUiHost = {
  client: lazyWebSettingsClient,
  Link: WebSettingsLink,
  Image: WebSettingsImage,
  storage: {
    readOrganizationId: () => null,
    writeOrganizationId: () => undefined,
  },
  privacy: { blockClassName: '', maskClassName: '' },
  webOrigin: () =>
    typeof window === 'undefined' ? '' : window.location.origin,
  logger: clientLoggerFor,
  useRouter: useWebSettingsRouter,
  usePathname: useWebSettingsPathname,
  useSearchParams: useWebSettingsSearchParams,
  useNavigation: useWebSettingsNavigation,
  useBrand: useWebSettingsBrand,
  useScrollElement: useAppContentScrollElement,
  useTopUpFeePercent,
  useWorkspaceContext: useWebSettingsWorkspaceContext,
  useDownloadFile: useWebDownloadFile,
  providerApiKeys: true,
  useMultipleAiGateways: useWebMultipleAiGateways,
  useIssueTrackerOffers: useWebIssueTrackerOffers,
};

function useWebMultipleAiGateways(): boolean {
  return true;
}

export function WebSettingsHostProvider({
  issueTrackerChoiceEnabled = false,
  children,
}: {
  readonly issueTrackerChoiceEnabled?: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <IssueTrackerChoiceEnabledContext.Provider
      value={issueTrackerChoiceEnabled}
    >
      <SettingsHostProvider host={WEB_SETTINGS_HOST}>
        <WebCreditsPurchaseProvider>{children}</WebCreditsPurchaseProvider>
      </SettingsHostProvider>
    </IssueTrackerChoiceEnabledContext.Provider>
  );
}
