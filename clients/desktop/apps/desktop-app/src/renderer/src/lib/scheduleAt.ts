const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function scheduleAt(at: number, callback: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    const remaining = at - Date.now();
    if (remaining <= 0) {
      timer = undefined;
      callback();
      return;
    }
    timer = setTimeout(arm, Math.min(remaining, MAX_TIMER_DELAY_MS));
  };
  timer = setTimeout(
    arm,
    Math.min(Math.max(at - Date.now(), 0), MAX_TIMER_DELAY_MS),
  );
  return (): void => {
    if (timer !== undefined) clearTimeout(timer);
  };
}
