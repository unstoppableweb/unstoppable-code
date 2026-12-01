import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useEffect, useRef, useState } from 'react';
import { emitPreferencesUpdated } from '@/lib/preferences-events';
import { type InlineFailure } from '@/lib/inline-app-error';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { antigravitySignInState } from '@/lib/antigravity-settings';

const SETTING_READ_FAILED: InlineFailure = {
  error: "Couldn't read the Antigravity connection setting. Try again.",
};
const CONNECTION_CHECK_FAILED: InlineFailure = {
  error: "Couldn't check your Google connection. Try again.",
};
const SIGN_IN_REQUIRED: InlineFailure = {
  error: 'Sign in with your personal Google account to refresh models.',
};
const MODEL_REFRESH_FAILED: InlineFailure = {
  error: "Couldn't refresh Antigravity models. Try again.",
};
const PAIRED_SIGN_IN: InlineFailure = {
  error:
    'To sign in to Google, open Providers in Settings on the paired computer.',
};

interface ConnectionAttempt {
  readonly connectId?: string;
}

export interface AntigravityConnection {
  readonly signInUnknown: boolean;
  /** The runtime accepted a Google session. */
  readonly connected: boolean;
  /** The person turned the connection off in this app. */
  readonly disconnected: boolean;
  /** The setting is still being read. */
  readonly loading: boolean;
  readonly busy: boolean;
  readonly error: InlineFailure | null;
  /** A failed model refresh while the account is still connected. */
  readonly refreshWarning: InlineFailure | null;
  /** The terminal sign-in is open. */
  readonly signIn: boolean;
  /** Check the current Google session before opening the terminal. */
  readonly setSignIn: (open: boolean) => void;
  /** Read the model list again, as after a sign-in. */
  readonly refresh: (connectIfRequired?: boolean) => Promise<void>;
  readonly changeConnection: (disconnect: boolean) => Promise<void>;
  /** Read the connection setting again, after its first read failed. */
  readonly recheck: () => void;
}

/**
 * Antigravity's connection through a Google subscription: whether its models
 * are there, whether the person turned it off, and the actions that change
 * it. Settings' row and first run's agents step both draw it.
 */
