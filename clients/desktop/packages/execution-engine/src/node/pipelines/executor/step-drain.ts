import type { NormalizedStep } from '../../../types/pipeline';

const HOST_WAIT_ACTIONS: ReadonlySet<string> = new Set([
  'builtin/wait-for-agent-reply',
]);

export function isPipelineHostWaitStep(
  step: Pick<NormalizedStep, 'uses'>,
): boolean {
  return step.uses !== undefined && HOST_WAIT_ACTIONS.has(step.uses);
}

export interface PipelineStepDrain {
  admit(signal: AbortSignal, hostWait: boolean): Promise<() => void>;
  wait(): () => void;
  isDraining(): boolean;
  drain(quiet: () => void): void;
  release(): void;
}

export function createPipelineStepDrain(): PipelineStepDrain {
  let running = 0;
  let hostWaits = 0;
  let draining = false;
  let quiet: (() => void) | undefined;
  const waiting = new Set<() => void>();

  const check = (): void => {
    if (!quiet || running > 0 || (waiting.size === 0 && hostWaits === 0))
      return;
    const done = quiet;
    quiet = undefined;
    done();
  };

  const enter = (hostWait: boolean): (() => void) => {
    if (hostWait) hostWaits += 1;
    else running += 1;
    let left = false;
    check();
    return () => {
      if (left) return;
      left = true;
      if (hostWait) hostWaits -= 1;
      else running -= 1;
      check();
    };
  };

  return {
    admit(signal, hostWait) {
      if (!draining || signal.aborted) return Promise.resolve(enter(hostWait));
      return new Promise((resolve) => {
        const wake = (): void => {
          waiting.delete(wake);
          signal.removeEventListener('abort', wake);
          resolve(enter(hostWait));
        };
        waiting.add(wake);
        signal.addEventListener('abort', wake, { once: true });
        check();
      });
    },
    wait() {
      return enter(true);
    },
    isDraining() {
      return draining;
    },
    drain(onQuiet) {
      draining = true;
      quiet = onQuiet;
      check();
    },
    release() {
      draining = false;
      quiet = undefined;
      for (const wake of [...waiting]) wake();
    },
  };
}
