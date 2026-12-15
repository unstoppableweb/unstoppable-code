declare global {
  // The Media Session video conferencing actions. Browsers that don't know
  // them throw, which `setHandler` below catches.
  interface MediaSession {
    setActionHandler(
      action: 'togglemicrophone' | 'hangup',
      handler: MediaSessionActionHandler | null,
    ): void;
  }
}

/** What the system's call controls (lock screen, headset, notification) do. */
export interface VoiceCallPresenceHandlers {
  toggleMicrophone(): void;
  hangUp(): void;
}

/**
 * How a live voice call shows outside the page (CAN-8620): the screen stays
 * on while it runs, and the browser's media controls name it and can mute or
 * end it. Every API is optional; where one is missing, that part does
 * nothing. Tests substitute a fake.
 */
export interface VoiceCallPresence {
  /** The call went live. Calling it again while live does nothing. */
  start(handlers: VoiceCallPresenceHandlers): void;
  /** The call ended: releases everything {@link start} took. Idempotent. */
  stop(): void;
}

/** What the browser's media controls show; no chat title or computer name. */
const MEDIA_TITLE = 'Voice mode';

const CALL_ACTIONS = ['togglemicrophone', 'hangup'] as const;

function setHandler(
  session: MediaSession,
  action: (typeof CALL_ACTIONS)[number],
  handler: MediaSessionActionHandler | null,
): void {
  try {
    session.setActionHandler(action, handler);
  } catch {
    // This browser doesn't offer the action.
  }
}

/** The browser's {@link VoiceCallPresence}, feature-detected throughout. */
export function createVoiceCallPresence(): VoiceCallPresence {
  let live = false;
  let lock: WakeLockSentinel | null = null;
  /** A wake lock request is in flight. */
  let requesting = false;

  const hasDocument = typeof document !== 'undefined';
  const hasNavigator = typeof navigator !== 'undefined';
  const mediaSession =
    hasNavigator && 'mediaSession' in navigator ? navigator.mediaSession : null;

  const release = (): void => {
    const held = lock;
    lock = null;
    if (held !== null) void held.release().catch(() => undefined);
  };

  /** Asks to keep the screen on; a refusal (page hidden, power saving) is ignored. */
  const acquire = (): void => {
    if (!live || lock !== null || requesting) return;
    if (!hasNavigator || !('wakeLock' in navigator)) return;
    if (hasDocument && document.visibilityState !== 'visible') return;
    requesting = true;
    navigator.wakeLock.request('screen').then(
      (sentinel) => {
        requesting = false;
        // The call ended while the request was in flight.
        if (!live) {
          void sentinel.release().catch(() => undefined);
          return;
        }
        lock = sentinel;
        // The browser lets go of it when the page is hidden.
        sentinel.addEventListener('release', () => {
          if (lock === sentinel) lock = null;
        });
      },
      () => {
        requesting = false;
      },
    );
  };

  const onVisibilityChange = (): void => {
    if (live && document.visibilityState === 'visible') acquire();
  };

  return {
    start(handlers) {
      if (live) return;
      live = true;
      acquire();
      if (hasDocument)
        document.addEventListener('visibilitychange', onVisibilityChange);
      if (mediaSession !== null) {
        if (typeof MediaMetadata !== 'undefined')
          mediaSession.metadata = new MediaMetadata({ title: MEDIA_TITLE });
        setHandler(mediaSession, 'togglemicrophone', () =>
          handlers.toggleMicrophone(),
        );
        setHandler(mediaSession, 'hangup', () => handlers.hangUp());
      }
    },
    stop() {
      if (!live) return;
      live = false;
      release();
      if (hasDocument)
        document.removeEventListener('visibilitychange', onVisibilityChange);
      if (mediaSession !== null) {
        mediaSession.metadata = null;
        for (const action of CALL_ACTIONS)
          setHandler(mediaSession, action, null);
      }
    },
  };
}
