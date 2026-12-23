import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { Dot } from '@canopy/ui-shared/primitives/Badge';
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
import { useUsageRefresh } from '@/components/pages/usage/useUsageRefresh';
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
  SidebarAccountRailActions,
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

// Lazy on purpose: the prompt pulls in ~27KB of base64 store-badge artwork plus
// the `qrcode` encoder, which a lazy boundary keeps off the startup path.
const MobileAppPrompt = lazy(() =>
  import('./MobileAppPrompt').then((m) => ({ default: m.MobileAppPrompt })),
);

/**
 * The sidebar's sign-in failure when neither a cancellation nor an external
 * error explains it. Any stage can throw, including the token exchange, so it
 * doesn't claim the start failed (CAN-6895).
 */

/**
 * The `Sync paused` row's explanation (CAN-3512). Activity
 * sharing has queued items whose oldest is past the pause monitor's six-hour
 * stall threshold (`TELEMETRY_SYNC_STALL_THRESHOLD_MS` in
 * `main/services/telemetry-sync-pause.ts`) with no upload in that window. The
 * queue stays on disk and the next successful upload clears the pause.
 */
function syncPausedExplanation(): string {
  return `Activity you share hasn't reached ${brandText.appName} in over 6 hours. It's saved on this device and will upload automatically. If this continues, check your internet connection or open Settings → Privacy.`;
}

/**
 * Whether a source other than AI Credits can carry this account's work now,
 * from the same connection facts the composer's provider list builds: a
 * signed-in Claude or Codex subscription that isn't at its usage limit, or a
 * Personal AI gateway whose key this computer holds with a model to send.
 * Reads the shared, cached auth and lane reads, and adds no IPC. A read still
 * settling counts as not ready.
 */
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
    // The gateway's models are listed only once this computer holds its
    // key, so a held key is also a configured gateway.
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
    // The gateway facts live in renderer singletons; their versions say when
    // to re-read them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [availability, usageLimitByChat, laneFactsVersion, modelFactsVersion]);
}

/**
 * The personal AI Credits row. Its own component so the connection facts are
 * read only while the menu is open (the menu mounts its rows only then).
 */
