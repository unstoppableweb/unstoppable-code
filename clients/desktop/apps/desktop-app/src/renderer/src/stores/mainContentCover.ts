/**
 * Whether a page covers this window's content area: the docked Orchestrator
 * page, an open live share (CAN-10474) or the New Bot setup (CAN-10611). The pages under it stay mounted
 * but hidden, so the chat they hold is not in view: it counts as not visible
 * for unread, attention and OS notifications (`getVisibleWorktreeKey`). Only
 * the main window's App sets it; the Orchestrator's own renderer never is
 * covered.
 */
let coveredByAppAdvisorDock = false;
let coveredByLiveShare = false;
let coveredByNewBotSetup = false;
const listeners = new Set<() => void>();

export function isMainContentCovered(): boolean {
  return coveredByAppAdvisorDock || coveredByLiveShare || coveredByNewBotSetup;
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
  readonly newBotSetup: boolean;
}): void {
  if (
    coveredByAppAdvisorDock === next.appAdvisorDock &&
    coveredByLiveShare === next.liveShare &&
    coveredByNewBotSetup === next.newBotSetup
  ) {
    return;
  }
  coveredByAppAdvisorDock = next.appAdvisorDock;
  coveredByLiveShare = next.liveShare;
  coveredByNewBotSetup = next.newBotSetup;
  listeners.forEach((listener) => listener());
}

export function subscribeMainContentCover(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

/**
 * Leaves the covering pages (the docked Orchestrator, an open live share, the
 * New Bot setup) for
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
