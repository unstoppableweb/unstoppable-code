import type { PreferencesData } from '@canopy/desktop-shared/types';
import {
  DEFAULT_BYPASS_CODEX_APP_SERVER_IDLE_TIMEOUT_UNDER_CRITICAL_PRESSURE,
  DEFAULT_MEMORY_PRESSURE_CRITICAL_THRESHOLD_BYTES,
  DEFAULT_MEMORY_HOLD_ENABLED,
  DEFAULT_MEMORY_PRESSURE_WARNING_THRESHOLD_BYTES,
  DEFAULT_MAX_ACTIVE_CHAT_TURNS,
  DEFAULT_MAX_ACTIVE_PIPELINE_EXECUTIONS,
} from '@canopy/desktop-shared/constants/preferences';
import { logMainProcessWarn } from './main-process-logging';

export interface PerformanceLimits {
  maxActiveChatTurns: number | null;
  maxActivePipelineExecutions: number | null;
  memoryHoldEnabled: boolean;
  bypassCodexAppServerIdleTimeoutUnderCriticalPressure: boolean;
  memoryPressureWarningThresholdBytes: number;
  memoryPressureCriticalThresholdBytes: number;
}

const DEFAULT_PERFORMANCE_LIMITS: PerformanceLimits = {
  maxActiveChatTurns: DEFAULT_MAX_ACTIVE_CHAT_TURNS,
  maxActivePipelineExecutions: DEFAULT_MAX_ACTIVE_PIPELINE_EXECUTIONS,
  memoryHoldEnabled: DEFAULT_MEMORY_HOLD_ENABLED,
  bypassCodexAppServerIdleTimeoutUnderCriticalPressure:
    DEFAULT_BYPASS_CODEX_APP_SERVER_IDLE_TIMEOUT_UNDER_CRITICAL_PRESSURE,
  memoryPressureWarningThresholdBytes:
    DEFAULT_MEMORY_PRESSURE_WARNING_THRESHOLD_BYTES,
  memoryPressureCriticalThresholdBytes:
    DEFAULT_MEMORY_PRESSURE_CRITICAL_THRESHOLD_BYTES,
};

let currentPerformanceLimits: PerformanceLimits = {
  ...DEFAULT_PERFORMANCE_LIMITS,
};
let performanceLimitsVersion = 0;
const performanceLimitsListeners = new Set<() => void>();

export function onPerformanceLimitsChange(listener: () => void): () => void {
  performanceLimitsListeners.add(listener);
  return () => {
    performanceLimitsListeners.delete(listener);
  };
}

export function getPerformanceLimits(): PerformanceLimits {
  return { ...currentPerformanceLimits };
}

export function getPerformanceLimitsVersion(): number {
  return performanceLimitsVersion;
}

export function updatePerformanceLimits(limits: PerformanceLimits): void {
  currentPerformanceLimits = {
    maxActiveChatTurns: limits.maxActiveChatTurns,
    maxActivePipelineExecutions: limits.maxActivePipelineExecutions,
    memoryHoldEnabled: limits.memoryHoldEnabled,
    bypassCodexAppServerIdleTimeoutUnderCriticalPressure:
      limits.bypassCodexAppServerIdleTimeoutUnderCriticalPressure,
    memoryPressureWarningThresholdBytes:
      limits.memoryPressureWarningThresholdBytes,
    memoryPressureCriticalThresholdBytes:
      limits.memoryPressureCriticalThresholdBytes,
  };
  performanceLimitsVersion += 1;
  for (const listener of [...performanceLimitsListeners]) {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[performance-limits] A limits listener failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function updatePerformanceLimitsFromPreferences(
  preferences: Pick<
    PreferencesData,
    | 'maxActiveChatTurns'
    | 'maxActivePipelineExecutions'
    | 'memoryHoldEnabled'
    | 'bypassCodexAppServerIdleTimeoutUnderCriticalPressure'
    | 'memoryPressureWarningThresholdBytes'
    | 'memoryPressureCriticalThresholdBytes'
  >,
): void {
  updatePerformanceLimits({
    maxActiveChatTurns: preferences.maxActiveChatTurns,
    maxActivePipelineExecutions: preferences.maxActivePipelineExecutions,
    memoryHoldEnabled: preferences.memoryHoldEnabled,
    bypassCodexAppServerIdleTimeoutUnderCriticalPressure:
      preferences.bypassCodexAppServerIdleTimeoutUnderCriticalPressure,
    memoryPressureWarningThresholdBytes:
      preferences.memoryPressureWarningThresholdBytes,
    memoryPressureCriticalThresholdBytes:
      preferences.memoryPressureCriticalThresholdBytes,
  });
}
