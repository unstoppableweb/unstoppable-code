import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type JSX,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import type {
  AccountOrganizationSettingsClient,
  SettingsNavigationPort,
  SettingsSelectionStorage,
} from '@canopy/app-core/settings';
import {
  useOptionalCanopyClient,
  useOrgProjectsStoreApi,
} from '@canopy/app-state';
import {
  SettingsStoreProvider,
  useOptionalSettingsStoreApi,
  useSettingsStoreApi,
  type SettingsBootstrapEntry,
} from '@canopy/app-state/settings';
import type {
  AccountOrganizationSettingsApi,
  CanopyApi,
} from '@canopy/desktop-shared/types';
import {
  ACCOUNT_PAGE_DATA_KINDS,
  settingsRouteToPath,
  type SettingsBootstrap,
  type SettingsPageData,
} from '@canopy/protocol/settings';
import { AI_CREDIT_TOP_UP_FEE_PERCENT } from '@canopy/protocol/settings/top-up-fee-default';
import {
  SettingsHostProvider,
  type SettingsBrand,
  type SettingsFileDownload,
  type SettingsImageProps,
  type SettingsLinkProps,
  type SettingsLogger,
  type SettingsRouter,
  type SettingsSearchParams,
  type SettingsUiHost,
  type SettingsWorkspaceContext,
} from '@canopy/ui-app/settings/host';
import { CreditsPurchaseProvider } from '@canopy/ui-app/credits';
import { DesktopMessagingAppsProvider } from './DesktopMessagingAppsSettings';
import {
  OrganizationSettingsSlotsProvider,
  type OrganizationPromotionDialogProps,
  type OrganizationSettingsSlots,
} from '@canopy/ui-app/settings/organization/organization-settings-slots';
import {
  MemorySettingsSlotsProvider,
  type MemorySettingsSlots,
  type MemoryTranscriptMessageProps,
} from '@canopy/ui-app/settings/memory/memory-settings-slots';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { brand } from '@/lib/brand';
import { openAuthenticatedCloudPage } from '@/lib/openAuthenticatedCloudPage';
import { reportRendererConsoleError } from '@/lib/renderer-error-logging';
import {
  selectOrganizationWhenListed,
  selectPersonalContext,
} from '@/lib/selectOrganizationWhenListed';
import {
  shownHostedLocation,
  useNavigationStore,
} from '@/stores/navigationStore';
import { useNavigationHistoryStore } from '@/stores/navigationHistoryStore';
import { useWorkspaceContext } from '@/stores/workspaceContextStore';
import { DesktopDataSharingOptIn } from '../DesktopDataSharingOptIn';
import { DesktopAiGatewayConnectionKey } from './DesktopAiGatewayConnectionKey';
import { desktopDeviceAiGatewayChoice } from '@/client/device-ai-gateway-choice';
import { useDesktopAiGatewayDeviceKey } from './useDesktopAiGatewayDeviceKey';
import { useDesktopAiGatewayDeviceUse } from './useDesktopAiGatewayDeviceUse';
import { useIssueTrackerOffers } from '@/hooks/useIssueTrackerOffers';
import { useMultipleAiGateways } from '@/hooks/useMultipleAiGateways';
import { useDesktopBotModesEnabled } from '@/lib/bots/desktop-bot-mode';
import { createDesktopOrgProjectSetupSlot } from './desktopOrgProjectSetupSlot';
import { createDesktopProjectLocalSetupSlot } from '@/lib/projectLocalSetup';
import {
  DesktopSettingsHostContext,
  activateHostedSettingsAnchor,
  followHostedSettingsHref,
  hostedSettingsAccountFrom,
  openHostedSettingsExternalUrl,
  useDesktopSettingsHostContext,
  type DesktopSettingsHostContextValue,
  type DesktopSettingsHostSurface,
  type HostedSettingsAccount,
} from './desktop-settings-host-context';
import {
  hostedSettingsPathname,
  hostedSettingsSearchParams,
  resolveHostedSettingsHref,
  type HostedSettingsLocation,
} from './hosted-settings-location';
import {
  parsePersistedSettingsNavModel,
  persistedSettingsNavModelFrom,
  SETTINGS_NAV_MODEL_ACCOUNT_STORAGE_KEY,
  SETTINGS_NAV_MODEL_STORAGE_PREFIX,
  type PersistedSettingsNavModel,
} from './hosted-settings-model';
import { useHostedSettingsFailureSession } from './hosted-settings-host-failure';
import { withInvitationResponseAnnouncements } from './invitation-response-announcements';
import { withProviderKeyModelReload } from './provider-key-model-reload';
import { withAiCreditsRereadOnSettingsClose } from './credits-handoff-reread';

