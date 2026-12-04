import { create } from 'zustand';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import type { BrowserCertificateRequest } from '@canopy/execution-engine/types/browser';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

/**
 * A paired computer's preview tabs in the window that shows it (CAN-8744).
 * Main opens a tab when the window opens one of that computer's localhost
 * links while it offers web preview, and closes them all when the preview
 * ends; the dock follows those events. Only windows that show another
 * computer ever get them.
 */
interface RemotePreviewState {
  /** Tab browser ids, in the order they opened. */
  tabs: string[];
  activeId: string | null;
  opened: (snapshot: BrowserSessionSnapshot) => void;
  /** A tab went away, whoever closed it. */
  tabClosed: (browserId: string) => void;
  /** The paired computer stopped offering preview; its tabs are closing. */
  previewEnded: () => void;
  /** The certificate prompt main shows this window, if any (CAN-8745). */
  certificateRequest: BrowserCertificateRequest | null;
  setCertificateRequest: (request: BrowserCertificateRequest | null) => void;
  select: (browserId: string) => void;
}

export const useRemotePreviewStore = create<RemotePreviewState>((set) => ({
  tabs: [],
  activeId: null,
  opened: (snapshot): void =>
    set((state) => ({
      tabs: state.tabs.includes(snapshot.id)
        ? state.tabs
        : [...state.tabs, snapshot.id],
      activeId: snapshot.id,
    })),
  tabClosed: (browserId): void =>
    set((state) => {
      if (!state.tabs.includes(browserId)) return state;
      const tabs = state.tabs.filter((id) => id !== browserId);
      return {
        tabs,
        activeId:
          state.activeId === browserId
            ? (tabs[tabs.length - 1] ?? null)
            : state.activeId,
      };
    }),
  previewEnded: (): void =>
    set({ tabs: [], activeId: null, certificateRequest: null }),
  certificateRequest: null,
  setCertificateRequest: (request): void =>
    set({ certificateRequest: request }),
  select: (browserId): void =>
    set((state) =>
      state.tabs.includes(browserId) ? { activeId: browserId } : state,
    ),
}));

const ENDED_NOTICE_KEY = 'canopy.remotePreview.endedNotice';
/** How long a notice waits for the reload that usually follows it. */
const ENDED_NOTICE_REPLAY_MS = 30_000;

// It shows in that computer's own window, so it names no computer: session
// replay records notices, and a computer's name is often its owner's.
const ENDED_MESSAGE = 'The other computer stopped sharing web preview.';

/**
 * Tells the person a paired computer stopped sharing web preview. The window
 * usually reloads right after, when it reconnects to that computer, so the
 * notice's time is also kept for the next load to show it again.
 */
export function announcePreviewEnded(show: (message: string) => void): void {
  show(ENDED_MESSAGE);
  sessionStorage.setItem(ENDED_NOTICE_KEY, String(Date.now()));
}

/** Shows a notice a reload cut short, once, if it is recent. */
export function replayPreviewEndedNotice(
  show: (message: string) => void,
): void {
  const saved = sessionStorage.getItem(ENDED_NOTICE_KEY);
  if (saved === null) return;
  sessionStorage.removeItem(ENDED_NOTICE_KEY);
  if (Date.now() - Number(saved) < ENDED_NOTICE_REPLAY_MS) show(ENDED_MESSAGE);
}

// The tabs and a saved notice belong to the paired computer this window
// shows; they go with its access (CAN-8042).
registerPairedTeardown('remote preview dock', (drops) => {
  const context = readRemoteControlContext();
  if (context.mode !== 'remote' || !drops(context.deviceId)) return;
  useRemotePreviewStore.getState().previewEnded();
  sessionStorage.removeItem(ENDED_NOTICE_KEY);
});