export function useAntigravityConnection(
  initialDisconnected?: boolean,
): AntigravityConnection {
  const seeded = useRef(initialDisconnected !== undefined);
  const signInState = useModelCatalogStore((state) =>
    antigravitySignInState(state.snapshot),
  );
  const [signIn, setSignIn] = useState(false);
  const discovery = useModelCatalogStore(
    (state) => state.snapshot?.antigravityDiscovery,
  );
  const [disconnected, setDisconnected] = useState(
    initialDisconnected ?? false,
  );
  const disconnectedRef = useRef(initialDisconnected ?? false);
  const attempt = useRef<ConnectionAttempt | null>(null);
  const [loading, setLoading] = useState(!seeded.current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<InlineFailure | null>(null);
  useEffect(() => {
    const unsubscribe = useModelCatalogStore.subscribe(({ snapshot }) => {
      if (
        snapshot?.antigravitySignIn === 'required' &&
        snapshot.antigravityConnectId &&
        snapshot.antigravityConnectId === attempt.current?.connectId &&
        !disconnectedRef.current
      ) {
        attempt.current = null;
        setError(null);
        setBusy(false);
        setSignIn(true);
      }
    });
    return (): void => {
      attempt.current = null;
      // Settings can hide this row with Activity and later reuse its state.
      setBusy(false);
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    setError((shown) =>
      (shown === MODEL_REFRESH_FAILED && discovery === 'ready') ||
      ((shown === CONNECTION_CHECK_FAILED || shown === PAIRED_SIGN_IN) &&
        signInState !== 'unknown') ||
      (shown === SIGN_IN_REQUIRED && signInState === 'connected')
        ? null
        : shown,
    );
    if (signInState === 'connected') setSignIn(false);
  }, [signInState, discovery]);
  // Bumped by recheck, to run the setting's read again.
  const [readRound, setReadRound] = useState(0);
  useEffect(() => {
    let current = true;
    let synced = false;
    if (!seeded.current || readRound > 0) setLoading(true);
    const readSucceeded = (): void =>
      setError((shown) => (shown === SETTING_READ_FAILED ? null : shown));
    const unsubscribe = window.api.onPreferencesSynced((preferences) => {
      synced = true;
      readSucceeded();
      const wasDisconnected = disconnectedRef.current;
      disconnectedRef.current =
        preferences.googleSubscriptionDisconnected === true;
      if (disconnectedRef.current) {
        // Other preference saves repeat the old value while Reconnect is saving.
        if (!wasDisconnected && attempt.current?.connectId) {
          attempt.current = null;
          setBusy(false);
        }
        setSignIn(false);
      }
      setDisconnected(disconnectedRef.current);
    });
    void window.api
      .loadPreferences()
      .then((preferences) => {
        if (!current) return;
        readSucceeded();
        if (!synced) {
          disconnectedRef.current =
            preferences.googleSubscriptionDisconnected === true;
          setDisconnected(preferences.googleSubscriptionDisconnected === true);
        }
      })
      .catch((reason: unknown) => {
        reportClientAppError(reason);
        if (current && !synced) setError(SETTING_READ_FAILED);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return (): void => {
      current = false;
      unsubscribe();
    };
  }, [readRound]);
  const startAttempt = (connect: boolean): ConnectionAttempt => {
    const next: ConnectionAttempt = connect
      ? { connectId: crypto.randomUUID() }
      : {};
    attempt.current = next;
    setBusy(true);
    setError(null);
    return next;
  };
  const readModels = async (
    probe: boolean,
    current: ConnectionAttempt,
  ): Promise<void> => {
    const before = useModelCatalogStore.getState().snapshot;
    const reply = await window.api.getModelRegistry(
      probe
        ? {
            probe: true,
            recheck: true,
            ...(current.connectId && {
              antigravityConnectId: current.connectId,
            }),
          }
        : { probe: false },
    );
    if (current !== attempt.current || (probe && disconnectedRef.current))
      return;
    // A disconnect or a newer probe in another window can publish while
    // this request waits for the paired host's setup facts.
    const catalog = useModelCatalogStore.getState();
    let snapshot = reply;
    if (catalog.snapshot && catalog.snapshot !== before)
      snapshot = catalog.snapshot;
    else catalog.hydrate(reply);
    if (!probe) return;
    const signInState = antigravitySignInState(snapshot);
    if (signInState === 'connected') return;
    const requiresSignIn =
      signInState === 'required' &&
      antigravitySignInState(reply) === 'required';
    if (current.connectId && requiresSignIn) setSignIn(true);
    else if (requiresSignIn) setError(SIGN_IN_REQUIRED);
    else
      setError(
        reply.antigravitySignIn === undefined
          ? PAIRED_SIGN_IN
          : CONNECTION_CHECK_FAILED,
      );
  };
  const refresh = async (connectIfRequired = false): Promise<void> => {
    const current = startAttempt(connectIfRequired);
    try {
      await readModels(true, current);
    } catch (reason) {
      reportClientAppError(reason);
      if (attempt.current === current) setError(MODEL_REFRESH_FAILED);
    } finally {
      if (attempt.current === current) setBusy(false);
    }
  };
  const changeConnection = async (disconnect: boolean): Promise<void> => {
    const current = startAttempt(!disconnect);
    try {
      const preferences = await window.api.savePreferences({
        googleSubscriptionDisconnected: disconnect,
      });
      if (current !== attempt.current) return;
      disconnectedRef.current =
        preferences.googleSubscriptionDisconnected === true;
      setDisconnected(preferences.googleSubscriptionDisconnected === true);
      emitPreferencesUpdated(preferences);
      await readModels(!disconnect, current);
    } catch (reason) {
      reportClientAppError(reason);
      if (current === attempt.current)
        setError({
          error: disconnect
            ? "Couldn't disconnect Antigravity. Try again."
            : "Couldn't reconnect Antigravity. Try again.",
        });
    } finally {
      if (current === attempt.current) setBusy(false);
    }
  };
  const connected = signInState === 'connected';
  // Moving between provider groups remounts the row. The discovery result
  // belongs to the catalog and still applies in the new group.
  const refreshWarning =
    connected &&
    !disconnected &&
    !busy &&
    (error === MODEL_REFRESH_FAILED || discovery === 'inconclusive')
      ? MODEL_REFRESH_FAILED
      : null;
  return {
    connected,
    signInUnknown: signInState === 'unknown',
    disconnected,
    loading,
    busy,
    error: refreshWarning === error ? null : error,
    refreshWarning,
    signIn,
    setSignIn: (open): void => {
      if (open) void refresh(true);
      else {
        attempt.current = null;
        setBusy(false);
        setSignIn(false);
      }
    },
    refresh,
    changeConnection,
    recheck: (): void => setReadRound((round) => round + 1),
  };
}
