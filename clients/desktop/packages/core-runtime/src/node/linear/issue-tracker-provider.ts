import {
  LINEAR_ISSUE_TRACKER,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  type CoreIntegrationIssueTrackerIssueReadResult,
  type CoreIntegrationLinearCredentialPresenceResult,
} from '@canopy/protocol/canopy-core';
import {
  IssueTrackerProviderError,
  type IssueTrackerProvider,
} from '../issue-tracker';
import type { LinearReferencePreviewReader } from './reference-preview';
import {
  checkLinearCredential,
  searchLinearIssues,
  type CoreIntegrationLinearIssuesSearchOptions,
} from './search-issues';

export interface LinearIssueTrackerProviderOptions {
  readonly search: CoreIntegrationLinearIssuesSearchOptions;
  readonly reader: Pick<
    LinearReferencePreviewReader,
    'readIssue' | 'readTeamKeys'
  >;
  readonly readCredentialPresence: () => Promise<CoreIntegrationLinearCredentialPresenceResult>;
}

export function createLinearIssueTrackerProvider(
  options: LinearIssueTrackerProviderOptions,
): IssueTrackerProvider {
  const isRefused = (requireGuardedEgress: boolean | undefined): boolean =>
    requireGuardedEgress === true && !options.search.isGuardedEgress;
  return {
    descriptor: LINEAR_ISSUE_TRACKER,
    searchIssues: async (request, context) =>
      (await searchLinearIssues(options.search, request, context)).issues,
    readIssue: async (
      { identifier, site, requireGuardedEgress },
      context,
    ): Promise<CoreIntegrationIssueTrackerIssueReadResult> => {
      context.signal.throwIfAborted();
      if (isRefused(requireGuardedEgress)) return { status: 'failed' };
      const result = await options.reader.readIssue({
        identifier,
        ...(site === undefined ? {} : { workspaceSlug: site.toLowerCase() }),
      });
      if (result.status !== 'ok') return result;
      const { preview } = result;
      return {
        status: 'ok',
        scope: result.scope,
        issue: {
          identifier: preview.identifier,
          title: preview.title,
          url: preview.url,
          description: preview.description,
          status: preview.status,
          statusType: preview.statusType ?? null,
          assignee: preview.assignee,
          assigneeAvatarUrl: preview.assigneeAvatarUrl ?? null,
          project: preview.project,
          updatedAt: preview.updatedAt,
        },
      };
    },
    listKeyPrefixes: async (context, request = {}) => {
      context.signal.throwIfAborted();
      if (isRefused(request.requireGuardedEgress))
        throw new IssueTrackerProviderError(
          'unreachable',
          'Couldn’t reach Linear. Try again.',
        );
      const result = await options.reader.readTeamKeys();
      return result.status === 'ok'
        ? { ...result, keys: [...result.keys] }
        : result;
    },
    checkCredential: (request, context) =>
      checkLinearCredential(options.search, request, context),
    readCredentialPresence: async () => {
      const presence = await options.readCredentialPresence();
      return {
        ...presence,
        connections:
          presence.state === 'stored'
            ? [{ providerId: LINEAR_ISSUE_TRACKER_PROVIDER_ID, site: null }]
            : [],
      };
    },
  };
}
