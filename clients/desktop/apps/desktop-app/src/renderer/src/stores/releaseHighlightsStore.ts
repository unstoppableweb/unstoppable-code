import { cloudAccountAvailableInBuild } from '@/lib/local-only-build';
import { create } from 'zustand';
import {
  decideReleaseHighlights,
  parseReleaseVersion,
  compareReleaseVersions,
  type ReleaseNotesEntry,
} from '@canopy/protocol/release-notes';
import { loadDesktopReleaseNotesEntries } from '@/lib/release-highlights/release-notes-entries';
import {
  brandReleaseNotesEntry,
  recordReleaseHighlightsVersion,
  resolveReleaseNotesUrl,
} from '@/lib/release-highlights/release-highlights';

export type ReleaseHighlightsSource = 'automatic' | 'manual';

export interface ReleaseHighlightsPresentation {
  readonly id: number;
  readonly source: ReleaseHighlightsSource;
  readonly entry: ReleaseNotesEntry;
  readonly fullNotesUrl: string | null;
  readonly recordVersion: string | null;
}

export interface ReleaseHighlightsInitialSnapshot {
  readonly lastSeenVersion: string | null;
  readonly onboardingCompleted: boolean;
}

interface QueuedAutomaticPresentation {
  readonly entry: ReleaseNotesEntry;
  readonly version: string;
  readonly fullNotesUrl: string | null;
}

export type ReleaseHighlightsAutomaticStatus =
  | 'idle'
  | 'deciding'
  | 'queued'
  | 'presented'
  | 'cancelled'
  | 'settled';

export interface ReleaseHighlightsAutomaticGate {
  readonly deferred: boolean;
  readonly trackingStarted: boolean;
  readonly milestoneArmed: boolean;
  readonly lastInteractionAt: number | null;
  readonly lastPointer: { readonly x: number; readonly y: number } | null;
  readonly acceptedTurnObserved: boolean;
  readonly composing: boolean;
}

export const INITIAL_AUTOMATIC_GATE: ReleaseHighlightsAutomaticGate = {
  deferred: false,
  trackingStarted: false,
  milestoneArmed: false,
  lastInteractionAt: null,
  lastPointer: null,
  acceptedTurnObserved: false,
  composing: false,
};

interface ReleaseHighlightsStore {
  entries: readonly ReleaseNotesEntry[];
  loadEntries: (
    version?: string,
  ) => Promise<readonly ReleaseNotesEntry[] | null>;
  initialSnapshot: ReleaseHighlightsInitialSnapshot | null;
  automaticStatus: ReleaseHighlightsAutomaticStatus;
  automaticGate: ReleaseHighlightsAutomaticGate;
  automaticGeneration: number;
  queued: QueuedAutomaticPresentation | null;
  presentation: ReleaseHighlightsPresentation | null;
  manuallyPresentedVersions: readonly string[];
  automaticallyPresentedVersions: readonly string[];
  recordAutomaticPresentation: (id: number) => void;
  captureInitialSnapshot: (snapshot: ReleaseHighlightsInitialSnapshot) => void;
  startAutomaticDecision: () => Promise<void>;
  presentQueuedAutomatic: () => void;
  noteAutomaticInteraction: (
    at: number,
    pointer?: { readonly x: number; readonly y: number },
  ) => void;
  noteAutomaticAcceptedTurn: () => void;
  noteAutomaticComposition: (composing: boolean) => void;
  noteAutomaticTrackingStarted: () => void;
  noteAutomaticMilestone: () => void;
  openManual: (entry: ReleaseNotesEntry) => void;
  close: () => void;
}

let nextPresentationId = 0;
function isEnabled(): boolean {
  return cloudAccountAvailableInBuild();
}

export function isAutomaticPending(
  status: ReleaseHighlightsAutomaticStatus,
): boolean {
  return status === 'idle' || status === 'deciding' || status === 'queued';
}

