let coveredByAppAdvisorDock = false;
let coveredByLiveShare = false;
let coveredByNewBotSetup = false;
const listeners = new Set<() => void>();

export function isMainContentCovered(): boolean {
  return coveredByAppAdvisorDock || coveredByLiveShare || coveredByNewBotSetup;
}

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
