let redeclareHandler: (() => void) | null = null;

export function setChatInterestRedeclareHandler(
  handler: () => void,
): () => void {
  redeclareHandler = handler;
  return (): void => {
    if (redeclareHandler === handler) redeclareHandler = null;
  };
}

export function requestChatInterestRedeclare(): void {
  redeclareHandler?.();
}
