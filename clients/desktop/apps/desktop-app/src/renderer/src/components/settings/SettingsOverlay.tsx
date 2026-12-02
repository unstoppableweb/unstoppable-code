import { sidebarPageTransitionDelay } from '@/components/sidebar/sidebar-page-transition';
import { useCodeGraphExperimentEnabled } from '@/hooks/useCodeGraphExperimentEnabled';
import { useClaudeSettingsAvailable } from '@/lib/claude-settings-availability';
import { localPlatform } from '@/lib/local-platform';
import { useNavigationStore } from '@/stores/navigationStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { useSidebarStore } from '@/stores/sidebarStore';
import { SETTINGS_SECTION_REPLAY_PRIVACY } from '@canopy/desktop-instrumentation/posthog-replay-surfaces';
import {
  SettingsSaveBarSlotContext,
  Surface,
  WindowPage,
} from '@canopy/ui-shared/components';
import {
  Activity,
  type ComponentType,
  type JSX,
  type ReactNode,
  lazy,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  type HostedRailSearch,
  type PersonalRailRenderer,
  SettingsNav,
  type SettingsSection,
} from './SettingsNav';
import { DesktopHostedSettingsProvider } from './hosted/DesktopSettingsHost';
import { DesktopSettingsHostContext } from './hosted/desktop-settings-host-context';
import { HostedSettingsNav } from './hosted/HostedSettingsNav';
import { useHostedSettingsClient } from './hosted/hosted-settings-availability';
import {
  hostedSettingsRouteKey,
  type HostedSettingsLocation,
} from './hosted/hosted-settings-location';
import { SettledPageSwap } from './SettledPageSwap';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { SettingsReplayPrivacyContext } from './settings-replay-privacy';
import { beginSettingsScrollTarget } from './settings-scroll-target';
import { SettingsSectionNavigationContext } from './settings-section-navigation';
import { resolveSettingsSection } from './settings-section-resolution';
import { settingsSectionAlias } from './catalog';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';

/** Every page's code loader, so Settings can fetch them all ahead of use. */
const settingsPageLoaders: (() => Promise<unknown>)[] = [];

/**
 * Loads every page's code. Settings calls it once it is open, so no page
 * has code left to fetch by the time it is picked.
 */
function preloadSettingsPages(): void {
  for (const load of settingsPageLoaders) {
    // A page whose code did not arrive loads it again when it is opened,
    // and shows the failure there.
    void load().catch((error: unknown) => {
      reportClientAppError(error);
    });
  }
}

/**
 * A page in its own chunk. Once the chunk is in (`preloadSettingsPages`),
 * the page renders as a plain component and never suspends: `lazy` suspends
 * on its first render even for code already fetched, and React then holds
 * the Suspense fallback for at least 300ms. A page opened before its code
 * arrives still goes through `lazy`.
 */
function lazySettingsPage<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  let loaded: ComponentType<P> | null = null;
  let loading: Promise<ComponentType<P>> | null = null;
  const loadOnce = (): Promise<ComponentType<P>> => {
    loading ??= load().then(
      (component) => {
        loaded = component;
        return component;
      },
      (error: unknown) => {
        // The next open tries again.
        loading = null;
        throw error;
      },
    );
    return loading;
  };
  settingsPageLoaders.push(loadOnce);
  const Lazy = lazy(() =>
    loadOnce().then((component) => ({ default: component })),
  );
  return function SettingsLazyPage(props: P): JSX.Element {
    // Chosen once per mount: switching to the plain component later would
    // remount the page.
    const [Page] = useState<ComponentType<P>>(() => loaded ?? Lazy);
    return <Page {...props} />;
  };
}

/**
 * Hosted account and organization settings content (CAN-4386). Its own
 * chunk, so the shared pages and their registry load only once a hosted
 * destination opens or Settings preloads its pages; the rail ships with the
 * overlay.
 */
const HostedSettingsContent = lazySettingsPage(() =>
  import('./hosted/HostedSettingsContent').then(
    (module) => module.HostedSettingsContent,
  ),
);

