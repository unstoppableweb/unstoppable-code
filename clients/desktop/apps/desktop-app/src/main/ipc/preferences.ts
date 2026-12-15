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
import { isDataSharingOptInFeature } from '@canopy/protocol/canopy-server';
import type {
  MessagingChannelListeningPreferences,
  MessagingChannelListeningRequest,
} from '@canopy/protocol/messaging-channels';
import { setMessagingChannelListening } from '../lib/messaging-channel-listening';
import type {
  DataSharingOptInResult,
  DataSharingOptInDismissResult,
} from '@canopy/desktop-shared/types';
import { enableTelemetrySharingForFeatureInDaemon } from '../lib/daemon-telemetry-sharing-route';
import { broadcastPreferencesChanged } from '../lib/preferences-broadcast';
import { getMainWindow } from '../lib/main-window-focus';
import { sendToWindow } from '../lib/window-send';
import { notifyManagedDelegationLifetimePreferencesChanged } from '../agents/delegation/lifetime-status';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import { personalCatalogPreferenceChanged } from '../services/personal-catalog-sync-host';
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
  type LocalMemoryImportRequest,
  type LocalMemoryImportResult,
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
  agentSessionRuntime,
  markCodexSessionsForNextTurnRecreation,
  updateClaudeSessionIdleTimeoutMinutes,
} from '@canopy/core-runtime/node/agent/session';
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
import { enqueueManualLocalMemoryImportBatch } from '../memory/local/import/import-job';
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

/** Committed fields the daemon has not confirmed yet, newest value per field. */
let unsyncedManagedDelegationPolicy: ManagedDelegationPolicyDelivery = {};
/** Bumped whenever a failed delivery adds fields to the unsynced snapshot. */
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

/**
 * Keeps a failed policy delivery (mode or limits) for reconciliation: the
 * snapshot keeps the newest value per field and retries with backoff until the
 * daemon accepts it or a bounded number of attempts fail.
 */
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
    // Backstop: settle the retained change in process, so an Off never
    // leaves live delegates running. Settlement resolves every field against
    // the newest committed intent, so it cannot reopen admission.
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
          // No daemon or owner: settle the retained change in process.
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

/** Sends one committed change, folding in any still-unsynced fields. */
function deliverManagedDelegationPolicy(
  update: ManagedDelegationPolicyDelivery,
): Promise<void> {
  if (!selectDaemonDelegationControl()) {
    // Daemon control not selected (unknown host platform): the delegation
    // service applies the change (and any Off revocation) in process.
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
        // No daemon or owner to reach the live runners: the delegation
        // service applies the change (and any Off revocation) in process.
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
  // Apply the committed change on the execution host at once and record it as
  // the newest intent: switching to 'off' fails closed and new limits hold
  // even if daemon delivery is delayed or fails, and a stale daemon request
  // settles against this intent instead of reopening admission.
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
  agentSessionRuntime().markManagedDelegationSessionsForNextTurnRecreation(
    mode,
  );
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
    // Old controllers render this switch; disk keeps its downgrade value frozen.
    repeatTaskAutomationSuggestionsEnabled: runtime.suggestions.enabled,
    managedDelegationMode: resolveManagedDelegationMode(
      runtime.managedDelegationMode,
    ),
    __managedDelegationRevocationIncomplete:
      managedDelegationRevocationIncomplete,
  };
}

/**
 * Broadcasts preferences that a main-side writer (such as a Portal adapter)
 * just committed. It advances the save generation like a renderer save, so a
 * save still waiting on profile sync cannot broadcast its older snapshot over
 * this one.
 */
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

// Read at call time, never at module load: saves made before
// registerPreferenceHandlers use the Electron composition.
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

/**
 * Resumes native crash reports once a commit opts in: an own save whose patch
 * opts in, or a foreign commit that turned them on.
 */
function resumeCrashReportsAfterOptIn(
  optedIn: boolean,
  committed: Readonly<PreferencesData>,
): void {
  if (optedIn && committed.usageData.errorReports)
    nativeCrashAnnotation.resumeAfterOptIn();
}

