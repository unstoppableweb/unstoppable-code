import { createDesktopInstrumentationOperationKey } from '@canopy/desktop-instrumentation';
import {
  startDesktopOperation,
  succeedDesktopOperation,
} from '@canopy/desktop-instrumentation/electron/main';
import type { CanopyStartupGuardRecovery } from '@canopy/core-transport/node';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  getPostHogOperationCaptureState,
  subscribePostHogOperationCaptureChanges,
} from '../lib/posthog-operation-capture-gate';

const OPERATION = 'canopy.daemon_startup_guard';

type GuardRecoveryLabels = {
  readonly guard_format: CanopyStartupGuardRecovery['format'];
  readonly removal_proof: CanopyStartupGuardRecovery['proof'];
};

function send(context: GuardRecoveryLabels): void {
  try {
    const operationKey = createDesktopInstrumentationOperationKey(
      `${OPERATION}:${Date.now()}`,
    );
    startDesktopOperation(OPERATION, { operationKey, context });
    succeedDesktopOperation(OPERATION, { operationKey, context });
  } catch {
    // Telemetry never affects startup.
  }
}

/**
 * Recoveries before the capture gate's first decision: launch's W5 handoff
 * starts the daemon before the gate is installed. Reclaims are rare, so a few
 * cover a launch; the cap only bounds a pathological restart loop.
 */
const MAX_HELD_RECOVERIES = 8;
const held: GuardRecoveryLabels[] = [];
let unsubscribe: (() => void) | undefined;

function flushHeld(): void {
  const state = getPostHogOperationCaptureState();
  if (state === undefined) return;
  const recoveries = held.splice(0);
  unsubscribe?.();
  unsubscribe = undefined;
  if (state.enabled) for (const labels of recoveries) send(labels);
}

/**
 * CAN-8679: main removed a startup guard whose holder was proven gone. Closed
 * codes only, so PostHog can tell a stranded guard from real contention
 * (`stale_guard` still counts live holders too). A recovery before the
 * capture gate first decides is held until it does, and sent only if that
 * decision allows capture. On Windows only the daemon takes the guard, so its
 * reclaims never reach this report.
 */
export function reportStartupGuardRecovered(
  recovery: CanopyStartupGuardRecovery,
): void {
  try {
    logMainProcessWarn('Removed a startup guard left by a stopped process', {
      format: recovery.format,
      proof: recovery.proof,
    });
    const labels: GuardRecoveryLabels = {
      guard_format: recovery.format,
      removal_proof: recovery.proof,
    };
    const state = getPostHogOperationCaptureState();
    if (state === undefined) {
      if (held.length >= MAX_HELD_RECOVERIES) held.shift();
      held.push(labels);
      unsubscribe ??= subscribePostHogOperationCaptureChanges(flushHeld);
      return;
    }
    if (state.enabled) send(labels);
  } catch {
    // Telemetry never affects startup.
  }
}

/** Test seam: forget held recoveries. */
export function resetStartupGuardTelemetryForTests(): void {
  held.length = 0;
  unsubscribe?.();
  unsubscribe = undefined;
}
