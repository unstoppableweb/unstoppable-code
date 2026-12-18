// ---------------------------------------------------------------------------
// Org-enforced settings applier.
//
// Generic registry keyed by policy kind. Each org-enforced policy contributes
// one applier that, given the current cloud-account state, reconciles local
// machine state to satisfy the enforcement and reports whether it changed
// anything. Adding a future enforced-policy kind means adding one applier here
// (plus its protocol union member, server mapper, and lock UI) — the transport,
// invite, and re-probe plumbing stays untouched.
//
// Telemetry policy is runtime state keyed by organization. It is never written
// into the member's saved preferences; the one-time migration below only
// removes values pinned by older versions.
// ---------------------------------------------------------------------------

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
  /**
   * Reconcile local state to the enforcement. Returns true if it changed
   * anything. `sessionsJudged` ends the session policy change `account` began,
   * for an applier that judges the sessions before it has finished.
   */
  apply(
    account: CanopyCloudAccountPublicState | null,
    sessionsJudged?: () => void,
  ): Promise<boolean>;
}

const telemetrySyncApplier: OrgEnforcedPolicyApplier = {
  kind: 'telemetry-sync',
  async apply(account): Promise<boolean> {
    // Loaded on demand: static imports of the telemetry-sync, model-policy,
    // model-gateway-state and model-registry modules pull observability (and
    // agents/session-manager) into every bundle that reaches this module.
    const { getTelemetrySyncService } =
      await import('./telemetry-sync-service');
    const changed =
      getTelemetrySyncService().setTelemetryEnforcementByOrganization(
        resolveTelemetryEnforcementByOrganization(account),
      );
    try {
      const { migrateOrgPinnedTelemetrySharing } =
        await import('../lib/telemetry-pin-migration');
      const migrated = await migrateOrgPinnedTelemetrySharing(account);
      return migrated || changed;
    } catch (error) {
      // Migration cleanup must never prevent current policy from taking effect.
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
    // Keep the current index and marker, including only-mode, rather than
    // apply an unreadable device gateway as none.
    if (!local.ok && accountUsesDeviceModelGateway(account))
      throw new Error('The device AI gateway could not be read');
    const result = setCurrentModelGatewayAccount(
      account,
      local.ok ? local.projection : null,
      await reconcileModelGatewayDeviceOptOuts(account),
    );
    // The device's own gateway can change with no account change, so this
    // begins its own session policy change in the tick the gateway moves.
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
      // The org's models are merged into MAIN's model registry only. The
      // `preferencesChanged` broadcast below makes the renderer re-read the
      // model POLICY and re-apply its LAST snapshot — it never re-fetches the
      // registry — so without this push the org's rows (and the
      // `origin: 'org-gateway'` routes the picker groups and the composer
      // banner key on) never reach the renderer in a running session.
      // A provider process captures its endpoint and Claude bearer token when
      // the session is created. Retire sessions created under the old policy;
      // preserve in-flight work, but force recreation at the next turn.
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
      // The invalidation holds its own change until it has judged every
      // session, so closing the idle ones never holds up another chat.
      endGatewayChange?.();
      sessionsJudged?.();
      await invalidation;
      return true;
    } finally {
      endGatewayChange?.();
    }
  },
};

// Runtime state only: an organization's usage-data prohibitions narrow the
// effective policy for its context and never rewrite the member's preference.
// Every successful probe replaces a fail-closed `'unreadable'` state, and a
// signed-out account resolves to an empty map. A probe whose policy snapshot
// is unavailable is not a successful check: it fails closed, as startup does
// (`loadStoredUsageDataProhibitionByOrganization`).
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

/** The policy content of the account last applied; undefined before the first. */
let appliedPolicyContent: string | undefined;

/**
 * The part of the account that decides where a turn may go. Compared by
 * content: a re-probe that brings no change leaves running work alone.
 */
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

/**
 * Run every registered applier against the current account. If any reported a
 * change, broadcast `preferencesChanged` so open Settings re-render the locked
 * and forced values. Returns true if anything changed.
 */
export async function applyEnforcedSettings(
  account: CanopyCloudAccountPublicState | null,
): Promise<boolean> {
  let anyChanged = false;
  // Begun before anything is applied: a turn already prepared under the old
  // policy is prepared again instead of sent (CAN-9961).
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

/**
 * Re-apply the gateway policy after the device AI gateway changed, against the
 * stored account. Runs once at startup too: signed out, the periodic re-probe
 * never applies, so without it the device gateway would not reach the catalog.
 * An unreadable account is left to the re-probe rather than applied as none.
 */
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

/**
 * Periodic re-probe cadence for refreshing org-enforced settings.
 *
 * This sets the **enforcement propagation window**: a model an admin blocks in
 * org settings can stay usable on an already-running desktop client for up to
 * this long, since `isModelBlockedByStoredPolicy` reads the cloud-account cache
 * that this loop refreshes. That is a deliberate trade (a tighter loop means a
 * network round trip per member per interval), but for a control framed as a
 * compliance boundary the window is a stated guarantee rather than an
 * implementation detail — keep it documented alongside the feature's residual
 * risks, and treat shortening it as a product decision rather than a tuning knob.
 *
 * Server-side enforcement (the AI-Credits gateway proxy) has no such lag: it
 * re-reads the policy per request, so the window only applies to members on
 * personal provider auth.
 */
const REPROBE_INTERVAL_MS = 20 * 60_000;

/**
 * Minimum spacing between re-probes started by window focus, resume or unlock.
 * Settings written on the web (an AI gateway toggle, for one) have no push
 * channel to the desktop, so these triggers are how a member returning to the
 * app sees them. A trigger inside the window is deferred to its end rather
 * than dropped, so a quick round trip to the web still lands.
 */
const TRIGGER_THROTTLE_MS = 30_000;

interface TriggerEventSource {
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

export interface OrgEnforcedSettingsSyncTriggers {
  /** Electron `app`: `browser-window-focus`. */
  app: TriggerEventSource;
  /** Electron `powerMonitor`: `resume` and `unlock-screen`. */
  powerMonitor: TriggerEventSource;
}

let reprobeTimer: ReturnType<typeof setInterval> | null = null;
let deferredTriggerTimer: ReturnType<typeof setTimeout> | null = null;
let uninstallTriggers: (() => void) | null = null;

/**
 * Start the periodic org-enforced-settings sync: applies once immediately
 * (re-enforcing even if prefs were edited offline) then re-probes on an unref'd
 * interval, and on window focus, resume and unlock at most once per
 * {@link TRIGGER_THROTTLE_MS}. The injected `reprobe` callback self-gates to a
 * signed-in account, so the sync safely no-ops when signed out — no
 * connect/disconnect plumbing needed. Idempotent: a second call does not stack
 * timers or listeners.
 */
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

  // Guard before the immediate run so a repeat call is a true no-op: it neither
  // stacks timers nor fires an extra probe.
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

/** Stop the periodic sync and its triggers. Called from app shutdown. */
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