/** A foreign commit's effects after the write queue, in an own save's order. */
async function applyForeignCommitEffects(
  commit: ForeignPreferenceCommitChange,
): Promise<void> {
  const pendingManagedDelegationPolicyUpdate = beginCommitEffects(commit);
  // As an own save: a mode change broadcasts once, with its final status.
  if (pendingManagedDelegationPolicyUpdate) ++preferencesSaveGeneration;
  else broadcastCommittedPreferences(commit.next);
  try {
    await applyCommitConnectionEffects(commit, changedValues(commit));
  } catch (error) {
    // The commit is durable: a provider failure must not skip its host
    // effects below.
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
    // The windows hear of a mode change even when a later effect failed;
    // the effective mode and its revocation status travel together.
    if (
      pendingManagedDelegationPolicyUpdate?.generation ===
      managedDelegationPolicyGeneration
    )
      broadcastPreferencesSynced(await latestPreferencesSaveResult());
  }
}

/** A foreign commit's changed values: the patch an own save's effects read. */
function changedValues(
  commit: ForeignPreferenceCommitChange,
): Partial<PreferencesData> {
  const values: Partial<PreferencesData> = { ...commit.next };
  for (const key of Object.keys(values)) {
    if (!commit.changedKeys.has(key)) Reflect.deleteProperty(values, key);
  }
  return values;
}

const ACCOUNT_PROXY_PREFERENCE_KEYS = [
  'accountProxyEnabled',
  'accountProxyKeepChatOnOneAccount',
  'accountProxyRouteClaude',
  'accountProxyRouteCodex',
  'accountProxyLocalStartWithApp',
] as const;

function sameJson(previous: unknown, next: unknown): boolean {
  return JSON.stringify(previous) === JSON.stringify(next);
}

/**
 * Right after the commit, before anything yields. Managed delegation changes
 * the process-authoritative admission state synchronously, so no broadcast
 * or later effect can leave old sessions launchable.
 */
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

/**
 * The provider runtimes and catalogs a commit re-syncs, then its onboarding
 * profile. `named` holds the keys the commit names, with their values.
 */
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
    // Only the daemon writes it (CAN-9909); main's own setup's echo revokes
    // nothing.
    const { handleOpenCodeEnabledCommitted } =
      await import('../opencode/connection');
    if (await handleOpenCodeEnabledCommitted(next.opencodeEnabled === true))
      broadcastModelRegistryUpdated();
  }
  if (
    commitTouches(commit, ['globalPluginSelections']) &&
    commitChanged(commit, 'globalPluginSelections', pluginSelectionsEqual)
  ) {
    // Sessions on overlay-participating chat surfaces lazily recreate on
    // their next send; new sends and terminals resolve against the
    // updated global defaults when they start.
    bumpGlobalPluginDefaultsRevision();
    // The installed-item statuses derive from these selections, so the
    // synced snapshot the web settings read must follow (CAN-6037).
    notifyDesktopInventoryChanged(['installed_items']);
  }
  recordOnboardingProfileTelemetry({ previous, next });
  try {
    await syncOnboardingProfilePreferences(next, named);
  } catch (error) {
    // The local preference write has already committed. Cloud profile sync
    // is best-effort and must never make a successful onboarding step look
    // failed or roll back the user's local answer.
    // eslint-disable-next-line no-console
    console.warn('Failed to sync onboarding profile to the cloud:', error);
  }
}

/** Applied in commit order, so an older save cannot overwrite a newer value. */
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

export function resetCodeGraphReconciliationRetryForTests(): void {
  cancelCodeGraphReconciliationRetry();
}

function getCreatedPrimaryDataDirStatus(): ReturnType<
  typeof getResolvedCanopyDataDir
> {
  const current = getResolvedCanopyDataDir();
  if (current.source === 'override' || current.source === 'primary') {
    return current;
  }

  // For fallback and fresh sources, mkdir just created the primary folder.
  // Return the status the app will use after restart without mutating live cache.
  return {
    ...current,
    path: getPrimaryBrandDataDir(),
    source: 'primary',
  };
}

export {
  DEFAULT_PREFERENCES,
  normalizePreferences,
  readPreferencesFile,
  readPreferencesFileForRenderer,
  updatePreferencesFile,
  writePreferencesFile,
} from '../lib/preferences-store';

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

/**
 * Validates a single-surface approval default write. `mode` reaches durable
 * global policy, and `normalizeApprovalDefaults` resolves a malformed value
 * fail-closed rather than to the caller's intent, so reject rather than coerce.
 */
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

// Thrown for a paired computer's save from a release that still has one
// default picker per scope: one that changes only the standalone chat
// default (the merge keeps the one default, so answering "saved" would show
// an edit that was never applied), or one that changes only the code default
// from a local model to a hosted one (here that is every scope's default).
const PAIRED_COMPUTER_CHAT_DEFAULT_REFUSAL =
  "To change the default model, update the app on this device or change it on the computer you're controlling.";

