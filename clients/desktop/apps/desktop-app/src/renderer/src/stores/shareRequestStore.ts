import { create } from 'zustand';
import type {
  ShareRequestSource,
  ShareTarget,
} from '@canopy/desktop-shared/lib/share-target';

export type ChatShareTarget = ShareTarget;

export interface ShareRequest {
  id: string;
  target: ChatShareTarget;
  source: ShareRequestSource;
  ownerDocument?: Document;
  anchor?: HTMLElement;
}

export interface ShareRequestOptions {
  source: ShareRequestSource;
  ownerDocument?: Document;
  anchor?: HTMLElement;
}

export type ShareHostScope = 'all' | 'artifacts';

interface ShareRequestState {
  hostCount: number;
  artifactHostCount: number;
  request: ShareRequest | null;
  registerHost: (scope: ShareHostScope) => () => void;
  requestShare: (
    target: ChatShareTarget,
    options: ShareRequestOptions,
  ) => string | null;
  clearRequest: (id: string) => void;
}

let nextRequestId = 0;

export function canServeShare(
  state: Pick<ShareRequestState, 'hostCount' | 'artifactHostCount'>,
  target: Pick<ChatShareTarget, 'kind'>,
): boolean {
  return (
    state.hostCount > 0 ||
    (target.kind === 'artifact' && state.artifactHostCount > 0)
  );
}

export const useShareRequestStore = create<ShareRequestState>((set, get) => ({
  hostCount: 0,
  artifactHostCount: 0,
  request: null,
  registerHost: (scope): (() => void) => {
    const counts = (
      state: ShareRequestState,
      delta: number,
    ): Pick<ShareRequestState, 'hostCount' | 'artifactHostCount'> => ({
      hostCount: Math.max(0, state.hostCount + (scope === 'all' ? delta : 0)),
      artifactHostCount: Math.max(
        0,
        state.artifactHostCount + (scope === 'artifacts' ? delta : 0),
      ),
    });
    set((state) => counts(state, 1));
    let registered = true;
    return (): void => {
      if (!registered) return;
      registered = false;
      set((state) => {
        const next = counts(state, -1);
        return state.request !== null &&
          !canServeShare(next, state.request.target)
          ? { ...next, request: null }
          : next;
      });
    };
  },
  requestShare: (target, options): string | null => {
    if (!canServeShare(get(), target)) return null;
    nextRequestId += 1;
    const id = `share-${String(nextRequestId)}`;
    set({
      request: {
        id,
        target,
        source: options.source,
        ...(options.ownerDocument
          ? { ownerDocument: options.ownerDocument }
          : {}),
        ...(options.anchor ? { anchor: options.anchor } : {}),
      },
    });
    return id;
  },
  clearRequest: (id): void => {
    if (get().request?.id === id) set({ request: null });
  },
}));

export function useShareHostAvailable(): boolean {
  return useShareRequestStore((state) => state.hostCount > 0);
}

export function useArtifactShareHostAvailable(): boolean {
  return useShareRequestStore(
    (state) => state.hostCount > 0 || state.artifactHostCount > 0,
  );
}

export function requestShare(
  target: ChatShareTarget,
  options: ShareRequestOptions,
): string | null {
  return useShareRequestStore.getState().requestShare(target, options);
}
