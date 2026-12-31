import { create } from 'zustand';
import type {
  CanopyClient,
  DomainEventMap,
  Unsubscribe,
} from '@canopy/app-core';
import type {
  WorkspaceContext,
  WorkspaceContextOrganization,
  WorkspaceContextState,
} from '@canopy/protocol/workspace-context';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  isSameWorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  CLIENT_STORE_ACTIVATE,
  CLIENT_STORE_DISPOSE,
  createClientStore,
  type ClientStore,
} from '../create-client-store';

export type WorkspaceContextStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface WorkspaceContextStoreState {
  readonly status: WorkspaceContextStatus;
  readonly accountEpoch: number;
  readonly appliedGeneration: number;
  readonly state: WorkspaceContextState | null;
  readonly error: string | null;
  readonly load: () => Promise<void>;
  readonly setContext: (context: WorkspaceContext) => Promise<void>;
  readonly applyState: (
    state: WorkspaceContextState,
    reason?: DomainEventMap['workspace-context.changed']['reason'],
  ) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createWorkspaceContextStore(
  client: CanopyClient,
): ClientStore<WorkspaceContextStoreState> {
  let requestGeneration = 0;
  const store: ClientStore<WorkspaceContextStoreState> =
    create<WorkspaceContextStoreState>((set, get) => ({
      status: 'idle',
      accountEpoch: 0,
      appliedGeneration: 0,
      state: null,
      error: null,
      applyState: (state, reason): void => {
        const current = get().state;
        if (
          reason !== 'account-change' &&
          current !== null &&
          state.revision < current.revision
        ) {
          return;
        }
        set((current) => ({
          state,
          status: 'ready',
          error: null,
          accountEpoch:
            current.accountEpoch + (reason === 'account-change' ? 1 : 0),
          appliedGeneration:
            current.appliedGeneration + (reason === undefined ? 0 : 1),
        }));
      },
      load: async (): Promise<void> => {
        const request = ++requestGeneration;
        const epoch = get().accountEpoch;
        const generation = get().appliedGeneration;
        set({ status: 'loading' });
        try {
          const state = await client.query('workspaceContext.get', {});
          if (
            requestGeneration === request &&
            get().accountEpoch === epoch &&
            get().appliedGeneration === generation
          ) {
            get().applyState(state);
          }
        } catch (error) {
          if (
            requestGeneration === request &&
            get().accountEpoch === epoch &&
            get().appliedGeneration === generation
          ) {
            set({ status: 'error', error: errorMessage(error) });
          }
        }
      },
      setContext: async (context): Promise<void> => {
        const current = get().state;
        if (
          current !== null &&
          isSameWorkspaceContext(current.context, context)
        ) {
          return;
        }
        const epoch = get().accountEpoch;
        const generation = get().appliedGeneration;
        const next = await client.command('workspaceContext.set', {
          context,
          expectedRevision: current?.revision ?? 0,
        });
        if (get().accountEpoch !== epoch) {
          throw new Error(
            'The account changed while switching the workspace context.',
          );
        }
        if (
          get().appliedGeneration !== generation ||
          next.revision < (get().state?.revision ?? 0)
        ) {
          const latest = get().state;
          if (
            latest !== null &&
            isSameWorkspaceContext(latest.context, context)
          ) {
            return;
          }
          throw new Error(
            'The workspace context changed while the switch was in flight.',
          );
        }
        get().applyState(next);
      },
    }));

  let unsubscribe: Unsubscribe | null = null;
  store[CLIENT_STORE_ACTIVATE] = (): void => {
    unsubscribe?.();
    unsubscribe = client.subscribe('workspace-context.changed', (event) => {
      store.getState().applyState(event.state, event.reason);
    });
  };
  store[CLIENT_STORE_DISPOSE] = (): void => {
    unsubscribe?.();
    unsubscribe = null;
  };
  return store;
}

export const useWorkspaceContextStore = createClientStore(
  createWorkspaceContextStore,
);

export function selectCurrentWorkspaceContext(
  state: WorkspaceContextStoreState,
): WorkspaceContext {
  return state.state?.context ?? PERSONAL_WORKSPACE_CONTEXT;
}

export function selectSwitchableOrganizations(
  state: WorkspaceContextStoreState,
): readonly WorkspaceContextOrganization[] {
  return state.state?.organizations ?? [];
}
