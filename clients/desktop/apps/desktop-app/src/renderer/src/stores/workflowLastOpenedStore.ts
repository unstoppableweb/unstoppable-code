import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

/**
 * When the person last had each user workflow open on this device (BOTS-17
 * D14), for the Library's "Changed by" note. A renderer-only record, like
 * the other `canopy.*` keys: it is never synced, never sent to the cloud or
 * a Remote Control peer, and no agent action reads or writes it.
 */
export const WORKFLOW_LAST_OPENED_STORAGE_KEY = 'canopy.workflows.lastOpenedAt';

/** The most workflows kept; the ones opened longest ago go first. */
export const WORKFLOW_LAST_OPENED_LIMIT = 500;

/** Epoch milliseconds, by user workflow ID. */
type LastOpened = Readonly<Record<string, number>>;

function readLastOpened(): LastOpened {
  try {
    const raw = window.localStorage.getItem(WORKFLOW_LAST_OPENED_STORAGE_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return {};
    const opened: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed)) {
      if (typeof at === 'number' && Number.isFinite(at)) opened[id] = at;
    }
    return opened;
  } catch (error) {
    // Storage unavailable or unreadable: no workflow has a baseline yet.
    reportClientAppError(error);
    return {};
  }
}

function writeLastOpened(opened: LastOpened): void {
  try {
    window.localStorage.setItem(
      WORKFLOW_LAST_OPENED_STORAGE_KEY,
      JSON.stringify(opened),
    );
  } catch (error) {
    // Storage full or unavailable: the time still holds for this session.
    reportClientAppError(error);
  }
}

function boundLastOpened(opened: Record<string, number>): LastOpened {
  const entries = Object.entries(opened);
  if (entries.length <= WORKFLOW_LAST_OPENED_LIMIT) return opened;
  return Object.fromEntries(
    entries
      .sort(([, left], [, right]) => right - left)
      .slice(0, WORKFLOW_LAST_OPENED_LIMIT),
  );
}

interface WorkflowLastOpenedState {
  readonly openedAt: LastOpened;
  /** Records that the person has the workflow open now. */
  readonly markOpened: (pipelineId: string) => void;
}

export const useWorkflowLastOpenedStore = create<WorkflowLastOpenedState>()(
  (set) => ({
    openedAt: readLastOpened(),
    markOpened: (pipelineId): void => {
      set((state) => {
        const openedAt = boundLastOpened({
          ...state.openedAt,
          [pipelineId]: Date.now(),
        });
        writeLastOpened(openedAt);
        return { openedAt };
      });
    },
  }),
);
