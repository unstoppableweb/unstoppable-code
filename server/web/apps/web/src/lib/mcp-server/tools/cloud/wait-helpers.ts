import type { Activity } from '@canopy/protocol/portable-tasks';
export async function waitForManagedSummary<
  T extends { activity: Activity; observedAt: string | null },
>(
  load: () => Promise<T>,
  input: {
    until: 'change' | 'idle' | 'agent_idle';
    timeoutSeconds: number;
    afterTurnId?: string;
  },
  signatureOf: (value: T) => string = (value) =>
    JSON.stringify({
      ...value,
      observedAt: undefined,
      source: undefined,
      observationKind: undefined,
      repliedAt: undefined,
    }),
): Promise<{ value: T; changed: boolean; timedOut: boolean }> {
  const deadline = Date.now() + input.timeoutSeconds * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bounded = async (): Promise<T | null> => {
    try {
      return await Promise.race([
        load(),
        new Promise<null>((resolve) => {
          timer = setTimeout(
            () => resolve(null),
            Math.max(0, deadline - Date.now()),
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const first = await bounded();
  if (first === null) throw new Error('The initial activity read timed out.');
  let value = first;
  const signature = signatureOf(first);
  let changed = false;
  while (true) {
    const afterChanged =
      input.afterTurnId !== undefined &&
      'lastTurn' in value &&
      typeof value.lastTurn === 'object' &&
      value.lastTurn !== null &&
      'turnId' in value.lastTurn &&
      value.lastTurn.turnId !== input.afterTurnId;
    changed = afterChanged || signatureOf(value) !== signature;
    const done =
      input.until === 'idle'
        ? value.activity.status === 'idle' &&
          !('setup' in value && value.setup === 'pending')
        : input.until === 'agent_idle'
          ? value.activity.agent?.state === 'idle'
          : changed;
    if (done) return { value, changed, timedOut: false };
    if (Date.now() >= deadline) return { value, changed, timedOut: true };
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(500, deadline - Date.now())),
    );
    const next = await bounded();
    if (next === null) return { value, changed, timedOut: true };
    value = next;
  }
}
