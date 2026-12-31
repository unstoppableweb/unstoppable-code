import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError, type AppErrorCode } from '@canopy/protocol/app-errors';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { useCloudAccountAvailable } from '@/lib/cloud-account';
import { ShowTipsAgainRow } from './ShowTipsAgainRow';
import {
  type JSX,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type ExternalProjectProvider,
  type PreferencesLoadResult,
  type TargetUpdateVersionItem,
  type UpdateState,
} from '@canopy/desktop-shared/types';
import { LegalNoticesSections } from './LegalTab';
import { linuxUpdateCopy } from '@canopy/desktop-shared/lib/linux-update-copy';
import {
  Stack,
  Inline,
  Divider,
  Heading,
  BusyLabel,
  Button,
  CodeBlock,
  CopyButton,
  ConfirmDialog,
  DialogModal,
  ErrorBanner,
  Notice,
  NoticeButton,
  SettingsButtonRow,
  SettingsSelect,
  Skeleton,
  Surface,
  Tooltip,
  TextLink,
  WindowPage,
  InlineCode,
} from '@canopy/ui-shared/components';
import {
  Badge,
  PickerOption,
  PickerOptionContent,
  PickerOptionDescription,
  PickerOptionLabel,
  SearchField,
} from '@canopy/ui-shared/components';
import { AppLoadingScreen } from '@/components/onboarding/AppLoadingScreen';
import { LaunchAtLoginSection } from '@/components/settings/LaunchAtLoginSection';
import {
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsSection,
} from '@/components/settings/SettingsLayout';
import { useGitHubCliStatus } from '@/hooks/useGitHubCliStatus';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useLinuxPackageStatus } from '@/hooks/useLinuxPackageStatus';
import { useUpdateState } from '@/hooks/useUpdateState';
import { formatVersionLabel } from '@/lib/version-label';
import { isLocalOnlyBuild } from '@/lib/local-only-build';
import { resolvePlatformText } from '@/lib/platform-text';
import { brand, brandText } from '@/lib/brand';
import {
  openLinuxUpdateTerminal,
  beginLinuxUpdateAction,
  getLinuxUpdateTerminalError,
  subscribeLinuxUpdateTerminalError,
  clearLinuxUpdateTerminalError,
} from '@/lib/linux-update-terminal';
import { isWebCoreScope } from '@/lib/chat-authority';
import { extractIpcErrorMessage } from '@/lib/errors';
import { useChatStore } from '@/stores/chatStore';
import { useGitHubStore } from '@/stores/githubStore';
import { openImportProjectsModal } from '@/stores/importProjectsModalStore';
import {
  openReleaseHighlights,
  useReleaseHighlightsStore,
} from '@/stores/releaseHighlightsStore';
import { resolveManualReleaseNotesEntry } from '@/lib/release-highlights/release-highlights';
import {
  CODE_CHAT_DESTINATION_NOTE,
  detectedSources,
  IMPORT_SOURCE_ORDER,
  importSourcesLabel,
  importSourcesList,
} from '@/components/import-projects/importProjectsCopy';

function getManualUpdateStatus(
  updateState: UpdateState,
  hasManualCheck: boolean,
): { text: string | null; tone: string } {
  if (!hasManualCheck && !updateState.info?.installedByPackageManager) {
    return { text: null, tone: 'fg-secondary' };
  }

  switch (updateState.phase) {
    case 'checking':
      return { text: 'Checking for updates…', tone: 'fg-secondary' };
    case 'not-available':
      return {
        text: `${brandText.appName} is up to date.`,
        tone: 'fg-secondary',
      };
    case 'available':
      if (
        window.localPlatform === 'linux' &&
        updateState.info?.manualDownload &&
        linuxUpdateCopy(brand, __CANOPY_RELEASE_FLAVOR__).apt
      ) {
        return { text: null, tone: 'fg-secondary' };
      }
      return {
        text: `Version ${updateState.info?.version ?? 'latest'} is available.`,
        tone: 'fg-primary',
      };
    case 'downloaded':
      return {
        text: updateState.info?.installedByPackageManager
          ? linuxUpdateCopy(brand, __CANOPY_RELEASE_FLAVOR__).installed.status(
              formatVersionLabel(updateState.info.version),
            )
          : `Version ${updateState.info?.version ?? 'latest'} is ready to install.`,
        tone: 'fg-primary',
      };
    case 'error':
      return {
        text:
          updateState.message ??
          `${brandText.appName} could not complete the update action.`,
        tone: 'fg-destructive',
      };
    default:
      return { text: null, tone: 'fg-secondary' };
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to create folder.';
}

// Settings never show the update server's error text.
const VERSION_LIST_ERROR = "Couldn't load versions. Try again.";
const TARGET_UPDATE_ERROR = "Couldn't start this update. Try again.";

function waitForNextPaint(): Promise<void> {
  return new Promise((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => resolve());
    });
  });
}

/** A sample version the loading skeleton measures in a version's place. */
const SAMPLE_VERSION = '1.2.30';

/**
 * What happens when a new version is out: the two stored update choices
 * (`automaticUpdateChecks`, `autoDownloadUpdates`) as one. Download and
 * notify is both on; Notify only checks without downloading; Off checks
 * only when asked, and keeps the stored download choice for when checks
 * come back on.
 */
type AutomaticUpdates = 'download' | 'notify' | 'off';

const AUTOMATIC_UPDATES_LABELS: Record<AutomaticUpdates, string> = {
  download: 'Download and notify',
  notify: 'Notify only',
  off: 'Off',
};

