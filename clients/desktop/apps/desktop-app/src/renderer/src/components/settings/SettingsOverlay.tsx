import { sidebarPageTransitionDelay } from '@/components/sidebar/sidebar-page-transition';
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
import { PageCodeLoading, SettledPageSwap } from './SettledPageSwap';
import { loadOnOpen } from '@/lib/load-on-open';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { SettingsReplayPrivacyContext } from './settings-replay-privacy';
import { beginSettingsScrollTarget } from './settings-scroll-target';
import { useJiraEnabled } from '@/hooks/useIssueTrackerOffers';
import { resolveSettingsSection } from './settings-section-resolution';
import { settingsSectionAlias } from './catalog';

const settingsPageLoaders: (() => Promise<unknown>)[] = [];

function preloadSettingsPages(): void {
  for (const load of settingsPageLoaders) {
    void load().catch((error: unknown) => {
      reportClientAppError(error);
    });
  }
}

function lazySettingsPage<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  const Page = loadOnOpen(load);
  settingsPageLoaders.push(Page.load);
  return function SettingsLazyPage(props: P): JSX.Element {
    return <Page {...props} fallback={<PageCodeLoading />} />;
  };
}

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
const LinearTab = lazySettingsPage(() =>
  import('./LinearTab').then((module) => module.LinearTab),
);
const JiraTab = lazySettingsPage(() =>
  import('./JiraTab').then((module) => module.JiraTab),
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
const AboutTab = lazySettingsPage(() =>
  import('./CanopyTab').then((module) => module.AboutTab),
);

interface SettingsSectionPageProps {
  readonly section: SettingsSection;
  readonly remoteAccessEnabled: boolean;
}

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
      {section === 'linear' && <LinearTab />}
      {section === 'jira' && <JiraTab />}
      {section === 'approvals' && <ApprovalsTab />}
      {section === 'experiments' && <ExperimentsTab />}
      {section === 'legal' && <AboutTab />}
    </>
  );
});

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

function SettingsPages(props: SettingsPagesProps): JSX.Element {
  const account = useContext(DesktopSettingsHostContext)?.account;
  const accountId = account?.status === 'signed_in' ? account.accountId : null;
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
  const jiraEnabled = useJiraEnabled();

  const remoteAccessEnabled = useRemoteControlStore(
    (store) => store.state.available && store.context.mode === 'local',
  );
  const remoteAccessResolvable = useRemoteControlStore(
    (store) =>
      !store.hydrated ||
      (store.state.available && store.context.mode === 'local'),
  );
  const sidebarWidth = useSidebarStore((state) => state.width);
  const setSidebarWidth = useSidebarStore((state) => state.setWidth);
  const [contentMounted, setContentMounted] = useState(open);
  const [contentKept, setContentKept] = useState(open);
  if (contentMounted && !contentKept) setContentKept(true);
  const contentKeptRef = useRef(contentKept);
  contentKeptRef.current = contentKept;
  const [overlayVisible, setOverlayVisible] = useState(open);
  const hostedClient = useHostedSettingsClient();
  const hostedSettingsAvailable = hostedClient !== null;
  const resolveVisibleSection = useCallback(
    (section: SettingsSection | undefined): SettingsSection => {
      const resolved = resolveSettingsSection(section, localPlatform(), {
        claudeSettingsAvailable,
        remoteAccessEnabled: remoteAccessResolvable,
        hostedSettingsAvailable,
        jiraEnabled,
      });
      return settingsSectionAlias(resolved)?.tab ?? resolved;
    },
    [
      claudeSettingsAvailable,
      remoteAccessResolvable,
      hostedSettingsAvailable,
      jiraEnabled,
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
  const [hostedSession, setHostedSession] = useState({ open, key: 0 });
  if (hostedSession.open !== open) {
    setHostedSession({
      open,
      key: open ? hostedSession.key + 1 : hostedSession.key,
    });
  }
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
  const scrollContentToTop = useCallback((): void => {
    const scrollContainer = scrollContainerRef.current;
    if (scrollContainer) scrollContainer.scrollTop = 0;
  }, []);
  const renderContentPage = useCallback(
    (page: SettingsContentPage): JSX.Element =>
      page.kind === 'hosted' ? (
        <HostedSettingsContent location={page.location} />
      ) : (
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
    if (
      hostedSettingsAvailable &&
      (initialSection === 'notifications' || initialSection === 'git')
    ) {
      useNavigationStore
        .getState()
        .openAccountOrganizationSettings(
          { scope: 'account', page: initialSection },
          { replace: true },
        );
    }
    setActiveSection(resolveVisibleSectionRef.current(initialSection));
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

  const reportedRequestRef = useRef<{
    section: SettingsSection | undefined;
  } | null>(null);
  useEffect(() => {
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

    const delay = contentKeptRef.current ? 0 : sidebarPageTransitionDelay();
    if (delay === 0) {
      setContentMounted(true);
      return;
    }
    const timeout = window.setTimeout(() => setContentMounted(true), delay);
    return (): void => window.clearTimeout(timeout);
  }, [open]);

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

  const [saveBarSlot, setSaveBarSlot] = useState<HTMLDivElement | null>(null);
  const content = (
    <Surface
      variant="pane"
      className={`relative flex min-h-0 flex-1 flex-col ${open ? '' : 'invisible'}`}
      data-settings-card=""
      data-testid="settings-content"
    >
      <div
        ref={scrollContainerRef}
        className="page-scroll-gutter relative flex-1 overflow-auto"
      >
        {contentKept && (
          <Activity mode={contentMounted ? 'visible' : 'hidden'}>
            <SettingsSaveBarSlotContext.Provider value={saveBarSlot}>
              <SettingsPages
                page={contentPage}
                pageKey={contentPageKey}
                render={renderContentPage}
                onShow={scrollContentToTop}
                active={contentMounted}
              />
            </SettingsSaveBarSlotContext.Provider>
          </Activity>
        )}
      </div>
      <div ref={setSaveBarSlot} className="shrink-0" />
      {null}
    </Surface>
  );

  const overlay = (
    <WindowPage
      open={open}
      onClose={onClose}
      keepMounted
      portal={false}
      aria-label="Settings"
    >
      <div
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
            claudeSettingsAvailable={claudeSettingsAvailable}
            remoteAccessEnabled={remoteAccessEnabled}
            width={sidebarWidth}
            onResize={setSidebarWidth}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="electron-drag h-[var(--inset-card-gap)] shrink-0" />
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

export const SettingsOverlay = memo(SettingsOverlayImpl);
