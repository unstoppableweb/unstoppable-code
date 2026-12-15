const subscribers = new Set<() => void>();

export function subscribeAiCreditsAvailabilityInvalidation(
  listener: () => void,
): () => void {
  subscribers.add(listener);
  return (): void => {
    subscribers.delete(listener);
  };
}

export function notifyAiCreditsAvailabilityInvalidation(): void {
  subscribers.forEach((notify) => notify());
}
