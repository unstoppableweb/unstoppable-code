/** Idle work with a hard deadline, cancellable even before document load. */
export function scheduleIdleTask(
  callback: () => void,
  maximumDelayMs = 4_000,
): () => void {
  let finished = false;
  let idle: number | undefined;
  const run = (): void => {
    if (finished) return;
    finished = true;
    window.clearTimeout(deadline);
    if (idle !== undefined) window.cancelIdleCallback?.(idle);
    window.removeEventListener('load', onLoad);
    callback();
  };
  const onLoad = (): void => {
    if (typeof window.requestIdleCallback === 'function')
      idle = window.requestIdleCallback(run, { timeout: maximumDelayMs });
  };
  const deadline = window.setTimeout(run, maximumDelayMs);
  if (document.readyState === 'complete') onLoad();
  else window.addEventListener('load', onLoad, { once: true });
  return (): void => {
    finished = true;
    window.clearTimeout(deadline);
    if (idle !== undefined) window.cancelIdleCallback?.(idle);
    window.removeEventListener('load', onLoad);
  };
}

/**
 * Marketing waits for load before the bounded idle window begins. A document
 * that starts a download navigation, like `/download/started`, reaches
 * `complete` without Chromium dispatching `load`, so completion counts too.
 */
export function scheduleAfterLoadIdleTask(callback: () => void): () => void {
  let cancel: (() => void) | undefined;
  const stopWaiting = (): void => {
    window.removeEventListener('load', loaded);
    document.removeEventListener('readystatechange', loaded);
  };
  function loaded(): void {
    if (cancel !== undefined || document.readyState !== 'complete') return;
    stopWaiting();
    cancel = scheduleIdleTask(callback);
  }
  if (document.readyState === 'complete') loaded();
  else {
    window.addEventListener('load', loaded);
    document.addEventListener('readystatechange', loaded);
  }
  return (): void => {
    stopWaiting();
    cancel?.();
  };
}
