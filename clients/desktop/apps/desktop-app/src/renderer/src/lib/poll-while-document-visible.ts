export function pollWhileDocumentVisible(
  tick: () => void,
  intervalMs: number,
  onShown: () => void = tick,
): () => void {
  let timer: number | undefined;
  let paused = false;
  const stop = (): void => {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  };
  const start = (): void => {
    stop();
    timer = window.setInterval(tick, intervalMs);
  };
  const visibilityChanged = (): void => {
    if (document.visibilityState === 'hidden') {
      paused = true;
      stop();
      return;
    }
    if (!paused) return;
    paused = false;
    onShown();
    start();
  };
  document.addEventListener('visibilitychange', visibilityChanged);
  if (document.visibilityState === 'hidden') paused = true;
  else start();
  return (): void => {
    document.removeEventListener('visibilitychange', visibilityChanged);
    stop();
  };
}