/** Linux downloads by hand or through its package manager, never here. */
function automaticUpdatesOptions(): readonly AutomaticUpdates[] {
  return window.platform === 'linux'
    ? ['notify', 'off']
    : ['download', 'notify', 'off'];
}

function readAutomaticUpdates(
  automaticUpdateChecks: boolean,
  autoDownloadUpdates: boolean,
): AutomaticUpdates {
  if (!automaticUpdateChecks) return 'off';
  return window.platform === 'linux' || !autoDownloadUpdates
    ? 'notify'
    : 'download';
}

function noop(): void {}

/**
 * Import projects. Its destination, the "Add project" flow, has no import
 * entry yet, so it stays on General (Settings redesign, 2026-11-23). It names the tools found on this computer; until
 * the presence check answers, or when it can't, the button reads "other
 * tools" and the description lists every tool the import reads.
 */
function ImportProjectsRow(): JSX.Element {
  const [detected, setDetected] = useState<ExternalProjectProvider[] | null>(
    null,
  );
  useEffect(() => {
    let cancelled = false;
    void window.api.externalProjects
      .readProviderPresence()
      .then((presence) => {
        if (!cancelled) setDetected(detectedSources(presence.providers));
      })
      .catch((error: unknown): void => {
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);
  const found = detected ?? [];
  const sources =
    found.length > 0
      ? importSourcesList(found, 'and')
      : importSourcesList(IMPORT_SOURCE_ORDER, 'or');
  return (
    <SettingsRow
      label="Import projects"
      dataTestId="settings-canopy-import-projects"
      description={
        <>
          Bring projects and chats from {sources} into {brandText.appName}.{' '}
          {CODE_CHAT_DESTINATION_NOTE}
        </>
      }
      control={
        <Button
          size="compact"
          onClick={(): void => {
            openImportProjectsModal({ source: 'settings' });
          }}
          data-testid="settings-canopy-import-projects-open"
        >
          Import from {importSourcesLabel(found)}
        </Button>
      }
    />
  );
}

export function CanopyTab({
  view = 'device',
}: {
  /**
   * `about` is the About page: the version, updates, what's new, tips and
   * the legal notices. `device` is this computer's rows for the Advanced
   * page (open at sign-in, import, the data folder notice), as a fragment.
   * One component, because both read this page's app state. The General tab
   * these came from is gone (2026-11-25): dictation is on Shortcuts and the
   * Feed switch on Permissions.
   */
  readonly view?: 'device' | 'about';
} = {}): JSX.Element {
  const linuxCopy = linuxUpdateCopy(brand, __CANOPY_RELEASE_FLAVOR__);
  const terminalError = useSyncExternalStore(
    subscribeLinuxUpdateTerminalError,
    getLinuxUpdateTerminalError,
  );
  const selectedWorktree = useChatStore((state) => state.selectedWorktree);
  const splitLocked = useGitHubStore((state) =>
    selectedWorktree
      ? state.splitLockedWorktrees.has(
          `${selectedWorktree.projectId}/${selectedWorktree.worktreeId}`,
        )
      : false,
  );
  const localContext = window.api.remoteControl.getContext().mode === 'local';
  const terminalAvailable =
    window.localPlatform === 'linux' &&
    localContext &&
    selectedWorktree !== null &&
    !isWebCoreScope(selectedWorktree.worktreeId) &&
    !splitLocked;
  const [updateActionError, setUpdateActionError] = useState<{
    message: string;
    code?: AppErrorCode;
  } | null>(null);
  // A local-only build (docs/local-only-build.md) has no update feed, so the
  // update controls are hidden and the Version row says why.
  const localOnlyBuild = isLocalOnlyBuild();
  const targetedUpdatesEnabled =
    !localOnlyBuild &&
    (__CANOPY_RELEASE_FLAVOR__ === 'internal' ||
      __CANOPY_RELEASE_FLAVOR__ === 'rc');
  const ghStatus = useGitHubCliStatus();
  const { appVersion, state: updateState } = useUpdateState();
  const linuxPackageStatus = useLinuxPackageStatus();
  const archCopy = linuxPackageStatus
    ? linuxUpdateCopy(brand, linuxPackageStatus.channel).pacman
    : null;
  // CAN-6964 Q1 (Anna, 2026-12-01): only when Update available, as on Ubuntu.
  const showArchUpdateCommand = updateState.phase === 'available';
  const aptCopy =
    window.localPlatform === 'linux' && updateState.info?.manualDownload
      ? linuxCopy.apt
      : null;
  const terminalCopy = archCopy
    ? showArchUpdateCommand
      ? archCopy
      : null
    : updateState.phase === 'available'
      ? aptCopy
      : null;
  const hasSystemUpdater = archCopy
    ? linuxPackageStatus?.systemUpdater === 'pamac-manager'
    : updateState.info?.systemUpdater === 'update-manager';
  const archChannel = linuxPackageStatus?.channel;
  const archLock = linuxPackageStatus?.lock;
  const lockSince = archLock?.present ? new Date(archLock.since) : null;
  const staleLockSince =
    lockSince && Date.now() - lockSince.getTime() >= 10 * 60_000
      ? lockSince.toLocaleString()
      : null;
  const archHelpUrl =
    'https://unstoppable.ai/support/getting-started/install-on-arch-linux#database-lock-left-behind';
  const updateOffer = `${updateState.phase}:${updateState.info?.version ?? ''}`;
  const currentUpdateOffer = useRef<string | null>(null);
  const systemUpdaterRequestId = useRef(0);
  const [systemUpdaterPending, setSystemUpdaterPending] = useState(false);
  useLayoutEffect(() => {
    currentUpdateOffer.current = updateOffer;
    return (): void => {
      currentUpdateOffer.current = null;
      systemUpdaterRequestId.current += 1;
    };
  }, [updateOffer]);
  useEffect(() => {
    setUpdateActionError(null);
  }, [updateState]);
  useEffect(() => {
    setSystemUpdaterPending(false);
  }, [updateOffer]);
  // Release notes come from the hosted app; a local-only build has none.
  const releaseNotesEnabled = useCloudAccountAvailable();
  const releaseEntries = useReleaseHighlightsStore((state) => state.entries);
  useEffect(() => {
    if (releaseNotesEnabled)
      void useReleaseHighlightsStore.getState().loadEntries();
  }, [releaseNotesEnabled]);
  const whatsNewEntry = useMemo(
    () => resolveManualReleaseNotesEntry(appVersion, releaseEntries),
    [appVersion, releaseEntries],
  );
  const [manualCheckRequested, setManualCheckRequested] = useState(false);
  const [hasSavedPat, setHasSavedPat] = useState(false);
  const [autoDownloadUpdates, setAutoDownloadUpdates] = useState(true);
  const [automaticUpdateChecks, setAutomaticUpdateChecks] = useState(true);
  const [dataDirStatus, setDataDirStatus] = useState<
    PreferencesLoadResult['__dataDir'] | null
  >(null);
  const [dataDirPromptOpen, setDataDirPromptOpen] = useState(false);
  const [dataDirPending, setDataDirPending] = useState(false);
  const [dataDirMessage, setDataDirMessage] = useState<string | null>(null);
  const [dataDirError, setDataDirError] = useState<string | null>(null);
  const [dataDirSplashVisible, setDataDirSplashVisible] = useState(false);
  const [versionPickerOpen, setVersionPickerOpen] = useState(false);
  const [versionSearch, setVersionSearch] = useState('');
  // Each list request takes the next number; only the latest updates the picker.
  const versionRequest = useRef(0);
  // The query the shown rows came from; Load more continues it, not the draft.
  const submittedVersionSearch = useRef('');
  const [versionItems, setVersionItems] = useState<TargetUpdateVersionItem[]>(
    [],
  );
  const [versionCursor, setVersionCursor] = useState<string | null>(null);
  const [versionLoading, setVersionLoading] = useState(false);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [selectedDowngrade, setSelectedDowngrade] =
    useState<TargetUpdateVersionItem | null>(null);
  const [targetUpdatePending, setTargetUpdatePending] = useState(false);

  useEffect(() => {
    window.api
      .loadGitHubPat()
      .then((token) => {
        setHasSavedPat(typeof token === 'string' && token.trim().length > 0);
      })
      .catch(() => {
        setHasSavedPat(false);
      });
  }, []);

  useEffect(() => {
    window.api
      .loadPreferences()
      .then((prefs) => {
        setAutoDownloadUpdates(prefs.autoDownloadUpdates);
        setAutomaticUpdateChecks(prefs.automaticUpdateChecks);
        setDataDirStatus(prefs.__dataDir ?? null);
      })
      .catch(() => {
        setDataDirStatus(null);
      });
  }, []);

  useEffect(() => {
    if (versionPickerOpen) {
      void loadTargetVersions();
    } else {
      invalidateVersionRequests();
    }
    // Load when the modal opens only; searches are submitted explicitly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [versionPickerOpen]);

  async function handleCreatePrimaryDataDir(): Promise<void> {
    setDataDirPending(true);
    setDataDirError(null);
    setDataDirMessage(null);
    setDataDirPromptOpen(false);
    setDataDirSplashVisible(true);
    await waitForNextPaint();

    try {
      const nextStatus = await window.api.createPrimaryDataDir();
      setDataDirStatus(nextStatus);
      setDataDirMessage(
        `Primary data folder created at ${nextStatus.path}. Restarting ${brandText.appName}...`,
      );
      try {
        const restartScheduled = await window.api.restartApp();
        if (!restartScheduled) {
          setDataDirSplashVisible(false);
          setDataDirMessage(
            `Primary data folder created at ${nextStatus.path}. Restart ${brandText.appName} to use it. Existing projects were left in the fallback folder.`,
          );
        }
      } catch {
        setDataDirSplashVisible(false);
        setDataDirMessage(
          `Primary data folder created at ${nextStatus.path}. Restart ${brandText.appName} to use it. Existing projects were left in the fallback folder.`,
        );
      }
    } catch (error) {
      setDataDirSplashVisible(false);
      setDataDirError(getErrorMessage(error));
    } finally {
      setDataDirPending(false);
    }
  }

  function handleAutomaticUpdatesChange(next: AutomaticUpdates): void {
    const previous = {
      automaticUpdateChecks,
      autoDownloadUpdates,
    };
    const checks = next !== 'off';
    // Off keeps the stored download choice for when checks come back on;
    // Linux never downloads here, so its Notify only leaves it alone too.
    const download =
      next === 'off' || window.platform === 'linux'
        ? null
        : next === 'download';
    setAutomaticUpdateChecks(checks);
    if (download !== null) setAutoDownloadUpdates(download);
    const patch =
      download === null
        ? { automaticUpdateChecks: checks }
        : { automaticUpdateChecks: checks, autoDownloadUpdates: download };
    void window.api.savePreferences(patch).catch((error: unknown) => {
      setAutomaticUpdateChecks(previous.automaticUpdateChecks);
      setAutoDownloadUpdates(previous.autoDownloadUpdates);
      reportClientAppError(error);
    });
  }

  function invalidateVersionRequests(): void {
    versionRequest.current += 1;
    setVersionLoading(false);
  }

  async function loadTargetVersions(options?: {
    cursor?: string | null;
    append?: boolean;
  }): Promise<void> {
    if (!targetedUpdatesEnabled || !window.api.update.listVersions) {
      return;
    }

    versionRequest.current += 1;
    const request = versionRequest.current;
    const query = options?.append
      ? submittedVersionSearch.current
      : versionSearch;
    setVersionLoading(true);
    setVersionError(null);
    try {
      const result = await window.api.update.listVersions({
        query,
        cursor: options?.cursor ?? undefined,
        limit: 20,
      });
      if (request !== versionRequest.current) return;
      // Only a search that succeeds replaces the rows Load more continues.
      submittedVersionSearch.current = query;
      setVersionItems((current) =>
        options?.append ? [...current, ...result.items] : result.items,
      );
      setVersionCursor(result.nextCursor);
    } catch {
      if (request === versionRequest.current)
        setVersionError(VERSION_LIST_ERROR);
    } finally {
      if (request === versionRequest.current) setVersionLoading(false);
    }
  }

  async function startTargetUpdate(
    version: TargetUpdateVersionItem,
  ): Promise<void> {
    setTargetUpdatePending(true);
    setVersionError(null);
    try {
      setManualCheckRequested(true);
      if (!window.api.update.checkForVersion) {
        throw new Error('Targeted updates are not available in this build.');
      }
      await window.api.update.checkForVersion({ tag: version.tag });
      setVersionPickerOpen(false);
      setSelectedDowngrade(null);
    } catch {
      setVersionError(TARGET_UPDATE_ERROR);
    } finally {
      setTargetUpdatePending(false);
    }
  }

  function handleSelectTargetVersion(version: TargetUpdateVersionItem): void {
    if (version.relation === 'downgrade') {
      setSelectedDowngrade(version);
      return;
    }
    void startTargetUpdate(version);
  }

  const manualUpdateStatus = getManualUpdateStatus(
    updateState,
    manualCheckRequested,
  );
  const needsUpdateAuth =
    targetedUpdatesEnabled &&
    ghStatus !== null &&
    !ghStatus.authenticated &&
    !hasSavedPat;
  useCurrentUiStateReporter(
    'settings.targetUpdate',
    targetedUpdatesEnabled
      ? {
          versionPickerOpen,
          downgradeConfirmationOpen: selectedDowngrade !== null,
          versionSearch,
          versionCount: versionItems.length,
          hasMoreVersions: versionCursor !== null,
          loading: versionLoading,
          pending: targetUpdatePending,
          errorVisible: versionError !== null,
          ...(selectedDowngrade
            ? {
                selectedVersionTag: selectedDowngrade.tag,
                ...(selectedDowngrade.relation
                  ? { selectedVersionRelation: selectedDowngrade.relation }
                  : {}),
              }
            : {}),
        }
      : null,
  );

  if (view === 'about') {
    return (
      <SettingsPage title="About" dataTestId="settings-tab-legal">
        <SettingsSection
          title="Version and updates"
          dataTestId="settings-version-and-updates"
        >
          <SettingsGroup>
            {/* Every platform: the Linux timers call the same check. A change
                applies at the updater's next tick; turning checks back on does
                not check at once. The manual check below still works. A
                local-only build has no update feed, so the row is not shown
                there. */}
            {!localOnlyBuild && (
              <SettingsRow
                label="Automatic updates"
                description="What happens when a new version is out."
                dataTestId="settings-automatic-updates-row"
                control={
                  <SettingsSelect
                    aria-label="Automatic updates"
                    value={readAutomaticUpdates(
                      automaticUpdateChecks,
                      autoDownloadUpdates,
                    )}
                    onValueChange={handleAutomaticUpdatesChange}
                    width="fit"
                    data-testid="settings-automatic-updates"
                    options={automaticUpdatesOptions().map((option) => ({
                      value: option,
                      label: AUTOMATIC_UPDATES_LABELS[option],
                      testId: `settings-automatic-updates-${option}`,
                    }))}
                  />
                }
              />
            )}
            <SettingsRow
              label="Version"
              dataTestId="settings-version-row"
              description={
                <span
                  className={
                    localOnlyBuild
                      ? 'flex flex-col items-start gap-1'
                      : undefined
                  }
                >
                  <span data-testid="settings-app-version">
                    {brandText.appName}{' '}
                    <span className="tabular-nums">
                      {appVersion ? (
                        formatVersionLabel(appVersion)
                      ) : (
                        <Skeleton
                          loading
                          label="Loading version"
                          className="inline-block"
                          testId="settings-app-version-loading"
                        >
                          {SAMPLE_VERSION}
                        </Skeleton>
                      )}
                    </span>
                  </span>
                  {localOnlyBuild && (
                    <>
                      <Badge
                        tone="neutral"
                        data-testid="settings-local-only-badge"
                      >
                        Local-only build
                      </Badge>
                      {/* Names what a person would otherwise look for and not
                          find in this build: sign-in, cloud features, update
                          checks, and usage data. Updates are named because the
                          update controls are hidden in this row. */}
                      <span data-testid="settings-local-only-build">
                        Accounts, cloud features, updates, and usage data are
                        off in this build.
                      </span>
                    </>
                  )}
                </span>
              }
              control={
                localOnlyBuild ? undefined : (
                  <>
                    {targetedUpdatesEnabled && (
                      <Button
                        size="compact"
                        onClick={() => {
                          setVersionPickerOpen(true);
                        }}
                        disabled={
                          updateState.phase === 'checking' ||
                          targetUpdatePending
                        }
                        data-testid="settings-update-select-version"
                      >
                        Select version
                      </Button>
                    )}
                    <Button
                      size="compact"
                      onClick={() => {
                        setManualCheckRequested(true);
                        void window.api.update.checkForUpdates().catch(() => {
                          // Update failures are surfaced through the update store.
                        });
                      }}
                      disabled={updateState.phase === 'checking'}
                      data-testid="settings-update-check"
                    >
                      {updateState.phase === 'checking'
                        ? 'Checking…'
                        : 'Check for updates'}
                    </Button>
                  </>
                )
              }
            >
              {manualUpdateStatus.text && (
                <p
                  className={`text-xs ${manualUpdateStatus.tone}`}
                  data-testid="settings-update-status"
                >
                  {manualUpdateStatus.text}
                </p>
              )}

              {needsUpdateAuth && (
                <p className="text-xs fg-secondary">
                  Private release checks need GitHub access. Authenticate with{' '}
                  <code className="font-mono fg-primary">gh auth login</code> or
                  save a GitHub token in Settings.
                </p>
              )}

              {(updateState.phase === 'available' || archCopy) && (
                <div
                  className={
                    window.localPlatform === 'linux'
                      ? 'flex flex-col gap-2 text-xs fg-secondary select-text break-words'
                      : 'text-xs fg-secondary'
                  }
                  data-testid={
                    window.localPlatform === 'linux'
                      ? 'settings-linux-update-guidance'
                      : undefined
                  }
                >
                  {terminalCopy && (
                    <Stack gap="item">
                      {hasSystemUpdater && (
                        <>
                          <p className="text-pretty">
                            {terminalCopy.alternativesIntroduction}
                          </p>
                          <Stack gap="inline">
                            <Heading level={4} variant="label">
                              {archCopy?.pamacTitle ??
                                aptCopy?.softwareUpdaterTitle}
                            </Heading>
                            <p className="text-pretty">
                              {archCopy?.pamacDescription ??
                                aptCopy?.softwareUpdaterDescription}
                            </p>
                            <div>
                              <Button
                                variant="primary"
                                size="compact"
                                data-testid={
                                  archCopy
                                    ? 'settings-linux-update-open-pamac'
                                    : 'settings-linux-update-open-updater'
                                }
                                disabled={systemUpdaterPending}
                                onClick={(): void => {
                                  const requestId =
                                    ++systemUpdaterRequestId.current;
                                  const isCurrentRequest = (): boolean =>
                                    requestId ===
                                      systemUpdaterRequestId.current &&
                                    currentUpdateOffer.current === updateOffer;
                                  const isLatestAction = beginLinuxUpdateAction(
                                    (): void => {
                                      if (isCurrentRequest())
                                        setSystemUpdaterPending(false);
                                    },
                                    updateState.info?.version,
                                  );
                                  setSystemUpdaterPending(true);
                                  setUpdateActionError(null);
                                  const message =
                                    archCopy?.pamacUnavailable ??
                                    "Couldn't open Software Updater. Use the terminal or copy the command.";
                                  void window.api.update
                                    .openSystemUpdater()
                                    .then(({ opened }): void => {
                                      if (
                                        !opened &&
                                        isLatestAction() &&
                                        isCurrentRequest()
                                      )
                                        setUpdateActionError({ message });
                                    })
                                    .catch((error: unknown): void => {
                                      const classified = toAppError(error);
                                      if (
                                        isLatestAction() &&
                                        isCurrentRequest()
                                      ) {
                                        setUpdateActionError({
                                          message,
                                          code: classified?.code,
                                        });
                                      }
                                    })
                                    .finally((): void => {
                                      if (isCurrentRequest())
                                        setSystemUpdaterPending(false);
                                    });
                                }}
                              >
                                {archCopy?.pamacAction ??
                                  linuxCopy.softwareUpdater}
                              </Button>
                            </div>
                          </Stack>
                          <Inline gap="inline" align="center">
                            <Divider className="flex-1" aria-hidden />
                            <span>{aptCopy?.alternativeSeparator ?? 'or'}</span>
                            <Divider className="flex-1" aria-hidden />
                          </Inline>
                        </>
                      )}
                      <Stack gap="inline">
                        {hasSystemUpdater ? (
                          <>
                            <Heading level={4} variant="label">
                              {terminalCopy.terminalTitle}
                            </Heading>
                            <p className="text-pretty">
                              {terminalCopy.terminalDescription}
                            </p>
                          </>
                        ) : (
                          <p>{terminalCopy.introduction}</p>
                        )}
                        <div className={POSTHOG_REPLAY_BLOCK_CLASS}>
                          <CodeBlock
                            variant="snippet"
                            selectable
                            data-testid="settings-linux-update-command"
                          >
                            {terminalCopy.command}
                          </CodeBlock>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <CopyButton
                            value={terminalCopy.command}
                            size="compact"
                            dataTestId="settings-linux-update-copy"
                          />
                          <Tooltip
                            label={
                              terminalAvailable
                                ? null
                                : !localContext
                                  ? 'For remote computers, copy the command instead.'
                                  : linuxCopy.openInTerminalUnavailable
                            }
                          >
                            <Button
                              size="compact"
                              disabled={!terminalAvailable}
                              data-testid="settings-linux-update-open-terminal"
                              onClick={(): void => {
                                systemUpdaterRequestId.current += 1;
                                setSystemUpdaterPending(false);
                                setUpdateActionError(null);
                                void openLinuxUpdateTerminal(
                                  archCopy ? 'pacman' : 'deb',
                                  undefined,
                                  updateState.info?.version,
                                );
                              }}
                            >
                              {linuxCopy.openInTerminal}
                            </Button>
                          </Tooltip>
                        </div>
                        <ErrorBanner
                          errorSource="settings-linux-update-terminal"
                          error={terminalError?.message}
                          details={terminalError?.details}
                          displayErrorCode={terminalError?.code}
                          onDismiss={clearLinuxUpdateTerminalError}
                          testId="settings-linux-update-terminal-error"
                        />
                      </Stack>
                      {archCopy && (
                        <>
                          <p className="text-pretty">{archCopy.packages}</p>
                          <p className="text-pretty">
                            {archCopy.terminalPassword}
                          </p>
                        </>
                      )}
                      <p className="text-pretty">
                        {linuxCopy.administratorAccess}
                      </p>
                      {archCopy && hasSystemUpdater && (
                        <p className="text-pretty">{archCopy.pamacPassword}</p>
                      )}
                    </Stack>
                  )}
                  {showArchUpdateCommand && !archCopy && !aptCopy && (
                    <p>
                      {window.localPlatform === 'linux'
                        ? (updateState.info?.packageManagerUpdate?.guidance ??
                          updateState.info?.manualDownload?.guidance ??
                          'Check for updates again to get the official Linux download and checksum.')
                        : 'Use “Update available” in the sidebar to start the download.'}
                    </p>
                  )}
                  {showArchUpdateCommand &&
                    !archCopy &&
                    window.localPlatform === 'linux' &&
                    updateState.info?.packageManagerUpdate && (
                      <code
                        className={`block font-mono select-text break-all ${POSTHOG_REPLAY_BLOCK_CLASS}`}
                        data-testid="settings-linux-update-command"
                      >
                        {updateState.info.packageManagerUpdate.command}
                      </code>
                    )}
                  {showArchUpdateCommand &&
                    !archCopy &&
                    window.localPlatform === 'linux' &&
                    !linuxCopy.apt &&
                    updateState.info?.manualDownload && (
                      <>
                        <Button
                          variant="secondary"
                          size="compact"
                          data-testid="settings-linux-update-download"
                          onClick={(): void => {
                            const url = updateState.info?.manualDownload?.url;
                            if (url)
                              void window.api.browser
                                .openExternal({ url })
                                .catch(() => undefined);
                          }}
                        >
                          {linuxCopy.downloadLabel}
                        </Button>
                        <code className="block font-mono select-text break-all">
                          {updateState.info.manualDownload.checksum.algorithm}:{' '}
                          {updateState.info.manualDownload.checksum.value}
                        </code>
                      </>
                    )}
                  {archCopy?.channel &&
                    archChannel &&
                    archChannel !== 'stable' && (
                      <Stack
                        gap="inline"
                        data-testid="settings-linux-update-channel"
                      >
                        <p className="text-pretty">
                          {archCopy.channel.repositoryIntroduction(archChannel)}
                        </p>
                        <div className={POSTHOG_REPLAY_BLOCK_CLASS}>
                          <CodeBlock variant="snippet" selectable>
                            {linuxPackageStatus?.repositoryLine}
                          </CodeBlock>
                        </div>
                        <p className="text-pretty">
                          {archCopy.channel.reason[archChannel]}
                        </p>
                        <p className="text-pretty">
                          {archCopy.channel.backToStableIntroduction}
                        </p>
                        <div className={POSTHOG_REPLAY_BLOCK_CLASS}>
                          <CodeBlock variant="snippet" selectable>
                            {archCopy.channel.switchCommand(archChannel)}
                          </CodeBlock>
                        </div>
                        <div>
                          <CopyButton
                            value={archCopy.channel.switchCommand(archChannel)}
                            size="compact"
                            dataTestId="settings-linux-update-copy-switch"
                          />
                        </div>
                        <div className={POSTHOG_REPLAY_BLOCK_CLASS}>
                          <CodeBlock variant="snippet" selectable>
                            {archCopy.channel.downgradeCommand}
                          </CodeBlock>
                        </div>
                        <div>
                          <CopyButton
                            value={archCopy.channel.downgradeCommand}
                            size="compact"
                            dataTestId="settings-linux-update-copy-downgrade"
                          />
                        </div>
                        <p className="text-pretty">
                          {archCopy.channel.downgradeWarning}
                        </p>
                      </Stack>
                    )}
                  {archCopy && linuxPackageStatus?.keyring === 'missing' && (
                    <Stack
                      gap="inline"
                      data-testid="settings-linux-update-keyring"
                    >
                      <Notice intent="attention" shape="settings">
                        {archCopy.keyring.missing}
                      </Notice>
                      <div className={POSTHOG_REPLAY_BLOCK_CLASS}>
                        <CodeBlock variant="snippet" selectable>
                          {archCopy.keyring.command}
                        </CodeBlock>
                      </div>
                      <div>
                        <CopyButton
                          value={archCopy.keyring.command}
                          size="compact"
                          dataTestId="settings-linux-update-copy-keyring"
                        />
                      </div>
                      <p className="text-pretty">
                        {archCopy.keyring.trustHint}
                      </p>
                    </Stack>
                  )}
                  {archCopy && staleLockSince && (
                    <Notice
                      intent="attention"
                      shape="settings"
                      data-testid="settings-linux-update-stale-lock"
                    >
                      {archCopy.staleLock.message(staleLockSince)}{' '}
                      <TextLink
                        href={archHelpUrl}
                        variant="inline"
                        data-testid="settings-linux-update-stale-lock-help"
                        onClick={(event): void => {
                          event.preventDefault();
                          void window.api.browser
                            .openExternal({ url: archHelpUrl })
                            .catch(reportClientAppError);
                        }}
                      >
                        {archCopy.staleLock.link}
                      </TextLink>
                    </Notice>
                  )}
                </div>
              )}
            </SettingsRow>
            {updateState.phase === 'downloaded' &&
              (window.localPlatform !== 'linux' ||
                updateState.info?.installedByPackageManager) && (
                <SettingsRow
                  label={resolvePlatformText(
                    {
                      default: 'Update ready',
                      linux: linuxCopy.installed.label,
                    },
                    window.localPlatform,
                  )}
                  dataTestId="settings-update-ready"
                  description={
                    updateState.installPending
                      ? resolvePlatformText(
                          {
                            default:
                              'This update will install when all agents are idle.',
                            linux: linuxCopy.installed.queued,
                          },
                          window.localPlatform,
                        )
                      : resolvePlatformText(
                          {
                            default:
                              'Restart now or install the update when all agents are idle.',
                            linux: linuxCopy.installed.title,
                          },
                          window.localPlatform,
                        )
                  }
                  control={
                    <>
                      <Button
                        size="compact"
                        onClick={() => {
                          setUpdateActionError(null);
                          const action = updateState.installPending
                            ? window.api.update.cancelScheduledUpdate()
                            : window.api.update.scheduleUpdate();
                          void action.catch((error: unknown) => {
                            const classified = toAppError(error);
                            setUpdateActionError({
                              message: extractIpcErrorMessage(error),
                              code: classified?.code,
                            });
                          });
                        }}
                        data-testid="settings-update-schedule-action"
                      >
                        {updateState.installPending
                          ? 'Cancel scheduled update'
                          : resolvePlatformText(
                              {
                                default: 'Install when idle',
                                linux: linuxCopy.installed.relaunchWhenIdle,
                              },
                              window.localPlatform,
                            )}
                      </Button>
                      <Button
                        size="compact"
                        variant="primary"
                        onClick={() => {
                          setUpdateActionError(null);
                          void window.api.update
                            .installUpdate()
                            .catch((error: unknown) => {
                              const classified = toAppError(error);
                              setUpdateActionError({
                                message: extractIpcErrorMessage(error),
                                code: classified?.code,
                              });
                            });
                        }}
                        data-testid="settings-update-install-now"
                      >
                        {resolvePlatformText(
                          {
                            default: updateState.installPending
                              ? 'Restart now'
                              : 'Restart to update',
                            linux: linuxCopy.installed.relaunchNow,
                          },
                          window.localPlatform,
                        )}
                      </Button>
                    </>
                  }
                />
              )}
            <ErrorBanner
              errorSource="settings-update-action"
              error={
                updateActionError?.message ??
                (updateState.info?.installedByPackageManager
                  ? updateState.message
                  : undefined)
              }
              displayErrorCode={updateActionError?.code}
              testId="settings-update-action-error"
            />
            {releaseNotesEnabled && whatsNewEntry && (
              <SettingsButtonRow
                label="What's new"
                description="See the highlights for this release."
                trailing="open"
                onClick={(): void => openReleaseHighlights(whatsNewEntry)}
                data-testid="settings-canopy-whats-new"
              />
            )}
            {/* Shows only once a tip has been dismissed. */}
            <ShowTipsAgainRow />
          </SettingsGroup>
        </SettingsSection>
        <LegalNoticesSections />

        {versionPickerOpen && targetedUpdatesEnabled && (
          <DialogModal
            onClose={(): void => {
              if (!versionLoading && !targetUpdatePending) {
                setVersionPickerOpen(false);
                setSelectedDowngrade(null);
              }
            }}
            title="Select version"
            titleId="settings-update-version-picker-title"
            maxWidth="lg"
            headerBorder={false}
            footer={
              <Button
                size="compact"
                variant="secondary"
                onClick={(): void => setVersionPickerOpen(false)}
                disabled={targetUpdatePending}
                data-testid="settings-update-version-close"
              >
                Close
              </Button>
            }
            dataTestId="settings-update-version-picker-modal"
            overlayClassName="z-modal"
          >
            <Stack gap="group" data-testid="settings-update-version-picker">
              <form
                className="flex gap-2"
                onSubmit={(event): void => {
                  event.preventDefault();
                  void loadTargetVersions();
                }}
              >
                <SearchField
                  size="sm"
                  value={versionSearch}
                  onValueChange={setVersionSearch}
                  placeholder="Search releases"
                  aria-label="Search releases"
                  className="flex-1"
                  data-testid="settings-update-version-search-input"
                />
                <Button
                  size="compact"
                  type="submit"
                  disabled={versionLoading}
                  data-testid="settings-update-version-search"
                >
                  Search
                </Button>
              </form>

              <ErrorBanner
                errorSource="canopy-tab-version"
                className=""
                error={versionError}
              />

              <Surface variant="outline" className="overflow-hidden">
                <div
                  className="max-h-80 overflow-y-auto p-1"
                  data-testid="settings-update-version-list"
                >
                  {versionItems.length === 0 && !versionLoading ? (
                    <p
                      className="px-4 py-6 text-center text-s fg-secondary"
                      data-testid="settings-update-version-empty"
                    >
                      No matching releases.
                    </p>
                  ) : (
                    versionItems.map((item) => (
                      <PickerOption
                        key={item.tag}
                        onClick={(): void => handleSelectTargetVersion(item)}
                        disabled={targetUpdatePending}
                        data-testid="settings-update-version-option"
                        data-tag={item.tag}
                        data-relation={item.relation ?? 'upgrade'}
                      >
                        <PickerOptionContent>
                          <PickerOptionLabel>{item.version}</PickerOptionLabel>
                          <PickerOptionDescription>
                            {item.tag}
                            {item.releaseDate
                              ? ` - ${new Date(item.releaseDate).toLocaleDateString()}`
                              : ''}
                          </PickerOptionDescription>
                        </PickerOptionContent>
                        {item.relation && item.relation !== 'upgrade' && (
                          <Badge
                            tone={
                              item.relation === 'downgrade'
                                ? 'warning'
                                : 'neutral'
                            }
                          >
                            {item.relation === 'downgrade'
                              ? 'Downgrade'
                              : 'Current'}
                          </Badge>
                        )}
                      </PickerOption>
                    ))
                  )}
                </div>
              </Surface>

              <div>
                <Button
                  size="compact"
                  onClick={(): void => {
                    void loadTargetVersions({
                      cursor: versionCursor,
                      append: true,
                    });
                  }}
                  disabled={!versionCursor || versionLoading}
                  data-testid="settings-update-version-load-more"
                >
                  <BusyLabel busy={versionLoading}>Load more</BusyLabel>
                </Button>
              </div>
            </Stack>
          </DialogModal>
        )}

        {selectedDowngrade && targetedUpdatesEnabled && (
          <ConfirmDialog
            title="Install older version?"
            message={
              <span data-testid="settings-update-downgrade-confirmation">
                Downgrading to {selectedDowngrade.version} may make{' '}
                {brandText.appName} unusable. Proceed at your own risk.
              </span>
            }
            confirmLabel="Install older version"
            busyLabel="Starting…"
            busy={targetUpdatePending}
            errorMessage={versionError}
            // The version banner records this failure.
            errorRecordingDisabled
            destructive
            onConfirm={(): void => {
              void startTargetUpdate(selectedDowngrade);
            }}
            onCancel={(): void => setSelectedDowngrade(null)}
            dataTestId="settings-update-downgrade-modal"
            confirmTestId="settings-update-downgrade-proceed"
            cancelTestId="settings-update-downgrade-cancel"
          />
        )}
      </SettingsPage>
    );
  }

  // The `device` view: this computer's rows for the Advanced page, with the
  // data folder notice and its dialogs. A fragment, so it joins that page.
  return (
    <>
      {dataDirStatus?.source === 'fallback' && (
        <Notice
          intent="attention"
          data-testid="settings-data-dir-fallback-notice"
          title="Using an existing data folder from a previous install."
          detail={
            <p>
              Switching creates an empty primary data folder and restarts{' '}
              {brandText.appName}. Existing projects are not moved. The restart
              lets {brandText.appName} pick up the new folder.
            </p>
          }
          actions={
            <NoticeButton
              variant="primary"
              onClick={(): void => setDataDirPromptOpen(true)}
              disabled={dataDirPending}
              data-testid="settings-data-dir-create-primary"
            >
              Use primary folder
            </NoticeButton>
          }
        >
          {brandText.appName} is storing local data in{' '}
          <InlineCode>{dataDirStatus.path}</InlineCode> because the primary
          folder is not present.
        </Notice>
      )}

      <ErrorBanner
        errorSource="settings-data-dir-error"
        className=""
        testId="settings-data-dir-error"
        error={
          dataDirError
            ? "Couldn't create the primary data folder. Try again."
            : null
        }
        {...(dataDirError ? { details: dataDirError } : {})}
      />

      {dataDirMessage && (
        <Notice
          intent="positive"
          data-testid="settings-data-dir-primary-created"
        >
          {dataDirMessage}
        </Notice>
      )}

      <SettingsSection title="This computer">
        <SettingsGroup>
          <LaunchAtLoginSection />
          <ImportProjectsRow />
        </SettingsGroup>
      </SettingsSection>

      {dataDirPromptOpen && dataDirStatus?.source === 'fallback' && (
        <ConfirmDialog
          title="Use primary data folder?"
          message={
            <Stack gap="item">
              <p>
                This creates a new default primary data folder at{' '}
                <InlineCode>{dataDirStatus.allCandidates[0]}</InlineCode>, then
                restarts {brandText.appName}.
              </p>
              <p className="font-medium fg-primary">
                Projects will not be transitioned.
              </p>
              <p className="text-xs">
                Existing data will remain in{' '}
                <InlineCode>{dataDirStatus.path}</InlineCode>.
              </p>
            </Stack>
          }
          confirmLabel="Create and restart"
          busyLabel="Creating…"
          busy={dataDirPending}
          errorMessage={dataDirError}
          // The banner above records this failure.
          errorRecordingDisabled
          onConfirm={(): void => {
            void handleCreatePrimaryDataDir();
          }}
          onCancel={(): void => setDataDirPromptOpen(false)}
          dataTestId="settings-data-dir-confirm-modal"
          confirmTestId="settings-data-dir-confirm-create"
          cancelTestId="settings-data-dir-confirm-cancel"
        />
      )}

      {/* While the data folder is created and the app restarts, the loading
          screen covers the whole window on the shared window page: nothing
          behind it takes a press or focus, and Escape cannot close Settings
          underneath it. */}
      <WindowPage
        open={dataDirSplashVisible}
        onClose={noop}
        aria-label={`Restarting ${brandText.appName}`}
        dataTestId="data-dir-restart-screen"
      >
        <AppLoadingScreen />
      </WindowPage>
    </>
  );
}

/** The About page (`legal` section): {@link CanopyTab} in its `about` view. */
export function AboutTab(): JSX.Element {
  return <CanopyTab view="about" />;
}

/** This computer's rows on the Advanced page: {@link CanopyTab}'s `device` view. */
export function DeviceSettingsSections(): JSX.Element {
  return <CanopyTab view="device" />;
}
