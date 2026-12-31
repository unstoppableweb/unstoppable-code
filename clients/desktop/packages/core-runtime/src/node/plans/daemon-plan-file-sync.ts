import { createHash } from 'node:crypto';
import type {
  CORE_PLAN_FILE_STREAM_DEFINITIONS,
  PlanFileCheckParams,
  PlanFileCheckResult,
  PlanScope,
} from '@canopy/protocol/canopy-core';
import type { CanopyDispatcherStreamHandlerMap } from '../../runtime/types';
import { toTrackedPlan } from '../../plans';
import type { PlanEngine } from './engine';

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

export function createPlanFileSync(
  engine: PlanEngine,
  supportedScope: (scope: PlanScope) => Promise<void>,
): {
  check: (sample: PlanFileCheckParams) => Promise<PlanFileCheckResult>;
  streams: CanopyDispatcherStreamHandlerMap<
    typeof CORE_PLAN_FILE_STREAM_DEFINITIONS
  >;
} {
  const visible = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    async check(sample): Promise<PlanFileCheckResult> {
      const { scope, planId, activeTurns, phase, fileHash, baselineHash } =
        sample;
      await supportedScope(scope);
      if (activeTurns > 0) return { action: 'park' };
      if (fileHash === baselineHash) return { action: 'ignore' };
      if (phase === 'observe') return { action: 'debounce', delayMs: 1500 };

      const plan = toTrackedPlan(await engine.get(scope, planId));
      if (!plan) return { action: 'ignore' };
      if (
        digest(plan.content) === fileHash ||
        (baselineHash === null &&
          plan.revisions.some(
            (revision) => digest(revision.content) === fileHash,
          ))
      )
        return { action: 'baseline' };
      return { action: 'apply', expectedRevision: plan.latestRevisionNumber };
    },
    streams: {
      'core.plan.file.visibility': async ({ scope }, { signal }, sink) => {
        await supportedScope(scope);
        const release = (): void => {
          signal.removeEventListener('abort', release);
          visible.delete(check);
          if (!visible.size && timer) {
            clearInterval(timer);
            timer = undefined;
          }
        };
        const check = (): void => {
          if (sink.emit({ kind: 'check' }) === null) release();
        };
        if (signal.aborted) return release;
        visible.add(check);
        signal.addEventListener('abort', release, { once: true });
        if (!timer) {
          timer = setInterval(() => {
            for (const poll of visible) poll();
          }, 25_000);
          timer.unref?.();
        }
        check();
        return release;
      },
    },
  };
}
