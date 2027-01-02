import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

export const LINEAR_CONNECTION_CHANGED_EVENT =
  'canopy:linear-connection-changed';

export const ISSUE_TRACKER_SITES_CHANGED_EVENT =
  'canopy:issue-tracker-sites-changed';

const ISSUE_TRACKER_SITES_CHANGE_KEY = 'canopy:issue-tracker-sites-change';

export const GITHUB_CONNECTION_CHANGED_EVENT =
  'canopy:github-connection-changed';

export const MODEL_GATEWAY_CREDENTIAL_CHANGED_EVENT =
  'canopy:model-gateway-credential-changed';

export function notifyLinearConnectionChanged(connected: boolean): void {
  window.dispatchEvent(
    new CustomEvent(LINEAR_CONNECTION_CHANGED_EVENT, { detail: { connected } }),
  );
}

export function notifyIssueTrackerSitesChanged(): void {
  window.dispatchEvent(new Event(ISSUE_TRACKER_SITES_CHANGED_EVENT));
  try {
    window.localStorage.setItem(
      ISSUE_TRACKER_SITES_CHANGE_KEY,
      crypto.randomUUID(),
    );
  } catch (error) {
    reportClientAppError(error);
  }
}

export function followIssueTrackerSitesInOtherWindows(): void {
  window.addEventListener('storage', ({ key }) => {
    if (key === ISSUE_TRACKER_SITES_CHANGE_KEY)
      window.dispatchEvent(new Event(ISSUE_TRACKER_SITES_CHANGED_EVENT));
  });
}

export function notifyGitHubConnectionChanged(): void {
  window.dispatchEvent(new Event(GITHUB_CONNECTION_CHANGED_EVENT));
}

export function notifyModelGatewayCredentialChanged(): void {
  window.dispatchEvent(new Event(MODEL_GATEWAY_CREDENTIAL_CHANGED_EVENT));
}

export function subscribeToConnectionChange(
  eventName: string,
  onChange: (connected: boolean) => void,
): () => void {
  const listener = (event: Event): void => {
    const detail: unknown = event instanceof CustomEvent ? event.detail : null;
    onChange(
      typeof detail !== 'object' ||
        detail === null ||
        Reflect.get(detail, 'connected') !== false,
    );
  };
  window.addEventListener(eventName, listener);
  return (): void => {
    window.removeEventListener(eventName, listener);
  };
}
