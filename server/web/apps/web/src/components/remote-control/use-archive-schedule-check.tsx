'use client';

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useOptionalCanopyClient } from '@canopy/app-state';
import {
  listArchiveScheduleImpactInBatches,
  type ArchiveScheduleImpact,
} from '@canopy/protocol/automations';
import { ArchiveScheduleConfirmDialog } from '@canopy/ui-shared/components';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { captureWebAppError } from '@/lib/web-app-error';

/** The paired computer's task a chat close archives from. */
export interface ArchiveScheduleCheckTarget {
  readonly sessionId: string;
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

export interface ArchiveScheduleCheck {
  /**
   * Runs `archive` now, or after the person confirms the schedules the
   * paired computer reports for `chatIds`. A computer without the read, or a
   * failed read, archives as before.
   */
  readonly checkArchive: (
    chatIds: readonly string[],
    archive: () => void,
  ) => void;
  /** The confirmation, rendered by the caller while one is pending. */
  readonly dialog: ReactNode;
}

interface PendingWarning {
  readonly key: string;
  readonly schedules: ArchiveScheduleImpact[];
  readonly scope: 'chat' | 'chats';
  readonly archive: () => void;
}

/**
 * The schedule warning before a browser closes a chat on a paired computer,
 * shared by the panel grid and the narrow chat strip. `readTarget` must be
 * stable and read the current target; `targetKey` changes with it.
 */
export function useArchiveScheduleCheck(
  readTarget: () => ArchiveScheduleCheckTarget,
  targetKey: string,
): ArchiveScheduleCheck {
  const archiveImpact = useOptionalCanopyClient()?.archiveScheduleImpact;
  const [pending, setPending] = useState<PendingWarning | null>(null);
  const warning = pending?.key === targetKey ? pending : null;
  // Each target gets a new generation: leaving it (even to come back) or
  // unmounting retires the checks it started. Reads for different chats run
  // side by side; a second close of the same chats while its read runs is
  // the same close.
  const generationRef = useRef(0);
  const inFlight = useRef(new Set<string>());
  useEffect(() => {
    generationRef.current += 1;
    return (): void => {
      generationRef.current += 1;
      // Its warning goes too: coming back starts a fresh check.
      setPending(null);
    };
  }, [targetKey]);

  const checkArchive = useCallback(
    (chatIds: readonly string[], archive: () => void): void => {
      const { sessionId, workspaceLocalId, worktreeLocalId } = readTarget();
      if (
        isCloudLocalId(workspaceLocalId) ||
        !archiveImpact?.supports(workspaceLocalId) ||
        chatIds.length === 0
      ) {
        archive();
        return;
      }
      const generation = generationRef.current;
      const request = JSON.stringify([generation, [...chatIds].sort()]);
      if (inFlight.current.has(request)) return;
      inFlight.current.add(request);
      const current = (): boolean => generationRef.current === generation;
      const key = JSON.stringify([
        sessionId,
        workspaceLocalId,
        worktreeLocalId,
      ]);
      void listArchiveScheduleImpactInBatches(
        (target) => archiveImpact.list(target),
        {
          projectId: workspaceLocalId,
          worktreeId: worktreeLocalId,
          chatIds: [...chatIds],
        },
      )
        .then(
          (schedules) => {
            if (!current()) return;
            if (schedules.length === 0) {
              archive();
              return;
            }
            const entry: PendingWarning = {
              key,
              schedules,
              scope: chatIds.length === 1 ? 'chat' : 'chats',
              archive: (): void => {
                if (current()) archive();
              },
            };
            // A warning already open for this task takes this close too, so
            // confirming it archives both.
            setPending((previous) => {
              if (previous === null || previous.key !== key) return entry;
              const byId = new Map(
                [...previous.schedules, ...schedules].map((schedule) => [
                  schedule.scheduleId,
                  schedule,
                ]),
              );
              return {
                key,
                schedules: [...byId.values()],
                scope: 'chats',
                archive: (): void => {
                  previous.archive();
                  entry.archive();
                },
              };
            });
          },
          (error: unknown) => {
            // The warning is advisory: a failed read must not block the
            // close, matching desktop.
            captureWebAppError(error, 'panel');
            if (current()) archive();
          },
        )
        .finally(() => {
          inFlight.current.delete(request);
        });
    },
    [archiveImpact, readTarget],
  );

  const dialog =
    warning && archiveImpact ? (
      <ArchiveScheduleConfirmDialog
        schedules={warning.schedules}
        scope={warning.scope}
        onOpenWorkflow={
          archiveImpact.openWorkflow &&
          ((schedule): void => {
            setPending(null);
            archiveImpact.openWorkflow?.(schedule);
          })
        }
        onCancel={() => setPending(null)}
        onConfirm={() => {
          setPending(null);
          warning.archive();
        }}
      />
    ) : null;

  return { checkArchive, dialog };
}
