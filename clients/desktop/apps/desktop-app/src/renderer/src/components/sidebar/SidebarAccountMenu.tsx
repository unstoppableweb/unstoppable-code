import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
import { formatShortcut } from '@canopy/ui-shared/lib/shortcuts';
import {
  AccountMenuComputersItem,
  SidebarMachinePicker,
} from '@/components/remote-access/SidebarMachinePicker';
import { useAiCreditsUsage } from '@/hooks/useAiCreditsUsage';
import { useAiCreditsSettingsCloseChecking } from '@/lib/aiCreditsSettingsCloseReread';
import { useProviderAvailability } from '@/hooks/useProviderAvailability';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { isGuestAccount } from '@/hooks/useIsGuestCredential';
import { useSubscriptionStatus } from '@/hooks/useSubscriptionStatus';
import { useTelemetrySyncPausedReason } from '@/hooks/useTelemetrySyncPausedReason';
import { brandText } from '@/lib/brand';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import { GUEST_SIGN_IN_CTA_LABEL } from '@/lib/guest-cta-copy';
import { openAuthenticatedCloudPageReported } from '@/lib/openAuthenticatedCloudPage';
import { useAccountProxyStatus } from '@/stores/accountProxyStore';
import { AuthLoginModal } from '@/components/settings/AuthLoginModal';
import {
  invalidateClaudeAuthStatusCache,
  useClaudeAuthStatus,
} from '@/hooks/useClaudeAuthStatus';
import {
  invalidateCodexAuthStatusCache,
  useCodexAuthStatus,
} from '@/hooks/useCodexAuthStatus';
import {
  resolveProviderAccountSource,
  type AccountProxyHarness,
} from '@canopy/desktop-shared/lib/account-proxy';
import {
  buildSidebarUsageSnapshot,
  readSidebarPoolUsage,
} from './sidebar-account-usage';
import { selectAccountProviderUsageSummaries } from '@/components/pages/usage/account-provider-usage';
import { useAiCreditsBannerStore } from '@/stores/aiCreditsBannerStore';
import {
  getRendererBillingLaneFactsVersion,
  subscribeRendererBillingLaneFacts,
} from '@/stores/billingLaneRuntime';
import { personalGatewaySwitch } from '@/stores/chat/defaults';
import {
  getRendererModelFactsVersion,
  subscribeRendererModelFacts,
} from '@/stores/modelPolicyRuntime';
import { openAccountScreen } from '@/lib/account-screen';
import {
  useNavigationStore,
  type NavigationPage,
} from '@/stores/navigationStore';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import {
  remoteControlStatusSentence,
  useLiveRemoteControllers,
  useRemoteControlStatusUi,
} from '../remote-access/remote-control-status';
import {
  accountUsageLimits,
  buildDesktopGatewaySource,
  DESKTOP_SUBSCRIPTION_SOURCES,
  desktopProviderConnection,
} from '../chat/providerChoice/providerChoiceFacts';
import {
  isOtherBillingSourceReady,
  type AnyProviderSourceFacts,
} from '@canopy/app-state/provider-choice';
import { CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT } from '@canopy/desktop-shared/constants/canopy-cloud';
import {
  computeAiCreditsAlertLevel,
  computeUsageAlertLevel,
  maxUsageAlertLevel,
} from '@canopy/desktop-shared/lib/usage-alert';
import { REMOTE_CONTROL_LABEL } from '@canopy/protocol';
import { toAppError } from '@canopy/protocol/app-errors';
import { accountBillingPath } from '@canopy/protocol/billing';
import {
  SidebarAccountFooter,
  SidebarAccountMenuActions,
  SidebarAccountMenuHeader,
  type SidebarAccountAttention,
  type SidebarAccountIdentityTone,
} from '@canopy/ui-app';
import { AccountMenuExternalAgentsItem } from '@canopy/ui-app/external-agents/AccountMenuExternalAgentsItem';
import { externalAgentsPathFromDesktop } from '@canopy/ui-app/external-agents/paths';
import {
  ActionMenuRowStyle,
  MenuDivider,
  MenuItem,
  MenuItemIcon,
  MenuStatusRow,
  HoverCard,
} from '@canopy/ui-shared';
import { BalanceSurface } from '@canopy/ui-app/credits';
import {
  DataUsageIcon,
  LoginIcon,
  LogoutIcon,
  RemoteControlIcon,
  SyncIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import { FeedbackModal } from '../feedback/FeedbackModal';
import { DeleteConfirmModal } from '../shared/DeleteConfirmModal';
import { CloneProgressPrompt } from './CloneProgressPrompt';
import { CloudAccountRecoveryPrompt } from './CloudAccountRecoveryPrompt';
import { ResumeQueuePrompt } from './ResumeQueuePrompt';
import { UpdatePrompt } from './UpdatePrompt';

const MobileAppPrompt = lazy(() =>
  import('./MobileAppPrompt').then((m) => ({ default: m.MobileAppPrompt })),
);

function syncPausedExplanation(): string {
  return `Activity you share hasn't reached ${brandText.appName} in over 6 hours. It's saved on this device and will upload automatically. If this continues, check your internet connection or open Settings → Privacy.`;
}

function useDesktopOtherBillingSourceReady(): boolean {
  const availability = useProviderAvailability();
  const usageLimitByChat = useAiCreditsBannerStore((s) => s.usageLimitByChat);
  const laneFactsVersion = useSyncExternalStore(
    subscribeRendererBillingLaneFacts,
    getRendererBillingLaneFactsVersion,
    getRendererBillingLaneFactsVersion,
  );
  const modelFactsVersion = useSyncExternalStore(
    subscribeRendererModelFacts,
    getRendererModelFactsVersion,
    getRendererModelFactsVersion,
  );
  return useMemo(() => {
    const limits = accountUsageLimits(
      Object.values(usageLimitByChat),
      null,
      Date.now(),
    );
    const sources: AnyProviderSourceFacts[] = DESKTOP_SUBSCRIPTION_SOURCES.map(
      (source): AnyProviderSourceFacts => ({
        source,
        connection: desktopProviderConnection(
          availability[source],
          limits[source] ?? null,
        ),
        connectable: true,
        runsTargetModel: false,
      }),
    );
    const gateway = personalGatewaySwitch();
    sources.push(
      buildDesktopGatewaySource({
        configured: gateway.keyHeld,
        keyHeld: gateway.keyHeld,
        chatOnGateway: false,
        ...(gateway.unavailableReason !== undefined
          ? { blockedReason: gateway.unavailableReason }
          : {}),
      }),
    );
    return isOtherBillingSourceReady(sources);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availability, usageLimitByChat, laneFactsVersion, modelFactsVersion]);
}

function AccountMenuAiCreditsRow({
  balanceCredits,
  checking = false,
  onSelect,
}: {
  readonly balanceCredits: number | null;
  readonly checking?: boolean;
  readonly onSelect: () => void;
}): JSX.Element | null {
  const otherBillingSourceReady = useDesktopOtherBillingSourceReady();
  return (
    <BalanceSurface
      density="row"
      balanceCredits={balanceCredits}
      onSelect={onSelect}
      otherBillingSourceReady={otherBillingSourceReady}
      canPurchase
      checking={checking}
    />
  );
}

export interface SidebarAccountMenuProps {
  activePage: NavigationPage;
  onNavigate: (page: NavigationPage) => void;
  onSettingsClick: () => void;
  settingsOpen: boolean;
  onRemoteControlClick: () => void;
  footerBanner?: ReactNode;
}

export function SidebarAccountMenu({
  activePage,
  onNavigate,
  onSettingsClick,
  settingsOpen,
  onRemoteControlClick,
  footerBanner,
}: SidebarAccountMenuProps): JSX.Element {
  const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);
  const [signOutConfirmOpen, setSignOutConfirmOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [signOutErrorRecorded, setSignOutErrorRecorded] = useState(false);
  const closeMenuRef = useRef<() => void>(() => {});
  const closeMenu = (): void => closeMenuRef.current();
  const subscription = useSubscriptionStatus();
  const syncPausedReason = useTelemetrySyncPausedReason();

  const syncPausedDescriptionId = useId();
  const usage = useObservabilityStore((state) => state.usage);
  const accountProxy = useAccountProxyStatus();
  const {
    state: aiCreditsState,
    routingMode: aiCreditsRoutingMode,
    readVersion: aiCreditsReadVersion,
    pendingPositiveCredits,
  } = useAiCreditsUsage();
  const aiCreditsChecking =
    useAiCreditsSettingsCloseChecking(aiCreditsReadVersion);
  const openSettings = useNavigationStore((state) => state.openSettings);
  const refreshProviderUsage = useObservabilityStore(
    (state) => state.refreshProviderUsage,
  );
  const [reconnectProvider, setReconnectProvider] =
    useState<AccountProxyHarness | null>(null);
  const claudeAuth = useClaudeAuthStatus(0, { enabled: false });
  const codexAuth = useCodexAuthStatus(0, { enabled: false });
  const claudeAuthenticated = claudeAuth?.authenticated ?? null;
  const codexAuthenticated = codexAuth?.authenticated ?? null;
  const proxied = useMemo(
    () =>
      new Set<AccountProxyHarness>(
        (['claude', 'codex'] as const).filter(
          (harness) =>
            resolveProviderAccountSource({
              status: accountProxy,
              harness,
              aiCreditsRoutingMode,
            }) === 'account-proxy',
        ),
      ),
    [accountProxy, aiCreditsRoutingMode],
  );
  const usageSnapshot = useMemo(() => {
    return buildSidebarUsageSnapshot(usage, proxied, accountProxy, {
      claude: claudeAuthenticated,
      codex: codexAuthenticated,
    });
  }, [usage, accountProxy, proxied, claudeAuthenticated, codexAuthenticated]);
  const closeReconnect = (): void => {
    const provider = reconnectProvider;
    setReconnectProvider(null);
    if (provider === null) return;
    if (provider === 'claude') invalidateClaudeAuthStatusCache();
    else invalidateCodexAuthStatusCache();
    void refreshProviderUsage(provider);
  };
  const providerUsageAlertLevel = useMemo(
    () =>
      computeUsageAlertLevel(usage, {
        status: accountProxy,
        aiCreditsRoutingMode,
      }),
    [usage, accountProxy, aiCreditsRoutingMode],
  );
  const aiCreditsAlertLevel = useMemo(
    () =>
      computeAiCreditsAlertLevel(
        aiCreditsState,
        aiCreditsRoutingMode,
        usage,
        accountProxy,
      ),
    [aiCreditsState, aiCreditsRoutingMode, usage, accountProxy],
  );
  const usageAlertLevel = useMemo(
    () => maxUsageAlertLevel(providerUsageAlertLevel, aiCreditsAlertLevel),
    [providerUsageAlertLevel, aiCreditsAlertLevel],
  );

  useEffect(() => {
    if (settingsOpen) {
      closeMenu();
    }
  }, [settingsOpen]);

  const { account, readError: accountReadError } = useCanopyCloudAccountState();
  const accountInfo = account?.account;
  const accountDisplayName = accountInfo?.name?.trim() ?? '';
  const isGuest = isGuestAccount(account);
  const canSignOut = accountInfo != null && !isGuest;
  const cloudAccountAvailable = useCloudAccountAvailable();
  const showSyncPaused = syncPausedReason !== null && canSignOut;
  const accountIdentityTone: SidebarAccountIdentityTone = 'inherit';

  const accountAttention: SidebarAccountAttention | null =
    usageAlertLevel === 'normal'
      ? null
      : {
          dotTone: usageAlertLevel === 'critical' ? 'danger' : 'attention',
          label:
            usageAlertLevel === 'critical'
              ? 'usage requires attention'
              : 'usage is nearing its limit',
        };
  const remoteControlAvailable = useRemoteControlStore(
    (store) => store.state.available,
  );
  const liveRemoteControllers = useLiveRemoteControllers();
  const remoteControlLive = liveRemoteControllers.length > 0;
  const openRemoteControlSessions = useRemoteControlStatusUi((s) => s.setOpen);
  const aiCreditsBalance =
    aiCreditsState?.balance?.credits ??
    (aiCreditsChecking ? pendingPositiveCredits : null);

  const handleItemClick = (action: () => void): void => {
    action();
    closeMenu();
  };

  const handleSignIn = (): void => {
    closeMenu();
    openAccountScreen();
  };

  const handleSignOutClick = (): void => {
    closeMenu();
    setSignOutError(null);
    setSignOutErrorRecorded(false);
    setSignOutConfirmOpen(true);
  };

  const handleConfirmSignOut = (): void => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    setSignOutErrorRecorded(false);
    void window.api
      .disconnectCanopyCloudAccount()
      .then(() => {
        window.dispatchEvent(new Event(CANOPY_CLOUD_ACCOUNT_CHANGED_EVENT));
        setSignOutConfirmOpen(false);
      })
      .catch((error: unknown) => {
        setSignOutErrorRecorded(
          toAppError(resolveClientAppError(error))?.recordedBy !== undefined,
        );
        setSignOutError('Unable to sign out. Please try again.');
      })
      .finally(() => {
        setSigningOut(false);
      });
  };

  const showGuestTrialAction = !canSignOut && subscription.guestCtaVisible;
  const handleSignInOutClick = canSignOut
    ? handleSignOutClick
    : showGuestTrialAction
      ? (): void => handleItemClick(subscription.startFreeTrial)
      : handleSignIn;
  const signInOutLabel = canSignOut
    ? 'Sign out'
    : showGuestTrialAction
      ? GUEST_SIGN_IN_CTA_LABEL
      : 'Log in';

  return (
    <>
      <SidebarAccountFooter
        contextRow={<SidebarMachinePicker menuInstantInteractions />}
        footerBanner={
          <>
            <CloudAccountRecoveryPrompt visible={accountReadError} />

            <ResumeQueuePrompt />
            <CloneProgressPrompt />
            <UpdatePrompt />
            <Suspense fallback={null}>
              <MobileAppPrompt />
            </Suspense>
            {footerBanner}
          </>
        }
        identity={{
          name: accountDisplayName,
          email: accountInfo?.email,
          image: accountInfo?.image ?? null,
          signedIn: accountInfo != null,
          signingIn: false,
        }}
        identityTone={accountIdentityTone}
        signedOutLabel={cloudAccountAvailable ? undefined : 'Local-only build'}
        attention={accountAttention}
        usage={{
          accounts: usageSnapshot.accounts,
          onReconnect: (accountKey) => {
            if (accountKey === 'claude' || accountKey === 'codex') {
              setReconnectProvider(accountKey);
            } else {
              openSettings('account');
            }
          },
          onManage: () => openSettings('account'),
          onOpen: (providers) => {
            for (const { provider } of selectAccountProviderUsageSummaries(
              usage,
            )) {
              if (!providers.includes(provider)) continue;
              if (
                (provider === 'claude' || provider === 'codex') &&
                proxied.has(provider)
              ) {
                readSidebarPoolUsage('card-open');
              } else {
                void refreshProviderUsage(provider).catch((error: unknown) => {
                  reportClientAppError(error);
                });
              }
            }
          },
          onPoolUsageMissing: () => readSidebarPoolUsage('missing'),
        }}
        rowAttributes={{ 'data-onboarding-anchor': 'sidebar-account-row' }}
        menuInstantInteractions
        menu={(close) => {
          closeMenuRef.current = close;
          const signInOutRow = (
            <MenuItem
              onClick={handleSignInOutClick}
              data-testid="sidebar-account-menu-item-sign-in-out"
            >
              <MenuItemIcon>
                {canSignOut ? (
                  <LogoutIcon size={16} aria-hidden="true" />
                ) : (
                  <LoginIcon
                    size={16}
                    aria-hidden="true"
                    data-testid={
                      showGuestTrialAction
                        ? 'sidebar-account-menu-login-icon'
                        : undefined
                    }
                  />
                )}
              </MenuItemIcon>
              <span className="min-w-0 flex-1 truncate">{signInOutLabel}</span>
            </MenuItem>
          );
          return (
            <ActionMenuRowStyle>
              {canSignOut && accountInfo ? (
                <SidebarAccountMenuHeader
                  name={accountInfo.name ?? ''}
                  email={accountInfo.email}
                >
                  {subscription.aiCreditsVisible && (
                    <AccountMenuAiCreditsRow
                      balanceCredits={aiCreditsBalance}
                      checking={aiCreditsChecking}
                      onSelect={() =>
                        handleItemClick(() =>
                          subscription.openBillingPath(accountBillingPath()),
                        )
                      }
                    />
                  )}
                </SidebarAccountMenuHeader>
              ) : null}
              <MenuItem
                onClick={() => handleItemClick(() => onNavigate('usage'))}
                data-testid="sidebar-account-menu-item-usage"
                data-onboarding-anchor="sidebar-usage"
                selected={activePage === 'usage'}
                alert={undefined}
              >
                <MenuItemIcon>
                  <DataUsageIcon aria-hidden="true" />
                </MenuItemIcon>
                Usage
                {usageAlertLevel !== 'normal' && (
                  <span
                    aria-hidden="true"
                    data-testid="sidebar-account-usage-alert-frame"
                    className="pointer-events-none ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center"
                  >
                    <Dot
                      tone={
                        usageAlertLevel === 'critical' ? 'danger' : 'attention'
                      }
                      data-testid="sidebar-account-usage-alert-dot"
                    />
                  </span>
                )}
              </MenuItem>
              {(remoteControlAvailable || remoteControlLive) && (
                <MenuItem
                  onClick={() =>
                    handleItemClick(
                      remoteControlLive
                        ? () => openRemoteControlSessions(true)
                        : onRemoteControlClick,
                    )
                  }
                  aria-label={
                    remoteControlLive
                      ? `${REMOTE_CONTROL_LABEL}: ${remoteControlStatusSentence(liveRemoteControllers)}`
                      : undefined
                  }
                  data-testid="sidebar-account-menu-item-remote-control"
                  data-remote-control-live={remoteControlLive || undefined}
                >
                  <MenuItemIcon>
                    <RemoteControlIcon size="xl" aria-hidden="true" />
                  </MenuItemIcon>
                  {REMOTE_CONTROL_LABEL}
                  {remoteControlLive && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center"
                    >
                      <Dot
                        tone="success"
                        data-testid="sidebar-account-remote-control-live-dot"
                      />
                    </span>
                  )}
                </MenuItem>
              )}
              {canSignOut && cloudAccountAvailable && (
                <AccountMenuExternalAgentsItem
                  onOpenPath={(path) =>
                    handleItemClick(() => {
                      void openAuthenticatedCloudPageReported(
                        externalAgentsPathFromDesktop(path),
                      );
                    })
                  }
                />
              )}

              {showSyncPaused && (
                <>
                  <HoverCard
                    content={
                      <span className="text-xs">{syncPausedExplanation()}</span>
                    }
                    triggerWrapperClassName="w-full"
                    surfaceClassName="w-max max-w-72"
                    preferRightPlacement
                  >
                    <MenuStatusRow
                      data-testid="sidebar-account-menu-sync-paused"
                      aria-describedby={syncPausedDescriptionId}
                    >
                      <MenuItemIcon>
                        <SyncIcon
                          aria-hidden="true"
                          data-testid="sidebar-account-menu-sync-icon"
                        />
                      </MenuItemIcon>
                      <span
                        data-testid="sidebar-account-menu-sync-label"
                        className="min-w-0 flex-1 truncate"
                      >
                        Sync paused
                      </span>
                      <span
                        aria-hidden="true"
                        className="pointer-events-none ml-auto inline-flex h-4 w-4 shrink-0 items-center justify-center"
                      >
                        <Dot
                          tone="filter"
                          data-testid="sidebar-account-sync-paused-dot"
                        />
                      </span>
                    </MenuStatusRow>
                  </HoverCard>
                  <span id={syncPausedDescriptionId} className="sr-only">
                    {syncPausedExplanation()}
                  </span>
                </>
              )}
              {cloudAccountAvailable && (
                <AccountMenuComputersItem onClose={close} />
              )}
              <SidebarAccountMenuActions
                onClose={close}
                settings={{
                  onOpen: onSettingsClick,
                  selected: settingsOpen,
                  shortcut: formatShortcut('open-settings'),
                }}
                onFeedback={() => setFeedbackModalOpen(true)}
              />
              {cloudAccountAvailable && (
                <>
                  <MenuDivider />
                  {signInOutRow}
                </>
              )}
            </ActionMenuRowStyle>
          );
        }}
      />
      {reconnectProvider !== null && (
        <AuthLoginModal provider={reconnectProvider} onClose={closeReconnect} />
      )}
      {feedbackModalOpen && (
        <FeedbackModal onClose={() => setFeedbackModalOpen(false)} />
      )}
      {signOutConfirmOpen && (
        <DeleteConfirmModal
          title="Sign out"
          message="You'll be signed out on this device. Your account and data stay intact and you can sign back in anytime."
          confirmLabel="Sign out"
          pendingLabel="Signing out…"
          pending={signingOut}
          errorMessage={signOutError}
          {...(signOutErrorRecorded
            ? { errorRecordingDisabled: true as const }
            : { errorSource: 'sidebar-sign-out' })}
          confirmTone="primary"
          onConfirm={handleConfirmSignOut}
          onCancel={() => {
            if (!signingOut) {
              setSignOutError(null);
              setSignOutErrorRecorded(false);
              setSignOutConfirmOpen(false);
            }
          }}
        />
      )}
    </>
  );
}
