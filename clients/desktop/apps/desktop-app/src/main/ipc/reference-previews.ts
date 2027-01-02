import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  isGitHubPreviewTarget,
  isGitHubReferenceOrigin,
  isLinearIssuePreviewRequest,
  type GitHubOriginRepository,
  type GitHubPreviewResult,
  type GitHubPreviewScope,
  type IssueKeyPrefixesResult,
  type IssuePreviewResult,
  type LinearIssuePreviewResult,
  type LinearPreviewScope,
  type LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import { readLinearPreviewScopeOnDaemon } from '../canopy-runtime/daemon-integration-connections-route';
import {
  listTrackerIssueKeysForIpc,
  readTrackerIssueForIpc,
} from '../canopy-runtime/issue-tracker-preview-dispatch';
import {
  readLinearIssueForIpc,
  readLinearTeamKeysForIpc,
} from '../canopy-runtime/linear-integration-dispatch';
import { readPullRequestsOnDaemon } from '../lib/daemon-pull-request-route';
import { registerIpcHandler } from './register';

export function registerReferencePreviewHandlers(): void {
  registerIpcHandler<[], LinearPreviewScope>(
    IPC_CHANNELS.referencePreviewLinearScope,
    () => readLinearPreviewScopeOnDaemon(),
  );

  registerIpcHandler<[], LinearTeamKeysResult>(
    IPC_CHANNELS.referencePreviewLinearTeams,
    () => readLinearTeamKeysForIpc(),
  );

  registerIpcHandler<[unknown], LinearIssuePreviewResult>(
    IPC_CHANNELS.referencePreviewLinearIssue,
    async (_event, request) => {
      if (!isLinearIssuePreviewRequest(request)) {
        throw new Error('Invalid Linear issue preview request.');
      }
      return readLinearIssueForIpc({
        identifier: request.identifier,
        ...(request.workspaceSlug !== undefined
          ? { workspaceSlug: request.workspaceSlug }
          : {}),
      });
    },
  );

  registerIpcHandler<[unknown], IssuePreviewResult>(
    IPC_CHANNELS.referencePreviewIssue,
    (_event, request) => readTrackerIssueForIpc(request),
  );

  registerIpcHandler<[unknown], IssueKeyPrefixesResult>(
    IPC_CHANNELS.referencePreviewIssueKeys,
    (_event, request) => listTrackerIssueKeysForIpc(request),
  );

  registerIpcHandler<[], GitHubPreviewScope>(
    IPC_CHANNELS.referencePreviewGitHubScope,
    () =>
      readPullRequestsOnDaemon((session) =>
        session.query('core.pullRequest.referencePreview.scope', {}),
      ).catch((): GitHubPreviewScope => ({ scope: null })),
  );

  registerIpcHandler<[unknown], GitHubOriginRepository>(
    IPC_CHANNELS.referencePreviewGitHubOrigin,
    async (_event, origin) => {
      if (!isGitHubReferenceOrigin(origin)) {
        throw new Error('Invalid GitHub reference origin.');
      }
      return readPullRequestsOnDaemon((session) =>
        session.query('core.pullRequest.referencePreview.origin', {
          origin:
            origin.kind === 'worktree'
              ? {
                  kind: 'worktree',
                  projectId: origin.projectId,
                  worktreeId: origin.worktreeId,
                }
              : { kind: 'cowork' },
        }),
      );
    },
  );

  registerIpcHandler<[unknown], GitHubPreviewResult>(
    IPC_CHANNELS.referencePreviewGitHub,
    async (_event, target) => {
      if (!isGitHubPreviewTarget(target)) {
        throw new Error('Invalid GitHub preview request.');
      }
      return readPullRequestsOnDaemon((session) =>
        session.query('core.pullRequest.referencePreview.read', {
          target:
            target.kind === 'item'
              ? {
                  kind: 'item',
                  owner: target.owner,
                  repository: target.repository,
                  number: target.number,
                }
              : {
                  kind: 'repository',
                  owner: target.owner,
                  repository: target.repository,
                },
        }),
      ).catch((): GitHubPreviewResult => ({ status: 'failed' }));
    },
  );
}
