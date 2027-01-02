import { create } from 'zustand';
import { useShallow } from 'zustand/shallow';
import {
  PERSONAL_WORKSPACE_CONTEXT,
  type SetWorkspaceContextRequest,
  type WorkspaceContext,
  type WorkspaceContextBroadcast,
  type WorkspaceContextChangeReason,
  type WorkspaceContextSnapshot,
  type WorkspaceContextState,
} from '@canopy/desktop-shared/types';
import { reportRendererConsoleError } from '../lib/renderer-error-logging';
import { readRemoteControlContext } from './remoteControlStore';

interface WorkspaceContextStoreState {
  state: WorkspaceContextState;
  hydrated: boolean;
  hydrateFailed: boolean;
  lastChangeReason: WorkspaceContextChangeReason | null;
  accountChangeReason?: WorkspaceContextChangeReason | null;
  accountEpoch: number;
  identityGeneration: number | null;
  guestGeneration?: number;
  readsUnstamped: boolean;
  messageOwner?: string;
  messageOwnerEnrichedFrom?: string;
  displayedOwner?: string;
  mainAccountEpoch: number | null;
  lastSelectionByContext: Readonly<
    Record<string, { projectId: string; worktreeId: string } | null>
  >;
  rememberSelection: (
    contextKey: string,
    selection: { projectId: string; worktreeId: string } | null,
  ) => void;
  appliedGeneration: number;
  pendingSwitches: number;
  hydrate: () => Promise<void>;
  applyBroadcast: (broadcast: WorkspaceContextBroadcast) => void;
  setContext: (context: WorkspaceContext) => Promise<WorkspaceContextState>;
}

function sameWorkspaceContext(
  left: WorkspaceContext,
  right: WorkspaceContext,
): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  return (
    left.kind !== 'organization' ||
    right.kind !== 'organization' ||
    left.organizationId === right.organizationId
  );
}

class WorkspaceContextSwitchError extends Error {
  constructor(
    readonly code: 'account-changed' | 'stale-revision',
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceContextSwitchError';
  }
}

const INITIAL_STATE: WorkspaceContextState = {
  context: PERSONAL_WORKSPACE_CONTEXT,
  revision: 0,
  organizations: [],
};

function identityOf(
  current: WorkspaceContextStoreState,
  snapshot: WorkspaceContextSnapshot | WorkspaceContextBroadcast,
): Pick<
  WorkspaceContextStoreState,
  | 'accountEpoch'
  | 'accountChangeReason'
  | 'identityGeneration'
  | 'guestGeneration'
  | 'readsUnstamped'
  | 'messageOwner'
  | 'messageOwnerEnrichedFrom'
  | 'displayedOwner'
> {
  const legacySwitch =
    'reason' in snapshot && snapshot.reason === 'account-change';
  const identityGeneration =
    snapshot.identityGeneration ??
    (legacySwitch ? null : current.identityGeneration);
  const expected = current.messageOwner ?? current.displayedOwner;
  const renamed =
    expected !== undefined &&
    snapshot.messageOwner !== undefined &&
    expected !== snapshot.messageOwner;
  const enriched =
    renamed &&
    current.identityGeneration !== null &&
    current.identityGeneration === snapshot.identityGeneration &&
    expected === snapshot.messageOwnerEnrichedFrom;
  const changed =
    (current.identityGeneration === null && legacySwitch) ||
    (current.identityGeneration !== null &&
      identityGeneration !== current.identityGeneration) ||
    (renamed && !enriched);
  return {
    identityGeneration,
    guestGeneration: snapshot.guestGeneration,
    readsUnstamped: identityGeneration === null,
    accountEpoch: current.accountEpoch + Number(changed),
    accountChangeReason: changed
      ? 'reason' in snapshot
        ? snapshot.reason
        : null
      : current.accountChangeReason,
    messageOwner: snapshot.messageOwner,
    messageOwnerEnrichedFrom: enriched ? expected : undefined,
    displayedOwner: changed || snapshot.messageOwner ? undefined : expected,
  };
}

const hydrationInFlight = new Map<number, Promise<void>>();