function resolveSettingsApi(): AccountOrganizationSettingsApi | null {
  if (typeof window === 'undefined') return null;
  const api: Partial<CanopyApi> | undefined = window.api;
  return api?.accountOrganizationSettings ?? null;
}

function trimOrigin(base: string | null | undefined): string {
  return base ? base.replace(/\/+$/, '') : '';
}

function useConfiguredWebOrigin(): string {
  const [origin, setOrigin] = useState('');
  useEffect(() => {
    let cancelled = false;
    const api: Partial<CanopyApi> | undefined = window.api;
    const read = api?.getCanopyCloudBaseUrl;
    if (typeof read !== 'function') return undefined;
    void read()
      .then((base) => {
        if (!cancelled) setOrigin(trimOrigin(base));
      })
      .catch(() => {});
    return (): void => {
      cancelled = true;
    };
  }, []);
  return origin;
}

const SETTINGS_LINK_PREFETCH_INTENT_MS = 150;

function useSettingsLinkPrefetch(
  href: string,
  enabled: boolean,
): {
  readonly start: () => void;
  readonly cancel: () => void;
} {
  const { webOrigin } = useDesktopSettingsHostContext();
  const store = useOptionalSettingsStoreApi();
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = (): void => {
    if (timer.current === null) return;
    clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => {
    const pending = timer;
    return (): void => {
      if (pending.current !== null) clearTimeout(pending.current);
    };
  }, []);
  const start = (): void => {
    if (!enabled || store === null || timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      const state = store.getState();
      if (state.accountId === null) return;
      const current = shownHostedLocation();
      const target = resolveHostedSettingsHref(
        href,
        webOrigin,
        current === null ? '/' : hostedSettingsPathname(current.route),
      );
      if (target.kind === 'settings')
        void state.prefetch(target.location.route);
    }, SETTINGS_LINK_PREFETCH_INTENT_MS);
  };
  return { start, cancel };
}

export function DesktopSettingsLink(props: SettingsLinkProps): JSX.Element {
  const {
    href,
    prefetch,
    replace,
    scroll,
    children,
    onClick,
    onAuxClick,
    onPointerEnter,
    onPointerLeave,
    onFocus,
    onBlur,
    target,
    ...anchorProps
  } = props;
  void scroll;
  const { account, webOrigin } = useDesktopSettingsHostContext();
  const location = useCurrentHostedLocation();
  const intent = useSettingsLinkPrefetch(href, prefetch !== false);
  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    intent.cancel();
    onClick?.(event);
    if (event.defaultPrevented) return;
    activateHostedSettingsAnchor(
      event,
      { account, webOrigin, location },
      { replace: replace === true },
    );
  };
  const handleAuxClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    onAuxClick?.(event);
    if (event.defaultPrevented) return;
    activateHostedSettingsAnchor(event, { account, webOrigin, location });
    event.preventDefault();
  };
  return (
    <a
      {...anchorProps}
      href={href}
      target={target}
      onClick={handleClick}
      onAuxClick={handleAuxClick}
      onPointerEnter={(event: PointerEvent<HTMLAnchorElement>) => {
        onPointerEnter?.(event);
        intent.start();
      }}
      onPointerLeave={(event: PointerEvent<HTMLAnchorElement>) => {
        onPointerLeave?.(event);
        intent.cancel();
      }}
      onFocus={(event: FocusEvent<HTMLAnchorElement>) => {
        onFocus?.(event);
        intent.start();
      }}
      onBlur={(event: FocusEvent<HTMLAnchorElement>) => {
        onBlur?.(event);
        intent.cancel();
      }}
    >
      {children}
    </a>
  );
}

