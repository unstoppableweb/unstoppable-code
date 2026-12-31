import type {
  HeapGuard,
  HeapPressureLevel,
} from '@canopy/core-runtime/node/heap-guard';
import {
  getPerformanceLimits,
  onPerformanceLimitsChange,
} from './performance-limits';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';

type MemoryHoldListener = () => void;

export const MEMORY_RELEASE_STAGGER_MS = 2_000;
const LONG_HOLD_LOG_INTERVAL_MS = 10 * 60_000;

let heapLevel: HeapPressureLevel = 'normal';
let held = false;
let engaged = false;
let heldSinceMs: number | undefined;
let longHoldTimer: ReturnType<typeof setInterval> | undefined;
let bound: { readonly dispose: () => void } | undefined;
const listeners = new Set<MemoryHoldListener>();

export function isMemoryHoldActive(): boolean {
  return held;
}

export function hasMemoryHoldEngaged(): boolean {
  return engaged;
}

export function subscribeMemoryHold(listener: MemoryHoldListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function recompute(): void {
  const next =
    getPerformanceLimits().memoryHoldEnabled && heapLevel !== 'normal';
  if (next === held) return;
  held = next;
  if (next) {
    engaged = true;
    heldSinceMs = Date.now();
    logMainProcessWarn('[memory-hold] Holding new turns: memory is high', {
      heapLevel,
    });
    longHoldTimer = setInterval(() => {
      logMainProcessWarn(
        '[memory-hold] New turns are still waiting for memory',
        {
          heapLevel,
          heldForMs: heldSinceMs === undefined ? 0 : Date.now() - heldSinceMs,
        },
      );
    }, LONG_HOLD_LOG_INTERVAL_MS);
    longHoldTimer.unref();
  } else {
    clearInterval(longHoldTimer);
    longHoldTimer = undefined;
    logMainProcessInfo('[memory-hold] Released held turns', {
      heapLevel,
      heldForMs: heldSinceMs === undefined ? 0 : Date.now() - heldSinceMs,
    });
    heldSinceMs = undefined;
  }
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch (error) {
      logMainProcessWarn('[memory-hold] A hold listener failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export function bindMemoryHoldToHeapGuard(guard: {
  readonly onLevelChange: HeapGuard['onLevelChange'];
  snapshot(): {
    readonly currentLevel: HeapPressureLevel;
    readonly disabled?: boolean;
  };
}): void {
  bound?.dispose();
  bound = undefined;
  const snapshot = guard.snapshot();
  if (snapshot.disabled === true) {
    heapLevel = 'normal';
    recompute();
    return;
  }
  heapLevel = snapshot.currentLevel;
  const stopLevel = guard.onLevelChange((level) => {
    heapLevel = level;
    recompute();
  });
  const stopLimits = onPerformanceLimitsChange(recompute);
  bound = {
    dispose: (): void => {
      stopLevel();
      stopLimits();
    },
  };
  recompute();
}

export function resetMemoryHoldForTests(): void {
  bound?.dispose();
  bound = undefined;
  listeners.clear();
  clearInterval(longHoldTimer);
  longHoldTimer = undefined;
  heapLevel = 'normal';
  held = false;
  engaged = false;
  heldSinceMs = undefined;
}
