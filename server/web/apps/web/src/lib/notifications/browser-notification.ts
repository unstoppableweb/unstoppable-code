export interface ShownBrowserNotification {
  readonly close: () => void;
}

function notificationApi(): typeof Notification | null {
  return typeof window === 'undefined' || !('Notification' in window)
    ? null
    : window.Notification;
}

export function showBrowserNotification(options: {
  readonly title: string;
  readonly body: string;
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
    return null;
  }
}

let promptArmed = false;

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