/**
 * Whether `patch` is the standalone chat default edit of a release from
 * before the one default model: it names `defaultChat*`, asks for something
 * other than the stored default, and carries none of the keys this release's
 * Models tab saves with them.
 */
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
  // Both sides normalized as the merge stores them, so a map that only
  // spells the stored default differently is the no-op it would be merged as.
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

/**
 * Whether `patch` is the code default edit of a release from before the one
 * default model that would take that default off a local (Ollama) model: it
 * names `defaultWorktree*` and neither chat field (this release's Models tab
 * always saves the two scopes together), the stored default is local, and
 * the default it asks for is not.
 *
 * That release still has one picker per scope, so the person there chose a
 * model for code chats only. Here it is the one default: standalone (Cowork)
 * chats, and the scheduled prompts that take their default without showing
 * it, would follow it to a hosted provider nobody chose for them.
 */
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
  // Normalized as the merge stores it, through the chat-scope names the
  // normalizer takes.
  const asked = normalizeProviderDefaults(
    {
      defaultChatProvider:
        defaultWorktreeProvider ?? stored.defaultWorktreeProvider,
      defaultChatModelByProvider:
        defaultWorktreeModelByProvider ?? stored.defaultWorktreeModelByProvider,
    },
    'persisted',
  );
  // A local model this computer cannot run right now (a list the other
  // computer read a while ago) is local all the same: the merge keeps a
  // changed local default as sent, so the default does not leave Ollama.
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

/** Reconciles Code Graph availability after a commit changed the choice. */
async function reconcileCommittedCodeGraph(): Promise<void> {
  try {
    await reconcileCodeGraphAvailability();
    cancelCodeGraphReconciliationRetry();
  } catch (error) {
    // The preference is already persisted, cached, and broadcast. Keep
    // reconciliation best-effort so a transient workspace read failure
    // cannot make that successful save appear to fail or skip the
    // remaining preference side effects.
    // eslint-disable-next-line no-console
    console.error('Failed to reconcile Code Graph availability:', error);
    scheduleCodeGraphReconciliationRetry();
  }
}

/** An own save's effects: those gated on "key in patch" keep that rule. */
function applyPreferenceSideEffects(
  normalized: PreferencesData,
  changedPreferences: Partial<PreferencesData>,
  pendingManagedDelegationPolicyUpdate?: PendingManagedDelegationPolicyUpdate,
  defaultBrowserRegistration?: Promise<unknown>,
): Promise<void> {
  return applyCommitSideEffects(
    {
      next: normalized,
      origin: 'own',
      patchKeys: new Set(Object.keys(changedPreferences)),
    },
    pendingManagedDelegationPolicyUpdate,
    defaultBrowserRegistration,
  );
}

/**
 * A commit's runtime and native effects. Own saves gate on "key in patch";
 * foreign commits on their changed keys (CAN-5722, slice F).
 */
