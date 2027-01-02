import { create } from 'zustand';
import type { BrowserSessionSnapshot } from '@canopy/desktop-shared/types';
import type { BrowserCertificateRequest } from '@canopy/execution-engine/types/browser';
import { registerPairedTeardown } from '@/lib/paired-teardown';
import { readRemoteControlContext } from '@/stores/remoteControlStore';

interface RemotePreviewState {
  tabs: string[];
  activeId: string | null;
  opened: (snapshot: BrowserSessionSnapshot) => void;
  tabClosed: (browserId: string) => void;
  previewEnded: () => void;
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
const ENDED_NOTICE_REPLAY_MS = 30_000;

const ENDED_MESSAGE = 'The other computer stopped sharing web preview.';

export function announcePreviewEnded(show: (message: string) => void): void {
  show(ENDED_MESSAGE);
  sessionStorage.setItem(ENDED_NOTICE_KEY, String(Date.now()));
}

export function replayPreviewEndedNotice(
  show: (message: string) => void,
): void {
  const saved = sessionStorage.getItem(ENDED_NOTICE_KEY);
  if (saved === null) return;
  sessionStorage.removeItem(ENDED_NOTICE_KEY);
  if (Date.now() - Number(saved) < ENDED_NOTICE_REPLAY_MS) show(ENDED_MESSAGE);
}

registerPairedTeardown('remote preview dock', (drops) => {
  const context = readRemoteControlContext();
  if (context.mode !== 'remote' || !drops(context.deviceId)) return;
  useRemotePreviewStore.getState().previewEnded();
  sessionStorage.removeItem(ENDED_NOTICE_KEY);
});
