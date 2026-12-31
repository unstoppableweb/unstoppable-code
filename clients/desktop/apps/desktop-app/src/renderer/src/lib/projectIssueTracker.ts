import type { SidebarItem } from '@canopy/desktop-shared/types';
import type { IssueTrackerConnection } from '@canopy/protocol/canopy-core/core/integration/issue-tracker-provider-id';
import {
  hasIssueTrackerChoice,
  parseIssueTrackerLink,
} from '@canopy/protocol/issue-trackers';
import {
  isOrganizationIssueTrackerPending,
  useOrganizationIssueTrackerReads,
  useOrganizationIssueTrackerStore,
} from '@/stores/organizationIssueTrackerStore';
import {
  isIssueTrackerOffered,
  isJiraOffered,
  useJiraEnabled,
} from '@/lib/offeredIssueTrackers';
import { useProjectsStore } from '@/stores/projectsStore';

const NO_PROJECTS: readonly SidebarItem[] = [];

export function issueTrackerOf(
  project: SidebarItem | undefined,
  { byProject } = useOrganizationIssueTrackerStore.getState(),
): IssueTrackerConnection | null {
  if (project === undefined) return null;
  const tracker =
    project.owner?.type === 'organization'
      ? byProject[project.id]
      : project.issueTracker;
  return tracker && isIssueTrackerOffered(tracker.providerId) ? tracker : null;
}

interface TrackedIssue {
  readonly providerId: string;
  readonly url: string;
}

function isIssueInTracker(
  issue: TrackedIssue,
  tracker: IssueTrackerConnection,
): boolean {
  const site = parseIssueTrackerLink(issue.url)?.site ?? null;
  return (
    tracker.providerId === issue.providerId &&
    (tracker.site === null || site === null || tracker.site === site)
  );
}

export function projectsUsingIssueTracker(
  projects: readonly SidebarItem[],
  issue: TrackedIssue,
): SidebarItem[] {
  return projects.filter((project) => {
    const tracker = issueTrackerOf(project);
    return tracker !== null && isIssueInTracker(issue, tracker);
  });
}

export function useProjectsUsingIssueTracker(
  projects: readonly SidebarItem[],
  issue: TrackedIssue | null,
): SidebarItem[] {
  useOrganizationIssueTrackerReads(issue === null ? NO_PROJECTS : projects);
  useOrganizationIssueTrackerStore((state) => state.byProject);
  return issue === null ? [] : projectsUsingIssueTracker(projects, issue);
}

export function doesProjectAcceptIssue(
  project: SidebarItem | undefined,
  issue: TrackedIssue,
): boolean {
  const tracker = issueTrackerOf(project);
  return tracker === null || isIssueInTracker(issue, tracker);
}

function useProject(
  projectId: string | null | undefined,
): SidebarItem | undefined {
  return useProjectsStore((state) =>
    projectId
      ? state.projects.find((candidate) => candidate.id === projectId)
      : undefined,
  );
}

export function useProjectIssueTracker(
  projectId: string | null | undefined,
): IssueTrackerConnection | null {
  const project = useProject(projectId);
  useOrganizationIssueTrackerReads(project ? [project] : NO_PROJECTS);
  useJiraEnabled();
  return useOrganizationIssueTrackerStore((state) =>
    issueTrackerOf(project, state),
  );
}

export function isProjectIssueTrackerUndecided(
  projectId: string | null | undefined,
  { unreadable } = useOrganizationIssueTrackerStore.getState(),
): boolean {
  return (
    hasIssueTrackerChoice() &&
    isJiraOffered() &&
    typeof projectId === 'string' &&
    projectId in unreadable
  );
}

export function useIsProjectIssueTrackerUndecided(
  projectId: string | null | undefined,
): boolean {
  useJiraEnabled();
  return useOrganizationIssueTrackerStore((state) =>
    isProjectIssueTrackerUndecided(projectId, state),
  );
}

export function useIsProjectIssueTrackerUnknown(
  projectId: string | null | undefined,
): boolean {
  const project = useProject(projectId);
  return useOrganizationIssueTrackerStore(
    (state) =>
      project !== undefined &&
      (project.id in state.unreadable ||
        isOrganizationIssueTrackerPending(project, state)),
  );
}

export function useIsProjectIssueTrackerPending(
  projectId: string | null | undefined,
): boolean {
  const project = useProject(projectId);
  return useOrganizationIssueTrackerStore(
    (state) =>
      project !== undefined &&
      isOrganizationIssueTrackerPending(project, state),
  );
}
