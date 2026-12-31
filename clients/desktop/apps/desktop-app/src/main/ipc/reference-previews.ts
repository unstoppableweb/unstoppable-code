import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import {
  isGitHubPreviewTarget,
  isGitHubReferenceOrigin,
  isLinearIssuePreviewRequest,
  type GitHubOriginRepository,
  type GitHubPreviewResult,
  type GitHubPreviewScope,
  type LinearIssuePreviewResult,
  type LinearPreviewScope,
  type LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import type { CoreIntegrationDispatcher } from '../canopy-runtime/core-integration-adapter';
import { readLinearPreviewScopeOnDaemon } from '../canopy-runtime/daemon-integration-connections-route';
import {
  readLinearIssueForIpc,
  readLinearTeamKeysForIpc,
} from '../canopy-runtime/linear-integration-dispatch';
import { readPullRequestsOnDaemon } from '../lib/daemon-pull-request-route';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

/**
 * Read-only previews for transcript references. The Linear team keys, issue
 * reads (`core.integration.resource.{list,get}`, CAN-4178 / CAN-9907 L0) and
 * Linear scope (`core.integration.linear.preview.scope`, CAN-9912 L6) all run
 * on core-daemon's shared Linear preview reader, with no in-process reader.
 * The GitHub previews are the daemon's `core.pullRequest.referencePreview.*`
 * (CAN-9912), on main's pull request read session, with no in-process reader:
 * a daemon outage answers as no scope or a failed read, and an origin read
 * rejects as before.
 */
export function registerReferencePreviewHandlers(runtime: {
  dispatcher: CoreIntegrationDispatcher;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  registerIpcHandler<[], LinearPreviewScope>(
    IPC_CHANNELS.referencePreviewLinearScope,
    () => readLinearPreviewScopeOnDaemon(),
  );

  registerIpcHandler<[], LinearTeamKeysResult>(
    IPC_CHANNELS.referencePreviewLinearTeams,
    (event) =>
      readLinearTeamKeysForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
      ),
  );

  registerIpcHandler<[unknown], LinearIssuePreviewResult>(
    IPC_CHANNELS.referencePreviewLinearIssue,
    async (event, request) => {
      if (!isLinearIssuePreviewRequest(request)) {
        throw new Error('Invalid Linear issue preview request.');
      }
      return readLinearIssueForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        {
          identifier: request.identifier,
          ...(request.workspaceSlug !== undefined
            ? { workspaceSlug: request.workspaceSlug }
            : {}),
        },
      );
    },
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
