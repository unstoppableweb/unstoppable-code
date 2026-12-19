import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { create } from 'zustand';
import type {
  LiveShareSharedWithMeRow,
  LiveShareViewerEvent,
  LiveShareViewerStatus,
} from '@canopy/protocol/live-share';

/**
 * The viewer's live shares on this desktop (CAN-10120): the "Shared with
 * you" rows, which one is open, and each connection's state. Fed by main's
 * viewer service; viewer surfaces depend only on a live grant (D27).
 */
export interface LiveShareConnectionState {
  readonly status: LiveShareViewerStatus;
  readonly title?: string;
  readonly viewing?: number;
}

type FrameListener = (subscriptionId: string, frame: unknown) => void;

interface LiveShareViewerState {
  readonly rows: readonly LiveShareSharedWithMeRow[];
  readonly openGrantId: string | null;
  readonly connections: Readonly<Record<string, LiveShareConnectionState>>;
  /** Rows the person removed from the sidebar after losing access. */
  readonly dismissed: ReadonlySet<string>;
}

export const useLiveShareViewerStore = create<LiveShareViewerState>(() => ({
  rows: [],
  openGrantId: null,
  connections: {},
  dismissed: new Set(),
}));

const frameListeners = new Map<string, Set<FrameListener>>();

/** Frames of one share's open streams. */
export function onLiveShareFrames(
  grantId: string,
  listener: FrameListener,
): () => void {
  const set = frameListeners.get(grantId) ?? new Set<FrameListener>();
  set.add(listener);
  frameListeners.set(grantId, set);
  return (): void => {
    set.delete(listener);
  };
}

function apply(event: LiveShareViewerEvent): void {
  switch (event.type) {
    case 'sharedWithMe':
      useLiveShareViewerStore.setState({ rows: event.shares });
      return;
    case 'status':
      useLiveShareViewerStore.setState((state) => ({
        connections: {
          ...state.connections,
          [event.grantId]: {
            status: event.status,
            ...(event.title !== undefined && { title: event.title }),
            ...(event.viewing !== undefined && { viewing: event.viewing }),
          },
        },
      }));
      return;
    case 'frame':
      for (const listener of Array.from(
        frameListeners.get(event.grantId) ?? [],
      ))
        listener(event.subscriptionId, event.frame);
      return;
    case 'ownerPresenceChanged':
      return;
    case 'reset':
      useLiveShareViewerStore.setState({
        rows: [],
        openGrantId: null,
        connections: {},
        dismissed: new Set(),
      });
      return;
  }
}

let started = false;

/** Subscribes to main's pushes and reads the list once. Idempotent. */
export function startLiveShareViewer(): void {
  if (started) return;
  started = true;
  window.api.liveShare.onEvent(apply);
  void window.api.liveShare
    .viewer({ type: 'list' })
    .then((result) => {
      if (!result.ok || !Array.isArray(result.value)) return;
      // main's own rows, as it pushes them in `sharedWithMe`.
      const rows: LiveShareSharedWithMeRow[] = result.value.filter(isRow);
      useLiveShareViewerStore.setState({ rows });
    })
    .catch((error: unknown) => {
      reportClientAppError(error, { source: 'live-share-viewer' });
    });
}

function isRow(value: unknown): value is LiveShareSharedWithMeRow {
  return (
    typeof value === 'object' &&
    value !== null &&
    'grantId' in value &&
    typeof value.grantId === 'string' &&
    'title' in value &&
    typeof value.title === 'string'
  );
}

export function openLiveShare(grantId: string): void {
  useLiveShareViewerStore.setState({ openGrantId: grantId });
}

export function closeLiveShare(): void {
  // Every navigation calls this: with no share open, notify no subscriber.
  if (useLiveShareViewerStore.getState().openGrantId === null) return;
  useLiveShareViewerStore.setState({ openGrantId: null });
}

export function dismissLiveShare(grantId: string): void {
  useLiveShareViewerStore.setState((state) => ({
    openGrantId: state.openGrantId === grantId ? null : state.openGrantId,
    dismissed: new Set([...state.dismissed, grantId]),
  }));
}