function AccountMenuAiCreditsRow({
  balanceCredits,
  checking = false,
  onSelect,
}: {
  readonly balanceCredits: number | null;
  /** Re-reading the balance after a payment hand-off (CAN-9362). */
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
      // A signed-in person can always buy for their own wallet.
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
  /** Opens the Remote Control dialog through the host's `requestRemoteControlDialogOpen`. */
  onRemoteControlClick: () => void;
  /**
   * Lowest-priority footer banner slot (the DEV banner), rendered after the
   * account recovery, onboarding, and update banners and immediately above the
   * account divider. Rendered here rather than in AppSidebar so banner priority
   * (account recovery > onboarding > update > slot) remains explicit.
   */
  footerBanner?: ReactNode;
}

/**
 * The personal account menu at the bottom of the sidebar (CAN-4055/4056): the
 * signed-in person whatever context is selected, with their plan or AI Credits
 * wallet, Usage, Remote Control, the Computers row, and Sign out.
 * Organization actions live on the top context switcher
 * (`DesktopSidebarContextSwitcher`). The row shows only the name; the email
 * is in the menu header. A device controlling this computer is shown by the
 * status bar's Remote Control pill, not here, so the fact has one home.
 */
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
  // Main already recorded that failure's IPC call, so the dialog does not
  // record it again. Reset with `signOutError`.
  const [signOutErrorRecorded, setSignOutErrorRecorded] = useState(false);
  // Anchor the account menu to the complete row so its placement includes the
  // adjacent Settings action instead of only the account toggle.
  // The shared row owns the menu's open state; it hands back a closer that
  // desktop's own flows (sign-in completion, feedback, sign-out) call.
  const closeMenuRef = useRef<() => void>(() => {});
  const closeMenu = (): void => closeMenuRef.current();
  const subscription = useSubscriptionStatus();
  const syncPausedReason = useTelemetrySyncPausedReason();
  // Early or free access only changes ink: the name and the Usage row keep
  // their own color and the dots carry the usage status.

  const syncPausedDescriptionId = useId();
  const usage = useObservabilityStore((state) => state.usage);
  const accountProxy = useAccountProxyStatus();
  const {
    state: aiCreditsState,
    routingMode: aiCreditsRoutingMode,
    readVersion: aiCreditsReadVersion,
    pendingPositiveCredits,
  } = useAiCreditsUsage();
  // After a payment hand-off from Settings, until the re-read that follows
  // its close shows here (CAN-9362). Read in this always-mounted menu, so it
  // survives the menu's rows unmounting.
  const aiCreditsChecking =
    useAiCreditsSettingsCloseChecking(aiCreditsReadVersion);
  const openSettings = useNavigationStore((state) => state.openSettings);
  const refreshProviderUsage = useObservabilityStore(
    (state) => state.refreshProviderUsage,
  );
  // The provider whose sign-in Reconnect opened from the usage card.
  const [reconnectProvider, setReconnectProvider] =
    useState<AccountProxyHarness | null>(null);
  // The card's refresh reads what the Usage page's refresh reads, AI Credits
  // included; the card shows no AI Credits, so it doesn't wait for that read.
  const usageRefresh = useUsageRefresh({ includeAiCredits: false });
  // The sign-in status the Usage page's account rows read; the menu starts
  // no read of its own, it shows a fresh cached one and later updates.
  const claudeAuth = useClaudeAuthStatus(0, { enabled: false });
  const codexAuth = useCodexAuthStatus(0, { enabled: false });
  const claudeAuthenticated = claudeAuth?.authenticated ?? null;
  const codexAuthenticated = codexAuth?.authenticated ?? null;
  const usageSnapshot = useMemo(() => {
    const proxied = new Set<AccountProxyHarness>(
      (['claude', 'codex'] as const).filter(
        (harness) =>
          resolveProviderAccountSource({
            status: accountProxy,
            harness,
            aiCreditsRoutingMode,
          }) === 'account-proxy',
      ),
    );
    return buildSidebarUsageSnapshot(usage, proxied, accountProxy, {
      claude: claudeAuthenticated,
      codex: codexAuthenticated,
    });
  }, [
    usage,
    accountProxy,
    aiCreditsRoutingMode,
    claudeAuthenticated,
    codexAuthenticated,
  ]);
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

  // Read after the subscription and usage hooks, where the account effect
  // always ran, so each account-changed event keeps its read order.
  const { account, readError: accountReadError } = useCanopyCloudAccountState();
  const accountInfo = account?.account;
  // The signed-out row names the action, not the absence (docs/ux-writing.md).
  const accountDisplayName = accountInfo?.name?.trim() ?? '';
  // Treat either guest signal as guest (shared `isGuestAccount` applies the
  // defensive `credentialSource === 'guest' || authMode === 'guest'` OR):
  // legacy/normalized entries can carry `authMode: 'guest'` without
  // `credentialSource: 'guest'`, and misclassifying a guest here would expose a
  // destructive sign-out for a device-scoped token.
  const isGuest = isGuestAccount(account);
  // A guest holds a device token but is not a known signed-in user. Surface
  // "Sign in" so they can upgrade via OAuth (which merges their guest data into
  // the real account), and never expose sign-out/disconnect — destroying a
  // device-scoped guest token cannot be undone in the same state.
  const canSignOut = accountInfo != null && !isGuest;
  // A host with no hosted account (the local-only build) offers neither Sign
  // in nor Sign out; the row names the build instead of an action.
  const cloudAccountAvailable = useCloudAccountAvailable();
  // CAN-3512: a quiet status row, not an alert, so a paused sync is visible
  // without opening Settings › Privacy, with its explanation on hover.
  // Signed-out and guest rows have no account to sync.
  const showSyncPaused = syncPausedReason !== null && canSignOut;
  // Early access leaves the name in its own ink: the avatar's dot and the
  // Usage row's dot carry the usage status.
  const accountIdentityTone: SidebarAccountIdentityTone = 'inherit';

  // The avatar dot is for usage only; other-context updates ride on the
  // context switcher at the top of the sidebar.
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
  // The Remote Control item follows device Remote Control, not Portal
  // (CAN-5985). Signed-out and guest accounts see it too: the dialog shows
  // its sign-in, guest and upgrade states.
  const remoteControlAvailable = useRemoteControlStore(
    (store) => store.state.available,
  );
  // While another device controls this computer, the Remote Control item
  // carries a connected dot and opens the connected-devices dialog (with
  // Disconnect) instead of the Remote Control dialog. The connect toast
  // announced the session; this is where it stays findable.
  const liveRemoteControllers = useLiveRemoteControllers();
  const remoteControlLive = liveRemoteControllers.length > 0;
  const openRemoteControlSessions = useRemoteControlStatusUi((s) => s.setOpen);
  // Always the person's own wallet (CAN-4056), whatever context is selected:
  // an organization's pool is on the context switcher, for its OWNER. Unknown
  // stays unknown: a failed or still-loading read has no balance to show, and
  // a zero here would claim an empty wallet the server never reported. A
  // still-known balance from a failed same-account refresh is kept.
  const aiCreditsBalance =
    aiCreditsState?.balance?.credits ??
    (aiCreditsChecking ? pendingPositiveCredits : null);

  const handleItemClick = (action: () => void): void => {
    action();
    closeMenu();
  };

  const openFeedback = (): void => {
    closeMenu();
    setFeedbackModalOpen(true);
  };

  // Log in opens the shared account screen (CAN-10018), the same one every
  // other entry point uses, instead of starting a browser login of its own.
  // The gate resumes this menu's follow-up (an account reload) once the
  // person is signed in, and does nothing if they close it.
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
        // Surface the failure inline and keep the confirm modal open so the
        // user knows sign-out did not complete and can retry, mirroring
        // CanopyCloudAccountSection's disconnect error handling.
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
        // Which computer a remote window shows (CAN-4268): pinned above the
        // account row only in a window for a paired computer. This computer's
        // windows reach their computers from the account menu instead.
        contextRow={<SidebarMachinePicker menuInstantInteractions />}
        // Banner stack in priority order (recovery > checklist > resume queue
        // > clones > update > mobile app > slot): an unreadable credential
        // blocks agent work outright, so it outranks an available update or a
        // credits CTA.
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
        // Always the signed-in person, whatever context is selected: the
        // organization is named by the switcher at the top of the sidebar.
        identity={{
          name: accountDisplayName,
          email: accountInfo?.email,
          image: accountInfo?.image ?? null,
          signedIn: accountInfo != null,
          signingIn: false,
        }}
        identityTone={accountIdentityTone}
        // Not an action label here: nothing in this menu signs in.
        signedOutLabel={cloudAccountAvailable ? undefined : 'Local-only build'}
        attention={accountAttention}
        // Connected agent accounts under the name (CAN-10774). Reconnect
        // opens the same sign-in as the Usage page: the terminal login for
        // Claude and Codex, the connection settings for the others.
        usage={{
          accounts: usageSnapshot.accounts,
          updatedAt: usageSnapshot.updatedAt,
          onReconnect: (accountKey) => {
            if (accountKey === 'claude' || accountKey === 'codex') {
              setReconnectProvider(accountKey);
            } else {
              openSettings('account');
            }
          },
          onManage: () => openSettings('account'),
          onRefresh: usageRefresh.refresh,
          refreshing: usageRefresh.refreshing,
          // A proxy pool's usage is read only on request (CAN-10871).
          ...(usageSnapshot.accounts.some((entry) => entry.pool)
            ? {
                onOpen: () => readSidebarPoolUsage('card-open'),
                onPoolUsageMissing: () => readSidebarPoolUsage('missing'),
              }
            : {}),
        }}
        rowAttributes={{ 'data-onboarding-anchor': 'sidebar-account-row' }}
        menuWidth="compact"
        menuInstantInteractions
        railActions={
          <SidebarAccountRailActions
            onFeedback={openFeedback}
            feedbackOpen={feedbackModalOpen}
            onSettings={() => {
              closeMenu();
              onSettingsClick();
            }}
            settingsOpen={settingsOpen}
            settingsAttributes={{
              'data-onboarding-anchor': 'sidebar-settings',
            }}
          />
        }
        menu={(close) => {
          closeMenuRef.current = close;
          // Who is signed in, named with their email: the menu is theirs in
          // every context. Signed-out and guest menus have no one to name.
          const header =
            canSignOut &&
            accountInfo &&
            ((accountInfo.name ?? '').trim() !== '' ||
              accountInfo.email.trim() !== '') ? (
              <SidebarAccountMenuHeader
                name={accountInfo.name ?? ''}
                email={accountInfo.email}
                image={accountInfo.image ?? null}
              />
            ) : null;
          // At a zero balance with another billing source ready the row is
          // left out; Settings › Billing and the Usage page's Manage still
          // open AI Credits billing.
          const aiCreditsRow = subscription.aiCreditsVisible && canSignOut && (
            <AccountMenuAiCreditsRow
              balanceCredits={aiCreditsBalance}
              checking={aiCreditsChecking}
              onSelect={() =>
                handleItemClick(() =>
                  subscription.openBillingPath(accountBillingPath()),
                )
              }
            />
          );
          // One divider closes the identity and billing block, so a menu
          // without either never opens on a separator.
          const topSection =
            header || aiCreditsRow ? (
              <>
                {header}
                {aiCreditsRow}
                <MenuDivider />
              </>
            ) : null;
          // Sign out (or Sign in) closes the menu in its own last group: the
          // Computers row, when present, ends with its own divider.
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
              {/* The guest variant of this label is the longest string any row in
                this menu renders. A bare text node would wrap and overflow the
                fixed 32px row, so it truncates like the sidebar pill instead. */}
              <span className="min-w-0 flex-1 truncate">{signInOutLabel}</span>
            </MenuItem>
          );
          // The quiet rows every action menu shares (the worktree menu's).
          return (
            <ActionMenuRowStyle>
              {topSection}
              <MenuItem
                onClick={() => handleItemClick(() => onNavigate('usage'))}
                data-testid="sidebar-account-menu-item-usage"
                data-onboarding-anchor="sidebar-usage"
                selected={activePage === 'usage'}
                // Early access keeps the row's own ink; the dot on the right
                // carries the status.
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
                  // Starts with the visible label; the state follows it.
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
                      {/* A live session, like the device list's Connected badge. */}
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
                      // The marker hides the web page's download link for
                      // someone who already has the app.
                      void openAuthenticatedCloudPageReported(
                        externalAgentsPathFromDesktop(path),
                      );
                    })
                  }
                />
              )}

              {showSyncPaused && (
                <>
                  {/* A status, not an action: it reads like the rows around
                      it and explains itself on hover, and to assistive tech
                      through the description below. */}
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
                <>
                  <MenuDivider />
                  <AccountMenuComputersItem onClose={close} />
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
