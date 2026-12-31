import { BrowserWindow } from 'electron';
import type { OrgEnforcedPolicyKind } from '@canopy/protocol/canopy-server';
import {
  IPC_CHANNELS,
  type CanopyCloudAccountPublicState,
} from '@canopy/desktop-shared/types';
import {
  resolveTelemetryEnforcementByOrganization,
  resolveUsageDataProhibitionByOrganization,
} from '@canopy/desktop-shared/lib/telemetry-enforcement';
import { sendToWindow } from '../lib/window-send';
import { accountUsesDeviceModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import { reconcileModelGatewayDeviceOptOuts } from '../lib/model-gateway-device-use';
import {
  readCanopyCloudAccountWithStatus,
  toPublicCanopyCloudAccountState,
} from '../lib/canopy-cloud-account-store';
import { getUsageDataPolicy } from '../lib/usage-data-policy';
import { agentSessionRuntime } from '@canopy/core-runtime/node/agent/session';

interface OrgEnforcedPolicyApplier {
  kind: OrgEnforcedPolicyKind;
  apply(
    account: CanopyCloudAccountPublicState | null,
    sessionsJudged?: () => void,
  ): Promise<boolean>;
}

const telemetrySyncApplier: OrgEnforcedPolicyApplier = {
  kind: 'telemetry-sync',
  async apply(account): Promise<boolean> {
    const { getTelemetrySyncPort } = await import('./telemetry-sync-port');
    const changed =
      getTelemetrySyncPort().setTelemetryEnforcementByOrganization(
        resolveTelemetryEnforcementByOrganization(account),
      );
    try {
      const { migrateOrgPinnedTelemetrySharing } =
        await import('../lib/telemetry-pin-migration');
      const migrated = await migrateOrgPinnedTelemetrySharing(account);
      return migrated || changed;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn(
        '[org-enforced-settings] telemetry pin migration failed:',
        error,
      );
      return changed;
    }
  },
};

const modelPolicyApplier: OrgEnforcedPolicyApplier = {
  kind: 'model-policy',
  async apply(account): Promise<boolean> {
    const { setCurrentModelPolicyAccount } =
      await import('../lib/model-policy-state');
    return setCurrentModelPolicyAccount(account);
  },
};

const modelGatewayApplier: OrgEnforcedPolicyApplier = {
  kind: 'model-gateway',
  async apply(account, sessionsJudged): Promise<boolean> {
    const {
      readLocalModelGatewayProjectionStatus,
      refreshPersonalGatewayKey,
      setCurrentModelGatewayAccount,
    } = await import('../lib/model-gateway-state');
    const local = await readLocalModelGatewayProjectionStatus();
    if (!local.ok && accountUsesDeviceModelGateway(account))
      throw new Error('The device AI gateway could not be read');
    const result = setCurrentModelGatewayAccount(
      account,
      local.ok ? local.projection : null,
      await reconcileModelGatewayDeviceOptOuts(account),
    );
    const endGatewayChange = result.changed
      ? agentSessionRuntime().beginSessionPolicyChange()
      : undefined;
    try {
      const keyChanged = await refreshPersonalGatewayKey();
      if (result.changed || result.catalogChanged || keyChanged) {
        const { broadcastModelRegistryUpdated } =
          await import('../models/model-registry');
        broadcastModelRegistryUpdated();
      }
      if (!result.changed) return false;
      const invalidation =
        agentSessionRuntime().invalidateSessionsForOrganizations(
          result.changedOrganizationIds === 'all'
            ? 'all-org-owned'
            : result.changedOrganizationIds,
          'model-gateway-policy-changed',
          {
            activeTurnPolicy: 'preserve',
            personalOrganizationIds: result.personalOrganizationIds,
          },
        );
      endGatewayChange?.();
      sessionsJudged?.();
      await invalidation;
      return true;
    } finally {
      endGatewayChange?.();
    }
  },
};

const usageDataApplier: OrgEnforcedPolicyApplier = {
  kind: 'usage-data',
  apply(account): Promise<boolean> {
    return Promise.resolve(
      getUsageDataPolicy().setProhibitionsByOrganization(
        account?.telemetryEnforcementUnavailable === true
          ? 'unreadable'
          : resolveUsageDataProhibitionByOrganization(account),
      ),
    );
  },
};

const APPLIERS: readonly OrgEnforcedPolicyApplier[] = [
  telemetrySyncApplier,
  modelPolicyApplier,
  modelGatewayApplier,
  usageDataApplier,
];

let appliedPolicyContent: string | undefined;

function accountPolicyContent(
  account: CanopyCloudAccountPublicState | null,
): string {
  return JSON.stringify([
    account?.enforcedSettings ?? null,
    account?.modelGatewayEnforcementUnavailable ?? null,
    account?.organizations?.map((organization) => organization.id) ?? null,
    account?.personalOrganizationId ?? null,
    account?.personalModelGateway ?? null,
    account?.personalModelGatewayEnforcementUnavailable ?? null,
  ]);
}

export async function applyEnforcedSettings(
  account: CanopyCloudAccountPublicState | null,
): Promise<boolean> {
  let anyChanged = false;
  const policyContent = accountPolicyContent(account);
  const endPolicyChange =
    policyContent === appliedPolicyContent
      ? undefined
      : agentSessionRuntime().beginSessionPolicyChange();
  appliedPolicyContent = policyContent;
  try {
    for (const applier of APPLIERS) {
      try {
        const changed = await applier.apply(account, endPolicyChange);
        anyChanged = anyChanged || changed;
      } catch (error) {
        // eslint-disable-next-line no-console
        console.warn(
          `[org-enforced-settings] applier "${applier.kind}" failed:`,
          error,
        );
      }
    }
  } finally {
    endPolicyChange?.();
  }

  if (anyChanged) {
    for (const window of BrowserWindow.getAllWindows()) {
      sendToWindow(window, IPC_CHANNELS.preferencesChanged);
    }
  }
  return anyChanged;
}

export async function refreshLocalModelGatewayPolicy(): Promise<boolean> {
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') return false;
  try {
    const changed = await modelGatewayApplier.apply(
      toPublicCanopyCloudAccountState(read.entry),
    );
    if (changed) {
      for (const window of BrowserWindow.getAllWindows()) {
        sendToWindow(window, IPC_CHANNELS.preferencesChanged);
      }
    }
    return changed;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(
      '[org-enforced-settings] device AI gateway refresh failed:',
      error,
    );
    return false;
  }
}

const REPROBE_INTERVAL_MS = 20 * 60_000;

const TRIGGER_THROTTLE_MS = 30_000;

interface TriggerEventSource {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export interface OrgEnforcedSettingsSyncTriggers {
  app: TriggerEventSource;
  powerMonitor: TriggerEventSource;
}

let reprobeTimer: ReturnType<typeof setInterval> | null = null;
let deferredTriggerTimer: ReturnType<typeof setTimeout> | null = null;
let uninstallTriggers: (() => void) | null = null;

export function startOrgEnforcedSettingsSync(
  reprobe: () => Promise<void>,
  triggers?: OrgEnforcedSettingsSyncTriggers,
): void {
  let lastRunAt = 0;
  const run = (): void => {
    lastRunAt = Date.now();
    void reprobe().catch((error: unknown): void => {
      // eslint-disable-next-line no-console
      console.warn('[org-enforced-settings] re-probe failed:', error);
    });
  };

  if (reprobeTimer) {
    return;
  }

  run();

  reprobeTimer = setInterval(run, REPROBE_INTERVAL_MS);
  reprobeTimer.unref?.();

  if (!triggers) return;
  const onTrigger = (): void => {
    if (deferredTriggerTimer) return;
    const wait = lastRunAt + TRIGGER_THROTTLE_MS - Date.now();
    if (wait <= 0) {
      run();
      return;
    }
    deferredTriggerTimer = setTimeout(() => {
      deferredTriggerTimer = null;
      run();
    }, wait);
    deferredTriggerTimer.unref?.();
  };
  triggers.app.on('browser-window-focus', onTrigger);
  triggers.powerMonitor.on('resume', onTrigger);
  triggers.powerMonitor.on('unlock-screen', onTrigger);
  uninstallTriggers = (): void => {
    triggers.app.removeListener('browser-window-focus', onTrigger);
    triggers.powerMonitor.removeListener('resume', onTrigger);
    triggers.powerMonitor.removeListener('unlock-screen', onTrigger);
  };
}

export function stopOrgEnforcedSettingsSync(): void {
  if (reprobeTimer) {
    clearInterval(reprobeTimer);
    reprobeTimer = null;
  }
  if (deferredTriggerTimer) {
    clearTimeout(deferredTriggerTimer);
    deferredTriggerTimer = null;
  }
  uninstallTriggers?.();
  uninstallTriggers = null;
}
