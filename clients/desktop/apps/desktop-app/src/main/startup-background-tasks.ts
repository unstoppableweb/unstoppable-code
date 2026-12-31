import { checkSkillUpdatesThroughCore } from './canopy-runtime/skill-catalog-dispatch';
import {
  reconcileManagedMarketplaceReceiptsAtStartup,
  refreshMarketplaces,
} from './plugins/plugin-service';
import { getObservabilityService } from './observability';
import { flushTurnFeedbackOutbox } from './feedback/turn-feedback-client';
import { flushSharedItemSubscriptions } from './canopy-cloud/shared-item-subscriptions';
import { sendToWindowDetailed } from './lib/window-send';
import { isE2eBuild } from './lib/e2e-gate';
import {
  allowsAutomaticCall,
  runsDeferredStartupTasksImmediately,
} from './local-only/policy';
import {
  isRealisticStartupPerformanceEnabled,
  recordRealisticStartupPerformanceEvent,
} from './lib/realistic-startup-performance';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import type { BrowserWindow } from 'electron';
import type { SkillUpdateProgress } from '@canopy/desktop-shared/types/skills';
import type { MarketplaceOperationProgress } from '@canopy/execution-engine/types/plugins';
import { enqueueStartupLocalMemoryImportBatch } from './memory/local/import/import-job';
import { sweepCodexMarketplaceStaging } from './plugins/codex-staging-janitor';
import { prefetchBlueprintsInDaemon } from './lib/daemon-blueprint-catalog-route';
import {
  reconcileLedgerScopesAtStartup,
  type LedgerStartupPassOutcome,
} from './ledger/lifecycle';
import { reconcileSummaryPublications } from './ledger/summary-reconciliation';
import { WORKSPACE_TEMPLATE_SHARE_LABEL } from '@canopy/protocol';
const STARTUP_BACKGROUND_TASK_DELAY_MS = 5000;
const STARTUP_BACKGROUND_INTERACTION_IDLE_MS = 5000;
const STARTUP_BACKGROUND_MAX_DELAY_MS = 60_000;
const CODEX_STAGING_SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000;
const LIVE_E2E_STARTUP_BACKGROUND_ENV =
  'CANOPY_PERFORMANCE_LIVE_STARTUP_BACKGROUND';
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function recordStartupBackgroundTaskFailure(
  task:
    | 'skills_check_updates'
    | 'plugin_marketplace_refresh'
    | 'plugin_marketplace_receipts'
    | 'blueprint_catalog_refresh'
    | 'ledger_scope_reconciliation'
    | 'ledger_summary_reconciliation'
    | 'interrupted_mcp_uninstalls',
  reason: string,
): void {
  getObservabilityService().recordAppDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'startup_background_task_failed',
    reason: `${task}: ${reason}`,
  });
}

async function reconcileLedgerScopes(): Promise<void> {
  let outcome: LedgerStartupPassOutcome = 'incomplete';
  try {
    outcome = await reconcileLedgerScopesAtStartup();
  } catch (error) {
    recordStartupBackgroundTaskFailure(
      'ledger_scope_reconciliation',
      errorMessage(error),
    );
  }
  if (outcome !== 'settled') return;
  try {
    await reconcileSummaryPublications();
  } catch (error) {
    recordStartupBackgroundTaskFailure(
      'ledger_summary_reconciliation',
      errorMessage(error),
    );
  }
}

function reconcileManagedMarketplaceReceipts(): void {
  try {
    const outcome = reconcileManagedMarketplaceReceiptsAtStartup();
    if (outcome.status === 'failed') {
      recordStartupBackgroundTaskFailure(
        'plugin_marketplace_receipts',
        outcome.error,
      );
    }
  } catch (error) {
    recordStartupBackgroundTaskFailure(
      'plugin_marketplace_receipts',
      errorMessage(error),
    );
  }
}

