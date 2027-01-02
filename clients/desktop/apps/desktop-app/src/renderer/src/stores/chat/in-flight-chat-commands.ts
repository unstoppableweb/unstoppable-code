const inFlight = new Set<Promise<unknown>>();

export function trackChatCommand<T>(submitted: Promise<T>): Promise<T> {
  inFlight.add(submitted);
  const forget = (): void => {
    inFlight.delete(submitted);
  };
  submitted.then(forget, forget);
  return submitted;
}

export async function waitForInFlightChatCommands(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled(inFlight);
}
