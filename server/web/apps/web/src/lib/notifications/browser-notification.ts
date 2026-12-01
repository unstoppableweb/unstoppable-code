// The browser's system notification for the web app (CAN-5656): the web's
// counterpart of the desktop's OS notification for a chat that needs the
// user. Browsers allow the permission prompt only from a user gesture, so the
// first alert arms a one-time prompt on the next click or key press.

export interface ShownBrowserNotification {
  readonly close: () => void;
}

function notificationApi(): typeof Notification | null {
  return typeof window === 'undefined' || !('Notification' in window)
    ? null
    : window.Notification;
}

/**
 * Show a notification when the user has allowed them; `null` otherwise.
 * Clicking it focuses the page and runs `onClick`.
 */
export function showBrowserNotification(options: {
  readonly title: string;
  readonly body: string;
  /** Replaces an earlier notification with the same tag. */
  readonly tag: string;
  readonly onClick: () => void;
}): ShownBrowserNotification | null {
  const api = notificationApi();
  if (api?.permission !== 'granted') return null;
  try {
    const notification = new api(options.title, {
      body: options.body,
      tag: options.tag,
    });
    notification.onclick = (): void => {
      window.focus();
      options.onClick();
      notification.close();
    };
    return { close: (): void => notification.close() };
  } catch {
    // Some browsers (Android Chrome) allow only service-worker notifications.
    return null;
  }
}

let promptArmed = false;

/**
 * Ask for notification permission on the user's next click or key press,
 * once per page, while the browser has not been answered yet.
 */
export function requestBrowserNotificationPermissionOnNextGesture(): void {
  const api = notificationApi();
  if (promptArmed || api?.permission !== 'default') return;
  promptArmed = true;
  const controller = new AbortController();
  const ask = (): void => {
    controller.abort();
    void api.requestPermission().catch(() => undefined);
  };
  window.addEventListener('pointerdown', ask, {
    capture: true,
    signal: controller.signal,
  });
  window.addEventListener('keydown', ask, {
    capture: true,
    signal: controller.signal,
  });
}
