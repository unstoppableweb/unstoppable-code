/**
 * Whether a page covers this window's content area: the docked Orchestrator
 * page, or an open live share (CAN-10474). The pages under it stay mounted
 * but hidden, so the chat they hold is not in view: it counts as not visible
 * for unread, attention and OS notifications (`getVisibleWorktreeKey`). Only
 * the main window's App sets it; the Orchestrator's own renderer never is
 * covered.
 */
let coveredByAppAdvisorDock = false;
let coveredByLiveShare = false;
const listeners = new Set<() => void>();

export function isMainContentCovered(): boolean {
  return coveredByAppAdvisorDock || coveredByLiveShare;
}

/**
 * The docked Orchestrator page in particular: its own panels are on screen
 * while it covers the rest, unless a live share covers it too.
 */
export function isMainContentCoveredByAppAdvisorDock(): boolean {
  return coveredByAppAdvisorDock;
}

export function isMainContentCoveredByLiveShare(): boolean {
  return coveredByLiveShare;
}

export function setMainContentCover(next: {
  readonly appAdvisorDock: boolean;
  readonly liveShare: boolean;
}): void {
  if (
    coveredByAppAdvisorDock === next.appAdvisorDock &&
    coveredByLiveShare === next.liveShare
  ) {
    return;
  }
  coveredByAppAdvisorDock = next.appAdvisorDock;
  coveredByLiveShare = next.liveShare;
  listeners.forEach((listener) => listener());
}

export function subscribeMainContentCover(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/**
 * Leaves the covering page (the docked Orchestrator, an open live share) for
 * an explicit navigation, through the handler the main window's App installs
 * (`lib/mainContentCoverLeave.ts`). A no-op elsewhere, the Orchestrator's own
 * renderer included. Kept here, free of store imports, so
 * `dismissPageLikeViewers` can call it without a cycle.
 */
let leaveHandler: (() => void) | null = null;

export function setMainContentCoverLeaveHandler(
  handler: () => void,
): () => void {
  leaveHandler = handler;
  return (): void => {
    if (leaveHandler === handler) leaveHandler = null;
  };
}

export function leaveMainContentCover(): void {
  leaveHandler?.();
}
