let connectionGeneration = 0;
const disconnectListeners = new Set<(generation: number) => void>();

export function getAntigravityConnectionGeneration(): number {
  return connectionGeneration;
}

export function onAntigravityDisconnect(
  listener: (generation: number) => void,
): () => void {
  disconnectListeners.add(listener);
  return (): void => {
    disconnectListeners.delete(listener);
  };
}

export function retireAntigravityConnection(disconnected: boolean): void {
  connectionGeneration += 1;
  if (!disconnected) return;
  const generation = connectionGeneration;
  for (const listener of Array.from(disconnectListeners)) {
    try {
      listener(generation);
    } catch {}
  }
}
