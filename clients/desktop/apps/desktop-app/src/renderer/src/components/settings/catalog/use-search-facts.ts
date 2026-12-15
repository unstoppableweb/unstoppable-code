import { useEffect, useMemo, useState } from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import { isVoiceDictationPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { PreferencesData } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { STEER_BY_DEFAULT_EXPERIMENT } from '@canopy/protocol/experiments';
import {
  CLIENT_FEATURE_FLAGS,
  type ClientFeatureFlagKey,
} from '@canopy/protocol/feature-flags';
import { useClaudeMods } from '@canopy/ui-app/capability';
import { desktopMemorySyncClient } from '@/client/ipc-local-memory-client';
import { useBotAlwaysAllowSettingShown } from '@/components/bots/useBotAlwaysAllowSettingShown';
import { isDesktopSharedSidebarEnabled } from '@/components/sidebar/desktop-shared-sidebar-flag';
import { useAiCreditsAvailability } from '@/hooks/useAiCreditsAvailability';
import { useCanopyOrgProjectsEnabled } from '@/hooks/useCanopyOrgProjectsEnabled';
import { useDesktopSharedArtifactsEnabled } from '@/hooks/useDesktopSharedArtifactsHost';
import { getBrandHostedServicesUrl } from '@/lib/brand';
import { useClaudeTuiChatsEnabled } from '@/lib/claude-tui-chats';
import { useTelemetrySharingAvailable } from '@/lib/cloud-account';
import { localPlatform } from '@/lib/local-platform';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  ensureLabsExperimentsSubscription,
  useLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import {
  creditsModelRowShown,
  defaultThinkingRowShown,
} from '../default-model-selection';
import { useHostedAccountSignedIn } from '../hosted/hosted-account-signed-in';
import {
  labsExperimentConfirmedListed,
  listedLabsExperiments,
} from '../hosted/labs-experiment-listing';
import { launchAtLoginRendererPlatform } from '../launch-at-login-platform';
import { useTipsToShowAgain } from '../show-tips-again';
import { useOfferedProviders } from '../useProviderConnections';
import type { SettingsSearchFacts } from './types';

/** Labs choices with rows of their own, outside the Labs box. */
const LABS_OWN_ROW_IDS = ['sidebar'] as const;

const NO_IDS: ReadonlySet<string> = new Set();

/** A feature flag, read as the rows it gates read it. */
function useFlag(key: ClientFeatureFlagKey): boolean {
  return useFeatureFlagsStore((state) => state.isEnabled(key));
}

/** What a one-time read answered, or null until it has. */
function useRead<T>(read: () => Promise<T>): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    let current = true;
    read()
      .then((next) => {
        if (current) setValue(next);
      })
      .catch((error: unknown) => {
        // Unread: the entries that depend on it stay out of search.
        reportClientAppError(error);
      });
    return (): void => {
      current = false;
    };
  }, [read]);
  return value;
}

function readStoredPreferences(): Promise<PreferencesData> {
  return window.api.loadPreferences({ view: 'persisted' });
}

function readOpenInAppIds(): Promise<ReadonlySet<string>> {
  return window.api
    .detectApps()
    .then((apps) => new Set(apps.map((app) => app.id)));
}

function readMemorySyncSwitchShown(): Promise<boolean> {
  // `MemorySyncSettings` draws the switch unless sync is not offered or the
  // person is signed out of it.
  return desktopMemorySyncClient
    .state()
    .then(
      (state) =>
        state.availability !== 'not_offered' &&
        state.availability !== 'signed_out',
    );
}

/**
 * The facts Settings search filters its entries by, each read through the
 * hook or predicate that renders the rows it stands for. Mounted only while
 * a search is under way: several of them read from main.
 */
export function useSettingsSearchFacts(): SettingsSearchFacts {
  const digests = useFlag(CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key);
  const orgProjects = useCanopyOrgProjectsEnabled();
  const ledger = useFlag(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key);
  const learnFromChats = useFlag(
    CLIENT_FEATURE_FLAGS.canopyDesktopMemoryLearnFromChats.key,
  );
  const claudeTuiWorkers = useFlag(
    CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key,
  );
  const hostedAccount = useHostedAccountSignedIn();
  const capabilities = useOptionalCanopyClient()?.capabilities;
  const sharedArtifacts = useDesktopSharedArtifactsEnabled();
  const claudeTuiChats = useClaudeTuiChatsEnabled();
  const claudeMods = useClaudeMods().state?.enabled === true;
  const tips = useTipsToShowAgain();
  const telemetrySharing = useTelemetrySharingAvailable();
  const remoteSignedIn = useRemoteControlStore(
    (store) => store.hydrated && store.state.signedIn,
  );
  const localWindow = useRemoteControlStore(
    (store) => store.context.mode === 'local',
  );
  const { offered } = useOfferedProviders();
  const credits = useAiCreditsAvailability();
  const prefs = useRead(readStoredPreferences);
  const openInApps = useRead(readOpenInAppIds);
  const memorySync = useRead(readMemorySyncSwitchShown);
  const snapshot = useLabsExperimentsStore((state) => state.snapshot);
  const steerByDefault = useLabsExperimentEnabled(
    STEER_BY_DEFAULT_EXPERIMENT.id,
  );
  const bots = useBotAlwaysAllowSettingShown();
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
  const labs = useMemo((): ReadonlySet<string> => {
    if (snapshot?.ready !== true) return NO_IDS;
    return new Set([
      ...listedLabsExperiments(snapshot).map((entry) => entry.id),
      ...LABS_OWN_ROW_IDS.filter((id) =>
        labsExperimentConfirmedListed(snapshot, id),
      ),
    ]);
  }, [snapshot]);

  return {
    hostedAccount,
    digests,
    installUpdateEmails: capabilities?.installUpdateEmails === true,
    // An approximation: the row's real visibility comes from its server
    // read, which search cannot see. Shared artifacts on is the same flag
    // that read checks, so the two agree unless the read fails or differs.
    artifactShareEmails:
      capabilities?.artifactShareEmails === true && sharedArtifacts,
    orgProjects,
    ledger,
    learnFromChats,
    codeGraph: true,
    claudeTuiChats,
    claudeTuiWorkers,
    claudeMods: capabilities?.claudeModAdmission === true && claudeMods,
    macOS: window.platform === 'darwin',
    dictation: isVoiceDictationPlatform(localPlatform()),
    // Read aloud and voice mode ship on every desktop (CAN-8467).
    voice: true,
    launchAtLogin: launchAtLoginRendererPlatform() !== 'linux',
    tips: tips.ready && tips.retired,
    telemetrySharing,
    hostedServicesLink: getBrandHostedServicesUrl() !== null,
    remoteSignedIn,
    oneWindow: localWindow && isDesktopSharedSidebarEnabled(),
    providers: offered,
    defaultThinking: prefs !== null && defaultThinkingRowShown(prefs),
    creditsModel:
      prefs !== null && creditsModelRowShown(prefs, credits.eligible),
    memorySync: memorySync === true,
    steerByDefault,
    bots,
    labs,
    openInApps: openInApps ?? NO_IDS,
  };
}
