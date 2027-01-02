export interface CodexTurnTarget {
  readonly threadId: string;
  readonly turnId: string;
}

export interface CodexLiveChild {
  readonly threadId: string;
  readonly turnId?: string;
}

export type CodexStopAnswer = 'asked' | 'gone' | 'refused';

export type CodexChildState =
  | { readonly kind: 'running'; readonly turnId?: string }
  | { readonly kind: 'idle' }
  | { readonly kind: 'gone' };

export interface CodexChildStopLimits {
  readonly limitMs: number;
  readonly retryMs: number;
}

export interface CodexChildStopOptions {
  readonly children: () => readonly CodexLiveChild[];
  readonly interrupt: (target: CodexTurnTarget) => Promise<CodexStopAnswer>;
  readonly read: (threadId: string) => Promise<CodexChildState>;
  readonly markEnded: (threadId: string) => void;
  readonly sharesProcess: () => boolean;
  readonly leftRunning: (threadIds: readonly string[]) => void;
  readonly giveUp: () => void;
  readonly limits?: Partial<CodexChildStopLimits>;
}

export interface CodexChildStop {
  stop(threadIds: readonly string[]): Promise<boolean>;
  ended(threadId: string): void;
  close(): void;
}

interface Stop {
  readonly until: number;
  named?: string;
  running?: string;
  asked?: string;
  idleReads: number;
}

const LIMITS: CodexChildStopLimits = { limitMs: 5_000, retryMs: 250 };

export function createCodexChildStop(
  options: CodexChildStopOptions,
): CodexChildStop {
  const { children, interrupt, read, markEnded } = options;
  const limits = { ...LIMITS, ...options.limits };
  const stops = new Map<string, Stop>();
  let following = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const ignoresStop = ({ threadId, turnId }: CodexLiveChild): boolean => {
    const stop = stops.get(threadId);
    return (
      stop?.asked !== undefined &&
      stop.asked === stop.running &&
      (turnId === undefined || turnId === stop.named)
    );
  };

  const stopChild = async (
    { threadId, turnId }: CodexLiveChild,
    stop: Stop,
  ): Promise<boolean> => {
    if (turnId !== undefined && turnId !== stop.named) {
      stop.named = turnId;
      stop.running = turnId;
    }
    const ask = async (): Promise<CodexStopAnswer | undefined> => {
      const { running } = stop;
      if (running === undefined || running === stop.asked) return undefined;
      const answer = await interrupt({ threadId, turnId: running });
      if (answer === 'asked') stop.asked = running;
      if (answer === 'gone' && !closed) markEnded(threadId);
      return answer;
    };
    const first = await ask();
    if (first === 'asked' || first === 'gone') return true;
    const state = await read(threadId).catch(() => undefined);
    if (!state || closed) return false;
    if (state.kind === 'running') {
      stop.idleReads = 0;
      stop.running = state.turnId ?? stop.running;
      const again = await ask();
      return again === 'asked' || again === 'gone' || ignoresStop({ threadId });
    }
    stop.idleReads += 1;
    if (state.kind === 'gone' || stop.asked !== undefined || stop.idleReads > 1)
      markEnded(threadId);
    return true;
  };

  const round = async (only?: ReadonlySet<string>): Promise<boolean> => {
    const reached = await Promise.all(
      children().flatMap((child) => {
        const stop = stops.get(child.threadId);
        return stop && (!only || only.has(child.threadId))
          ? [stopChild(child, stop).catch(() => false)]
          : [];
      }),
    );
    return reached.every(Boolean);
  };

  const follow = async (): Promise<void> => {
    for (;;) {
      await new Promise<void>((next) => {
        timer = setTimeout(next, limits.retryMs);
        timer.unref?.();
      });
      if (closed) return;
      const live = children();
      for (const threadId of stops.keys())
        if (!live.some((child) => child.threadId === threadId))
          stops.delete(threadId);
      const late = live.filter(({ threadId }) => {
        const stop = stops.get(threadId);
        return stop !== undefined && performance.now() >= stop.until;
      });
      if (late.length > 0) {
        if (!options.sharesProcess() || late.some(ignoresStop)) {
          stops.clear();
          following = false;
          options.giveUp();
          return;
        }
        for (const { threadId } of late) stops.delete(threadId);
        options.leftRunning(late.map(({ threadId }) => threadId));
      }
      if (stops.size === 0) {
        following = false;
        return;
      }
      await round();
    }
  };

  return {
    stop: async (threadIds) => {
      if (closed) return false;
      const until = performance.now() + limits.limitMs;
      const live = new Set(children().map(({ threadId }) => threadId));
      const only = new Set(threadIds.filter((id) => live.has(id)));
      for (const threadId of only)
        if (!stops.has(threadId)) stops.set(threadId, { until, idleReads: 0 });
      if (only.size === 0) return true;
      if (!following) {
        following = true;
        void follow();
      }
      return round(only);
    },
    ended: (threadId) => void stops.delete(threadId),
    close: () => {
      closed = true;
      clearTimeout(timer);
      stops.clear();
    },
  };
}
