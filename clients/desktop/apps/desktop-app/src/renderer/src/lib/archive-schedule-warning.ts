import { isWebCoreScope } from '@/lib/chat-authority';
import { parseAuthorityQualifiedId } from '@canopy/protocol/authority-qualified-id';
import { create } from 'zustand';
import {
  archiveScheduleTakeovers,
  archiveTakeoverKey,
  listArchiveScheduleImpactInBatches,
  makeArchiveSchedulesYoursThenRecheck,
  type ArchiveScheduleImpact,
  type ArchiveScheduleMakeYoursProblem,
  type ArchiveScheduleMakeYoursResult,
  type ArchiveScheduleTarget,
} from '@canopy/protocol/automations';
import { useEffect, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

interface PendingArchive {
  readonly id: number;
  readonly schedules: ArchiveScheduleImpact[];
  readonly target: ArchiveScheduleTarget;
  readonly scope: 'chat' | 'chats' | 'task';
  readonly action: 'archive' | 'delete';
  readonly continueArchive: () => void;
  readonly madeYours?: number;
  readonly taken?: readonly string[];
  readonly ownerDocument?: Document;
}

export const useArchiveScheduleWarning = create<{
  pending: PendingArchive | null;
}>(() => ({ pending: null }));

const checking = new Set<string>();
let nextWarningId = 0;
const queued: PendingArchive[] = [];

function windowClosed(ownerDocument: Document | undefined): boolean {
  if (ownerDocument === undefined) return false;
  const view = ownerDocument.defaultView;
  return view === null || view.closed;
}

function nextQueued(): PendingArchive | null {
  for (let next = queued.shift(); next; next = queued.shift()) {
    if (!windowClosed(next.ownerDocument)) return next;
  }
  return null;
}

function livePending(): PendingArchive | null {
  const { pending } = useArchiveScheduleWarning.getState();
  if (pending !== null && windowClosed(pending.ownerDocument)) {
    const next = nextQueued();
    useArchiveScheduleWarning.setState({ pending: next });
    return next;
  }
  return pending;
}

export function dismissArchiveScheduleWarning(): void {
  useArchiveScheduleWarning.setState({ pending: nextQueued() });
}

export function archiveImpactReadable(projectId: string): boolean {
  return (
    !isWebCoreScope(projectId) &&
    parseAuthorityQualifiedId(projectId) === null &&
    typeof window.api?.automations?.listArchiveImpact === 'function'
  );
}

export function checkArchiveSchedules(
  target: ArchiveScheduleTarget,
  continueArchive: () => void,
  action: 'archive' | 'delete' = 'archive',
  ownerDocument?: Document,
): boolean {
  if (!archiveImpactReadable(target.projectId)) return false;
  const automations = window.api.automations;
  const key = JSON.stringify(target);
  if (checking.has(key)) return true;

  checking.add(key);
  void listArchiveScheduleImpactInBatches(
    (batch) => automations.listArchiveImpact(batch),
    target,
  )
    .then((schedules) => {
      if (windowClosed(ownerDocument)) return;
      if (schedules.length === 0) {
        continueArchive();
        return;
      }
      nextWarningId += 1;
      const warning: PendingArchive = {
        id: nextWarningId,
        schedules,
        target,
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
      if (livePending()) queued.push(warning);
      else useArchiveScheduleWarning.setState({ pending: warning });
    })
    .catch((error: unknown) => {
      reportClientAppError(error);
      if (!windowClosed(ownerDocument)) continueArchive();
    })
    .finally(() => checking.delete(key));
  return true;
}

const MAKE_YOURS_FAILED = "The workflows couldn't be made yours. Try again.";

export async function makeArchiveSchedulesYours(
  schedules: readonly ArchiveScheduleImpact[],
  target: ArchiveScheduleTarget,
): Promise<ArchiveScheduleMakeYoursResult> {
  const taken: string[] = [];
  for (const takeover of archiveScheduleTakeovers(schedules)) {
    const scheduleIds = schedules
      .filter(
        (schedule) => schedule.takeover?.pipelineId === takeover.pipelineId,
      )
      .map(({ scheduleId }) => scheduleId);
    let result: Awaited<
      ReturnType<typeof window.pipelines.approveForSchedules>
    >;
    try {
      result = await window.pipelines.approveForSchedules({
        pipelineId: takeover.pipelineId,
        revision: takeover.revision,
        contentDigest: takeover.contentDigest,
        packageDigest: takeover.packageDigest,
        ...(takeover.agentGranted && { releaseAgentGrant: true }),
        archiveImpact: { target, scheduleIds },
      });
    } catch (error) {
      reportClientAppError(error);
      return { taken, error: MAKE_YOURS_FAILED };
    }
    if (!result.success)
      return { taken, error: result.error ?? MAKE_YOURS_FAILED };
    taken.push(archiveTakeoverKey(takeover));
  }
  return { taken };
}

export async function makePendingArchiveYours(
  pending: PendingArchive,
): Promise<ArchiveScheduleMakeYoursProblem | null> {
  const outcome = await makeArchiveSchedulesYoursThenRecheck(
    pending.schedules,
    pending.target,
    async () => {
      try {
        return await listArchiveScheduleImpactInBatches(
          (batch) => window.api.automations.listArchiveImpact(batch),
          pending.target,
          { complete: true },
        );
      } catch (error) {
        reportClientAppError(error);
        throw error;
      }
    },
    makeArchiveSchedulesYours,
    pending.taken,
  );
  if (useArchiveScheduleWarning.getState().pending?.id !== pending.id)
    return null;
  if (outcome.archive) {
    dismissArchiveScheduleWarning();
    pending.continueArchive();
    return null;
  }
  useArchiveScheduleWarning.setState({
    pending: {
      ...pending,
      schedules: outcome.schedules,
      madeYours: (pending.madeYours ?? 0) + outcome.madeYours,
      taken: outcome.taken,
    },
  });
  return outcome.problem ?? null;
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