async function readAppVersion(): Promise<string | null> {
  try {
    const version = await window.api.update.getAppVersion();
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

export const useReleaseHighlightsStore = create<ReleaseHighlightsStore>(
  (set, get) => ({
    entries: [],
    loadEntries: async (
      version,
    ): Promise<readonly ReleaseNotesEntry[] | null> => {
      if (!isEnabled()) return [];
      const entries = await loadDesktopReleaseNotesEntries(version);
      if (entries !== null) set({ entries });
      return entries;
    },
    initialSnapshot: null,
    automaticStatus: 'idle',
    automaticGate: INITIAL_AUTOMATIC_GATE,
    automaticGeneration: 0,
    queued: null,
    presentation: null,
    manuallyPresentedVersions: [],
    automaticallyPresentedVersions: [],

    captureInitialSnapshot: (snapshot): void => {
      if (get().initialSnapshot !== null) return;
      set({ initialSnapshot: snapshot });
    },

    startAutomaticDecision: async (): Promise<void> => {
      const { initialSnapshot, automaticStatus } = get();
      if (
        !isEnabled() ||
        initialSnapshot === null ||
        automaticStatus !== 'idle'
      )
        return;
      set({ automaticStatus: 'deciding' });

      const currentVersion = await readAppVersion();
      if (currentVersion === null) {
        set({ automaticStatus: 'settled' });
        return;
      }
      const eligibility = {
        currentVersion,
        lastSeenVersion: initialSnapshot.lastSeenVersion,
        onboardingCompletedAtInitialSnapshot:
          initialSnapshot.onboardingCompleted,
      };
      const current = parseReleaseVersion(currentVersion);
      const previous = initialSnapshot.lastSeenVersion
        ? parseReleaseVersion(initialSnapshot.lastSeenVersion)
        : null;
      if (
        !current ||
        current.rc !== null ||
        get().automaticallyPresentedVersions.includes(current.normalized) ||
        (previous && compareReleaseVersions(current, previous) <= 0)
      ) {
        set({ automaticStatus: 'settled' });
        return;
      }
      const entries = await get().loadEntries(currentVersion);
      if (entries === null) {
        set({ automaticStatus: 'settled' });
        return;
      }
      const decision = decideReleaseHighlights(eligibility, entries);
      if (decision.action === 'none') {
        set({ automaticStatus: 'settled' });
        return;
      }
      if (get().manuallyPresentedVersions.includes(decision.entry.version)) {
        set({ automaticStatus: 'cancelled' });
        await recordReleaseHighlightsVersion(decision.version);
        return;
      }
      if (get().automaticStatus !== 'deciding') return;
      const entry = brandReleaseNotesEntry(decision.entry);
      set({
        automaticStatus: 'queued',
        queued: { entry, version: decision.version, fullNotesUrl: null },
      });
      const fullNotesUrl = await resolveReleaseNotesUrl(entry);
      if (fullNotesUrl === null) return;
      const { queued, presentation } = get();
      if (queued?.entry.version === entry.version) {
        set({ queued: { ...queued, fullNotesUrl } });
      } else if (
        presentation?.source === 'automatic' &&
        presentation.entry.version === entry.version &&
        presentation.fullNotesUrl === null
      ) {
        set({ presentation: { ...presentation, fullNotesUrl } });
      }
    },

    presentQueuedAutomatic: (): void => {
      const { queued, presentation, automaticStatus } = get();
      if (
        !isEnabled() ||
        !queued ||
        presentation ||
        automaticStatus !== 'queued'
      )
        return;
      nextPresentationId += 1;
      set({
        automaticStatus: 'presented',
        queued: null,
        presentation: {
          id: nextPresentationId,
          source: 'automatic',
          entry: queued.entry,
          fullNotesUrl: queued.fullNotesUrl,
          recordVersion: queued.version,
        },
      });
    },

    noteAutomaticInteraction: (at, pointer): void => {
      const { automaticGate, automaticStatus } = get();
      if (!isAutomaticPending(automaticStatus)) return;
      set({
        automaticGate: {
          ...automaticGate,
          deferred: true,
          lastInteractionAt: at,
          ...(pointer ? { lastPointer: pointer } : {}),
        },
      });
    },

    noteAutomaticTrackingStarted: (): void => {
      const { automaticGate, automaticStatus } = get();
      if (!isAutomaticPending(automaticStatus) || automaticGate.trackingStarted)
        return;
      set({ automaticGate: { ...automaticGate, trackingStarted: true } });
    },

    noteAutomaticComposition: (composing): void => {
      const { automaticGate, automaticStatus } = get();
      if (
        !isAutomaticPending(automaticStatus) ||
        automaticGate.composing === composing
      )
        return;
      set({ automaticGate: { ...automaticGate, composing } });
    },

    noteAutomaticAcceptedTurn: (): void => {
      const { automaticGate, automaticStatus } = get();
      if (
        !isAutomaticPending(automaticStatus) ||
        automaticGate.acceptedTurnObserved
      )
        return;
      set({
        automaticGate: {
          ...automaticGate,
          acceptedTurnObserved: true,
          milestoneArmed:
            automaticGate.milestoneArmed || automaticGate.deferred,
        },
      });
    },

    noteAutomaticMilestone: (): void => {
      const { automaticGate } = get();
      if (
        !isAutomaticPending(get().automaticStatus) ||
        !automaticGate.deferred ||
        automaticGate.milestoneArmed
      )
        return;
      set({ automaticGate: { ...automaticGate, milestoneArmed: true } });
    },

    recordAutomaticPresentation: (id): void => {
      const { presentation, automaticallyPresentedVersions } = get();
      if (
        !isEnabled() ||
        presentation?.id !== id ||
        presentation.source !== 'automatic' ||
        presentation.recordVersion === null ||
        automaticallyPresentedVersions.includes(presentation.recordVersion)
      )
        return;
      set({
        automaticallyPresentedVersions: [
          ...automaticallyPresentedVersions,
          presentation.recordVersion,
        ],
      });
      void recordReleaseHighlightsVersion(presentation.recordVersion);
    },

    openManual: (rawEntry): void => {
      if (!isEnabled()) return;
      const entry = brandReleaseNotesEntry(rawEntry);
      nextPresentationId += 1;
      const id = nextPresentationId;
      const { queued, automaticStatus } = get();
      const cancelsAutomatic = isAutomaticPending(automaticStatus);
      const cancelsQueued =
        queued !== null && queued.entry.version === entry.version;
      if (cancelsQueued) {
        void recordReleaseHighlightsVersion(queued.version);
      }
      set({
        presentation: {
          id,
          source: 'manual',
          entry,
          fullNotesUrl: null,
          recordVersion: null,
        },
        manuallyPresentedVersions: [
          ...get().manuallyPresentedVersions,
          entry.version,
        ],
        ...(cancelsAutomatic
          ? {
              queued: null,
              automaticStatus: 'cancelled' as const,
              automaticGate: INITIAL_AUTOMATIC_GATE,
              automaticGeneration: get().automaticGeneration + 1,
            }
          : {}),
      });
      void resolveReleaseNotesUrl(entry).then((fullNotesUrl): void => {
        const current = get().presentation;
        if (fullNotesUrl === null || current?.id !== id) return;
        set({ presentation: { ...current, fullNotesUrl } });
      });
    },

    close: (): void => {
      if (get().presentation !== null) set({ presentation: null });
    },
  }),
);

export function openReleaseHighlights(entry: ReleaseNotesEntry): void {
  useReleaseHighlightsStore.getState().openManual(entry);
}
