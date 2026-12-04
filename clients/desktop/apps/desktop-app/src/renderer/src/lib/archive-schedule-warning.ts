import { isWebCoreScope } from '@/lib/chat-authority';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { create } from 'zustand';
import {
  listArchiveScheduleImpactInBatches,
  type ArchiveScheduleImpact,
  type ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

interface PendingArchive {
  /** Keys the dialog, so each queued warning mounts fresh and focuses Cancel. */
  readonly id: number;
  readonly schedules: ArchiveScheduleImpact[];
  readonly scope: 'chat' | 'chats' | 'task';
  readonly action: 'archive' | 'delete';
  readonly continueArchive: () => void;
  /** The window the close happened in, such as a popped-out panel. */
  readonly ownerDocument?: Document;
}

export const useArchiveScheduleWarning = create<{
  pending: PendingArchive | null;
}>(() => ({ pending: null }));

const checking = new Set<string>();
let nextWarningId = 0;
/** Warnings that settled while another was on screen, shown in turn. */
const queued: PendingArchive[] = [];

/** Whether `ownerDocument`'s window, such as a popped-out panel, has closed. */
function windowClosed(ownerDocument: Document | undefined): boolean {
  if (ownerDocument === undefined) return false;
  const view = ownerDocument.defaultView;
  return view === null || view.closed;
}

/** The next queued warning whose window is still open, if any. */
function nextQueued(): PendingArchive | null {
  for (let next = queued.shift(); next; next = queued.shift()) {
    if (!windowClosed(next.ownerDocument)) return next;
  }
  return null;
}

/**
 * The warning on screen, if any. One whose window closed went with it, so
 * it no longer holds later closes back; the next queued one takes its place.
 */
function livePending(): PendingArchive | null {
  const { pending } = useArchiveScheduleWarning.getState();
  if (pending !== null && windowClosed(pending.ownerDocument)) {
    const next = nextQueued();
    useArchiveScheduleWarning.setState({ pending: next });
    return next;
  }
  return pending;
}

/**
 * Clears the warning on screen, whether its close was confirmed, cancelled
 * or its window went away, and shows the next queued one.
 */
export function dismissArchiveScheduleWarning(): void {
  useArchiveScheduleWarning.setState({ pending: nextQueued() });
}

/**
 * Whether this computer reads schedule impact for `projectId`: a local
 * project, not a cloud task or a paired computer's.
 */
export function archiveImpactReadable(projectId: string): boolean {
  return (
    !isWebCoreScope(projectId) &&
    parseAuthorityQualifiedId(projectId) === null &&
    typeof window.api?.automations?.listArchiveImpact === 'function'
  );
}

/** Returns false on hosts without the archive-impact read. */
export function checkArchiveSchedules(
  target: ArchiveScheduleTarget,
  continueArchive: () => void,
  action: 'archive' | 'delete' = 'archive',
  ownerDocument?: Document,
): boolean {
  if (!archiveImpactReadable(target.projectId)) return false;
  const automations = window.api.automations;
  const key = JSON.stringify(target);
  // Only the same close while its read runs is a repeat. Any other close
  // reads too, archives at once when nothing is affected, and queues its
  // warning behind one already open.
  if (checking.has(key)) return true;

  checking.add(key);
  void listArchiveScheduleImpactInBatches(
    (batch) => automations.listArchiveImpact(batch),
    target,
  )
    .then((schedules) => {
      // The window the close came from closed during the read: drop it.
      if (windowClosed(ownerDocument)) return;
      if (schedules.length === 0) {
        continueArchive();
        return;
      }
      nextWarningId += 1;
      const warning: PendingArchive = {
        id: nextWarningId,
        schedules,
        scope:
          target.chatIds === undefined
            ? 'task'
            : target.chatIds.length > 1
              ? 'chats'
              : 'chat',
        action,
        continueArchive,
        ...(ownerDocument ? { ownerDocument } : {}),
      };
      // Another close's warning is open: this one waits its turn.
      if (livePending()) queued.push(warning);
      else useArchiveScheduleWarning.setState({ pending: warning });
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
      // As on success: a closed window's close never archives.
      if (!windowClosed(ownerDocument)) continueArchive();
    })
    .finally(() => checking.delete(key));
  return true;
}

export function useRemovalArchiveImpact(
  projectId?: string,
  worktreeId?: string,
): { schedules: readonly ArchiveScheduleImpact[]; checking: boolean } {
  const automations = window.api?.automations;
  const supported =
    Boolean(projectId && worktreeId) &&
    typeof automations?.listArchiveImpact === 'function';
  const key = JSON.stringify([projectId, worktreeId]);
  const [result, setResult] = useState<{
    key: string;
    schedules: ArchiveScheduleImpact[];
  }>();
  useEffect(() => {
    if (!supported || !automations || !projectId || !worktreeId) return;
    let current = true;
    void automations.listArchiveImpact({ projectId, worktreeId }).then(
      (schedules) => {
        if (current) setResult({ key, schedules });
      },
      (error: unknown) => {
        reportClientAppError(error);
        if (current) setResult({ key, schedules: [] });
      },
    );
    return (): void => {
      current = false;
    };
  }, [automations, key, projectId, supported, worktreeId]);
  return {
    schedules: result?.key === key ? result.schedules : [],
    checking: supported && result?.key !== key,
  };
}
