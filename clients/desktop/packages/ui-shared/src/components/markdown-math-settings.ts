let singleDollarMath = true;
const listeners = new Set<() => void>();

export function isSingleDollarMathEnabled(): boolean {
  return singleDollarMath;
}

export function setSingleDollarMathEnabled(enabled: boolean): void {
  if (enabled === singleDollarMath) return;
  singleDollarMath = enabled;
  for (const listener of listeners) listener();
}

export function subscribeSingleDollarMath(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
