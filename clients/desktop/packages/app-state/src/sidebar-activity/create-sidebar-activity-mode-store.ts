import { create } from 'zustand';
import { createClientStore } from '../create-client-store';
import {
  CLIENT_STORE_DISPOSE,
  type ClientStore,
} from '../client-store-lifecycle';
import {
  buildSidebarActivitySnapshot,
  type SidebarActivityBuildInput,
  type SidebarActivitySnapshot,
} from './sidebar-activity-mode-model';

export type SidebarActivityLoader = () => Promise<SidebarActivityBuildInput>;

export type SidebarActivityStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface SidebarActivityModeState {
  readonly enabled: boolean;
  readonly status: SidebarActivityStatus;
  readonly snapshot: SidebarActivitySnapshot | null;
  readonly sessionKey: string | null;
  readonly enable: (load: SidebarActivityLoader, sessionKey: string) => void;
  readonly disable: () => void;
  readonly toggle: (load: SidebarActivityLoader, sessionKey: string) => void;
  readonly retry: () => void;
}

const DISABLED = {
  enabled: false,
  status: 'idle',
  snapshot: null,
  sessionKey: null,
} as const;

export function createSidebarActivityModeStore(): ClientStore<SidebarActivityModeState> {
  let generation = 0;
  let loader: SidebarActivityLoader | null = null;

  const store: ClientStore<SidebarActivityModeState> =
    create<SidebarActivityModeState>()((set, get) => {
      const start = (load: SidebarActivityLoader, sessionKey: string): void => {
        generation += 1;
        const request = generation;
        loader = load;
        set({
          enabled: true,
          status: 'loading',
          snapshot: null,
          sessionKey,
        });
        let pending: Promise<SidebarActivityBuildInput>;
        try {
          pending = load();
        } catch (error) {
          pending = Promise.reject(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
        pending.then(
          (input) => {
            if (request !== generation) return;
            let snapshot: SidebarActivitySnapshot;
            try {
              snapshot = buildSidebarActivitySnapshot(input);
            } catch {
              set({ status: 'error' });
              return;
            }
            set({
              status: 'ready',
              snapshot,
            });
          },
          () => {
            if (request !== generation) return;
            set({ status: 'error' });
          },
        );
      };

      const disable = (): void => {
        generation += 1;
        loader = null;
        if (get().enabled || get().status !== 'idle') set(DISABLED);
      };

      return {
        ...DISABLED,
        enable: (load, sessionKey): void => {
          const state = get();
          if (
            state.enabled &&
            state.sessionKey === sessionKey &&
            state.status !== 'error'
          )
            return;
          start(load, sessionKey);
        },
        disable,
        toggle: (load, sessionKey): void => {
          if (get().enabled) {
            disable();
            return;
          }
          start(load, sessionKey);
        },
        retry: (): void => {
          const state = get();
          if (!state.enabled || state.status !== 'error') return;
          if (loader === null || state.sessionKey === null) return;
          start(loader, state.sessionKey);
        },
      };
    });
  store[CLIENT_STORE_DISPOSE] = (): void => {
    store.getState().disable();
  };
  return store;
}

export const useSidebarActivityModeStore = createClientStore(() =>
  createSidebarActivityModeStore(),
);