async function applyCommitSideEffects(
  commit: PreferenceCommitEffectInput,
  pendingManagedDelegationPolicyUpdate?: PendingManagedDelegationPolicyUpdate,
  defaultBrowserRegistration?: Promise<unknown>,
): Promise<void> {
  const normalized = commit.next;
  const host = commitHost();
  applyImmediateHostEffects(commit, host.native);
  trackDetachedWork(() =>
    // Lazy: the default-model resolver reaches services that import this module.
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
  // One idle timeout for every provider (Settings, Advanced).
  agentSessionRuntime().updateCodexSessionIdleTimeoutMinutes(
    agentProcessIdleTimeoutMinutes(normalized),
  );
  updateClaudeSessionIdleTimeoutMinutes(
    normalized.claudeSessionIdleTimeoutMinutes,
  );
  const { getCodexRuntimeService } = await import('../codex/runtime-service');
  getCodexRuntimeService()
    .admin()
    .updateIdleTimeoutMinutes(agentProcessIdleTimeoutMinutes(normalized));
  if (pendingManagedDelegationPolicyUpdate)
    await pendingManagedDelegationPolicyUpdate.completion;
  if (commitTouches(commit, ['codexMaxConcurrentSubagents'])) {
    markCodexSessionsForNextTurnRecreation('all');
  }
  if (commitTouches(commit, ['codexMultiAgentAppAdvisorEnabled'])) {
    markCodexSessionsForNextTurnRecreation('app-advisor');
  }
  if (commitTouches(commit, ['codexMultiAgentWorktreeChatsEnabled'])) {
    markCodexSessionsForNextTurnRecreation('worktree');
  }
  if (commitTouches(commit, ['codexMultiAgentStandaloneChatsEnabled'])) {
    markCodexSessionsForNextTurnRecreation('standalone');
  }
  // The dedicated `global-focus-shortcut:update` IPC is the intended chord
  // writer; a plain save re-syncs the registration after it persisted.
  await applySettledHostEffects(commit, host, defaultBrowserRegistration);
  if (commitTouches(commit, ['aiCreditsRoutingMode'])) {
    // Keep the routing-mode cache warm with the just-saved value so the next
    // session spawn on any surface reflects the change immediately (the reader
    // is non-blocking and would otherwise serve a stale value until refresh).
    const { setAiCreditsRoutingModeCache } =
      await import('../agents/ai-credits-routing');
    setAiCreditsRoutingModeCache(normalized.aiCreditsRoutingMode ?? 'off');
  }
}

/** What this launch did with the renderer scheme, for the Settings row. */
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

/** The typed writer each key the save rules refuse belongs to. */
const PREFERENCE_SAVE_REFUSALS: Record<PreferenceSaveRefusedKey, string> = {
  approvalDefaults:
    'Approval defaults must be saved with setApprovalDefaultPreference.',
  claudeModAdmissions: CLAUDE_MOD_REFUSAL,
  claudeModsDisabled: CLAUDE_MOD_REFUSAL,
  accountProxyConnection:
    'The account proxy connection must be changed with accountProxy.connect.',
  copilotAccount:
    'The Copilot account must be changed with copilotConnection.connect.',
  cursorEnabled:
    'Cursor must be connected or disconnected with cursorConnection.connect or cursorConnection.disconnect.',
};

/**
 * The window's preferences save: commits a patch with every side effect and
 * broadcast that follow it. `precondition` runs inside the serialized commit
 * with the stored preferences and may throw to refuse the patch before
 * anything is written (CAN-6004).
 */
export async function savePreferencesPatch(
  input: PreferencesSavePatch,
  options?: PreferencesProjectionOptions,
  precondition?: (latest: PreferencesData) => void,
): Promise<PreferencesSaveResult | PreferencesData> {
  const { usageData: usageDataPatch, ...otherPreferences } = input;
  // A pre-check: the daemon runs the same rules as the owner (CAN-8422), and
  // this one refuses or drops a key before a save can wait in the outbox.
  // The rules count the patch's keys as the side-effect view below holds
  // them: `usageData` only when it is set, even to `{}`.
  const saveRules = applyPreferenceSaveRules(
    usageDataPatch
      ? { ...otherPreferences, usageData: usageDataPatch }
      : otherPreferences,
  );
  if ('refused' in saveRules)
    throw new Error(PREFERENCE_SAVE_REFUSALS[saveRules.refused]);
  // Read only for the keys that need it: a client-local save (theme, zoom)
  // must not wait on the domain document (CAN-7991).
  let stored: Promise<PreferencesData> | undefined;
  const readStored = (): Promise<PreferencesData> =>
    (stored ??= readPreferencesFile());
  // Generic side-effect helpers consume a complete preference shape. The
  // serialized write below still merges only the explicitly changed keys.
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
  // The shared rules drop main-owned records and shape-guarded keys a
  // renderer snapshot may hold an older copy of (CAN-7935).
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
    // Usage data merges per key: a partial patch must not turn the
    // flows it omits back on through their defaults.
    (latest) => {
      sequenceAtCommit = committedPreferencesSequence();
      precondition?.(latest);
      // Stop marking and sending native crashes before this opt-out writes.
      // Across restart, preference-write failures follow the shared consent
      // store, just as analytics does. CAN-6589 tracks opt-out durability.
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
      // Memory diagnostics and App Advisor access, in commit order: an
      // older overlapping save must not overwrite a newer value.
      applyCommittedPreferenceValues(committed);
      // The commit consumer applies the one-window switch and the stored
      // usage data for every domain commit, before this callback. A save
      // with no domain commit (client-local keys only) applies them here,
      // still before the window hears of the save.
      if (committedPreferencesSequence() === sequenceAtCommit) {
        applyOneWindowChoice(
          committed.oneWindowEnabled,
          arePreferencesUnconfirmed(),
        );
        // The full merged-and-normalized object, never the partial patch.
        // Applied on every in-process commit (the daemon port's host
        // reconcile owns it): a commit proves the stored file is real again,
        // which also ends a fail-closed startup read of unreadable
        // preferences. Consent from the same committed object, in one
        // recompute: the accepting commit must never start a flow on the
        // stale defaults.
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
    // The save rules above already ran on this caller's patch; it is never
    // classified (CAN-5722).
    { route: 'caller', conditional: precondition !== undefined },
  );
  const saveGeneration = ++preferencesSaveGeneration;
  const commit: PreferenceCommitChange = {
    previous: committedPrevious,
    next: normalized,
    origin: 'own',
    patchKeys: new Set(Object.keys(preferences)),
  };
  // Started immediately after commit, before any profile sync or broadcast.
  const pendingManagedDelegationPolicyUpdate = beginCommitEffects(commit);
  // Client-local commit effects: the zoom here and the native theme below
  // follow this save's client-local values. No domain or daemon commit
  // drives them (CAN-5722, slice F).
  if (committedPrevious.uiScale !== normalized.uiScale) {
    // Interface scale is a uniform zoom owned by main (`lib/ui-zoom.ts`).
    // Fan the new factor out to every open window (main, App Advisor,
    // panel pull-outs) right after the write commits, ahead of the slower
    // side effects and the renderer broadcast below, so the slider feels
    // immediate.
    applyUiZoomToAllWindows(uiScaleToZoomFactor(normalized.uiScale));
  }
  await applyCommitConnectionEffects(commit, preferences);
  // Apply the persisted native appearance before any asynchronous
  // reconciliation or renderer broadcast. This keeps renderer
  // `prefers-color-scheme` updates pinned to an explicit Light/Dark choice
  // throughout the save. Native window backgrounds follow each renderer's
  // published theme color instead (see trackAppWindowBackground).
  nativeTheme.themeSource = getNativeThemeSource(normalized.colorMode);
  // A client-only save on a domain document the port has not read, whose
  // domain keys are defaults. Nothing below may apply or broadcast them
  // (see `updatePreferencesFileWithPrevious`), and the reply says so: no
  // saved domain state exists to send instead.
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
    // The effective mode and final revocation status must travel together
    // so every renderer reflects the process-authoritative result.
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
          // Warm a cold catalog without holding an ordinary settings read.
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
    // Only this explicit action writes the adoption marker (CAN-2271); its
    // presence is all that is read (install-data detection). The first W5
    // commit on this root creates the workspace index.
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
      // A user or workspace memory folder that resolves into Bot storage
      // through a link is neither created nor opened.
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
    IPC_CHANNELS.preferencesImportClaudeMemory,
    async (
      _event,
      request: LocalMemoryImportRequest,
    ): Promise<LocalMemoryImportResult> => {
      if (!isRecord(request)) {
        throw new Error('Invalid local memory import request.');
      }
      if (request.workspaceId !== undefined) {
        if (typeof request.workspaceId !== 'string') {
          throw new Error('Invalid local memory import project id.');
        }
        validateId(request.workspaceId, 'workspaceId');
      }
      return enqueueManualLocalMemoryImportBatch(request.workspaceId);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.preferencesSave,
    (
      event,
      preferences: PreferencesSavePatch,
      options?: PreferencesProjectionOptions,
    ) => {
      if (resolveRemoteBridgeSender(event.sender) === null)
        return savePreferencesPatch(preferences, options);
      // The one-window switch belongs to the computer in front of the
      // person (CAN-7755): a paired computer's save never changes it. Nor
      // does it change the default Bot mode (CAN-10151), like the per-Bot
      // mode, whose channel Remote Control blocks.
      const fromPairedComputer = { ...preferences };
      delete fromPairedComputer.oneWindowEnabled;
      delete fromPairedComputer.defaultBotMode;
      // Checked inside the commit, against the stored default, and before
      // anything is written: none of a refused patch is applied.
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
      // CAN-9905 / CAN-6997: core-daemon is the sole authority and writer for
      // telemetry-sharing opt-in. Main never reads local cloud custody or
      // writes preferences locally here.
      const result = await enableTelemetrySharingForFeatureInDaemon(request);
      if (result.status !== 'saved') {
        return result;
      }
      // Persistence is complete on the daemon. Refresh main's view and apply
      // runtime/broadcast side effects (a retry also applies effects on a no-op write).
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
    IPC_CHANNELS.telemetrySharingDismissOptInHint,
    async (
      _event,
      request: unknown,
    ): Promise<DataSharingOptInDismissResult> => {
      if (!isRecord(request) || !isDataSharingOptInFeature(request.feature))
        return { status: 'refused', reason: 'invalid-request' };
      const feature = request.feature;
      let preferencesUnavailable = false;
      try {
        await updatePreferencesFile(
          (previous) => {
            if (peekPreferencesLoadError() !== null) {
              preferencesUnavailable = true;
              throw new Error('preferences-unavailable');
            }
            return {
              dataSharingOptInHints: {
                ...previous.dataSharingOptInHints,
                [feature]: { dismissedAt: new Date().toISOString() },
              },
            };
          },
          () => {
            ++preferencesSaveGeneration;
          },
        );
        broadcastPreferencesSynced(
          preferencesSaveResult(await readLatestPreferencesFile()),
        );
        broadcastPreferencesChanged();
        return { status: 'saved' };
      } catch {
        return {
          status: 'refused',
          reason: preferencesUnavailable
            ? 'preferences-unavailable'
            : 'save-failed',
        };
      }
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.preferencesSetPipelineDisabled,
    async (_event, request: unknown) => {
      const { id, disabled } = normalizeSetPipelineDisabledRequest(request);
      // Core records it for any source, in order with the definition's
      // writes; loaded here, as the dispatch module reaches the pipeline store.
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

  // One messaging channel's Turn on or off (CAN-9039): merged in main, so
  // two windows, or a paired computer, never drop each other's change.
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

  // Narrow reads for controllers that are not served `preferences:load`
  // (CAN-7434): projections of the read-only `core.config.get` namespaces.
  // Tunneled invokes use the same local caller; which controller may invoke
  // a channel is the host's channel authorization, not this caller. This
  // computer's own windows fail closed on a daemon outage; a Remote Control
  // bridge keeps its path (CAN-9913 PR 7.11n).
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

  // Onboarding tips (CAN-4904): applied to the latest stored record inside the
  // serialized write, like the Portal adapter, so neither surface can drop a
  // dismissal the other saved meanwhile.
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
      // One default permission mode for every surface (Settings, Permissions,
      // 2026-11-23). The request keeps its `surface` (Remote Control tunnels
      // this channel), but its mode becomes the default of every surface, so
      // new chats everywhere start in it. Changing the mode in a chat changes
      // only that chat and never writes a default, so Settings is the one
      // writer.
      const { mode } = normalizeSetApprovalDefaultRequest(request);
      // A paired computer on an older release still has a row per surface and
      // sends this same request meaning one of them; nothing in it tells that
      // apart from this release's one default. So a paired computer may make
      // the default stricter but never wider: a wider mode would also reach
      // the surfaces its row never named.
      const fromPairedComputer =
        resolveRemoteBridgeSender(event.sender) !== null;
      // Refuse to merge into state we could not actually read. On a degraded
      // read `readPreferencesFile()` returns DEFAULT_PREFERENCES (all Full
      // Access), and a later committed read would treat a write over it as
      // authoritative (CAN-3055). This is a direct user action, so it throws
      // instead of silently skipping: Settings can surface the failure rather
      // than showing a change that was never saved.
      //
      // Reads of every surface's default wait for this write, so a tab
      // created while it is queued cannot stamp the previous disk value.
      const endPendingWrites = APPROVAL_DEFAULT_SURFACES.map((surface) =>
        beginPendingApprovalDefaultWrite(surface),
      );
      try {
        // Merge inside the write queue. `savePreferences` with a whole
        // `approvalDefaults` object writes a snapshot taken when Settings
        // mounted, and when `loadPreferences()` failed that snapshot came from
        // a synthetic fallback (CAN-3055).
        const normalized = await updatePreferencesFile((previous) => {
          // Check after the write queue's authoritative re-read. Checking
          // before entering the queue would leave a gap where the file could
          // become unreadable before this updater receives its snapshot.
          if (peekPreferencesLoadError() !== null) {
            throw new Error(
              'Preferences could not be read; the approval default was not changed.',
            );
          }
          // Measured against every stored surface, not the one default the
          // normalizer derives, so this holds for a record that still
          // disagrees.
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

/**
 * A read-only preferences namespace through `core.config.get` on the desktop
 * dispatcher. Keep the runtime lazy, but import protocol constants by name so
 * Promise.all does not retain the entire canopy-core export namespace.
 */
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
