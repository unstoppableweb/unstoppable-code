import { create } from 'zustand';
import type {
  ShareRequestSource,
  ShareTarget,
  SkillShareNudgeOrigin,
  ResolveSkillShareNudgeRequest,
} from '@canopy/desktop-shared/lib/skill-share-nudge';

export interface ShareRequestNudgeOrigin extends SkillShareNudgeOrigin {
  pendingId: string;
}

export type ChatShareTarget = ShareTarget;

export interface ShareRequest {
  id: string;
  target: ChatShareTarget;
  source: ShareRequestSource;
  ownerDocument?: Document;
  anchor?: HTMLElement;
  origin?: ShareRequestNudgeOrigin;
}

export interface ShareRequestOptions {
  source: ShareRequestSource;
  ownerDocument?: Document;
  anchor?: HTMLElement;
  origin?: ShareRequestNudgeOrigin;
}

export type ShareHostScope = 'all' | 'artifacts';

interface ShareRequestState {
  hostCount: number;
  artifactHostCount: number;
  request: ShareRequest | null;
  nudgeResolutions: Readonly<Record<string, NudgeResolutionIntent>>;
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
  nudgeResolutions: {},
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
        ...(options.origin ? { origin: options.origin } : {}),
      },
    });
    return id;
  },
  clearRequest: (id): void => {
    if (get().request?.id === id) set({ request: null });
  },
}));

interface NudgeResolutionIntent {
  request: ResolveSkillShareNudgeRequest;
  acknowledged: boolean;
  timer?: number;
}

export function reportSkillShareNudgeResolution(
  request: ResolveSkillShareNudgeRequest,
): void {
  const previous =
    useShareRequestStore.getState().nudgeResolutions[request.pendingId];
  if (previous) {
    if (previous.request.resolution === request.resolution) return;
    if (previous.request.resolution !== 'shown') return;
    if (previous.timer !== undefined) window.clearTimeout(previous.timer);
  }
  const intent: NudgeResolutionIntent = { request, acknowledged: false };
  useShareRequestStore.setState((state) => ({
    nudgeResolutions: {
      ...state.nudgeResolutions,
      [request.pendingId]: intent,
    },
  }));
  const isCurrent = (): boolean =>
    useShareRequestStore.getState().nudgeResolutions[request.pendingId] ===
    intent;
  const send = (attempt: number): void => {
    if (!isCurrent()) return;
    const retry = (): void => {
      if (!isCurrent()) return;
      intent.timer = window.setTimeout(
        () => {
          delete intent.timer;
          send(attempt + 1);
        },
        Math.min(5_000 * 2 ** Math.min(attempt - 1, 4), 60_000),
      );
    };
    void window.skillShareNudge.resolve(request).then((result) => {
      if (!isCurrent()) return;
      if (!result.success) {
        retry();
        return;
      }
      intent.acknowledged = true;
    }, retry);
  };
  send(1);
}

export function forgetAcknowledgedNudgeResolutions(
  origin: SkillShareNudgeOrigin,
  pendingId: string | null,
): void {
  useShareRequestStore.setState((state) => {
    const nudgeResolutions = { ...state.nudgeResolutions };
    let changed = false;
    for (const [id, intent] of Object.entries(nudgeResolutions)) {
      const request = intent.request;
      if (
        intent.acknowledged &&
        id !== pendingId &&
        request.projectId === origin.projectId &&
        request.worktreeId === origin.worktreeId &&
        request.chatId === origin.chatId
      ) {
        delete nudgeResolutions[id];
        changed = true;
      }
    }
    return changed ? { nudgeResolutions } : state;
  });
}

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

type ShareCompletedListener = (request: ShareRequest) => void;
const completedListeners = new Set<ShareCompletedListener>();

export function subscribeShareCompleted(
  listener: ShareCompletedListener,
): () => void {
  completedListeners.add(listener);
  return (): void => {
    completedListeners.delete(listener);
  };
}

export function notifyShareCompleted(request: ShareRequest): void {
  for (const listener of Array.from(completedListeners)) listener(request);
}