function sendSkillProgress(
  getMainWindow: () => BrowserWindow | null,
  progress: SkillUpdateProgress,
): void {
  sendToWindowDetailed(
    getMainWindow(),
    SKILLS_CHANNELS.UPDATE_PROGRESS,
    progress,
  );
}

function sendMarketplaceProgress(
  getMainWindow: () => BrowserWindow | null,
  progress: MarketplaceOperationProgress,
): void {
  sendToWindowDetailed(
    getMainWindow(),
    PLUGINS_CHANNELS.OPERATION_PROGRESS,
    progress,
  );
}

async function runStartupBackgroundTasks(
  getMainWindow: () => BrowserWindow | null,
): Promise<void> {
  if (allowsAutomaticCall('cloud.startup-outbox-flush')) {
    void flushTurnFeedbackOutbox();
    void flushSharedItemSubscriptions();
  }

  recordRealisticStartupPerformanceEvent(
    'startup:skill-plugin-refresh:started',
  );
  const skipped = Promise.resolve(null);
  const [skillResult, marketplaceResult, blueprintResult] =
    await Promise.allSettled([
      allowsAutomaticCall('skills.update-check')
        ? checkSkillUpdatesThroughCore((progress) =>
            sendSkillProgress(getMainWindow, progress),
          )
        : skipped,
      allowsAutomaticCall('marketplace.default-refresh')
        ? refreshMarketplaces(
            (progress) => sendMarketplaceProgress(getMainWindow, progress),
            { providerUpdates: 'if-stale' },
          )
        : skipped,
      allowsAutomaticCall('cloud.blueprint-prefetch')
        ? prefetchBlueprintsInDaemon()
        : skipped,
    ]);

  if (skillResult.status === 'rejected') {
    recordStartupBackgroundTaskFailure(
      'skills_check_updates',
      errorMessage(skillResult.reason),
    );
  } else if (skillResult.value !== null && !skillResult.value.success) {
    recordStartupBackgroundTaskFailure(
      'skills_check_updates',
      skillResult.value.error ?? 'Unknown error',
    );
  }

  if (marketplaceResult.status === 'rejected') {
    recordStartupBackgroundTaskFailure(
      'plugin_marketplace_refresh',
      errorMessage(marketplaceResult.reason),
    );
  } else if (
    marketplaceResult.value !== null &&
    !marketplaceResult.value.success
  ) {
    recordStartupBackgroundTaskFailure(
      'plugin_marketplace_refresh',
      marketplaceResult.value.error ?? 'Unknown error',
    );
  }
  if (blueprintResult.status === 'rejected') {
    recordStartupBackgroundTaskFailure(
      'blueprint_catalog_refresh',
      errorMessage(blueprintResult.reason),
    );
  } else if (blueprintResult.value === false) {
    recordStartupBackgroundTaskFailure(
      'blueprint_catalog_refresh',
      `${WORKSPACE_TEMPLATE_SHARE_LABEL} catalog unavailable`,
    );
  }
  recordRealisticStartupPerformanceEvent(
    'startup:skill-plugin-refresh:completed',
    {
      skillsOk:
        skillResult.status === 'fulfilled' &&
        skillResult.value?.success === true,
      marketplacesOk:
        marketplaceResult.status === 'fulfilled' &&
        marketplaceResult.value?.success === true,
    },
  );
}

export interface DeferredStartupLocalTasks {
  readonly runCrashDumpSweep?: () => Promise<void>;
  readonly runMigrationProbe?: () => Promise<void>;
}