export function DesktopSettingsAnchorBoundary({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const { account, webOrigin } = useDesktopSettingsHostContext();
  const location = useCurrentHostedLocation();
  const activate = (event: MouseEvent<HTMLDivElement>): void => {
    activateHostedSettingsAnchor(event, { account, webOrigin, location });
  };
  return (
    <div
      style={{ display: 'contents' }}
      onClick={activate}
      onAuxClick={activate}
    >
      {children}
    </div>
  );
}

const FILL_STYLE: CSSProperties = {
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
};

function DesktopSettingsImage({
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
  void unoptimized;
  return (
    <img
      src={src}
      alt={alt}
      width={fill ? undefined : width}
      height={fill ? undefined : height}
      sizes={sizes}
      className={className}
      style={fill ? { ...FILL_STYLE, ...style } : style}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      referrerPolicy={referrerPolicy}
      onError={onError}
      data-testid={testId}
    />
  );
}

const SELECTION_STORAGE_PREFIX = 'canopy:settings:browsed-organization:';

function createDesktopSettingsSelectionStorage(): SettingsSelectionStorage {
  const keyFor = (accountId: string): string =>
    `${SELECTION_STORAGE_PREFIX}${accountId}`;
  return {
    readOrganizationId(accountId): string | null {
      try {
        return window.localStorage.getItem(keyFor(accountId));
      } catch {
        return null;
      }
    },
    writeOrganizationId(accountId, organizationId): void {
      try {
        if (organizationId === null)
          window.localStorage.removeItem(keyFor(accountId));
        else window.localStorage.setItem(keyFor(accountId), organizationId);
      } catch {}
    },
  };
}

interface DesktopSettingsNavModelStorage {
  read(accountId: string): PersistedSettingsNavModel | null;
  readLastAccount(): PersistedSettingsNavModel | null;
  write(accountId: string, bootstrap: SettingsBootstrap): void;
  forgetLastAccount(): void;
}

function createDesktopSettingsNavModelStorage(): DesktopSettingsNavModelStorage {
  const keyFor = (accountId: string): string =>
    `${SETTINGS_NAV_MODEL_STORAGE_PREFIX}${accountId}`;
  const read = (accountId: string): PersistedSettingsNavModel | null => {
    try {
      return parsePersistedSettingsNavModel(
        window.localStorage.getItem(keyFor(accountId)),
        accountId,
      );
    } catch {
      return null;
    }
  };
  return {
    read,
    readLastAccount(): PersistedSettingsNavModel | null {
      try {
        const accountId = window.localStorage.getItem(
          SETTINGS_NAV_MODEL_ACCOUNT_STORAGE_KEY,
        );
        return accountId === null ? null : read(accountId);
      } catch {
        return null;
      }
    },
    write(accountId, bootstrap): void {
      try {
        window.localStorage.setItem(
          keyFor(accountId),
          JSON.stringify(
            persistedSettingsNavModelFrom(
              accountId,
              bootstrap,
              read(accountId),
            ),
          ),
        );
        window.localStorage.setItem(
          SETTINGS_NAV_MODEL_ACCOUNT_STORAGE_KEY,
          accountId,
        );
      } catch {}
    },
    forgetLastAccount(): void {
      try {
        window.localStorage.removeItem(SETTINGS_NAV_MODEL_ACCOUNT_STORAGE_KEY);
      } catch {}
    },
  };
}

type SettingsBootstrapCache = Map<
  string,
  Readonly<Record<string, SettingsBootstrap>>
>;

function arrivedBootstraps(
  current: Readonly<Record<string, SettingsBootstrapEntry>>,
  previous: Readonly<Record<string, SettingsBootstrapEntry>>,
): Array<readonly [string, SettingsBootstrap]> {
  return Object.entries(current).flatMap(([key, entry]) => {
    if (entry.status !== 'ready' || entry.data === null) return [];
    const before = previous[key];
    if (before?.status === 'ready' && before.data === entry.data) return [];
    const arrived: readonly [string, SettingsBootstrap] = [key, entry.data];
    return [arrived];
  });
}

function SettingsBootstrapMemory({
  cache,
  navModelStorage,
}: {
  readonly cache: SettingsBootstrapCache;
  readonly navModelStorage: DesktopSettingsNavModelStorage;
}): null {
  const store = useSettingsStoreApi();
  useEffect(() => {
    const accountId = store.getState().accountId;
    if (accountId === null) return undefined;
    const remember = (
      current: Readonly<Record<string, SettingsBootstrapEntry>>,
      previous: Readonly<Record<string, SettingsBootstrapEntry>>,
    ): void => {
      for (const [key, data] of arrivedBootstraps(current, previous)) {
        cache.set(accountId, { ...cache.get(accountId), [key]: data });
        navModelStorage.write(accountId, data);
      }
    };
    remember(store.getState().bootstraps, {});
    return store.subscribe((state, previous) => {
      if (state.bootstraps !== previous.bootstraps)
        remember(state.bootstraps, previous.bootstraps);
    });
  }, [store, cache, navModelStorage]);
  return null;
}

type SettingsPageCache = Map<string, Map<string, SettingsPageData>>;

const REMEMBERED_PAGE_LIMIT = 40;

const ACCOUNT_PAGE_KINDS: ReadonlySet<string> = new Set(
  ACCOUNT_PAGE_DATA_KINDS,
);

function SettingsPageMemory({
  cache,
}: {
  readonly cache: SettingsPageCache;
}): null {
  const store = useSettingsStoreApi();
  useEffect(() => {
    const accountId = store.getState().accountId;
    if (accountId === null) return undefined;
    return store.subscribe((state, previous) => {
      if (state.pages === previous.pages) return;
      const remembered =
        cache.get(accountId) ?? new Map<string, SettingsPageData>();
      for (const [key, entry] of Object.entries(state.pages)) {
        if (entry === previous.pages[key]) continue;
        if (entry.data === null) remembered.delete(key);
        else if (
          entry.status === 'ready' &&
          ACCOUNT_PAGE_KINDS.has(entry.data.kind)
        ) {
          remembered.delete(key);
          remembered.set(key, entry.data);
        }
      }
      for (const key of Object.keys(previous.pages))
        if (!(key in state.pages)) remembered.delete(key);
      for (const key of remembered.keys()) {
        if (remembered.size <= REMEMBERED_PAGE_LIMIT) break;
        remembered.delete(key);
      }
      cache.set(accountId, remembered);
    });
  }, [store, cache]);
  return null;
}

function createSettingsLogger(scope: string): SettingsLogger {
  const report = (message: string): void =>
    reportRendererConsoleError(`[settings:${scope}] ${message}`);
  return {
    debug: (): void => undefined,
    info: (): void => undefined,
    warn: report,
    error: report,
  };
}

function hostedLocationFor(
  surface: DesktopSettingsHostSurface,
): HostedSettingsLocation | null {
  const state = useNavigationStore.getState();
  return surface === 'page'
    ? state.hostedPageLocation
    : state.settingsHostedLocation;
}

function useCurrentHostedLocation(): HostedSettingsLocation | null {
  const { surface } = useDesktopSettingsHostContext();
  return useNavigationStore((state) =>
    surface === 'page'
      ? state.hostedPageLocation
      : state.settingsHostedLocation,
  );
}

function backFrom(surface: DesktopSettingsHostSurface): void {
  if (surface === 'page') {
    useNavigationHistoryStore.getState().goBack();
    return;
  }
  useNavigationStore.getState().backAccountOrganizationSettings();
}

function useDesktopSettingsRouter(): SettingsRouter {
  const { account, webOrigin, surface } = useDesktopSettingsHostContext();
  const location = useCurrentHostedLocation();
  const store = useOptionalSettingsStoreApi();
  return useMemo<SettingsRouter>(
    () => ({
      push: (href): void =>
        followHostedSettingsHref(href, { account, webOrigin, location }),
      replace: (href): void =>
        followHostedSettingsHref(
          href,
          { account, webOrigin, location },
          { replace: true },
        ),
      refresh: (): void => {
        const location = hostedLocationFor(surface);
        if (store === null || location === null) return;
        void store.getState().refresh(location.route);
      },
      back: (): void => backFrom(surface),
    }),
    [store, account, webOrigin, location, surface],
  );
}

function useDesktopSettingsPathname(): string {
  const location = useCurrentHostedLocation();
  return location === null ? '' : hostedSettingsPathname(location.route);
}

function useDesktopSettingsSearchParams(): SettingsSearchParams {
  const location = useCurrentHostedLocation();
  return useMemo(() => hostedSettingsSearchParams(location), [location]);
}

function useDesktopSettingsNavigation(): SettingsNavigationPort {
  const { account, webOrigin, surface } = useDesktopSettingsHostContext();
  const location = useCurrentHostedLocation();
  return useMemo<SettingsNavigationPort>(
    () => ({
      navigate: (route): void =>
        useNavigationStore.getState().openAccountOrganizationSettings(route),
      replaceQuery: (route): void =>
        useNavigationStore
          .getState()
          .openAccountOrganizationSettings(route, { replace: true }),
      back: (): void => backFrom(surface),
      href: settingsRouteToPath,
      openExternal: (href): void => {
        void openHostedSettingsExternalUrl(href, {
          account,
          webOrigin,
          location,
        });
      },
      openOAuth: (): void => openAuthenticatedCloudPage('/account/security'),
    }),
    [account, webOrigin, location, surface],
  );
}

const DESKTOP_SETTINGS_BRAND: SettingsBrand = {
  id: brand.id,
  displayName: brand.displayName,
  internalName: brand.internalName,
};

function useDesktopSettingsBrand(): SettingsBrand {
  return DESKTOP_SETTINGS_BRAND;
}

function useDesktopSettingsScrollElement(): HTMLElement | null {
  return useDesktopSettingsHostContext().scrollElementRef.current;
}

function useDesktopTopUpFeePercent(): number {
  return AI_CREDIT_TOP_UP_FEE_PERCENT;
}

function useDesktopSettingsWorkspaceContext(): SettingsWorkspaceContext {
  const { account } = useDesktopSettingsHostContext();
  const enabled = useCanopyOrgProjectsEnabled();
  const workspaceContext = useWorkspaceContext();
  const accountKey = account.status === 'signed_in' ? account.accountId : null;
  return useMemo(
    () => ({
      enabled,
      accountKey,
      workspaceContext,
      selectOrganization: selectOrganizationWhenListed,
      selectPersonal: selectPersonalContext,
    }),
    [enabled, accountKey, workspaceContext],
  );
}

function useDesktopDownloadFile(): SettingsFileDownload | null {
  const { account, settingsApi } = useDesktopSettingsHostContext();
  const accountId = account.status === 'signed_in' ? account.accountId : null;
  return useMemo(
    (): SettingsFileDownload | null =>
      settingsApi === null || accountId === null
        ? null
        : (request) =>
            settingsApi.downloadTranscriptFile({
              accountId,
              path: request.path,
              suggestedName: request.suggestedName,
            }),
    [settingsApi, accountId],
  );
}

function createDesktopSettingsHost(
  client: AccountOrganizationSettingsClient,
  storage: SettingsSelectionStorage,
  webOrigin: string,
): SettingsUiHost {
  return {
    client,
    Link: DesktopSettingsLink,
    Image: DesktopSettingsImage,
    storage,
    privacy: {
      blockClassName: REPLAY_BLOCK_CLASS,
      maskClassName: REPLAY_MASK_CLASS,
    },
    webOrigin: (): string => webOrigin,
    logger: createSettingsLogger,
    useRouter: useDesktopSettingsRouter,
    usePathname: useDesktopSettingsPathname,
    useSearchParams: useDesktopSettingsSearchParams,
    useNavigation: useDesktopSettingsNavigation,
    useBrand: useDesktopSettingsBrand,
    useScrollElement: useDesktopSettingsScrollElement,
    useTopUpFeePercent: useDesktopTopUpFeePercent,
    useWorkspaceContext: useDesktopSettingsWorkspaceContext,
    AiGatewayConnectionKey: DesktopAiGatewayConnectionKey,
    deviceAiGatewayChoice: desktopDeviceAiGatewayChoice,
    useAiGatewayDeviceKey: useDesktopAiGatewayDeviceKey,
    useAiGatewayDeviceUse: useDesktopAiGatewayDeviceUse,
    useMultipleAiGateways,
    useBotModesEnabled: useDesktopBotModesEnabled,
    useIssueTrackerOffers,
    useDownloadFile: useDesktopDownloadFile,
    providerApiKeys: true,
  };
}

const NO_SETTINGS_SEARCH_PARAMS: SettingsSearchParams = new URLSearchParams();

function useStandaloneSettingsSearchParams(): SettingsSearchParams {
  return NO_SETTINGS_SEARCH_PARAMS;
}

function useStandaloneSettingsNavigation(): SettingsNavigationPort {
  const { account: cloudAccount } = useCanopyCloudAccountState();
  const account = useMemo(
    () => hostedSettingsAccountFrom(cloudAccount),
    [cloudAccount],
  );
  const webOrigin = useConfiguredWebOrigin();
  return useMemo<SettingsNavigationPort>(
    () => ({
      navigate: (route): void =>
        useNavigationStore.getState().openAccountOrganizationSettings(route),
      replaceQuery: (route): void =>
        useNavigationStore
          .getState()
          .openAccountOrganizationSettings(route, { replace: true }),
      back: (): void => undefined,
      href: settingsRouteToPath,
      openExternal: (href): void => {
        void openHostedSettingsExternalUrl(href, {
          account,
          webOrigin,
          location: null,
        });
      },
      openOAuth: (): void => openAuthenticatedCloudPage('/account/security'),
    }),
    [account, webOrigin],
  );
}

export function useDesktopStandaloneSettingsHost(
  client: AccountOrganizationSettingsClient,
): SettingsUiHost {
  const webOrigin = useConfiguredWebOrigin();
  const storage = useMemo(createDesktopSettingsSelectionStorage, []);
  return useMemo(
    () => ({
      ...createDesktopSettingsHost(client, storage, webOrigin),
      useSearchParams: useStandaloneSettingsSearchParams,
      useNavigation: useStandaloneSettingsNavigation,
    }),
    [client, storage, webOrigin],
  );
}

const LazyDesktopSettingsPromotionDialog = lazy(() =>
  import('./DesktopSettingsPromotionDialog').then((module) => ({
    default: module.DesktopSettingsPromotionDialog,
  })),
);

const LazyDesktopTranscriptMessage = lazy(() =>
  import('./DesktopTranscriptMessage').then((module) => ({
    default: module.DesktopTranscriptMessage,
  })),
);

function DesktopTranscriptMessageSlot(
  props: MemoryTranscriptMessageProps,
): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyDesktopTranscriptMessage {...props} />
    </Suspense>
  );
}