const PerformanceTab = lazySettingsPage(() =>
  import('./PerformanceTab').then((module) => module.PerformanceTab),
);
const KeyboardShortcutsTab = lazySettingsPage(() =>
  import('./KeyboardShortcutsTab').then(
    (module) => module.KeyboardShortcutsTab,
  ),
);
const VoiceTab = lazySettingsPage(() =>
  import('./VoiceTab').then((module) => module.VoiceTab),
);
const DisplayTab = lazySettingsPage(() =>
  import('./DisplayTab').then((module) => module.DisplayTab),
);
const NotificationsTab = lazySettingsPage(() =>
  import('./NotificationsTab').then((module) => module.NotificationsTab),
);
const AccountTab = lazySettingsPage(() =>
  import('./AccountTab').then((module) => module.AccountTab),
);
const PrivacyTab = lazySettingsPage(() =>
  import('./PrivacyTab').then((module) => module.PrivacyTab),
);
const ChatTab = lazySettingsPage(() =>
  import('./ChatTab').then((module) => module.ChatTab),
);
const InstructionsTab = lazySettingsPage(() =>
  import('./InstructionsTab').then((module) => module.InstructionsTab),
);
const MemoryTab = lazySettingsPage(() =>
  import('./MemoryTab').then((module) => module.MemoryTab),
);
const CodeGraphTab = lazySettingsPage(() =>
  import('./CodeGraphTab').then((module) => module.CodeGraphTab),
);
// Not platform-gated: Harnesses stays useful even without Ollama because AI
// Gateway models may be configurable.
const FilesTab = lazySettingsPage(() =>
  import('./FilesTab').then((module) => module.FilesTab),
);
const BrowserTab = lazySettingsPage(() =>
  import('./BrowserTab').then((module) => module.BrowserTab),
);
const TerminalTab = lazySettingsPage(() =>
  import('./TerminalTab').then((module) => module.TerminalTab),
);
const GitTab = lazySettingsPage(() =>
  import('./GitTab').then((module) => module.GitTab),
);
const ApprovalsTab = lazySettingsPage(() =>
  import('./ApprovalsTab').then((module) => module.ApprovalsTab),
);
const ExperimentsTab = lazySettingsPage(() =>
  import('./ExperimentsTab').then((module) => module.ExperimentsTab),
);
const RemoteAccessTab = lazySettingsPage(() =>
  import('./RemoteAccessTab').then((module) => module.RemoteAccessTab),
);
// About shares General's module: its update rows use that page's state.
const AboutTab = lazySettingsPage(() =>
  import('./CanopyTab').then((module) => module.AboutTab),
);

interface SettingsSectionPageProps {
  readonly section: SettingsSection;
  readonly remoteAccessEnabled: boolean;
}

/**
 * Memoized so the urgent render of a page switch, which still shows the page
 * being left, does not render that page again.
 */
const SettingsSectionPage = memo(function SettingsSectionPage({
  section,
  remoteAccessEnabled,
}: SettingsSectionPageProps): JSX.Element {
  return (
    <>
      {section === 'performance' && <PerformanceTab />}
      {section === 'shortcuts' && <KeyboardShortcutsTab />}
      {section === 'voice' && <VoiceTab />}
      {section === 'display' && <DisplayTab />}
      {section === 'notifications' && <NotificationsTab />}
      {section === 'account' && <AccountTab />}
      {section === 'privacy' && <PrivacyTab />}
      {section === 'remote-access' && remoteAccessEnabled && (
        <RemoteAccessTab />
      )}
      {section === 'chat' && <ChatTab />}
      {section === 'instructions' && <InstructionsTab />}
      {section === 'memory' && <MemoryTab />}
      {section === 'files' && <FilesTab />}
      {section === 'code-graph' && <CodeGraphTab />}
      {section === 'browser' && <BrowserTab />}
      {section === 'terminal' && <TerminalTab />}
      {section === 'git' && <GitTab />}
      {section === 'approvals' && <ApprovalsTab />}
      {section === 'experiments' && <ExperimentsTab />}
      {section === 'legal' && <AboutTab />}
    </>
  );
});

/** What the content area shows: a local section or a hosted page. */
type SettingsContentPage =
  | { readonly kind: 'local'; readonly section: SettingsSection }
  | { readonly kind: 'hosted'; readonly location: HostedSettingsLocation };