export function scheduleDeferredStartupBackgroundTasks(
  getMainWindow: () => BrowserWindow | null,
  localTasks: DeferredStartupLocalTasks = {},
): () => void {
  const e2e = isE2eBuild();
  const runImmediately = runsDeferredStartupTasksImmediately();
  const runOrdinaryTasks =
    !e2e ||
    runImmediately ||
    process.env[LIVE_E2E_STARTUP_BACKGROUND_ENV] === '1' ||
    isRealisticStartupPerformanceEnabled();
  if (!runOrdinaryTasks) return () => {};

  const scheduledAt = Date.now();
  recordRealisticStartupPerformanceEvent(
    'startup:skill-plugin-refresh:scheduled',
    {
      delayMs: STARTUP_BACKGROUND_TASK_DELAY_MS,
      idleMs: STARTUP_BACKGROUND_INTERACTION_IDLE_MS,
      maxDelayMs: STARTUP_BACKGROUND_MAX_DELAY_MS,
    },
  );
  let lastInteractionAt = scheduledAt;
  let cancelled = false;
  let timeout: ReturnType<typeof setTimeout> | null = null;
  let codexStagingSweepInterval: ReturnType<typeof setInterval> | null = null;
  let stopFollowingUninstalls: (() => void) | null = null;
  const reportUninstallFailure = (error: unknown): void =>
    recordStartupBackgroundTaskFailure(
      'interrupted_mcp_uninstalls',
      errorMessage(error),
    );
  const window = getMainWindow();
  const webContents =
    window && !window.isDestroyed?.() ? window.webContents : null;
  const recordInteraction = (): void => {
    lastInteractionAt = Date.now();
    recordRealisticStartupPerformanceEvent(
      'startup:skill-plugin-refresh:interaction',
    );
  };
  webContents?.on('before-input-event', recordInteraction);
  webContents?.on('before-mouse-event', recordInteraction);

  const detachInteractionListeners = (): void => {
    webContents?.off('before-input-event', recordInteraction);
    webContents?.off('before-mouse-event', recordInteraction);
  };

  const runWhenInteractionIdle = (): void => {
    if (cancelled) {
      return;
    }
    const now = Date.now();
    const elapsed = now - scheduledAt;
    const idleFor = now - lastInteractionAt;
    if (
      runImmediately ||
      elapsed >= STARTUP_BACKGROUND_MAX_DELAY_MS ||
      idleFor >= STARTUP_BACKGROUND_INTERACTION_IDLE_MS
    ) {
      timeout = null;
      detachInteractionListeners();
      recordRealisticStartupPerformanceEvent(
        'startup:skill-plugin-refresh:gate-fired',
        { elapsedMs: elapsed, idleForMs: idleFor },
      );
      void enqueueStartupLocalMemoryImportBatch().catch(() => undefined);
      void sweepCodexMarketplaceStaging();
      codexStagingSweepInterval = setInterval(() => {
        void sweepCodexMarketplaceStaging();
      }, CODEX_STAGING_SWEEP_INTERVAL_MS);
      codexStagingSweepInterval.unref?.();
      void reconcileLedgerScopes();
      reconcileManagedMarketplaceReceipts();
      void import('./installed-items/interrupted-mcp-uninstalls')
        .then(({ followInterruptedMcpUninstalls }) => {
          if (!cancelled)
            stopFollowingUninstalls = followInterruptedMcpUninstalls(
              reportUninstallFailure,
            );
        })
        .catch(reportUninstallFailure);
      void localTasks.runCrashDumpSweep?.().catch(() => undefined);
      void localTasks.runMigrationProbe?.().catch(() => undefined);
      if (process.platform !== 'win32') {
        void runStartupBackgroundTasks(getMainWindow);
      }
      return;
    }
    const untilIdle = STARTUP_BACKGROUND_INTERACTION_IDLE_MS - idleFor;
    const untilDeadline = STARTUP_BACKGROUND_MAX_DELAY_MS - elapsed;
    timeout = setTimeout(
      runWhenInteractionIdle,
      Math.max(1, Math.min(untilIdle, untilDeadline)),
    );
  };

  timeout = setTimeout(
    runWhenInteractionIdle,
    runImmediately ? 0 : STARTUP_BACKGROUND_TASK_DELAY_MS,
  );

  return () => {
    cancelled = true;
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
    if (codexStagingSweepInterval) {
      clearInterval(codexStagingSweepInterval);
      codexStagingSweepInterval = null;
    }
    stopFollowingUninstalls?.();
    detachInteractionListeners();
  };
}
