type Listener = (browserId: string) => void;

const listeners = new Set<Listener>();
let pendingBrowserId: string | null = null;

export function requestBrowserUrlFocus(browserId: string): void {
  pendingBrowserId = browserId;
  listeners.forEach((listener) => {
    listener(browserId);
  });
}

export function subscribeBrowserUrlFocus(listener: Listener): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function consumePendingBrowserUrlFocus(browserId: string): boolean {
  if (pendingBrowserId !== browserId) {
    return false;
  }
  pendingBrowserId = null;
  return true;
}