const DESKTOP_MEMORY_SETTINGS_SLOTS: MemorySettingsSlots = {
  TranscriptMessage: DesktopTranscriptMessageSlot,
};

function DesktopSettingsPromotionDialogSlot(
  props: OrganizationPromotionDialogProps,
): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyDesktopSettingsPromotionDialog {...props} />
    </Suspense>
  );
}

function useDesktopOrganizationSettingsSlots(): OrganizationSettingsSlots {
  const orgProjectsStore = useOrgProjectsStoreApi();
  return useMemo(
    (): OrganizationSettingsSlots => ({
      PromotionDialog: DesktopSettingsPromotionDialogSlot,
      DataSharingOptIn: DesktopDataSharingOptIn,
      orgProjectLocalSetup: createDesktopOrgProjectSetupSlot(orgProjectsStore),
      projectLocalSetup: createDesktopProjectLocalSetupSlot(),
    }),
    [orgProjectsStore],
  );
}

function useHostedSettingsOpenRequests(
  settingsApi: AccountOrganizationSettingsApi | null,
): void {
  useEffect(() => {
    if (settingsApi === null) return undefined;
    return settingsApi.onOpenRequest((route) => {
      useNavigationStore.getState().openAccountOrganizationSettings(route);
    });
  }, [settingsApi]);
}