interface SettingsPagesProps {
  readonly page: SettingsContentPage;
  readonly pageKey: string;
  readonly render: (page: SettingsContentPage) => ReactNode;
  readonly onShow: () => void;
  readonly active: boolean;
}

/**
 * The pages, kept alive between visits. They are kept for one account only:
 * signing in as someone else lets every kept page go, so no page shows what
 * it read for the previous account while it reads again.
 */
function SettingsPages(props: SettingsPagesProps): JSX.Element {
  const account = useContext(DesktopSettingsHostContext)?.account;
  const accountId = account?.status === 'signed_in' ? account.accountId : null;
  // Adjusted during render: the first account seen and a return to the same
  // account (after signing out) keep the pages; another account does not.
  const [identity, setIdentity] = useState({ accountId, generation: 0 });
  if (accountId !== null && identity.accountId !== accountId) {
    setIdentity({
      accountId,
      generation:
        identity.accountId === null
          ? identity.generation
          : identity.generation + 1,
    });
  }
  return <SettledPageSwap key={identity.generation} {...props} />;
}

interface SettingsOverlayProps {
  open?: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}

function SettingsOverlayImpl({
  open = true,
  onClose,
  initialSection,
}: SettingsOverlayProps): JSX.Element {
  const claudeSettingsAvailable = useClaudeSettingsAvailable();
  const codeGraphExperimentEnabled = useCodeGraphExperimentEnabled();
  // Early access: the inset window layout, like the main window's.

  // Remote access settings describe the computer in front of the user, so
  // a window that shows another computer leaves them out.
  const remoteAccessEnabled = useRemoteControlStore(
    (store) => store.state.available && store.context.mode === 'local',
  );
  // Until the first snapshot lands, a deep link to the section is kept
  // rather than downgraded.
  const remoteAccessResolvable = useRemoteControlStore(
    (store) =>
      !store.hydrated ||
      (store.state.available && store.context.mode === 'local'),
  );
  const sidebarWidth = useSidebarStore((state) => state.width);
  const setSidebarWidth = useSidebarStore((state) => state.setWidth);
  const [contentMounted, setContentMounted] = useState(open);
  // Once Settings has opened, its pages stay alive while it is closed
  // (hidden, their effects stopped), so the next open paints them at once
  // and they read their values again.
  const [contentKept, setContentKept] = useState(open);
  if (contentMounted && !contentKept) setContentKept(true);
  const contentKeptRef = useRef(contentKept);
  contentKeptRef.current = contentKept;
  const [overlayVisible, setOverlayVisible] = useState(open);
  // Hosted account and organization settings, when this window offers them.
  const hostedClient = useHostedSettingsClient();
  const hostedSettingsAvailable = hostedClient !== null;
  const voiceEnabled = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyVoiceFeatures.key),
  );
  const resolveVisibleSection = useCallback(
    (section: SettingsSection | undefined): SettingsSection => {
      // Experiments is always reachable: managed delegation and faster
      // window opening are plain preferences, not flagged capabilities, so
      // the tab is never empty even when every flagged experiment is off.
      const resolved = resolveSettingsSection(section, localPlatform(), {
        claudeSettingsAvailable,
        codeGraphEnabled: codeGraphExperimentEnabled,
        remoteAccessEnabled: remoteAccessResolvable,
        hostedSettingsAvailable,
        voiceEnabled,
      });
      // A section that left the rail opens the tab that holds its rows.
      return settingsSectionAlias(resolved)?.tab ?? resolved;
    },
    [
      claudeSettingsAvailable,
      codeGraphExperimentEnabled,
      remoteAccessResolvable,
      hostedSettingsAvailable,
      voiceEnabled,
    ],
  );
  const [activeSection, setActiveSection] = useState<SettingsSection>(() =>
    resolveVisibleSection(initialSection),
  );
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const requestedHostedLocation = useNavigationStore(
    (state) => state.settingsHostedLocation,
  );
  const hostedLocation = hostedClient === null ? null : requestedHostedLocation;
  const showLocalSettingsSection = useNavigationStore(
    (state) => state.showLocalSettingsSection,
  );
  // A local row or a local page's link leaves any hosted page first.
  const navigateLocal = useCallback(
    (section: SettingsSection): void => {
      showLocalSettingsSection();
      const alias = settingsSectionAlias(section);
      setActiveSection(alias?.tab ?? section);
      if (alias?.scrollTo !== undefined) {
        useNavigationStore.getState().showSettingsScrollTarget(alias.scrollTo);
      }
    },
    [showLocalSettingsSection],
  );
  // Each open is a new hosted settings session: fresh data, nothing
  // preselected. Derived during render so no child sees the previous
  // session's store on the opening commit.
  const [hostedSession, setHostedSession] = useState({ open, key: 0 });
  if (hostedSession.open !== open) {
    setHostedSession({
      open,
      key: open ? hostedSession.key + 1 : hostedSession.key,
    });
  }
  // The page the content area shows, and the key that names it: a hosted
  // route, or a local section.
  const contentPage = useMemo(
    (): SettingsContentPage =>
      hostedLocation !== null
        ? { kind: 'hosted', location: hostedLocation }
        : { kind: 'local', section: activeSection },
    [hostedLocation, activeSection],
  );
  const contentPageKey =
    hostedLocation !== null
      ? `hosted:${hostedSettingsRouteKey(hostedLocation.route)}`
      : `local:${activeSection}`;
  // Each page opens at its top. The scroller is shared, so a page would
  // otherwise keep the previous page's offset.
  const scrollContentToTop = useCallback((): void => {
    const scrollContainer = scrollContainerRef.current;
    if (scrollContainer) scrollContainer.scrollTop = 0;
  }, []);
  const renderContentPage = useCallback(
    (page: SettingsContentPage): JSX.Element =>
      page.kind === 'hosted' ? (
        // Hosted pages bring their own widths (account reading width, wider
        // Feed, Statistics, Projects and Memory), so they render straight
        // into the scroller rather than a `SettingsPage` column.
        <HostedSettingsContent location={page.location} />
      ) : (
        // Session replay classifies by the section on screen.
        <SettingsReplayPrivacyContext.Provider
          value={SETTINGS_SECTION_REPLAY_PRIVACY[page.section]}
        >
          <SettingsSectionPage
            section={page.section}
            remoteAccessEnabled={remoteAccessEnabled}
          />
        </SettingsReplayPrivacyContext.Provider>
      ),
    [remoteAccessEnabled],
  );
  // Once Settings is open and the first page is up, fetch the code of the
  // rest, so picking a page never waits on its code.
  useEffect(() => {
    if (!contentMounted) return undefined;
    const timer = window.setTimeout(preloadSettingsPages, 300);
    return (): void => window.clearTimeout(timer);
  }, [contentMounted]);
  const renderHostedRail = useCallback(
    (
      renderPersonalRail: PersonalRailRenderer,
      search: HostedRailSearch,
    ): JSX.Element => (
      <HostedSettingsNav
        open={open}
        renderPersonalRail={renderPersonalRail}
        query={search.query}
      />
    ),
    [open],
  );
  const resolveVisibleSectionRef = useRef(resolveVisibleSection);
  resolveVisibleSectionRef.current = resolveVisibleSection;
  const settingsOpenRequest = useNavigationStore(
    (state) => state.settingsOpenRequest,
  );

  useEffect(() => {
    if (!open) {
      return;
    }
    // With hosted settings, Notifications is the hosted account page: every
    // `openSettings('notifications')` (palette, App Advisor, campaigns, deep
    // links) lands there. The hosted location and the local section beneath
    // it (General) update in this one effect, so General never flashes. Any
    // scroll target `openSettings` stored is left for the hosted page.
    if (hostedSettingsAvailable && initialSection === 'notifications') {
      useNavigationStore
        .getState()
        .openAccountOrganizationSettings(
          { scope: 'account', page: 'notifications' },
          { replace: true },
        );
    }
    setActiveSection(resolveVisibleSectionRef.current(initialSection));
    // A request for a section that left the rail lands on the row that
    // replaced it, unless the request named its own control.
    const aliasTarget =
      initialSection === undefined
        ? undefined
        : settingsSectionAlias(initialSection)?.scrollTo;
    const navigation = useNavigationStore.getState();
    if (
      aliasTarget !== undefined &&
      navigation.settingsScrollTarget === undefined
    ) {
      navigation.showSettingsScrollTarget(aliasTarget);
    }
  }, [initialSection, settingsOpenRequest, open, hostedSettingsAvailable]);

  useEffect(() => {
    setActiveSection((current) => resolveVisibleSection(current));
  }, [resolveVisibleSection]);

  // Publish the section actually DISPLAYED (never the requested one) so the
  // renderer's screen-route projection can report `app://settings/<section>`.
  // No UI depends on this; see `navigationStore.settingsActiveSection`.
  //
  // The subtlety is the open transition: the effect above resolves the
  // requested section by calling `setActiveSection`, so on the commit where
  // `open` flips true, `activeSection` still holds the PREVIOUS session's
  // value. Publishing that stale value and then the real one would produce two
  // route transitions for one navigation, so the first report of a session
  // resolves the request directly. Every later change — a nav click,
  // `ClaudeTab`'s jump to Performance, or a post-mount
  // `claudeSettingsAvailable` / Canopy Teams redirect — arrives through
  // `activeSection` and reports exactly once.
  const reportedRequestRef = useRef<{
    section: SettingsSection | undefined;
  } | null>(null);
  useEffect(() => {
    // Skip no-op writes: the overlay is mounted (closed) from startup and this
    // effect re-runs on the commit after every open, so an unconditional `set`
    // would notify every navigation-store subscriber for nothing.
    const setSettingsActiveSection = (
      section: SettingsSection | null,
    ): void => {
      const navigation = useNavigationStore.getState();
      if (navigation.settingsActiveSection !== section) {
        navigation.setSettingsActiveSection(section);
      }
    };
    if (!open) {
      reportedRequestRef.current = null;
      setSettingsActiveSection(null);
      return;
    }
    const isNewRequest =
      reportedRequestRef.current === null ||
      reportedRequestRef.current.section !== initialSection;
    reportedRequestRef.current = { section: initialSection };
    setSettingsActiveSection(
      isNewRequest
        ? resolveVisibleSectionRef.current(initialSection)
        : activeSection,
    );
  }, [activeSection, initialSection, open]);

  useEffect(() => {
    if (open) {
      setOverlayVisible(true);
      return;
    }

    const delay = sidebarPageTransitionDelay();
    if (delay === 0) {
      setOverlayVisible(false);
      return;
    }
    const timeout = window.setTimeout(() => setOverlayVisible(false), delay);
    return (): void => window.clearTimeout(timeout);
  }, [open]);

  useEffect(() => {
    if (!open) {
      setContentMounted(false);
      return;
    }

    // Pages kept from an earlier open have nothing to mount, so they show
    // with the rail; the first open waits out the rail's motion.
    const delay = contentKeptRef.current ? 0 : sidebarPageTransitionDelay();
    if (delay === 0) {
      setContentMounted(true);
      return;
    }
    const timeout = window.setTimeout(() => setContentMounted(true), delay);
    return (): void => window.clearTimeout(timeout);
  }, [open]);

  // One-shot deep-link inside a section: scroll to, focus, briefly
  // highlight, and HOLD centered the control named by
  // `settingsScrollTarget` (a data-testid) while the section's slower
  // content settles around it. The whole lifecycle — including why the
  // store value is consumed only at hold release, never at acquisition —
  // lives in `settings-scroll-target.ts`; this effect just starts it and
  // cancels on close/target change.
  const settingsScrollTarget = useNavigationStore(
    (state) => state.settingsScrollTarget,
  );
  useEffect(() => {
    if (!open || !settingsScrollTarget) {
      return;
    }
    return beginSettingsScrollTarget(settingsScrollTarget, {
      onConsume: (): void =>
        useNavigationStore.getState().consumeSettingsScrollTarget(),
    });
  }, [open, settingsScrollTarget]);

  // Settings joins the shared overlay stack while open, so Escape closes it
  // only while it is the topmost Escape-enabled overlay: a dialog opened above
  // it wins, and an overlay registered earlier underneath (the hidden shell
  // keeps its pages mounted) is left untouched.

  const [saveBarSlot, setSaveBarSlot] = useState<HTMLDivElement | null>(null);
  const content = (
    <Surface
      variant="pane"
      // `min-h-0`: in its column it fills the height left by the top row, and
      // scrolls inside instead of growing with the page.
      className={`relative flex min-h-0 flex-1 flex-col ${open ? '' : 'invisible'}`}
      data-settings-card=""
      data-testid="settings-content"
    >
      {/* Reserve the scrollbar's width on every page, scrolling or not, so
          the centered page never shifts when a scrollbar appears. Pages
          scroll up under the drag strip and fade out across it; the top
          padding keeps their resting place below the strip. In the inset
          card the strip sits in the row above, so neither applies. */}
      <div
        ref={scrollContainerRef}
        // `relative`: the page waiting to show is positioned against the
        // scroller, so it lays out at the width it will show at.
        className="page-scroll-gutter relative flex-1 overflow-auto"
      >
        {contentKept && (
          <Activity mode={contentMounted ? 'visible' : 'hidden'}>
            <SettingsSectionNavigationContext.Provider value={navigateLocal}>
              <SettingsSaveBarSlotContext.Provider value={saveBarSlot}>
                <SettingsPages
                  page={contentPage}
                  pageKey={contentPageKey}
                  render={renderContentPage}
                  onShow={scrollContentToTop}
                  active={contentMounted}
                />
              </SettingsSaveBarSlotContext.Provider>
            </SettingsSectionNavigationContext.Provider>
          </Activity>
        )}
      </div>
      {/* A page's save bar renders here, under the scroll area: the card's
          full width, flush with its bottom, never over the content. */}
      <div ref={setSaveBarSlot} className="shrink-0" />
      {/* The window drag strip floats over the page's top edge instead of
          taking a row above it, so scrolled content is never cut off. */}
      {null}
    </Surface>
  );

  // The shared window page: modal over the app, focus in on open and back on
  // close, Escape closes it. It stays mounted while closed so unsaved state
  // survives, and the page hides once the rail's exit motion ends.
  const overlay = (
    <WindowPage
      open={open}
      onClose={onClose}
      keepMounted
      portal={false}
      aria-label="Settings"
    >
      <div
        // Settings is controls and their labels, not text to copy, so a drag
        // across a page selects nothing. Fields and values stay selectable
        // through `.settings-page-overlay` in globals.css.
        // Visible from the render that opens it, so the window page can move
        // focus in at once: `overlayVisible` only catches up in an effect.
        // Hidden by an attribute, not by a class added and removed: a class
        // change here restyled the whole rail (about 750 elements) in a
        // frame of its own once the exit motion ended.
        className="settings-page-overlay flex h-full w-full select-none fg-primary data-[settings-hidden]:invisible"
        data-settings-hidden={open || overlayVisible ? undefined : 'true'}
        data-open={open ? 'true' : 'false'}
        data-settings-layout={'inset'}
        data-testid="settings-overlay"
      >
        <div
          className="flex h-full shrink-0"
          data-testid="settings-sidebar-page"
        >
          <SettingsNav
            activeSection={activeSection}
            onNavigate={navigateLocal}
            onClose={onClose}
            renderHostedRail={
              hostedSettingsAvailable ? renderHostedRail : undefined
            }
            localSelected={hostedLocation === null}
            codeGraphEnabled={codeGraphExperimentEnabled}
            claudeSettingsAvailable={claudeSettingsAvailable}
            remoteAccessEnabled={remoteAccessEnabled}
            width={sidebarWidth}
            onResize={setSidebarWidth}
          />
        </div>
        {/* Early access: the page is a card inset like the main window's, under
          the window's empty 46px top row, which drags the window. The row is
          always rendered (hidden without early access), so switching early
          access keeps the page mounted with its unsaved state. */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="electron-drag h-11.5 shrink-0" />
          {content}
        </div>
      </div>
    </WindowPage>
  );

  if (hostedClient === null) return overlay;
  return (
    <DesktopHostedSettingsProvider
      client={hostedClient}
      sessionKey={hostedSession.key}
      scrollElementRef={scrollContainerRef}
    >
      {overlay}
    </DesktopHostedSettingsProvider>
  );
}

/**
 * Settings stays mounted while closed, under the app root, which renders on
 * every page switch and palette open. Its props change only when it opens,
 * closes or is sent to another section, so those renders stop here instead
 * of running through the kept-mounted rail.
 */
export const SettingsOverlay = memo(SettingsOverlayImpl);
