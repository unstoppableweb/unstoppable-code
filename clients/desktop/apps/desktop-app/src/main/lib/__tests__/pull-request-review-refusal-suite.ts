import { CanopyClientError } from '@canopy/core-client';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  routePullRequestLifecycleWritesToDaemon,
  routePullRequestReadsToDaemon,
} from '../../canopy-runtime/core-pull-request-route-adapter';
import { createCoreReviewAdapter } from '../../canopy-runtime/core-review-adapter';
import { readGitHubRepositoriesInDaemon } from '../../canopy-runtime/daemon-github-repositories-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as electronDaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import { desktopReviewOperations } from '../../canopy-runtime/review-operations';
import {
  createDaemonPullRequestLifecycleWriteRoute,
  createDaemonPullRequestWriteRoute,
  preflightPullRequestLifecycleWrite,
  registerDaemonPullRequestLifecycleWriteRoute,
  registerDaemonPullRequestWriteRoute,
  routePullRequestBaseUpdate,
  routePullRequestCreate,
  routePullRequestMerge,
  type DaemonPullRequestWriteClient,
  type DaemonPullRequestWriteRouteOptions,
} from '../daemon-pull-request-write-route';
import {
  createReviewInDaemon,
  setReviewViewOpenInDaemon,
  type DaemonReviewRouteSender,
} from '../daemon-review-route';
import { registerPullRequestPickerRouteSuite } from './pull-request-picker-route-suite';

type Retry = 'same_request' | 'same_idempotency_key';
type Calls = readonly (readonly [string, Retry, () => unknown])[];

const SENDER_ID = 7;
const scope = { projectId: 'workspace-one', worktreeId: 'worktree-one' };
const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: `electron-web-contents:${String(SENDER_ID)}`,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};
const sender: DaemonReviewRouteSender = {
  id: SENDER_ID,
  isDestroyed: () => false,
  on: () => undefined,
  removeListener: () => undefined,
};
const context: CanopyHandlerContext = {
  requestId: 'request-one',
  caller,
  metadata: { idempotencyKey: 'key-one' },
  signal: new AbortController().signal,
};
const pullRequest = { pullRequestId: 'pull-one', expectedRevision: 1 };

function registerGitHubRepositoryPagesSuite(): void {
  describe('the GitHub repository list past its first 300 (CAN-9913)', () => {
    const REPOSITORIES = 'core.integration.github.repositories.read';
    const updatedAt = '2026-12-25T12:00:00Z';
    const names = Array.from({ length: 300 }, (_, index) => `octo/${index}`);
    const firstPage = {
      snapshotId: '1.1',
      repos: names.map((fullName) => ({
        fullName,
        ownerLogin: 'octo',
        name: fullName.slice('octo/'.length),
        description: null,
        cloneUrl: `https://github.com/${fullName}.git`,
        sshUrl: `git@github.com:${fullName}.git`,
        htmlUrl: `https://github.com/${fullName}`,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        defaultBranch: 'main',
        updatedAt,
      })),
      access: names.map((fullName) => ({
        fullName,
        htmlUrl: `https://github.com/${fullName}`,
        permissions: { pull: true, push: false, admin: false },
        updatedAt,
      })),
    };
    const spies: jest.SpyInstance[] = [];

    const connect = (secondPage: CanopyClientError): jest.Mock => {
      const query: jest.Mock = jest
        .fn()
        .mockResolvedValueOnce(firstPage)
        .mockRejectedValueOnce(secondPage);
      const connections = {
        get: () =>
          Promise.resolve({
            client: { query, manifest: { has: () => true } },
          }),
      } as unknown as ReturnType<
        typeof electronDaemonAccess.getElectronDaemonConnections
      >;
      spies.push(
        jest
          .spyOn(getElectronDaemonHealth(), 'isLatched')
          .mockReturnValue(false),
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonFilesContext')
          .mockResolvedValue({
            authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
            canonicalDataRoot: '/data',
          }),
        jest
          .spyOn(electronDaemonAccess, 'getElectronDaemonConnections')
          .mockReturnValue(connections),
      );
      return query;
    };

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it('keeps the first 300 when an older core-daemon refuses to go on', async () => {
      const query = connect(
        new CanopyClientError({
          kind: 'invalid_argument',
          message: 'Invalid operation parameters.',
          retry: { kind: 'never' },
        }),
      );
      await expect(readGitHubRepositoriesInDaemon()).resolves.toEqual(
        firstPage,
      );
      expect(
        query.mock.calls.map((call: unknown[]) => call.slice(0, 2)),
      ).toEqual([
        [REPOSITORIES, {}],
        [REPOSITORIES, { offset: 300 }],
      ]);
    });

    it('fails the list, never cuts it short, when a later page fails any other way', async () => {
      const failure = new CanopyClientError({
        kind: 'unavailable',
        message: 'The GitHub read failed.',
        retry: { kind: 'same_request' },
      });
      const query = connect(failure);
      await expect(readGitHubRepositoriesInDaemon()).rejects.toBe(failure);
      expect(query).toHaveBeenCalledTimes(2);
    });
  });
}

