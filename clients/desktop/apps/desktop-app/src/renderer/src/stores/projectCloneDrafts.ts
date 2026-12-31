import { create } from 'zustand';
import type { SidebarPendingProject } from '@canopy/ui-app';
import { useNavigationStore } from './navigationStore';

import type { CloneJobSnapshot } from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';

type ProjectCloneDraft = SidebarPendingProject & {
  readonly nativeJobId?: string;
};

// The modal host keeps the form state, including successful checkouts. Only
// the sidebar presentation and the key to resume a draft live here.
interface ProjectCloneDrafts {
  readonly currentId: string;
  readonly rows: readonly ProjectCloneDraft[];
}

export const useProjectCloneDrafts = create<ProjectCloneDrafts>(() => ({
  currentId: crypto.randomUUID(),
  rows: [],
}));

export function backgroundProjectClone(row: ProjectCloneDraft): void {
  useProjectCloneDrafts.setState(({ rows }) => ({
    currentId: crypto.randomUUID(),
    rows: [...rows, row],
  }));
}

export function forgetProjectClone(id: string): void {
  useProjectCloneDrafts.setState(({ rows }) => ({
    rows: rows.filter((row) => row.id !== id),
  }));
}

export function updateProjectClone(
  id: string,
  patch: Partial<SidebarPendingProject>,
): void {
  useProjectCloneDrafts.setState(({ rows }) => ({
    rows: rows.map((row) => (row.id === id ? { ...row, ...patch } : row)),
  }));
}

// The native job is visible over Remote Control. Only this renderer has
// the form draft, which owns the desktop retry UI until it is discarded.
export function jobsWithoutDrafts(
  jobs: readonly CloneJobSnapshot[],
  drafts: readonly ProjectCloneDraft[],
): readonly CloneJobSnapshot[] {
  return drafts.length
    ? jobs.filter((job) => !drafts.some((row) => row.nativeJobId === job.id))
    : jobs;
}

export function forgetRemovedCloneJobs(
  previous: readonly CloneJobSnapshot[],
  next: readonly CloneJobSnapshot[],
): void {
  for (const draft of useProjectCloneDrafts.getState().rows) {
    if (!draft.nativeJobId) continue;
    const job = previous.find((item) => item.id === draft.nativeJobId);
    const current = next.find((item) => item.id === draft.nativeJobId);
    // Main only emits cancelling for accepted requests. A cleanup failure
    // stays visible through the native job with its recovery instructions.
    if (
      (job?.status === 'cancelling' &&
        (!current || current.status === 'failed')) ||
      (job?.status === 'failed' && !current)
    )
      forgetProjectClone(draft.id);
  }
}

export function dismissProjectClone(id: string): void {
  const jobId = useProjectCloneDrafts
    .getState()
    .rows.find((row) => row.id === id)?.nativeJobId;
  if (jobId) void window.api.dismissCloneJob(jobId).catch(reportClientAppError);
  forgetProjectClone(id);
}

export function resumeProjectClone(id: string): void {
  const navigation = useNavigationStore.getState();
  const { rows } = useProjectCloneDrafts.getState();
  if (
    navigation.addWorkspaceModalOpen ||
    !rows.some((row) => row.id === id && row.status === 'failed')
  )
    return;
  const jobId = rows.find((row) => row.id === id)?.nativeJobId;
  if (jobId) void window.api.dismissCloneJob(jobId).catch(reportClientAppError);
  useProjectCloneDrafts.setState({
    currentId: id,
    rows: rows.filter((row) => row.id !== id),
  });
  navigation.openAddWorkspaceModal();
}
