import {
  CoreIntegrationIssueTrackerIssueReadParamsSchema,
  CoreIntegrationIssueTrackerKeyPrefixesListParamsSchema,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  type CoreIntegrationIssueTrackerIssueReadResult,
} from '@canopy/protocol/canopy-core';
import type {
  IssueKeyPrefixesResult,
  IssuePreviewResult,
} from '@canopy/protocol/reference-previews';
import {
  listIssueTrackerKeyPrefixesOnDaemon,
  readIssueTrackerIssueOnDaemon,
  withEgressGuard,
} from './daemon-issue-tracker-read-route';
import { isIssueTrackerOffered } from './issue-tracker-rollout';

export function issuePreviewOf(
  result: CoreIntegrationIssueTrackerIssueReadResult,
): IssuePreviewResult {
  if (result.status !== 'ok') return result;
  const { issue } = result;
  return {
    status: 'ok',
    scope: result.scope,
    preview: {
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      description: issue.description,
      status: issue.status,
      statusType: issue.statusType,
      assignee: issue.assignee,
      assigneeAvatarUrl: issue.assigneeAvatarUrl,
      project: issue.project,
      updatedAt: issue.updatedAt,
    },
  };
}

export async function readTrackerIssueForIpc(
  request: unknown,
): Promise<IssuePreviewResult> {
  const params =
    CoreIntegrationIssueTrackerIssueReadParamsSchema.safeParse(request);
  if (!params.success) throw new Error('Invalid issue preview request.');
  if (!isIssueTrackerOffered(params.data.providerId))
    return { status: 'disconnected' };
  return issuePreviewOf(
    await readIssueTrackerIssueOnDaemon(withEgressGuard(params.data)),
  );
}

export async function listTrackerIssueKeysForIpc(
  request: unknown,
): Promise<IssueKeyPrefixesResult> {
  const params =
    CoreIntegrationIssueTrackerKeyPrefixesListParamsSchema.safeParse(request);
  if (!params.success) throw new Error('Invalid issue key list request.');
  return isIssueTrackerOffered(params.data.providerId)
    ? listIssueTrackerKeyPrefixesOnDaemon(
        withEgressGuard({
          ...params.data,
          trackerChoiceOffered: isIssueTrackerOffered(
            JIRA_ISSUE_TRACKER_PROVIDER_ID,
          ),
        }),
      )
    : { status: 'disconnected' };
}