export function registerPullRequestReviewRefusalSuite(): void {
  registerGitHubRepositoryPagesSuite();
  registerPullRequestPickerRouteSuite();
  describe('pull requests and code reviews while core-daemon is down (CAN-9912)', () => {
    const mainWork = jest.fn<Promise<never>, unknown[]>(() =>
      Promise.reject(new Error('Main did the work itself.')),
    );
    const mainView = jest.fn();
    const prepareMerge = jest.fn(() => Promise.resolve(null));
    const undo: (() => void)[] = [];

    const settle = (call: () => unknown): Promise<unknown> =>
      Promise.resolve().then(call);

    const registerWrites = (
      session: DaemonPullRequestWriteRouteOptions['session'],
    ): void => {
      const options: DaemonPullRequestWriteRouteOptions = {
        reachable: () => !getElectronDaemonHealth().isLatched(),
        session,
        unreachableReason: () => null,
      };
      undo.push(
        registerDaemonPullRequestWriteRoute(
          createDaemonPullRequestWriteRoute(options),
        ),
        registerDaemonPullRequestLifecycleWriteRoute(
          createDaemonPullRequestLifecycleWriteRoute(options),
        ),
      );
    };

    const lifecycleWrites = (): Calls => {
      const { instructions } = routePullRequestLifecycleWritesToDaemon({
        instructions: {
          'core.pullRequest.merge': mainWork,
          'core.pullRequest.create': mainWork,
          'core.pullRequest.update': mainWork,
          'core.pullRequest.close': mainWork,
        },
      });
      return [
        [
          'close',
          'same_idempotency_key',
          () => instructions['core.pullRequest.close'](pullRequest, context),
        ],
      ];
    };

    const pullRequestWrites = (): Calls => [
      ...lifecycleWrites(),
      [
        'create',
        'same_request',
        () =>
          routePullRequestCreate(caller, {
            integrationId: 'github',
            repositoryId: 'repository-one',
            title: 'Title',
            body: 'Body',
            baseBranch: 'main',
            headBranch: 'topic',
            expectedHeadSha: 'a'.repeat(40),
            draft: false,
          }),
      ],
      [
        'base branch',
        'same_request',
        () =>
          routePullRequestBaseUpdate(caller, {
            ...pullRequest,
            patch: { title: null, body: null, baseBranch: 'next', draft: null },
          }),
      ],
      [
        'merge',
        'same_request',
        () => routePullRequestMerge(caller, prepareMerge),
      ],
      [
        'check before a close comment',
        'same_request',
        () => preflightPullRequestLifecycleWrite(),
      ],
    ];

    const pullRequestReads = (): Calls => {
      const { queries } = routePullRequestReadsToDaemon({
        queries: {
          'core.pullRequest.get': mainWork,
          'core.pullRequest.mergeQueue.get': mainWork,
        },
      });
      return [
        [
          'read',
          'same_request',
          () =>
            queries['core.pullRequest.get'](
              { pullRequestId: 'pull-one', refresh: false },
              context,
            ),
        ],
        [
          'merge queue',
          'same_request',
          () =>
            queries['core.pullRequest.mergeQueue.get'](
              { repository: 'acme/widgets', baseBranch: 'main' },
              context,
            ),
        ],
      ];
    };

    const reviewWrites = (): Calls => {
      const { instructions } = createCoreReviewAdapter();
      return [
        [
          'start a review',
          'same_idempotency_key',
          () => instructions['core.review.arm']({ scope }, context),
        ],
        [
          'save comments',
          'same_idempotency_key',
          () =>
            instructions['core.review.comment.upsert'](
              { scope, commentThreads: [] },
              context,
            ),
        ],
        [
          'reply',
          'same_idempotency_key',
          () =>
            instructions['core.review.comment.reply'](
              { scope, threadId: 'thread-one', body: 'Done.' },
              context,
            ),
        ],
        [
          'refresh a review',
          'same_request',
          () => createReviewInDaemon(scope, caller, sender, mainWork),
        ],
        [
          'open the review',
          'same_request',
          () =>
            setReviewViewOpenInDaemon(
              { ...scope, open: true },
              caller,
              sender,
              mainView,
            ),
        ],
      ];
    };

    const expectRefused = async (calls: Calls): Promise<void> => {
      for (const [name, retry, call] of calls) {
        const outcome = await settle(call).then(
          () => 'answered',
          (error: unknown) => error,
        );
        expect({ name, outcome }).toMatchObject({
          name,
          outcome: { payload: { kind: 'unavailable', retry: { kind: retry } } },
        });
      }
      expect(mainWork).not.toHaveBeenCalled();
      expect(mainView).not.toHaveBeenCalled();
      expect(prepareMerge).not.toHaveBeenCalled();
    };

    beforeEach(() => {
      mainWork.mockClear();
      mainView.mockClear();
      prepareMerge.mockClear();
      const spies = [
        jest
          .spyOn(desktopReviewOperations, 'arm')
          .mockImplementation(() => mainWork()),
        jest
          .spyOn(desktopReviewOperations, 'upsertComments')
          .mockImplementation(() => mainWork()),
        jest
          .spyOn(desktopReviewOperations, 'reply')
          .mockImplementation(() => mainWork()),
        jest.spyOn(desktopReviewOperations, 'stopped').mockReturnValue(false),
      ];
      undo.push(() => {
        for (const spy of spies) spy.mockRestore();
      });
    });

    afterEach(() => {
      for (const restore of undo.splice(0).reverse()) restore();
    });

    it('refuses every read and write with a retryable error during an outage', async () => {
      const latched = jest
        .spyOn(getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(true);
      undo.push(() => latched.mockRestore());
      const session = jest.fn(() => Promise.reject(new Error('Dialed.')));
      registerWrites(session);
      await expectRefused(pullRequestWrites());
      await expectRefused(pullRequestReads());
      await expectRefused(reviewWrites());
      expect(session).not.toHaveBeenCalled();
    });

    describe('on a system core-daemon does not run on', () => {
      const session = jest.fn(() => Promise.reject(new Error('Dialed.')));

      beforeEach(() => {
        const platform = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', {
          ...platform,
          value: 'aix',
        });
        undo.push(() => {
          if (platform) Object.defineProperty(process, 'platform', platform);
        });
        session.mockClear();
        registerWrites(session);
      });

      it('refuses pull request writes instead of sending them from main', async () => {
        await expectRefused(pullRequestWrites());
        expect(session).not.toHaveBeenCalled();
      });

      it('refuses pull request reads instead of asking GitHub from main', async () => {
        await expectRefused(pullRequestReads());
      });

      it('refuses code review work instead of saving it in main', async () => {
        await expectRefused(reviewWrites());
      });
    });

    it('refuses pull request writes until the route to core-daemon is ready', async () => {
      await expectRefused(pullRequestWrites());
    });

    it('never repeats in main a close that was already sent to core-daemon', async () => {
      const instruction: jest.Mock = jest.fn().mockRejectedValue(
        new CanopyClientError({
          kind: 'cancelled',
          code: 'core.pullRequest.notSent',
          message: 'The call was cancelled.',
          retry: { kind: 'never' },
        }),
      );
      const client: DaemonPullRequestWriteClient = {
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      };
      registerWrites(() => Promise.resolve(client));
      const [[, , call]] = lifecycleWrites();
      await expect(settle(call)).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'after_refresh' } },
      });
      expect(instruction).toHaveBeenCalledTimes(1);
      expect(mainWork).not.toHaveBeenCalled();
    });

    it("still closes with main's own sign-in when core-daemon has no GitHub sign-in", async () => {
      const instruction: jest.Mock = jest.fn().mockRejectedValue(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.pullRequest.noCredential',
          message: 'No GitHub credential is configured.',
          retry: { kind: 'after_refresh', resource: 'github-credential' },
        }),
      );
      const client: DaemonPullRequestWriteClient = {
        instruction,
        signal: new AbortController().signal,
        manifest: { has: () => true },
      };
      registerWrites(() => Promise.resolve(client));
      const [, , close] = lifecycleWrites()[0];
      await expect(settle(close)).rejects.toThrow('Main did the work itself.');
      expect(mainWork).toHaveBeenCalledTimes(1);
    });
  });
}
