export function flushTurnFeedbackOutbox(): Promise<void> {
  return Promise.resolve();
}

export function subscribeTurnFeedbackFlush(): () => void {
  return (): void => undefined;
}
