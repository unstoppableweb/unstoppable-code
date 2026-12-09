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
  /** Bumps per presentation so late async results never touch a newer one. */
  readonly id: number;
  readonly source: ReleaseHighlightsSource;
  /** Branded entry. */
  readonly entry: ReleaseNotesEntry;
  readonly fullNotesUrl: string | null;
  /** Presented entry identity to record after the host commits the dialog. */
  readonly recordVersion: string | null;
}

/**
 * Eligibility facts captured from the app's FIRST preferences read, before
 * the legal gate or onboarding can change them during this session.
 */
export interface ReleaseHighlightsInitialSnapshot {
  readonly lastSeenVersion: string | null;
  readonly onboardingCompleted: boolean;
}

interface QueuedAutomaticPresentation {
  readonly entry: ReleaseNotesEntry;
  readonly version: string;
  readonly fullNotesUrl: string | null;
}

/**
 * One automatic decision per renderer session:
 * `idle` → `deciding` → (`queued` → `presented`) | `settled`.
 * `cancelled` means a manual open of the same release pre-empted the queue.
 */
export type ReleaseHighlightsAutomaticStatus =
  | 'idle'
  | 'deciding'
  | 'queued'
  | 'presented'
  | 'cancelled'
  | 'settled';

/**
 * Interaction history for the automatic decision (CAN-5006). Kept in the
 * store rather than the host so effect replay and remounts never reset it.
 */
export interface ReleaseHighlightsAutomaticGate {
  /** The user interacted after tracking began, so presentation needs a milestone. */
  readonly deferred: boolean;
  readonly trackingStarted: boolean;
  /** A return to Home or an accepted send arrived after the deferral. */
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
  /** Called by the host only after the automatic dialog commits. */
  recordAutomaticPresentation: (id: number) => void;
  /** First call wins; later preference reads never replace the snapshot. */
  captureInitialSnapshot: (snapshot: ReleaseHighlightsInitialSnapshot) => void;
  /** Idempotent: runs the automatic decision at most once per session. */
  startAutomaticDecision: () => Promise<void>;
  /** Presents the queued dialog; the mounted host records it as seen. */
  presentQueuedAutomatic: () => void;
  /** The user interacted while the automatic decision is still pending. */
  noteAutomaticInteraction: (
    at: number,
    pointer?: { readonly x: number; readonly y: number },
  ) => void;
  /** Consume the first live worktree turn, including one before deferral. */
  noteAutomaticAcceptedTurn: () => void;
  noteAutomaticComposition: (composing: boolean) => void;
  noteAutomaticTrackingStarted: () => void;
  /** An idle milestone; it only counts once an interaction has deferred. */
  noteAutomaticMilestone: () => void;
  /**
   * Settings "What's new" cancels the pending automatic attempt. When it
   * shows the same queued release, record that release as seen as well.
   */
  openManual: (entry: ReleaseNotesEntry) => void;
  close: () => void;
}

let nextPresentationId = 0;
/**
 * Release notes are read from the hosted app, so a local-only build (no
 * cloud account) never asks for them. Fixed for the window's lifetime.
 */
function isEnabled(): boolean {
  return cloudAccountAvailableInBuild();
}

/** Whether the automatic decision can still present this session. */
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
      // No startup network work for prereleases, internal or already-seen builds.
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
        // Already shown from Settings while the version was loading.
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
      // The origin never gates the dialog; it only adds the notes action.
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
      // Preserve session history even if durable saving fails.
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
        // The user chose to view this release, so it counts as seen now,
        // unlike the automatic path, which records only once its dialog has
        // mounted so a replaced transition never records.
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
        // A dismissed or replaced dialog is never reopened by a late origin.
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