export const useWorkspaceContextStore = create<WorkspaceContextStoreState>(
  (set, get) => ({
    state: INITIAL_STATE,
    hydrated: false,
    hydrateFailed: false,
    lastChangeReason: null,
    accountEpoch: 0,
    identityGeneration: null,
    readsUnstamped: false,
    mainAccountEpoch: null,
    lastSelectionByContext: {},
    rememberSelection: (contextKey, selection): void => {
      set((current) => ({
        lastSelectionByContext: {
          ...current.lastSelectionByContext,
          [contextKey]: selection,
        },
      }));
    },
    appliedGeneration: 0,
    pendingSwitches: 0,
    hydrate: (): Promise<void> => {
      const epoch = get().accountEpoch;
      const outstanding = hydrationInFlight.get(epoch);
      if (outstanding) return outstanding;
      const generation = get().appliedGeneration;
      if (get().hydrateFailed) set({ hydrateFailed: false });
      const attempt = (async (): Promise<void> => {
        try {
          const snapshot = await window.api.workspaceContext.get();
          if (
            get().accountEpoch !== epoch ||
            get().appliedGeneration !== generation ||
            (snapshot.identityGeneration === get().identityGeneration &&
              snapshot.revision < get().state.revision)
          ) {
            set({ hydrated: true, hydrateFailed: false });
            return;
          }
          const { accountEpoch, context, organizations, revision } = snapshot;
          set({
            ...identityOf(get(), snapshot),
            state: { context, organizations, revision },
            hydrated: true,
            hydrateFailed: false,
            mainAccountEpoch:
              accountEpoch === undefined
                ? get().mainAccountEpoch
                : accountEpoch,
          });
        } catch (error) {
          reportRendererConsoleError('Failed to hydrate workspace context', {
            error,
          });
          if (get().readsUnstamped) set({ readsUnstamped: false });
          if (!get().hydrated) set({ hydrateFailed: true });
        }
      })().finally(() => {
        if (hydrationInFlight.get(epoch) === attempt)
          hydrationInFlight.delete(epoch);
      });
      hydrationInFlight.set(epoch, attempt);
      return attempt;
    },
    applyBroadcast: (broadcast): void => {
      const currentStore = get();
      const current = currentStore.state;
      if (
        broadcast.accountEpoch !== undefined &&
        currentStore.mainAccountEpoch !== null &&
        broadcast.accountEpoch < currentStore.mainAccountEpoch
      ) {
        return;
      }
      if (
        broadcast.reason !== 'account-change' &&
        broadcast.revision < current.revision
      ) {
        return;
      }
      const {
        accountEpoch: mainAccountEpoch,
        context,
        organizations,
        revision,
        reason,
      } = broadcast;
      set((current) => ({
        state: { context, organizations, revision },
        hydrated: true,
        hydrateFailed: false,
        lastChangeReason: reason,
        appliedGeneration: current.appliedGeneration + 1,
        ...identityOf(current, broadcast),
        mainAccountEpoch:
          mainAccountEpoch === undefined
            ? current.mainAccountEpoch
            : mainAccountEpoch,
      }));
    },
    setContext: async (context): Promise<WorkspaceContextState> => {
      const request: SetWorkspaceContextRequest = {
        context,
        expectedRevision: get().state.revision,
      };
      const epoch = get().accountEpoch;
      const generation = get().appliedGeneration;
      set((current) => ({ pendingSwitches: current.pendingSwitches + 1 }));
      try {
        const snapshot: WorkspaceContextSnapshot =
          await window.api.workspaceContext.set(request);
        if (get().accountEpoch !== epoch) {
          throw new WorkspaceContextSwitchError(
            'account-changed',
            'The account changed while switching the workspace context.',
          );
        }
        const current = get();
        if (
          current.appliedGeneration !== generation ||
          snapshot.revision < current.state.revision
        ) {
          if (sameWorkspaceContext(current.state.context, context)) {
            return current.state;
          }
          throw new WorkspaceContextSwitchError(
            'stale-revision',
            'The workspace context changed while the switch was in flight.',
          );
        }
        const {
          accountEpoch: mainAccountEpoch,
          context: appliedContext,
          organizations,
          revision,
        } = snapshot;
        const state = { context: appliedContext, organizations, revision };
        set({
          ...identityOf(current, snapshot),
          state,
          hydrated: true,
          hydrateFailed: false,
          mainAccountEpoch:
            mainAccountEpoch === undefined
              ? get().mainAccountEpoch
              : mainAccountEpoch,
        });
        return state;
      } finally {
        set((current) => ({ pendingSwitches: current.pendingSwitches - 1 }));
      }
    },
  }),
);

export function useWorkspaceContext(): WorkspaceContext {
  return useWorkspaceContextStore(useShallow((store) => store.state.context));
}

function controlledComputer(): string | undefined {
  const context = readRemoteControlContext();
  return context.mode === 'remote' ? context.deviceId : undefined;
}

export function controlsUnstampedHost(): boolean {
  return (
    controlledComputer() !== undefined &&
    useWorkspaceContextStore.getState().readsUnstamped
  );
}

export async function resolveSendIdentity(
  epoch: number,
): Promise<number | null | undefined> {
  const current = useWorkspaceContextStore.getState();
  if (current.accountEpoch !== epoch) return null;
  const computer = controlledComputer();
  if (current.identityGeneration === null) await current.hydrate();
  const next = useWorkspaceContextStore.getState();
  if (next.accountEpoch !== epoch || controlledComputer() !== computer)
    return null;
  return (
    next.identityGeneration ?? (controlsUnstampedHost() ? undefined : null)
  );
}

export async function resolvePromptOwner(
  epoch: number,
): Promise<number | null | undefined> {
  const { identityGeneration } = useWorkspaceContextStore.getState();
  const computer = controlledComputer();
  const owner = await resolveSendIdentity(epoch);
  if (owner !== null || identityGeneration !== null) return owner;
  const next = useWorkspaceContextStore.getState();
  return next.accountEpoch === epoch + 1 &&
    next.accountChangeReason === 'account-change' &&
    controlledComputer() === computer
    ? (next.guestGeneration ?? null)
    : null;
}
