'use client';

import { useMemo, type JSX, type ReactNode } from 'react';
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
import { WebCreditsPurchaseProvider } from '@/components/billing/web-credits-purchase-provider';
import { STORAGE_PUBLIC_PATH_PREFIX } from '@/lib/object-storage/paths';
import { useBrand } from '@/components/brand-provider';
import { useAppContentScrollElement } from '@/components/remote-control/app-content-scroll';
import { useTopUpFeePercent } from '@/components/top-up-fee-provider';
import { useWorkspaceContextOrganizations } from '@/components/workspace-context-organizations-context';
import { lazyWebSettingsClient } from '@/lib/canopy-client/lazy-web-settings-client';
import { clientLoggerFor } from '@/lib/client-logger';

/**
 * The web host for shared account and organization settings UI.
 *
 * Mounted by the signed-in `(protected)` layout and by the public pages that
 * render shared settings UI (`/profile/<username>`, digest shares), never by
 * the root layout, so other public routes do not
 * load it. The host is a constant: route-dependent ports are hooks that call
 * the Next router hooks only where a component reads them. The settings
 * transport and the Better Auth client load on first use.
 *
 * Everything imported here is on those routes' first load, so keep it light:
 * the path helper comes from the schema-free `route-paths` module, the
 * workspace context from its provider-free module, and the GitHub host and
 * organization-subtab slots mount in the account and organization layouts.
 */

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

/**
 * True for an object served by the server's own public storage route (local
 * or S3 storage on a self-host, CAN-7960). `next.config.ts` lists remote
 * patterns only for the hosted GCS buckets, so the image optimizer would
 * reject these. Decided from the `src` string alone so server and client
 * render the same markup.
 */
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
        // Same-tab provider linking, exactly as the account page always did:
        // the callback returns to `/account` on the frontend origin, where
        // the unchanged session and completion cookie pass the gate.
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
  // The provider outlives settings routes, so a selection made here is the
  // rail's selection when the viewer returns to the app.
  return {
    enabled,
    accountKey: accountId === null ? null : String(accountId),
    workspaceContext,
    selectOrganization: selectOrganizationWhenListed,
    selectPersonal: () => setWorkspaceContext({ kind: 'personal' }),
  };
}

/**
 * Web downloads follow a same-origin link to the authenticated route, so the
 * browser streams the file with the session cookie and reports its own
 * failures. Only a same-origin path is followed.
 */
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

const WEB_SETTINGS_HOST: SettingsUiHost = {
  client: lazyWebSettingsClient,
  Link: WebSettingsLink,
  Image: WebSettingsImage,
  // Web settings navigation is URL-driven; nothing is restored from storage.
  storage: {
    readOrganizationId: () => null,
    writeOrganizationId: () => undefined,
  },
  // Web records no session replay.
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
  // The server still gates Cloud chats' API keys section on its own flag.
  providerApiKeys: true,
  // The web app and its server deploy together, so the server always keeps
  // gateway lists (`ai-gateway-list-v1`).
  useMultipleAiGateways: useWebMultipleAiGateways,
};

function useWebMultipleAiGateways(): boolean {
  return true;
}

export function WebSettingsHostProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SettingsHostProvider host={WEB_SETTINGS_HOST}>
      {/* One AI Credits purchase action for the settings pages and the
          chat surfaces this host wraps. */}
      <WebCreditsPurchaseProvider>{children}</WebCreditsPurchaseProvider>
    </SettingsHostProvider>
  );
}
