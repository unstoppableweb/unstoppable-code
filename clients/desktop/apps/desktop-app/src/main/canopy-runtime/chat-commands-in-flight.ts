const inFlight = new Set<Promise<unknown>>();

export function trackChatCommand<Result>(
  run: Promise<Result>,
): Promise<Result> {
  inFlight.add(run);
  const forget = (): void => {
    inFlight.delete(run);
  };
  void run.then(forget, forget);
  return run;
}

export function hasChatCommandsInFlight(): boolean {
  return inFlight.size > 0;
}

export async function settleChatCommandsInFlight(): Promise<void> {
  await Promise.allSettled(inFlight);
}
