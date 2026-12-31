import { create } from 'zustand';

export type ProviderSignInSource = 'claude' | 'codex';

export interface ProviderSignInOutcome {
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
  readonly hosts: number;
  readonly active: ProviderSignInRequest | null;
}

export const useProviderSignInStore = create<ProviderSignInState>(() => ({
  hosts: 0,
  active: null,
}));

let nextRequestId = 1;

export function registerProviderSignInHost(): () => void {
  useProviderSignInStore.setState((s) => ({ hosts: s.hosts + 1 }));
  let registered = true;
  return (): void => {
    if (!registered) return;
    registered = false;
    useProviderSignInStore.setState((s) => ({ hosts: s.hosts - 1 }));
    const { hosts, active } = useProviderSignInStore.getState();
    if (hosts === 0 && active !== null) settleProviderSignIn(active.id);
  };
}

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

export function noteProviderSignInStart(id: number, started: boolean): void {
  const { active } = useProviderSignInStore.getState();
  if (active === null || active.id !== id) return;
  if (active.startFailed === !started) return;
  useProviderSignInStore.setState({
    active: { ...active, startFailed: !started },
  });
}

export function settleProviderSignIn(id: number): void {
  const { active } = useProviderSignInStore.getState();
  if (active === null || active.id !== id) return;
  useProviderSignInStore.setState({ active: null });
  active.onSettled?.({ startFailed: active.startFailed });
}
