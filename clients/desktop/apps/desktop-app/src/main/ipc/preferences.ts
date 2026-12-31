import { assertWindowPress } from '../lib/window-press';
import { CONFIG_GRANTS } from '@canopy/protocol/canopy-core/core/config/operations';
import { agentProcessIdleTimeoutMinutes } from '@canopy/desktop-shared/lib/agent-idle-timeout';
import {
  applyPreferenceSaveRules,
  mergeUsageDataPatch,
  type PreferenceSaveRefusedKey,
} from '@canopy/protocol/canopy-core/core';
import {
  applyOnboardingTipsUpdate,
  CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID,
  normalizeOnboardingTipDismissals,
  parseOnboardingTipsState,
  parseOnboardingTipsUpdate,
  type OnboardingTipDismissals,
  type OnboardingTipsState,
} from '@canopy/protocol/onboarding-tips';
import {
  parseSuggestionsState,
  type SuggestionsState,
} from '@canopy/protocol/suggestions';
import type {
  MessagingChannelListeningPreferences,
  MessagingChannelListeningRequest,
} from '@canopy/protocol/messaging-channels';
import { setMessagingChannelListening } from '../lib/messaging-channel-listening';
import type { DataSharingOptInResult } from '@canopy/desktop-shared/types';
import { enableTelemetrySharingForFeatureInDaemon } from '../lib/daemon-telemetry-sharing-route';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { getMainWindow } from '../lib/main-window-focus';
import { sendToWindow } from '../lib/window-send';
import { notifyManagedDelegationLifetimePreferencesChanged } from '../agents/delegation/lifetime-status';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import { personalCatalogPreferenceChanged } from '../services/personal-catalog-sync-host';
import { ACCOUNT_PROXY_PREFERENCE_KEYS } from '../account-proxy/preference-commits';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createDirectoryDurably,
  writeFileAtomically,
  type AdmittedWriterTarget,
} from '../lib/atomic-file';
import { nativeTheme, shell } from 'electron';
import { isCuratedCatalogKey } from '@canopy/protocol/plugin-catalog';
import {
  IPC_CHANNELS,
  isOllamaModel,
  type PreferencesData,
  type PreferencesSavePatch,
  type PreferencesLoadResult,
  type PreferencesSaveResult,
  type PreferencesProjectionOptions,
  type SetApprovalDefaultPreferenceRequest,
  type SetPipelineDisabledPreferenceRequest,
} from '@canopy/desktop-shared/types';
import {
  DATA_DIR_ADOPTION_MARKER_FILENAME,
  getPrimaryBrandDataDir,
  getResolvedCanopyDataDir,
} from '@canopy/execution-engine/canopy-paths';
import {
  acknowledgePreferencesLoadError,
  arePreferencesUnconfirmed,
  readLatestPreferencesFile,
  projectPreferencesForRuntime,
  peekPreferencesLoadError,
  readPreferencesFile,
  readPreferencesFileForRenderer,
  updatePreferencesFile,
  updatePreferencesFileWithPrevious,
} from '../lib/preferences-store';
import { normalizeProviderDefaults } from '@canopy/desktop-shared/node/preferences/model-normalizers';
import { validateId } from '../lib/validation';
import { pluginSelectionsEqual } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { bumpGlobalPluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import {
  normalizeManagedDelegationLifetimeLimit,
  normalizeManagedDelegationMaxConcurrent,
  normalizeManagedDelegationMaxDepth,
} from '@canopy/protocol/delegation/discovery';
import {
  selectDaemonDelegationControl,
  updateDelegationPolicyInDaemon,
} from '../canopy-runtime/daemon-delegation-control-route';
import { isDaemonControlFallback } from '../canopy-runtime/core-managed-delegation-adapter';
import { commitDelegationPolicyIntent } from '../agents/delegation/lifecycle';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { updatePerformanceLimitsFromPreferences } from '../lib/performance-limits';
import { setAppAdvisorProjectAgentAccess } from '../lib/app-advisor-project-agent-access';
import { applyOneWindowChoice } from '../lib/one-window-switch';
import {
  isRemoteBridgeSender,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import {
  electronPreferenceNativeEffects,
  type PreferenceNativeEffects,
} from '../lib/preference-native-effects';
import {
  applyImmediateHostEffects,
  applyCommittedUsageData,
  applySettledHostEffects,
  commitChanged,
  commitTouches,
  committedPreferencesSequence,
  registerPreferenceCommitHost,
  type ForeignPreferenceCommitChange,
  type PreferenceCommitChange,
  type PreferenceCommitEffectInput,
  type PreferenceCommitHost,
} from '../lib/preference-commit-effects';
import { nativeCrashAnnotation } from '../lib/native-crash-policy';
import { getMemoryDiagnosticsService } from '../memory-diagnostics';
import { getBrowserService } from '../browser/browser-service-registry';
import { registerIpcHandler } from './register';
import { getRendererCodeCacheSchemeStatus } from '../renderer-origin/renderer-code-cache-scheme-status';
import { correctRefusedFocusShortcut } from './global-focus-shortcut';
import { broadcastPreferencesSynced } from '../lib/preferences-broadcast';
import { applyUiZoomToAllWindows, uiScaleToZoomFactor } from '../lib/ui-zoom';
import { updateSuggestionsPreferences } from '../lib/suggestions-preferences';
import {
  getCodeGraphPreferencesSnapshot,
  reconcileCodeGraphAvailability,
  setCodeGraphPreferences,
} from '../lib/code-graph-availability';
import { getNativeThemeSource } from '../lib/window-material';
import {
  beginPendingApprovalDefaultWrite,
  lessPermissiveApprovalMode,
} from '../lib/approval-mode-resolution';
import { isApprovalMode } from '@canopy/desktop-shared/lib/approval-engine';
import {
  APPROVAL_DEFAULT_SURFACES,
  isApprovalDefaultSurface,
  type ApprovalDefaults,
} from '@canopy/desktop-shared/types';
import { recordOnboardingProfileTelemetry } from '../lib/desktop-telemetry';
import { syncOnboardingProfilePreferences } from '../services/onboarding-profile-sync-service';
import { assertMemoryPathContained } from '@canopy/memory-store/memory-files';
import { replicaAwareLocalMemoryScopeDir } from '../memory/local/scope-resolver';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveManagedDelegationMode } from '../agents/delegation/gate';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import {
  detachedWorkCallback,
  trackDetachedWork,
} from '@canopy/desktop-shared/node/lib/detached-work';

const STORED_PIPELINE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const DATA_DIR_ADOPTION_MARKER_WRITER: AdmittedWriterTarget = {
  namespace: 'data_dir_adoption_marker',
  writer: 'electron_main',
  module: 'main/ipc/preferences',
};
const CODE_GRAPH_RECONCILIATION_RETRY_DELAYS_MS = [1_000, 5_000, 30_000];

let codeGraphReconciliationRetryTimer: ReturnType<typeof setTimeout> | null =
  null;
let managedDelegationRevocationIncomplete = false;
let preferencesSaveGeneration = 0;
let managedDelegationPolicyGeneration = 0;
let latestManagedDelegationPolicyCompletion: Promise<void> = Promise.resolve();

interface PendingManagedDelegationPolicyUpdate {
  mode: ReturnType<typeof resolveManagedDelegationMode>;
  generation: number;
  completion: Promise<void>;
}

type ManagedDelegationPolicyDelivery = Parameters<
  typeof updateDelegationPolicyInDaemon
>[0];

const MAX_MANAGED_DELEGATION_POLICY_RECONCILE_ATTEMPTS = 12;

let unsyncedManagedDelegationPolicy: ManagedDelegationPolicyDelivery = {};
let unsyncedManagedDelegationPolicyEpoch = 0;
let managedDelegationPolicyReconcileTimer: ReturnType<
  typeof setTimeout
> | null = null;

function clearManagedDelegationPolicyReconcileTimer(): void {
  if (managedDelegationPolicyReconcileTimer !== null) {
    clearTimeout(managedDelegationPolicyReconcileTimer);
    managedDelegationPolicyReconcileTimer = null;
  }
}

function retainUnsyncedManagedDelegationPolicy(
  update: ManagedDelegationPolicyDelivery,
): void {
  unsyncedManagedDelegationPolicy = {
    ...unsyncedManagedDelegationPolicy,
    ...update,
  };
  unsyncedManagedDelegationPolicyEpoch += 1;
  scheduleManagedDelegationPolicyReconcile();
}

function scheduleManagedDelegationPolicyReconcile(
  delayMs = 1_000,
  attempt = 1,
): void {
  clearManagedDelegationPolicyReconcileTimer();
  if (attempt > MAX_MANAGED_DELEGATION_POLICY_RECONCILE_ATTEMPTS) {
    logMainProcessWarn(
      '[preferences] Managed delegation policy reconciliation gave up; the next preference change retries it',
    );
    const retained = unsyncedManagedDelegationPolicy;
    if (Object.keys(retained).length > 0)
      void import('../agents/delegation/service')
        .then(({ settleManagedDelegationPolicyUpdate }) =>
          settleManagedDelegationPolicyUpdate(retained),
        )
        .catch((error: unknown) => {
          logMainProcessWarn(
            '[preferences] Managed delegation policy in-process backstop failed',
            error,
          );
        });
    return;
  }
  managedDelegationPolicyReconcileTimer = setTimeout(() => {
    managedDelegationPolicyReconcileTimer = null;
    const epoch = unsyncedManagedDelegationPolicyEpoch;
    const snapshot = unsyncedManagedDelegationPolicy;
    const generation = managedDelegationPolicyGeneration;
    void updateDelegationPolicyInDaemon(snapshot)
      .then(
        () => undefined,
        async (error: unknown) => {
          if (!isDaemonControlFallback(error, { repeatable: true }))
            throw error;
          const { settleManagedDelegationPolicyUpdate } =
            await import('../agents/delegation/service');
          await settleManagedDelegationPolicyUpdate(snapshot);
        },
      )
      .then(
        () => {
          if (epoch === unsyncedManagedDelegationPolicyEpoch) {
            unsyncedManagedDelegationPolicy = {};
          }
          if (generation === managedDelegationPolicyGeneration) {
            managedDelegationRevocationIncomplete = false;
          }
        },
        (error: unknown) => {
          logMainProcessWarn(
            '[preferences] Managed delegation policy reconciliation retry failed',
            error,
          );
          scheduleManagedDelegationPolicyReconcile(
            Math.min(delayMs * 2, 30_000),
            attempt + 1,
          );
        },
      );
  }, delayMs);
  managedDelegationPolicyReconcileTimer.unref?.();
}

function deliverManagedDelegationPolicy(
  update: ManagedDelegationPolicyDelivery,
): Promise<void> {
  if (!selectDaemonDelegationControl()) {
    return import('../agents/delegation/service').then(
      async ({ settleManagedDelegationPolicyUpdate }) => {
        await settleManagedDelegationPolicyUpdate(update);
      },
    );
  }
  const delivery = { ...unsyncedManagedDelegationPolicy, ...update };
  const epoch = unsyncedManagedDelegationPolicyEpoch;
  return updateDelegationPolicyInDaemon(delivery)
    .then(
      () => undefined,
      async (error: unknown) => {
        if (!isDaemonControlFallback(error, { repeatable: true })) throw error;
        const { settleManagedDelegationPolicyUpdate } =
          await import('../agents/delegation/service');
        await settleManagedDelegationPolicyUpdate(delivery);
      },
    )
    .then(
      () => {
        if (epoch === unsyncedManagedDelegationPolicyEpoch) {
          unsyncedManagedDelegationPolicy = {};
          clearManagedDelegationPolicyReconcileTimer();
        }
      },
      (error: unknown) => {
        retainUnsyncedManagedDelegationPolicy(delivery);
        throw error;
      },
    );
}

function beginManagedDelegationPolicyUpdate(
  commit: PreferenceCommitEffectInput,
): PendingManagedDelegationPolicyUpdate | undefined {
  const normalized = commit.next;
  const maxDepth = commitTouches(commit, ['managedDelegationMaxDepth'])
    ? normalizeManagedDelegationMaxDepth(normalized.managedDelegationMaxDepth)
    : undefined;
  const maxConcurrent = commitTouches(commit, [
    'managedDelegationMaxConcurrent',
  ])
    ? normalizeManagedDelegationMaxConcurrent(
        normalized.managedDelegationMaxConcurrent,
      )
    : undefined;
  const lifetimeLimit = commitTouches(commit, [
    'managedDelegationLifetimeLimit',
  ])
    ? normalizeManagedDelegationLifetimeLimit(
        normalized.managedDelegationLifetimeLimit,
      )
    : undefined;
  const touchesMode = commitTouches(commit, ['managedDelegationMode']);
  const mode = touchesMode
    ? resolveManagedDelegationMode(normalized.managedDelegationMode)
    : undefined;
  if (
    maxDepth === undefined &&
    maxConcurrent === undefined &&
    lifetimeLimit === undefined &&
    mode === undefined
  ) {
    return undefined;
  }
  const update: ManagedDelegationPolicyDelivery = {
    ...(mode !== undefined ? { mode } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
    ...(lifetimeLimit !== undefined ? { lifetimeLimit } : {}),
  };
  commitDelegationPolicyIntent(update);
  if (mode === undefined) {
    void deliverManagedDelegationPolicy(update).catch((error: unknown) => {
      logMainProcessWarn(
        '[preferences] Managed delegation policy update failed; reconciliation will retry',
        error,
      );
    });
    return undefined;
  }
  const generation = ++managedDelegationPolicyGeneration;
  const completion = deliverManagedDelegationPolicy(update).then(
    () => {
      if (generation === managedDelegationPolicyGeneration) {
        managedDelegationRevocationIncomplete = false;
      }
    },
    (error: unknown) => {
      if (generation === managedDelegationPolicyGeneration) {
        managedDelegationRevocationIncomplete = mode === 'off';
      }
      logMainProcessWarn(
        '[preferences] Managed delegation revocation failed; reconciliation will retry',
        error,
      );
    },
  );
  latestManagedDelegationPolicyCompletion = completion;
  return { mode, generation, completion };
}

function preferencesSaveResult(
  normalized: PreferencesData,
): PreferencesSaveResult {
  const runtime = projectPreferencesForRuntime(normalized);
  return {
    ...runtime,
    repeatTaskAutomationSuggestionsEnabled: runtime.suggestions.enabled,
    managedDelegationMode: resolveManagedDelegationMode(
      runtime.managedDelegationMode,
    ),
    __managedDelegationRevocationIncomplete:
      managedDelegationRevocationIncomplete,
  };
}

export function broadcastCommittedPreferences(
  normalized: PreferencesData,
): void {
  ++preferencesSaveGeneration;
  broadcastPreferencesSynced(preferencesSaveResult(normalized));
}

async function latestPreferencesSaveResult(): Promise<PreferencesSaveResult> {
  for (;;) {
    const observedSaveGeneration = preferencesSaveGeneration;
    const observedPolicyGeneration = managedDelegationPolicyGeneration;
    const policyCompletion = latestManagedDelegationPolicyCompletion;
    await policyCompletion;
    const latestPreferences = await readLatestPreferencesFile();
    if (
      observedSaveGeneration === preferencesSaveGeneration &&
      observedPolicyGeneration === managedDelegationPolicyGeneration &&
      policyCompletion === latestManagedDelegationPolicyCompletion
    ) {
      return preferencesSaveResult(latestPreferences);
    }
  }
}

let registeredNativeEffects: PreferenceNativeEffects | null = null;

function nativeEffects(): PreferenceNativeEffects {
  return registeredNativeEffects ?? electronPreferenceNativeEffects;
}

function commitHost(): PreferenceCommitHost {
  return {
    native: nativeEffects(),
    correctFocusShortcut: correctRefusedFocusShortcut,
    applyCommitOrdered: (commit) => {
      applyCommittedPreferenceValues(commit.next);
      resumeCrashReportsAfterOptIn(
        commit.changedKeys.has('usageData') &&
          !commit.previous.usageData.errorReports,
        commit.next,
      );
    },
    applyCommitEffects: applyForeignCommitEffects,
  };
}

function resumeCrashReportsAfterOptIn(
  optedIn: boolean,
  committed: Readonly<PreferencesData>,
): void {
  if (optedIn && committed.usageData.errorReports)
    nativeCrashAnnotation.resumeAfterOptIn();
}

async function applyForeignCommitEffects(
  commit: ForeignPreferenceCommitChange,
): Promise<void> {
  const pendingManagedDelegationPolicyUpdate = beginCommitEffects(commit);
  if (pendingManagedDelegationPolicyUpdate) ++preferencesSaveGeneration;
  else broadcastCommittedPreferences(commit.next);
  try {
    await applyCommitConnectionEffects(commit, changedValues(commit));
  } catch (error) {
    logMainProcessWarn(
      '[preferences] Provider effects failed after a foreign preference commit',
      error,
    );
  }
  if (commitTouches(commit, ['codeGraph'])) {
    const previousCodeGraph = getCodeGraphPreferencesSnapshot();
    setCodeGraphPreferences(commit.next.codeGraph);
    if (
      commit.next.codeGraph !== undefined &&
      !hasSameEffectiveCodeGraphPreference(
        previousCodeGraph,
        commit.next.codeGraph,
      )
    )
      await reconcileCommittedCodeGraph();
  }
  try {
    await applyCommitSideEffects(commit, pendingManagedDelegationPolicyUpdate);
  } finally {
    if (
      pendingManagedDelegationPolicyUpdate?.generation ===
      managedDelegationPolicyGeneration
    )
      broadcastPreferencesSynced(await latestPreferencesSaveResult());
  }
}

function changedValues(
  commit: ForeignPreferenceCommitChange,
): Partial<PreferencesData> {
  const values: Partial<PreferencesData> = { ...commit.next };
  for (const key of Object.keys(values)) {
    if (!commit.changedKeys.has(key)) Reflect.deleteProperty(values, key);
  }
  return values;
}

function sameJson(previous: unknown, next: unknown): boolean {
  return JSON.stringify(previous) === JSON.stringify(next);
}

function beginCommitEffects(
  commit: PreferenceCommitChange,
): PendingManagedDelegationPolicyUpdate | undefined {
  const pendingManagedDelegationPolicyUpdate =
    beginManagedDelegationPolicyUpdate(commit);
  if (commitTouches(commit, ['managedDelegationLifetimeLimit']))
    notifyManagedDelegationLifetimePreferencesChanged();
  if (commitChanged(commit, 'personalWorkspaceCatalogSync')) {
    trackDetachedWork(() =>
      (async (): Promise<void> => {
        try {
          await personalCatalogPreferenceChanged();
        } catch (error) {
          logMainProcessWarn(
            '[preferences] Personal catalog follow-up failed after preference commit',
            error,
          );
        }
      })(),
    );
  }
  return pendingManagedDelegationPolicyUpdate;
}

async function applyCommitConnectionEffects(
  commit: PreferenceCommitChange,
  named: Partial<PreferencesData>,
): Promise<void> {
  const { previous, next } = commit;
  if (
    commitChanged(commit, 'copilotEnabled') ||
    commitChanged(commit, 'copilotAccount', sameJson)
  ) {
    const { revokeCopilotRuntimes } = await import('../copilot/connection');
    await revokeCopilotRuntimes();
    broadcastModelRegistryUpdated();
  }
  if (ACCOUNT_PROXY_PREFERENCE_KEYS.some((key) => commitChanged(commit, key))) {
    const { notifyAccountProxyPreferencesChanged } =
      await import('./account-proxy');
    notifyAccountProxyPreferencesChanged();
  }
  if (commitChanged(commit, 'opencodeEnabled')) {
    const { handleOpenCodeEnabledCommitted } =
      await import('../opencode/connection');
    if (await handleOpenCodeEnabledCommitted(next.opencodeEnabled === true))
      broadcastModelRegistryUpdated();
  }
  if (
    commitTouches(commit, ['globalPluginSelections']) &&
    commitChanged(commit, 'globalPluginSelections', pluginSelectionsEqual)
  ) {
    bumpGlobalPluginDefaultsRevision();
    notifyDesktopInventoryChanged(['installed_items']);
  }
  recordOnboardingProfileTelemetry({ previous, next });
  try {
    await syncOnboardingProfilePreferences(next, named);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('Failed to sync onboarding profile to the cloud:', error);
  }
}

function applyCommittedPreferenceValues(
  committed: Readonly<PreferencesData>,
): void {
  getMemoryDiagnosticsService().setEnabled(committed.memoryDiagnosticsEnabled);
  setAppAdvisorProjectAgentAccess(committed.appAdvisorProjectAgentAccess);
}

function cancelCodeGraphReconciliationRetry(): void {
  if (codeGraphReconciliationRetryTimer !== null) {
    clearTimeout(codeGraphReconciliationRetryTimer);
    codeGraphReconciliationRetryTimer = null;
  }
}

function scheduleCodeGraphReconciliationRetry(attempt = 0): void {
  if (
    codeGraphReconciliationRetryTimer !== null ||
    attempt >= CODE_GRAPH_RECONCILIATION_RETRY_DELAYS_MS.length
  ) {
    return;
  }

  codeGraphReconciliationRetryTimer = setTimeout(
    detachedWorkCallback(() => {
      codeGraphReconciliationRetryTimer = null;
      return reconcileCodeGraphAvailability().catch((error) => {
        // eslint-disable-next-line no-console
        console.error('Failed to retry Code Graph availability:', error);
        scheduleCodeGraphReconciliationRetry(attempt + 1);
      });
    }),
    CODE_GRAPH_RECONCILIATION_RETRY_DELAYS_MS[attempt],
  );
  codeGraphReconciliationRetryTimer.unref?.();
}

function getCreatedPrimaryDataDirStatus(): ReturnType<
  typeof getResolvedCanopyDataDir
> {
  const current = getResolvedCanopyDataDir();
  if (current.source === 'override' || current.source === 'primary') {
    return current;
  }

  return {
    ...current,
    path: getPrimaryBrandDataDir(),
    source: 'primary',
  };
}

export { readPreferencesFile } from '../lib/preferences-store';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validatePipelinePreferenceId(id: string): void {
  if (id.startsWith('curated:')) {
    if (!isCuratedCatalogKey(id.slice('curated:'.length))) {
      throw new Error('Invalid curated pipeline id.');
    }
    return;
  }

  const sharedMatch = /^shared:([^:]+):([^:]+)$/.exec(id);
  if (sharedMatch) {
    validateId(sharedMatch[1], 'pipeline server id');
    if (!STORED_PIPELINE_ID_PATTERN.test(sharedMatch[2])) {
      throw new Error(
        'Invalid remote pipeline id: must be alphanumeric with underscores or hyphens.',
      );
    }
    return;
  }

  if (id.startsWith('project--')) {
    const relativePath = id.slice('project--'.length);
    const segments = relativePath.split('/');
    if (
      !/\.ya?ml$/i.test(relativePath) ||
      segments.some(
        (segment) => segment === '' || segment === '.' || segment === '..',
      )
    ) {
      throw new Error('Invalid project pipeline id.');
    }
    return;
  }

  if (!STORED_PIPELINE_ID_PATTERN.test(id)) {
    throw new Error(
      'Invalid pipeline id: must be alphanumeric with underscores or hyphens.',
    );
  }
}

function normalizeSetPipelineDisabledRequest(
  value: unknown,
): SetPipelineDisabledPreferenceRequest {
  if (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.trim().length > 0 &&
    typeof value.disabled === 'boolean'
  ) {
    validatePipelinePreferenceId(value.id);
    return { id: value.id, disabled: value.disabled };
  }

  throw new Error('Invalid pipeline disabled preference request.');
}

function normalizeSetApprovalDefaultRequest(
  value: unknown,
): SetApprovalDefaultPreferenceRequest {
  if (
    isRecord(value) &&
    isApprovalDefaultSurface(value.surface) &&
    isApprovalMode(value.mode)
  ) {
    return { surface: value.surface, mode: value.mode };
  }

  throw new Error('Invalid approval default preference request.');
}

const PAIRED_COMPUTER_APPROVAL_DEFAULT_REFUSAL =
  "The default permission mode can only be made stricter from another device. To allow more, change it on the computer you're controlling.";

const PAIRED_COMPUTER_CHAT_DEFAULT_REFUSAL =
  "To change the default model, update the app on this device or change it on the computer you're controlling.";

function isLegacyChatDefaultOnlyEdit(
  stored: PreferencesData,
  patch: PreferencesSavePatch,
): boolean {
  const { defaultChatProvider, defaultChatModelByProvider } = patch;
  if (
    defaultChatProvider === undefined &&
    defaultChatModelByProvider === undefined
  )
    return false;
  if (
    'defaultWorktreeProvider' in patch ||
    'defaultWorktreeModelByProvider' in patch ||
    'taskModels' in patch
  )
    return false;
  const kept = normalizeProviderDefaults(
    {
      defaultChatProvider: stored.defaultWorktreeProvider,
      defaultChatModelByProvider: stored.defaultWorktreeModelByProvider,
    },
    'persisted',
  );
  const asked = normalizeProviderDefaults(
    {
      defaultChatProvider: defaultChatProvider ?? kept.defaultChatProvider,
      defaultChatModelByProvider:
        defaultChatModelByProvider ?? kept.defaultChatModelByProvider,
    },
    'persisted',
  );
  return (
    asked.defaultChatProvider !== kept.defaultChatProvider ||
    !sameJson(asked.defaultChatModelByProvider, kept.defaultChatModelByProvider)
  );
}

function isLegacyCodeDefaultEditOffLocal(
  stored: PreferencesData,
  patch: PreferencesSavePatch,
): boolean {
  const { defaultWorktreeProvider, defaultWorktreeModelByProvider } = patch;
  if (
    defaultWorktreeProvider === undefined &&
    defaultWorktreeModelByProvider === undefined
  )
    return false;
  if (
    'defaultChatProvider' in patch ||
    'defaultChatModelByProvider' in patch ||
    'taskModels' in patch
  )
    return false;
  const storedDefault =
    stored.defaultWorktreeModelByProvider[stored.defaultWorktreeProvider];
  if (!isOllamaModel(storedDefault?.model)) return false;
  const asked = normalizeProviderDefaults(
    {
      defaultChatProvider:
        defaultWorktreeProvider ?? stored.defaultWorktreeProvider,
      defaultChatModelByProvider:
        defaultWorktreeModelByProvider ?? stored.defaultWorktreeModelByProvider,
    },
    'persisted',
  );
  return !isOllamaModel(
    asked.defaultChatModelByProvider[asked.defaultChatProvider]?.model,
  );
}

function hasSameEffectiveCodeGraphPreference(
  left: ReturnType<typeof getCodeGraphPreferencesSnapshot>,
  right: NonNullable<PreferencesData['codeGraph']>,
): boolean {
  if (left.mode !== right.mode) {
    return false;
  }
  const leftIds = [...left.selectedWorkspaceIds].sort();
  const rightIds = [...right.selectedWorkspaceIds].sort();
  return (
    leftIds.length === rightIds.length &&
    leftIds.every((id, index) => id === rightIds[index])
  );
}

async function reconcileCommittedCodeGraph(): Promise<void> {
  try {
    await reconcileCodeGraphAvailability();
    cancelCodeGraphReconciliationRetry();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to reconcile Code Graph availability:', error);
    scheduleCodeGraphReconciliationRetry();
  }
}

function applyPreferenceSideEffects(
  normalized: PreferencesData,
  changedPreferences: Partial<PreferencesData>,
): Promise<void> {
  return applyCommitSideEffects({
    next: normalized,
    origin: 'own',
    patchKeys: new Set(Object.keys(changedPreferences)),
  });
}

async function applyCommitSideEffects(
  commit: PreferenceCommitEffectInput,
  pendingManagedDelegationPolicyUpdate?: PendingManagedDelegationPolicyUpdate,
  defaultBrowserRegistration?: Promise<unknown>,
): Promise<void> {
  const normalized = commit.next;
  const host = commitHost();
  applyImmediateHostEffects(commit, host.native);
  trackDetachedWork(() =>
    import('../agents/agent-default-model')
      .then(({ refreshCatalogAgentDefaults }) =>
        refreshCatalogAgentDefaults(
          commit.origin === 'own' ? commit.patchKeys : commit.changedKeys,
        ),
      )
      .catch(() => undefined),
  );
  getBrowserService()?.setLocalServersOnly(
    normalized.inAppBrowserLocalServersOnly === true,
  );
  updatePerformanceLimitsFromPreferences(normalized);
  const { getObservabilityService } = await import('../observability');
  getObservabilityService().setRetentionDays(normalized.auditRetentionDays);
  const { getTelemetrySyncService } =
    await import('../services/telemetry-sync-service');
  await getTelemetrySyncService().refreshScopeFromPreferences();
  const { getCodexRuntimeService } = await import('../codex/runtime-service');
  getCodexRuntimeService()
    .admin()
    .updateIdleTimeoutMinutes(agentProcessIdleTimeoutMinutes(normalized));
  if (pendingManagedDelegationPolicyUpdate)
    await pendingManagedDelegationPolicyUpdate.completion;
  await applySettledHostEffects(commit, host, defaultBrowserRegistration);
}

function rendererCodeCacheSchemeLoadFields(): Pick<
  PreferencesLoadResult,
  | '__rendererCodeCacheSchemeActive'
  | '__rendererCodeCacheSchemeFellBack'
  | '__rendererCodeCacheSchemeSwitchBackFailed'
> {
  const status = getRendererCodeCacheSchemeStatus();
  return {
    ...(status.active ? { __rendererCodeCacheSchemeActive: true } : {}),
    ...(status.fellBack ? { __rendererCodeCacheSchemeFellBack: true } : {}),
    ...(status.switchBackFailed
      ? { __rendererCodeCacheSchemeSwitchBackFailed: true }
      : {}),
  };
}

const CLAUDE_MOD_REFUSAL =
  'Claude Mod consent and the kill switch must be changed with the typed Claude Mod admission service.';

const CLAUDE_PROJECT_SERVER_REFUSAL =
  "Consent to a project's plugin servers can't be saved as a preference.";

const PREFERENCE_SAVE_REFUSALS: Record<PreferenceSaveRefusedKey, string> = {
  approvalDefaults:
    'Approval defaults must be saved with setApprovalDefaultPreference.',
  claudeModAdmissions: CLAUDE_MOD_REFUSAL,
  claudeModsDisabled: CLAUDE_MOD_REFUSAL,
  claudeProjectServerAdmissions: CLAUDE_PROJECT_SERVER_REFUSAL,
  claudeProjectServerRefusals: CLAUDE_PROJECT_SERVER_REFUSAL,
  accountProxyConnection:
    'The account proxy connection must be changed with accountProxy.connect.',
  copilotAccount:
    'The Copilot account must be changed with copilotConnection.connect.',
  cursorEnabled:
    'Cursor must be connected or disconnected with cursorConnection.connect or cursorConnection.disconnect.',
  browserSharedProfile:
    'The Shared browser profile for new tasks must be changed with browserProfiles.keepForAllTasks or browserProfiles.setSharedForNewTasks.',
};

export async function savePreferencesPatch(
  input: PreferencesSavePatch,
  options?: PreferencesProjectionOptions,
  precondition?: (latest: PreferencesData) => void,
): Promise<PreferencesSaveResult | PreferencesData> {
  const { usageData: usageDataPatch, ...otherPreferences } = input;
  const saveRules = applyPreferenceSaveRules(
    usageDataPatch
      ? { ...otherPreferences, usageData: usageDataPatch }
      : otherPreferences,
  );
  if ('refused' in saveRules)
    throw new Error(PREFERENCE_SAVE_REFUSALS[saveRules.refused]);
  let stored: Promise<PreferencesData> | undefined;
  const readStored = (): Promise<PreferencesData> =>
    (stored ??= readPreferencesFile());
  const preferences: Partial<PreferencesData> = {
    ...otherPreferences,
    ...(usageDataPatch
      ? {
          usageData: mergeUsageDataPatch(
            (await readStored()).usageData,
            usageDataPatch,
          ),
        }
      : {}),
  };
  const rendererPatch = { ...preferences };
  for (const key of saveRules.dropped)
    Reflect.deleteProperty(rendererPatch, key);
  const previousCodeGraph = getCodeGraphPreferencesSnapshot();
  const proxy = getMcpHttpProxyService();
  if (
    typeof preferences.mcpProxyPort === 'number' &&
    preferences.mcpProxyPort !== (await readStored()).mcpProxyPort
  ) {
    try {
      await proxy.assertPortAvailable(preferences.mcpProxyPort);
    } catch {
      throw new Error('MCP proxy port is already in use. Choose another port.');
    }
  }
  let defaultBrowserRegistration: Promise<unknown> | undefined;
  let sequenceAtCommit = 0;
  const {
    previous: committedPrevious,
    next: normalized,
    domainUnread,
  } = await updatePreferencesFileWithPrevious(
    (latest) => {
      sequenceAtCommit = committedPreferencesSequence();
      precondition?.(latest);
      if (usageDataPatch?.errorReports === false)
        nativeCrashAnnotation.suspendForOptOut();
      return usageDataPatch
        ? {
            ...rendererPatch,
            usageData: mergeUsageDataPatch(latest.usageData, usageDataPatch),
          }
        : rendererPatch;
    },
    (committed) => {
      applyCommittedPreferenceValues(committed);
      if (committedPreferencesSequence() === sequenceAtCommit) {
        applyOneWindowChoice(
          committed.oneWindowEnabled,
          arePreferencesUnconfirmed(),
        );
        applyCommittedUsageData(committed);
      }
      resumeCrashReportsAfterOptIn(
        usageDataPatch?.errorReports === true,
        committed,
      );
      if ('useAsSystemDefaultBrowser' in preferences) {
        defaultBrowserRegistration =
          nativeEffects().defaultBrowser.requestRegistration(
            committed.useAsSystemDefaultBrowser === true,
          );
      }
    },
    { route: 'caller', conditional: precondition !== undefined },
  );
  const saveGeneration = ++preferencesSaveGeneration;
  const commit: PreferenceCommitChange = {
    previous: committedPrevious,
    next: normalized,
    origin: 'own',
    patchKeys: new Set(Object.keys(preferences)),
  };
  const pendingManagedDelegationPolicyUpdate = beginCommitEffects(commit);
  if (committedPrevious.uiScale !== normalized.uiScale) {
    applyUiZoomToAllWindows(uiScaleToZoomFactor(normalized.uiScale));
  }
  await applyCommitConnectionEffects(commit, preferences);
  nativeTheme.themeSource = getNativeThemeSource(normalized.colorMode);
  if (domainUnread === true) {
    const unconfirmed: Pick<PreferencesSaveResult, '__preferencesUnconfirmed'> =
      { __preferencesUnconfirmed: true };
    return options?.view === 'persisted'
      ? { ...normalized, ...unconfirmed }
      : { ...preferencesSaveResult(normalized), ...unconfirmed };
  }
  setCodeGraphPreferences(normalized.codeGraph);
  if (
    !pendingManagedDelegationPolicyUpdate &&
    saveGeneration === preferencesSaveGeneration
  ) {
    broadcastPreferencesSynced(preferencesSaveResult(normalized));
  }
  if (
    normalized.codeGraph !== undefined &&
    !hasSameEffectiveCodeGraphPreference(
      previousCodeGraph,
      normalized.codeGraph,
    )
  ) {
    await reconcileCommittedCodeGraph();
  }
  await applyCommitSideEffects(
    commit,
    pendingManagedDelegationPolicyUpdate,
    defaultBrowserRegistration,
  );
  const latest =
    pendingManagedDelegationPolicyUpdate ||
    saveGeneration !== preferencesSaveGeneration
      ? await latestPreferencesSaveResult()
      : preferencesSaveResult(normalized);
  const saved: PreferencesSaveResult = latest;
  if (
    pendingManagedDelegationPolicyUpdate &&
    pendingManagedDelegationPolicyUpdate.generation ===
      managedDelegationPolicyGeneration
  ) {
    broadcastPreferencesSynced(saved);
  }
  return options?.view === 'persisted' ? normalized : saved;
}

export function registerPreferenceHandlers(
  effects: PreferenceNativeEffects = electronPreferenceNativeEffects,
): void {
  registeredNativeEffects = effects;
  registerPreferenceCommitHost(commitHost());
  managedDelegationRevocationIncomplete = false;
  preferencesSaveGeneration = 0;
  managedDelegationPolicyGeneration = 0;
  latestManagedDelegationPolicyCompletion = Promise.resolve();
  registerIpcHandler(
    IPC_CHANNELS.preferencesLoad,
    async (_event, options?: PreferencesProjectionOptions) => {
      const loaded = await readPreferencesFileForRenderer(options);
      if (options?.view === 'persisted') return loaded;
      if (
        loaded.defaultChatProvider === 'antigravity' ||
        loaded.defaultWorktreeProvider === 'antigravity'
      ) {
        const discovery = import('../antigravity/models');
        const awaitScope = options?.awaitAntigravityDefault;
        if (
          (awaitScope === 'chat' &&
            loaded.defaultChatProvider === 'antigravity') ||
          (awaitScope === 'worktree' &&
            loaded.defaultWorktreeProvider === 'antigravity')
        ) {
          await (
            await discovery
          ).resolveCurrentAntigravityDefaultAvailability();
        } else {
          void discovery
            .then(
              ({
                ensureAntigravityDefaultAvailability,
                peekAntigravityAvailability,
              }) =>
                peekAntigravityAvailability() === undefined
                  ? ensureAntigravityDefaultAvailability()
                  : undefined,
            )
            .catch((error: unknown) => {
              logMainProcessWarn(
                'Could not warm the saved Antigravity default',
                {
                  error,
                },
              );
            });
        }
      }
      return {
        ...loaded,
        repeatTaskAutomationSuggestionsEnabled: loaded.suggestions.enabled,
        managedDelegationMode: resolveManagedDelegationMode(
          loaded.managedDelegationMode,
        ),
        ...(managedDelegationRevocationIncomplete
          ? { __managedDelegationRevocationIncomplete: true }
          : {}),
        ...rendererCodeCacheSchemeLoadFields(),
      };
    },
  );
  registerIpcHandler(IPC_CHANNELS.preferencesAcknowledgeLoadError, () => {
    acknowledgePreferencesLoadError();
    return Promise.resolve();
  });

  registerIpcHandler(IPC_CHANNELS.preferencesCreatePrimaryDataDir, async () => {
    const primaryDataDir = getPrimaryBrandDataDir();
    await createDirectoryDurably(primaryDataDir, { dataRoot: primaryDataDir });
    await writeFileAtomically(
      join(primaryDataDir, DATA_DIR_ADOPTION_MARKER_FILENAME),
      JSON.stringify(
        { version: 1, adoptedAt: new Date().toISOString() },
        null,
        2,
      ),
      {
        encoding: 'utf8',
        durable: true,
        admittedWriter: DATA_DIR_ADOPTION_MARKER_WRITER,
      },
    );
    return getCreatedPrimaryDataDirStatus();
  });

  registerIpcHandler(
    IPC_CHANNELS.preferencesOpenMemoryDir,
    async (_event, workspaceId?: unknown): Promise<void> => {
      if (workspaceId !== undefined) {
        if (typeof workspaceId !== 'string') {
          throw new Error('Invalid local memory project id.');
        }
        validateId(workspaceId, 'workspaceId');
      }
      const memoryDir = replicaAwareLocalMemoryScopeDir(
        workspaceId === undefined
          ? { scope: 'user' }
          : { scope: 'workspace', workspaceId },
      );
      await assertMemoryPathContained(memoryDir, memoryDir);
      await mkdir(memoryDir, { recursive: true });
      await assertMemoryPathContained(memoryDir, memoryDir);
      const error = await shell.openPath(memoryDir);
      if (error !== '') {
        throw new Error(`Could not open memory folder: ${error}`);
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.preferencesSave,
    (
      event,
      preferences: PreferencesSavePatch,
      options?: PreferencesProjectionOptions,
    ) => {
      if (resolveRemoteBridgeSender(event.sender) === null) {
        if ('composerOwner' in preferences) {
          const { composerOwner, ...patch } = preferences;
          return savePreferencesPatch(patch, options, () =>
            assertWindowPress(composerOwner),
          );
        }
        return savePreferencesPatch(preferences, options);
      }
      const fromPairedComputer = { ...preferences };
      delete fromPairedComputer.oneWindowEnabled;
      delete fromPairedComputer.defaultBotMode;
      return savePreferencesPatch(fromPairedComputer, options, (latest) => {
        if (
          isLegacyChatDefaultOnlyEdit(latest, fromPairedComputer) ||
          isLegacyCodeDefaultEditOffLocal(latest, fromPairedComputer)
        )
          throw new Error(PAIRED_COMPUTER_CHAT_DEFAULT_REFUSAL);
      });
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.telemetrySharingEnableForFeature,
    async (_event, request: unknown): Promise<DataSharingOptInResult> => {
      const result = await enableTelemetrySharingForFeatureInDaemon(request);
      if (result.status !== 'saved') {
        return result;
      }
      const normalized = await readLatestPreferencesFile();
      broadcastPreferencesSynced(preferencesSaveResult(normalized));
      broadcastPreferencesChanged();
      try {
        await applyPreferenceSideEffects(normalized, {
          telemetrySharing: normalized.telemetrySharing,
        });
        return result;
      } catch {
        const persisted = await readLatestPreferencesFile();
        broadcastPreferencesSynced(preferencesSaveResult(persisted));
        return {
          status: 'saved-application-failed',
          changedScopes: result.changedScopes,
          skippedScopes: result.skippedScopes,
        };
      }
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.preferencesSetPipelineDisabled,
    async (_event, request: unknown) => {
      const { id, disabled } = normalizeSetPipelineDisabledRequest(request);
      const { setPipelineDefinitionEnabled } =
        await import('../canopy-runtime/pipeline-definition-dispatch');
      const normalized =
        (await setPipelineDefinitionEnabled(id, !disabled)) ??
        (await readPreferencesFile());
      ++preferencesSaveGeneration;
      broadcastPreferencesSynced(preferencesSaveResult(normalized));
      await applyPreferenceSideEffects(normalized, {
        disabledPipelineIds: normalized.disabledPipelineIds,
      });
      return normalized;
    },
  );

  registerIpcHandler<
    [MessagingChannelListeningRequest],
    MessagingChannelListeningPreferences
  >(
    IPC_CHANNELS.preferencesSetMessagingChannelListening,
    (_event, request: unknown) =>
      setMessagingChannelListening(request, (saved) => {
        broadcastCommittedPreferences(saved);
        broadcastPreferencesChanged();
      }),
  );

  registerIpcHandler<[], OnboardingTipsState>(
    IPC_CHANNELS.preferencesLoadOnboardingTips,
    async (event) => {
      const state = parseOnboardingTipsState(
        await readPreferenceConfigNamespace(
          'onboardingTips',
          isRemoteBridgeSender(event.sender),
        ),
      );
      if (state === null) throw new Error('Invalid onboarding tips state.');
      return state;
    },
  );

  registerIpcHandler<[], SuggestionsState>(
    IPC_CHANNELS.preferencesLoadSuggestions,
    async (event) => {
      const state = parseSuggestionsState(
        await readPreferenceConfigNamespace(
          'suggestions',
          isRemoteBridgeSender(event.sender),
        ),
      );
      if (state === null) throw new Error('Invalid suggestions state.');
      return state;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.preferencesUpdateSuggestions,
    async (_event, request: unknown) => {
      const saved = await updateSuggestionsPreferences(request);
      broadcastCommittedPreferences(saved);
      return saved.suggestions;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.preferencesUpdateOnboardingTips,
    async (_event, request: unknown): Promise<OnboardingTipsState> => {
      const update = parseOnboardingTipsUpdate(request);
      if (update === null) {
        throw new Error('Invalid onboarding tip update.');
      }
      let dismissed: OnboardingTipDismissals = {};
      const normalized = await updatePreferencesFile((previous) => {
        dismissed = applyOnboardingTipsUpdate(
          normalizeOnboardingTipDismissals(previous.onboardingTipsDismissed),
          update,
          new Date(),
        );
        return { onboardingTipsDismissed: dismissed };
      });
      broadcastCommittedPreferences(normalized);
      if (
        update.action === 'dismiss' &&
        update.tipId === CLAUDE_CONNECTOR_NOTICE_DISMISSAL_ID
      ) {
        sendToWindow(getMainWindow(), IPC_CHANNELS.preferencesChanged);
      }
      return { dismissed };
    },
  );

  registerIpcHandler<[SetApprovalDefaultPreferenceRequest], PreferencesData>(
    IPC_CHANNELS.preferencesSetApprovalDefault,
    async (event, request: unknown) => {
      const { mode } = normalizeSetApprovalDefaultRequest(request);
      const fromPairedComputer =
        resolveRemoteBridgeSender(event.sender) !== null;
      const endPendingWrites = APPROVAL_DEFAULT_SURFACES.map((surface) =>
        beginPendingApprovalDefaultWrite(surface),
      );
      try {
        const normalized = await updatePreferencesFile((previous) => {
          if (peekPreferencesLoadError() !== null) {
            throw new Error(
              'Preferences could not be read; the approval default was not changed.',
            );
          }
          if (
            fromPairedComputer &&
            APPROVAL_DEFAULT_SURFACES.some(
              (surface) =>
                lessPermissiveApprovalMode(
                  mode,
                  previous.approvalDefaults[surface],
                ) !== mode,
            )
          ) {
            throw new Error(PAIRED_COMPUTER_APPROVAL_DEFAULT_REFUSAL);
          }
          const approvalDefaults: ApprovalDefaults = {
            ...previous.approvalDefaults,
          };
          for (const surface of APPROVAL_DEFAULT_SURFACES) {
            approvalDefaults[surface] = mode;
          }
          return { approvalDefaults };
        });
        broadcastPreferencesSynced(normalized, projectPreferencesForRuntime);
        return normalized;
      } finally {
        for (const endPendingWrite of endPendingWrites) endPendingWrite();
      }
    },
  );
}

async function readPreferenceConfigNamespace(
  namespace: 'onboardingTips' | 'suggestions',
  remoteBridge: boolean,
): Promise<unknown> {
  const [
    { getActiveDesktopRuntime },
    {
      DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID,
      DESKTOP_MAIN_WINDOW_PREFERENCES_CLIENT_INSTANCE_ID,
      LOCAL_DESKTOP_AUTHORITY_ID,
    },
    { preserveRuntimeCauseError },
  ] = await Promise.all([
    import('../canopy-runtime/desktop-runtime'),
    import('../canopy-runtime/desktop-runtime-identity'),
    import('../canopy-runtime/runtime-cause-error'),
  ]);
  const document = await preserveRuntimeCauseError(
    getActiveDesktopRuntime().query(
      'core.config.get',
      { namespace },
      {
        caller: {
          principalId: 'local-desktop-user',
          clientInstanceId: remoteBridge
            ? DESKTOP_MAIN_PREFERENCES_CLIENT_INSTANCE_ID
            : DESKTOP_MAIN_WINDOW_PREFERENCES_CLIENT_INSTANCE_ID,
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          interfaceKind: 'desktop',
          grants: [CONFIG_GRANTS.read],
        },
      },
    ),
  );
  return document.value;
}
