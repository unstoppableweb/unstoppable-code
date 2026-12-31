import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';

const FRAME_FALLBACK_MS = 100;

let pending: (() => void)[] = [];
let scheduled = false;

function flush(): void {
  scheduled = false;
  const run = pending;
  pending = [];
  flushSync(() => {
    for (const callback of run) callback();
  });
}

function afterNextPaint(callback: () => void): () => void {
  let cancelled = false;
  const entry = (): void => {
    if (!cancelled) callback();
  };
  pending.push(entry);
  if (!scheduled) {
    scheduled = true;
    let done = false;
    const run = (): void => {
      if (done) return;
      done = true;
      window.clearTimeout(fallback);
      flush();
    };
    const fallback = window.setTimeout(run, FRAME_FALLBACK_MS);
    window.requestAnimationFrame(() => {
      if (typeof scheduler !== 'undefined') {
        void scheduler.postTask(run, { priority: 'user-blocking' });
        return;
      }
      const channel = new MessageChannel();
      channel.port1.onmessage = (): void => {
        channel.port1.close();
        run();
      };
      channel.port2.postMessage(null);
    });
  }
  return (): void => {
    cancelled = true;
  };
}

function drawsFrames(): boolean {
  return (
    typeof window.requestAnimationFrame === 'function' &&
    (typeof scheduler !== 'undefined' || typeof MessageChannel !== 'undefined')
  );
}

export function useMountedAfterFirstPaint(
  contentKey: string,
  deferContent: boolean,
  {
    waiting,
    canDefer,
  }: {
    waiting?: boolean;
    canDefer?: () => boolean;
  } = {},
): boolean {
  const defer = deferContent && drawsFrames();
  const [mountedKey, setMountedKey] = useState<string | null>(
    defer ? null : contentKey,
  );
  if (!defer && mountedKey !== contentKey) setMountedKey(contentKey);
  const mounted = !defer || mountedKey === contentKey;
  useLayoutEffect(() => {
    if (mounted || waiting) return undefined;
    const mount = (): void => setMountedKey(contentKey);
    const cancel = afterNextPaint(mount);
    if (!canDefer) return cancel;

    const frame = window.requestAnimationFrame(() => {
      if (!canDefer()) {
        cancel();
        flushSync(mount);
      }
    });
    return (): void => {
      window.cancelAnimationFrame(frame);
      cancel();
    };
  }, [mounted, contentKey, waiting, canDefer]);
  return mounted;
}
