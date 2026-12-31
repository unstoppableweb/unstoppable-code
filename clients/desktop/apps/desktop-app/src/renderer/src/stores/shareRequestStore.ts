import { create } from 'zustand';
import type {
  ShareRequestSource,
  ShareTarget,
  SkillShareNudgeOrigin,
  ResolveSkillShareNudgeRequest,
} from '@canopy/desktop-shared/lib/skill-share-nudge';

/**
 * The one pending chat-side share request (CAN-3611).
 *
 * Entry points never open a share dialog themselves: they ask this store, and
 * the mounted `ChatShareHost` runs the sign-in gate, resolves the target and
 * renders the common dialog. One request is active at a time; a newer request
 * replaces it, and every continuation checks the request id so a stale load,
 * gate or callback cannot open or clear its replacement.
 *
 * Documents stay in renderer memory only and never cross IPC.
 */

/** The nudge a request came from, so a completed share can be routed back. */
export interface ShareRequestNudgeOrigin extends SkillShareNudgeOrigin {
  pendingId: string;
}

/**
 * What a chat-side request can share. Skills and plugins are the installed
 * identities the usage nudge counts; a pipeline is a saved-item locator from
 * an artifact tile (CAN-3488) and never comes from a nudge.
 */
export type ChatShareTarget = ShareTarget;

export interface ShareRequest {
  id: string;
  target: ChatShareTarget;
  source: ShareRequestSource;
  /** Document of the element that asked; pop-outs open the dialog there. */
  ownerDocument?: Document;
  /**
   * The Share button that asked (CAN-8230), for share panel v2 to anchor
   * to. Absent: the panel opens centered.
   */
  anchor?: HTMLElement;
  origin?: ShareRequestNudgeOrigin;
}

export interface ShareRequestOptions {
  source: ShareRequestSource;
  ownerDocument?: Document;
  anchor?: HTMLElement;
  origin?: ShareRequestNudgeOrigin;
}

/**
 * What a mounted host serves. The Orchestrator window serves artifacts only:
 * the skill, plugin and pipeline dialogs need the main window's inventory,
 * settings and editors.
 */
export type ShareHostScope = 'all' | 'artifacts';

interface ShareRequestState {
  /** Mounted hosts that serve every kind. */
  hostCount: number;
  /** Mounted hosts that serve artifacts only. */
  artifactHostCount: number;
  request: ShareRequest | null;
  /** Renderer-memory intents survive composer remounts until main acknowledges. */
  nudgeResolutions: Readonly<Record<string, NudgeResolutionIntent>>;
  registerHost: (scope: ShareHostScope) => () => void;
  /** Returns the request id, or `null` when no host can serve it. */
  requestShare: (
    target: ChatShareTarget,
    options: ShareRequestOptions,
  ) => string | null;
  /** Clears the request only while `id` is still the current one. */
  clearRequest: (id: string) => void;
}

let nextRequestId = 0;

/** Whether a mounted host can serve `target`: any kind, or artifacts only. */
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
        // A request no remaining host can serve is dropped.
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

/** Send once at a time and retry failures even when the composer unmounts. */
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
      // data=false is a stale pending id: main already replaced or cleared it.
      intent.acknowledged = true;
    }, retry);
  };
  send(1);
}

/** Release acknowledged intents once an authoritative read moves past them. */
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

/** Whether this window can open the skill, plugin and pipeline share dialogs. */
export function useShareHostAvailable(): boolean {
  return useShareRequestStore((state) => state.hostCount > 0);
}

/** Whether this window can open the artifact share dialog. */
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

/** Fires only after a share actually completed, never on close or cancel. */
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
