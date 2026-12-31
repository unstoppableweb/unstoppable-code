import {
  detectCreateFromReference,
  parseLinearIdentifier,
  type DetectedReference,
  type CreateFromSource,
} from '@canopy/desktop-shared/lib/create-from-reference';
import type {
  ResolvePullRequestResponse,
  SidebarItem,
} from '@canopy/desktop-shared/types';
import {
  buildIssueTaskText,
  issueTrackerLabel,
  issueTrackerSearchFailureMessage,
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerIssueSummary,
} from '@canopy/protocol/issue-trackers';
import {
  findIssueByIdentifier,
  severalIssuesMessage,
} from '@/lib/issueTrackers';
import {
  otherIssueTrackerShapes,
  parseOfferedIssueTrackerLink,
  offeredIssueTrackers,
} from '@/lib/offeredIssueTrackers';
import { issueTrackerOf } from '@/lib/projectIssueTracker';
import { loadOrganizationIssueTrackers } from '@/stores/organizationIssueTrackerStore';

export interface CreateFromOptions {
  existingBranch?: string;
  branchName?: string;
  suggestedBranch?: string;
}

export interface ResolvedCreateFromTarget {
  createOptions: CreateFromOptions;
  prefillText: string;
  resolvedLabel: string;
}

export interface ResolvedCreateFromReferenceInput {
  detected: DetectedReference | null;
  referenceQuery: string;
}

export function resolveCreateFromReferenceInput(
  input: string,
  issueAvailable: boolean,
): ResolvedCreateFromReferenceInput {
  const detected = detectCreateFromReference(input, otherIssueTrackerShapes());
  return {
    detected,
    referenceQuery:
      detected?.mode === 'issue' && issueAvailable ? detected.value : input,
  };
}

export function isWorkspaceEligibleForCreateFrom(
  workspace: SidebarItem,
): boolean {
  return workspaceRepoPathForCreateFrom(workspace) !== null;
}

export function workspaceRepoPathForCreateFrom(
  workspace: SidebarItem,
): string | null {
  if (workspace.type === 'single-repo') {
    return workspace.repoPath;
  }
  if (workspace.type === 'multi-repo') {
    return workspace.sourceRepoPath ?? null;
  }
  return null;
}

export function createOptionsForBranch(branchName: string): CreateFromOptions {
  return { existingBranch: branchName };
}

export function createOptionsForPr(
  pr: ResolvePullRequestResponse,
): CreateFromOptions {
  return { existingBranch: pr.headRefName };
}

export function createOptionsForIssue(
  issue: Pick<IssueTrackerIssueSummary, 'branchName'>,
): CreateFromOptions {
  return { suggestedBranch: issue.branchName };
}

export function replaceGeneratedTaskText(
  currentText: string,
  previousGeneratedText: string,
  nextGeneratedText: string,
): string {
  if (
    currentText.trim().length === 0 ||
    currentText === previousGeneratedText
  ) {
    return nextGeneratedText;
  }
  return currentText;
}

export type CreateFromTargetSource = CreateFromSource | 'linear';

async function resolveIssueCreateFromTarget(
  reference: string,
  workspace: SidebarItem,
  providerId: string | undefined,
): Promise<ResolvedCreateFromTarget> {
  const trimmed = reference.trim();
  const link = parseOfferedIssueTrackerLink(trimmed);
  const otherLink = link?.providerId === LINEAR_ISSUE_TRACKER.id ? null : link;
  const linearIdentifier = parseLinearIdentifier(reference);
  const identifier = otherLink?.identifier ?? linearIdentifier ?? trimmed;
  const isLinearLink =
    linearIdentifier !== null && linearIdentifier !== trimmed;
  if (otherLink && providerId && otherLink.providerId !== providerId)
    throw new Error(
      `"${reference}" is a ${issueTrackerLabel(otherLink.providerId)} link. Set provider to "${otherLink.providerId}", or leave it out.`,
    );
  const trackerId =
    providerId ??
    otherLink?.providerId ??
    (isLinearLink ? LINEAR_ISSUE_TRACKER.id : undefined);
  const trackers = offeredIssueTrackers();
  if (trackers.length > 1) await loadOrganizationIssueTrackers([workspace]);
  const projectTracker = issueTrackerOf(workspace);
  const lookup = await findIssueByIdentifier(identifier, {
    projectId: workspace.id,
    trackerCount: projectTracker ? 1 : trackers.length,
    ...(trackerId ? { providerId: trackerId } : {}),
    ...(otherLink ? { link: trimmed } : {}),
    site: link?.site ?? projectTracker?.site ?? undefined,
  });
  const tracker = (id: string): string => `${issueTrackerLabel(id)} ("${id}")`;
  if (lookup.status === 'ambiguous') {
    throw new Error(
      `${identifier} is an issue in ${lookup.providerIds.map(tracker).join(' and ')}. Set provider to the one to use.`,
    );
  }
  if (lookup.status === 'several') {
    throw new Error(severalIssuesMessage(identifier, lookup.issues));
  }
  if (lookup.status === 'unchecked') {
    throw new Error(
      `${identifier} is an issue in ${tracker(lookup.foundIn)}, but ${tracker(lookup.failure.providerId)} couldn’t be checked for it. ${issueTrackerSearchFailureMessage(lookup.failure)} Or set provider to the one to use.`,
    );
  }
  if (lookup.status === 'failed') {
    throw new Error(issueTrackerSearchFailureMessage(lookup.failure));
  }
  if (lookup.status === 'missing') {
    throw new Error(
      providerId
        ? `No ${issueTrackerLabel(providerId)} issue found for "${reference}".`
        : `No issue found for "${reference}".`,
    );
  }
  const { issue } = lookup;
  return {
    createOptions: createOptionsForIssue(issue),
    prefillText: buildIssueTaskText(issue),
    resolvedLabel: `${issue.identifier} (${issue.branchName})`,
  };
}

export async function resolveCreateFromTarget(
  source: CreateFromTargetSource,
  reference: string,
  workspace: SidebarItem,
  providerId?: string,
): Promise<ResolvedCreateFromTarget> {
  switch (source) {
    case 'branch': {
      const branchName = reference.trim();
      if (branchName.length === 0) {
        throw new Error('A branch name is required.');
      }
      return {
        createOptions: createOptionsForBranch(branchName),
        prefillText: '',
        resolvedLabel: `branch ${branchName}`,
      };
    }
    case 'pr': {
      const repoPath = workspaceRepoPathForCreateFrom(workspace);
      if (!repoPath) {
        throw new Error(
          'This project has no repository to resolve a pull request against.',
        );
      }
      const pr = await window.api.resolvePullRequest({
        repoPath,
        reference: reference.trim(),
      });
      return {
        createOptions: createOptionsForPr(pr),
        prefillText: pr.title,
        resolvedLabel: `PR #${pr.number} (${pr.headRefName})`,
      };
    }
    case 'linear':
      return resolveIssueCreateFromTarget(
        reference,
        workspace,
        LINEAR_ISSUE_TRACKER.id,
      );
    case 'issue':
      return resolveIssueCreateFromTarget(reference, workspace, providerId);
  }
}
