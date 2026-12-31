declare global {
  interface MediaSession {
    setActionHandler(
      action: 'togglemicrophone' | 'hangup',
      handler: MediaSessionActionHandler | null,
    ): void;
  }
}

export interface VoiceCallPresenceHandlers {
  toggleMicrophone(): void;
  hangUp(): void;
}

export interface VoiceCallPresence {
  start(handlers: VoiceCallPresenceHandlers): void;
  stop(): void;
}

const MEDIA_TITLE = 'Voice mode';

const CALL_ACTIONS = ['togglemicrophone', 'hangup'] as const;

function setHandler(
  session: MediaSession,
  action: (typeof CALL_ACTIONS)[number],
  handler: MediaSessionActionHandler | null,
): void {
  try {
    session.setActionHandler(action, handler);
  } catch {}
}

export function createVoiceCallPresence(): VoiceCallPresence {
  let live = false;
  let lock: WakeLockSentinel | null = null;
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

  const acquire = (): void => {
    if (!live || lock !== null || requesting) return;
    if (!hasNavigator || !('wakeLock' in navigator)) return;
    if (hasDocument && document.visibilityState !== 'visible') return;
    requesting = true;
    navigator.wakeLock.request('screen').then(
      (sentinel) => {
        requesting = false;
        if (!live) {
          void sentinel.release().catch(() => undefined);
          return;
        }
        lock = sentinel;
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
