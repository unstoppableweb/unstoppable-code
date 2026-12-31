import { create } from 'zustand';

/** A subscription that signs in through the window's sign-in host. */
export type ProviderSignInSource = 'claude' | 'codex';

/** How a sign-in request ended, for the surface that asked for it. */
export interface ProviderSignInOutcome {
  /**
   * The latest attempt's terminal never started. A retry that started clears
   * it. A started terminal says nothing about whether sign-in finished:
   * readiness comes from the provider's own auth status.
   */
  readonly startFailed: boolean;
}

export interface ProviderSignInRequest {
  readonly id: number;
  readonly provider: ProviderSignInSource;
  readonly startFailed: boolean;
  readonly onSettled: ((outcome: ProviderSignInOutcome) => void) | undefined;
}

export type ProviderSignInOpenResult =
  | { readonly ok: true; readonly id: number }
  | { readonly ok: false; readonly reason: 'no-host' | 'busy' };

interface ProviderSignInState {
  /** Mounted hosts; the window renders the active request in one of them. */
  readonly hosts: number;
  /** At most one sign-in per window. */
  readonly active: ProviderSignInRequest | null;
}

/**
 * The window's provider sign-in. A surface asks for a sign-in here instead of
 * rendering its own modal, so the sign-in outlives the list, notice or chat
 * that started it (CAN-8108). `DesktopProviderSignInHost` renders it.
 */
export const useProviderSignInStore = create<ProviderSignInState>(() => ({
  hosts: 0,
  active: null,
}));

let nextRequestId = 1;

/** Registers a mounted host; the returned function unregisters it once. */
export function registerProviderSignInHost(): () => void {
  useProviderSignInStore.setState((s) => ({ hosts: s.hosts + 1 }));
  let registered = true;
  return (): void => {
    if (!registered) return;
    registered = false;
    useProviderSignInStore.setState((s) => ({ hosts: s.hosts - 1 }));
    // The last host took the modal with it: end the request so its caller
    // isn't left waiting.
    const { hosts, active } = useProviderSignInStore.getState();
    if (hosts === 0 && active !== null) settleProviderSignIn(active.id);
  };
}

/**
 * Opens `provider`'s sign-in. A second open for the active provider reuses
 * its request: no new terminal, and the first caller keeps its callback. Any
 * other provider is refused while one is open, as is any open without a host.
 */
export function openProviderSignIn(
  provider: ProviderSignInSource,
  onSettled?: (outcome: ProviderSignInOutcome) => void,
): ProviderSignInOpenResult {
  const { hosts, active } = useProviderSignInStore.getState();
  if (hosts === 0) return { ok: false, reason: 'no-host' };
  if (active !== null) {
    return active.provider === provider
      ? { ok: true, id: active.id }
      : { ok: false, reason: 'busy' };
  }
  const id = nextRequestId++;
  useProviderSignInStore.setState({
    active: { id, provider, startFailed: false, onSettled },
  });
  return { ok: true, id };
}

/** Records the active request's latest start; other requests' are dropped. */
export function noteProviderSignInStart(id: number, started: boolean): void {
  const { active } = useProviderSignInStore.getState();
  if (active === null || active.id !== id) return;
  if (active.startFailed === !started) return;
  useProviderSignInStore.setState({
    active: { ...active, startFailed: !started },
  });
}

/**
 * Ends request `id` if it is still the active one, then tells its caller,
 * once. A late close from an earlier request does nothing.
 */
export function settleProviderSignIn(id: number): void {
  const { active } = useProviderSignInStore.getState();
  if (active === null || active.id !== id) return;
  useProviderSignInStore.setState({ active: null });
  active.onSettled?.({ startFailed: active.startFailed });
}
