import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  type PlatformPowerServices,
  type WakeLockHolder,
} from '@canopy/core-runtime';
import { WakeLockPolicy } from '@canopy/core-runtime/power/wake-lock-policy';
import { isWakeLockSupportedPlatform } from '@canopy/desktop-shared/platform-capabilities';
import type { WakeLockState } from '@canopy/desktop-shared/types';
import { getExecutionObservabilityIngest } from '../observability/ingest';
import type { AppDiagnosticRecord } from '../observability/service';
import { createElectronPowerServices } from './electron-power-services';

interface WakeLockBroadcastHandlers {
  stateChanged: (state: WakeLockState) => void;
}

const NO_POWER: PlatformPowerServices = {
  mechanism: 'unavailable',
  preventSystemSleep: () => ({
    kind: 'unavailable',
    reason: 'Wake lock is unsupported on this platform.',
  }),
};

let diagWarningEmitted = false;

function recordDiagnostic(record: AppDiagnosticRecord): void {
  try {
    getExecutionObservabilityIngest().recordAppDiagnostic(record);
  } catch (error) {
    if (!diagWarningEmitted) {
      diagWarningEmitted = true;
      process.emitWarning(
        `Wake-lock diagnostics dropped: ${getErrorMessage(error)}`,
        {
          type: 'CanopyWarning',
          code: 'CANOPY_WAKE_LOCK_DIAG_DROP',
        },
      );
    }
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class WakeLockService {
  private readonly policy: WakeLockPolicy;

  constructor() {
    this.policy = new WakeLockPolicy(
      isWakeLockSupportedPlatform(hostPlatformOperatingSystem())
        ? createElectronPowerServices()
        : NO_POWER,
      {
        record: (record): void =>
          recordDiagnostic({
            version: 1,
            timestamp: new Date().toISOString(),
            ...record,
          }),
        warn: (reason): void => {
          process.emitWarning(reason, {
            type: 'CanopyWarning',
            code: 'CANOPY_WAKE_LOCK_ERROR',
          });
        },
      },
    );
  }

  acquire(key: string, reason: string): void {
    this.policy.acquire(key, reason);
  }

  release(key: string): void {
    this.policy.release(key);
  }

  setEnabled(enabled: boolean): void {
    this.policy.setEnabled(enabled);
  }

  getState(): WakeLockState {
    return this.policy.getState();
  }

  getHolders(): WakeLockHolder[] {
    return this.policy.getHolders();
  }

  setBroadcastHandlers(handlers: WakeLockBroadcastHandlers): void {
    this.policy.onStateChanged(handlers.stateChanged);
  }

  shutdown(): void {
    void this.policy.shutdown();
  }
}

let wakeLockService: WakeLockService | null = null;

export function getWakeLockService(): WakeLockService {
  if (!wakeLockService) {
    wakeLockService = new WakeLockService();
  }
  return wakeLockService;
}
