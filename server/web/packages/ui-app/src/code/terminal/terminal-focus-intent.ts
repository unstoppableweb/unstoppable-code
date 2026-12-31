interface PendingFocusRequest {
  readonly ownerDocument: Document;
  readonly recordedAt: number;
  readonly isCurrent?: () => boolean;
}

const REQUEST_TTL_MS = 10_000;

const pendingRequests = new Map<string, PendingFocusRequest>();
const listeners = new Set<() => void>();
const focusedWindows = new WeakMap<Window, boolean>();
const trackedWindows = new WeakSet<Window>();
let revision = 0;

function notify(): void {
  revision += 1;
  Array.from(listeners).forEach((listener) => {
    listener();
  });
}

function discardPendingRequestsForWindow(ownerWindow: Window): void {
  let changed = false;
  for (const [terminalId, request] of Array.from(pendingRequests.entries())) {
    if (request.ownerDocument.defaultView !== ownerWindow) continue;
    pendingRequests.delete(terminalId);
    changed = true;
  }
  if (changed) notify();
}

function pruneExpiredRequests(now: number): void {
  for (const [terminalId, request] of Array.from(pendingRequests.entries())) {
    if (now - request.recordedAt < REQUEST_TTL_MS) continue;
    pendingRequests.delete(terminalId);
  }
}

function installWindowFocusTracking(ownerDocument: Document): Window | null {
  const ownerWindow = ownerDocument.defaultView;
  if (ownerWindow === null) return null;
  if (trackedWindows.has(ownerWindow)) return ownerWindow;
  trackedWindows.add(ownerWindow);
  const handleBlur = (): void => {
    focusedWindows.set(ownerWindow, false);
    discardPendingRequestsForWindow(ownerWindow);
  };
  const handleFocus = (): void => {
    focusedWindows.set(ownerWindow, true);
  };
  const handlePageHide = (): void => {
    discardPendingRequestsForWindow(ownerWindow);
    focusedWindows.delete(ownerWindow);
    trackedWindows.delete(ownerWindow);
    ownerWindow.removeEventListener('blur', handleBlur);
    ownerWindow.removeEventListener('focus', handleFocus);
    ownerWindow.removeEventListener('pagehide', handlePageHide);
  };
  ownerWindow.addEventListener('blur', handleBlur);
  ownerWindow.addEventListener('focus', handleFocus);
  ownerWindow.addEventListener('pagehide', handlePageHide);
  return ownerWindow;
}

if (typeof document !== 'undefined') installWindowFocusTracking(document);

function isWindowFocused(
  ownerWindow: Window,
  ownerDocument: Document,
): boolean {
  return focusedWindows.get(ownerWindow) ?? ownerDocument.hasFocus();
}

export function requestTerminalFocus(
  terminalId: string,
  ownerDocument: Document = document,
  isCurrent?: () => boolean,
): void {
  if (isCurrent && !isCurrent()) return;
  const ownerWindow = installWindowFocusTracking(ownerDocument);
  if (ownerWindow !== null && !isWindowFocused(ownerWindow, ownerDocument)) {
    return;
  }
  const now = Date.now();
  pruneExpiredRequests(now);
  pendingRequests.set(terminalId, {
    ownerDocument,
    recordedAt: now,
    isCurrent,
  });
  notify();
}

export function consumeTerminalFocusRequest(
  terminalId: string,
  ownerDocument: Document = document,
): boolean {
  const request = pendingRequests.get(terminalId);
  if (request === undefined) return false;
  if (request.ownerDocument !== ownerDocument) return false;
  pendingRequests.delete(terminalId);
  if (request.isCurrent && !request.isCurrent()) return false;
  if (Date.now() - request.recordedAt >= REQUEST_TTL_MS) return false;
  const ownerWindow = installWindowFocusTracking(ownerDocument);
  return ownerWindow === null || isWindowFocused(ownerWindow, ownerDocument);
}

export function clearTerminalFocusRequest(terminalId: string): void {
  pendingRequests.delete(terminalId);
}

export function subscribeTerminalFocusRequests(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function getTerminalFocusRequestRevision(): number {
  return revision;
}

export function __resetTerminalFocusIntentForTests(): void {
  pendingRequests.clear();
  listeners.clear();
  revision = 0;
  if (typeof window !== 'undefined') focusedWindows.set(window, true);
}
