let ownerId: string | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function tryClaimSpeechModelAutostart(id: string): boolean {
  if (ownerId !== null) return ownerId === id;
  ownerId = id;
  notify();
  return true;
}

export function clearSpeechModelAutostart(id: string): void {
  if (ownerId !== id) return;
  ownerId = null;
  notify();
}

export function isSpeechModelAutostartOwner(id: string): boolean {
  return ownerId === id;
}

export function hasOtherSpeechModelAutostartOwner(id: string): boolean {
  return ownerId !== null && ownerId !== id;
}

export function getSpeechModelAutostartOwner(): string | null {
  return ownerId;
}

export function subscribeSpeechModelAutostart(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}