function useResetHostedDestinationOnAccountChange(
  account: HostedSettingsAccount,
  enabled: boolean,
): void {
  const accountId = account.status === 'signed_in' ? account.accountId : null;
  const previous = useRef<string | null>(accountId);
  useEffect(() => {
    if (!enabled || account.status === 'loading') return;
    const before = previous.current;
    previous.current = accountId;
    if (before === null || before === accountId) return;
    const navigation = useNavigationStore.getState();
    navigation.resetHostedPage();
    if (navigation.settingsHostedLocation === null) return;
    if (navigation.settingsHostedLocation.route.scope === 'organization') {
      navigation.showLocalSettingsSection();
      return;
    }
    useNavigationStore.setState({ settingsHostedHistory: [] });
  }, [account.status, accountId, enabled]);
}

export interface DesktopHostedSettingsProviderProps {
  readonly client: AccountOrganizationSettingsClient;
  readonly surface?: DesktopSettingsHostSurface;
  readonly sessionKey: number;
  readonly scrollElementRef: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
}

export function DesktopHostedSettingsProvider({
  client,
  surface = 'settings',
  sessionKey,
  scrollElementRef,
  children,
}: DesktopHostedSettingsProviderProps): JSX.Element {
  const { account: cloudAccount } = useCanopyCloudAccountState();
  const account: HostedSettingsAccount =
    hostedSettingsAccountFrom(cloudAccount);
  const accountId = account.status === 'signed_in' ? account.accountId : null;
  const webOrigin = useConfiguredWebOrigin();
  const settingsApi = useMemo(resolveSettingsApi, []);
  const storage = useMemo(createDesktopSettingsSelectionStorage, [sessionKey]);
  const navModelStorage = useMemo(createDesktopSettingsNavModelStorage, [
    sessionKey,
  ]);
  const persistedNavModel = useMemo(() => {
    if (accountId !== null) return navModelStorage.read(accountId);
    return account.status === 'loading'
      ? navModelStorage.readLastAccount()
      : null;
  }, [navModelStorage, accountId, account.status]);
  const [bootstrapCache] = useState<SettingsBootstrapCache>(() => new Map());
  const [pageCache] = useState<SettingsPageCache>(() => new Map());
  useEffect(() => {
    if (account.status !== 'signed_out') return;
    bootstrapCache.clear();
    pageCache.clear();
    navModelStorage.forgetLastAccount();
  }, [account.status, bootstrapCache, pageCache, navModelStorage]);
  const initialBootstraps =
    accountId === null ? undefined : bootstrapCache.get(accountId);
  const initialPages = useMemo(() => {
    const remembered =
      accountId === null ? undefined : pageCache.get(accountId);
    return remembered === undefined
      ? undefined
      : Object.fromEntries(remembered);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageCache, accountId, storage]);
  const initialRoute = useNavigationStore(
    (state) =>
      (surface === 'page'
        ? state.hostedPageLocation
        : state.settingsHostedLocation
      )?.route ?? null,
  );
  const settingsClient = useMemo(
    () =>
      withProviderKeyModelReload(withInvitationResponseAnnouncements(client)),
    [client],
  );
  const host = useMemo(
    () => createDesktopSettingsHost(settingsClient, storage, webOrigin),
    [settingsClient, storage, webOrigin],
  );
  const context = useMemo<DesktopSettingsHostContextValue>(
    () => ({
      surface,
      account,
      webOrigin,
      scrollElementRef,
      settingsApi,
      persistedNavModel,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      surface,
      account.status,
      accountId,
      webOrigin,
      scrollElementRef,
      settingsApi,
      persistedNavModel,
    ],
  );
  const organizationSlots = useDesktopOrganizationSettingsSlots();
  const canopyClient = useOptionalCanopyClient();
  const creditsPurchaseClient = useMemo(
    () => withAiCreditsRereadOnSettingsClose(canopyClient),
    [canopyClient],
  );
  const overlay = surface === 'settings';
  useHostedSettingsOpenRequests(overlay ? settingsApi : null);
  useHostedSettingsFailureSession(overlay ? sessionKey : null);
  useResetHostedDestinationOnAccountChange(account, overlay);
  return (
    <DesktopSettingsHostContext.Provider value={context}>
      <SettingsStoreProvider
        client={settingsClient}
        accountId={accountId}
        storage={storage}
        initialBootstraps={initialBootstraps}
        initialPages={initialPages}
        initialRoute={initialRoute}
      >
        <SettingsBootstrapMemory
          cache={bootstrapCache}
          navModelStorage={navModelStorage}
        />
        <SettingsPageMemory cache={pageCache} />
        <SettingsHostProvider host={host}>
          <CreditsPurchaseProvider
            client={creditsPurchaseClient}
            accountId={settingsApi === null ? null : accountId}
          >
            <OrganizationSettingsSlotsProvider slots={organizationSlots}>
              <DesktopMessagingAppsProvider>
                <DesktopSettingsAnchorBoundary>
                  <MemorySettingsSlotsProvider
                    slots={DESKTOP_MEMORY_SETTINGS_SLOTS}
                  >
                    {children}
                  </MemorySettingsSlotsProvider>
                </DesktopSettingsAnchorBoundary>
              </DesktopMessagingAppsProvider>
            </OrganizationSettingsSlotsProvider>
          </CreditsPurchaseProvider>
        </SettingsHostProvider>
      </SettingsStoreProvider>
    </DesktopSettingsHostContext.Provider>
  );
}
