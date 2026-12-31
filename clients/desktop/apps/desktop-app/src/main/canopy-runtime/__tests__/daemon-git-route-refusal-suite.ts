import type { CanopyQueryOptions } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { createReachableDaemonGitRoute } from '../daemon-git-reachability';
import {
  createDaemonGitRoute,
  DAEMON_GIT_PRODUCTION_SELECTION,
  type DaemonGitRoute,
  type DaemonGitRouteRequest,
} from '../daemon-git-route';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { createElectronDaemonCallerLifetime } from '../electron-daemon-caller-lifetime';
import { getGitExecutableStatus } from '../worker-git-dispatch';

type MainWork = () => Promise<never>;
type Read = (
  route: DaemonGitRoute,
  options: CanopyQueryOptions,
  mainWork: MainWork,
) => Promise<unknown>;

const SENDER_ID = 7;
const REPO_PATH = '/repositories/one';
const worktree = { workspaceId: 'workspace-one', worktreeId: 'worktree-one' };
const checkout = { ...worktree, repoId: 'repository-one' };
const request: DaemonGitRouteRequest = {
  sender: {
    id: SENDER_ID,
    isDestroyed: () => false,
    on: () => undefined,
    removeListener: () => undefined,
  },
};
const windowCaller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: `electron-web-contents:${String(SENDER_ID)}`,
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['worker.git.read'],
};
const pairedCaller: CanopyCallerDescriptor = {
  ...windowCaller,
  principalId: 'remote-device:paired-one',
  clientInstanceId: `remote-bridge:${String(SENDER_ID)}`,
};

const SERVICE_READS: readonly (readonly [string, Read])[] = [
  [
    'the branch list',
    (route, options, mainWork): Promise<unknown> =>
      route.branchList(
        { scope: worktree, repository: { kind: 'checkout' } },
        options,
        request,
        mainWork,
      ),
  ],
  [
    'the worktree check',
    (route, options, mainWork): Promise<unknown> =>
      route.worktreeHealth({ scope: worktree }, options, request, mainWork),
  ],
  [
    "the repository's remote",
    (route, options, mainWork): Promise<unknown> =>
      route.remoteGet(
        {
          scope: { workspaceId: worktree.workspaceId },
          repository: { kind: 'recorded' },
        },
        options,
        request,
        mainWork,
      ),
  ],
  [
    'the Git program',
    (route, options, mainWork): Promise<unknown> =>
      route.executable({ recheck: false }, options, request, mainWork),
  ],
];
const EVERY_READ: readonly (readonly [string, Read])[] = [
  ...SERVICE_READS,
  [
    'the changed files',
    (route, options, mainWork): Promise<unknown> =>
      route.changeSet(
        {
          scope: worktree,
          repoId: checkout.repoId,
          base: 'HEAD',
          head: 'WORKTREE',
        },
        REPO_PATH,
        options,
        request,
        mainWork,
      ),
  ],
  [
    'the comparison with the base branch',
    (route, options, mainWork): Promise<unknown> =>
      route.mergeBase(
        { scope: checkout, candidates: ['refs/heads/main'] },
        REPO_PATH,
        options,
        request,
        mainWork,
      ),
  ],
  [
    'whether the branch is published',
    (route, options, mainWork): Promise<unknown> =>
      route.branchPublication(
        { scope: checkout },
        REPO_PATH,
        options,
        request,
        mainWork,
      ),
  ],
];

const refusal = {
  payload: {
    kind: 'unavailable',
    code: 'worker.git.daemonUnavailable',
    retry: { kind: 'same_request' },
    details: { effects: 'none' },
  },
};

export function registerDaemonGitRouteRefusalSuite(): void {
  describe('Git reads core-daemon owns are refused, not done in main (CAN-9912)', () => {
    const mainWork = jest.fn<Promise<never>, []>(() =>
      Promise.reject(new Error('Main did the work itself.')),
    );
    const connect = jest.fn<Promise<never>, []>(() =>
      Promise.reject(new Error('Main dialled core-daemon.')),
    );
    let latched: boolean;
    let route: DaemonGitRoute;

    beforeEach(() => {
      mainWork.mockClear();
      connect.mockClear();
      latched = false;
      route = createReachableDaemonGitRoute({
        inputs: {
          repositoryPath: () => Promise.resolve(REPO_PATH),
          hostContext: () =>
            Promise.resolve({ authorityId: 'daemon-authority' }),
          connections: () => ({ get: connect }),
        },
        reachability: { isLatched: () => latched, noteFallback: jest.fn() },
        createRoute: (inputs) =>
          createDaemonGitRoute({
            lifetime: createElectronDaemonCallerLifetime(),
            platform: 'linux',
            workspaceType: () => 'single-repo',
            resolveWorktreeTargetIds: (projectId, worktreeId) => ({
              projectId,
              worktreeId,
            }),
            workspaceManifestReadable: () => Promise.resolve(true),
            diffScopeAdmitted: () => Promise.resolve(true),
            ...inputs,
          }),
        record: jest.fn(),
        appVersion: '1.0.0',
      });
    });

    afterEach(() => {
      route.dispose();
    });

    it.each(EVERY_READ)(
      'refuses %s once quitting has closed the route',
      async (_label, read) => {
        route.dispose();
        await expect(
          read(route, { caller: windowCaller }, mainWork),
        ).rejects.toMatchObject(refusal);
        expect(mainWork).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      },
    );

    it.each(EVERY_READ)(
      'refuses %s on a system the table leaves out',
      async (_label, read) => {
        const selection = jest.replaceProperty(
          DAEMON_GIT_PRODUCTION_SELECTION,
          'linux',
          new Set(),
        );
        try {
          await expect(
            read(route, { caller: windowCaller }, mainWork),
          ).rejects.toMatchObject(refusal);
        } finally {
          selection.restore();
        }
        expect(mainWork).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      },
    );

    it.each(SERVICE_READS)(
      'refuses %s while core-daemon is down',
      async (_label, read) => {
        latched = true;
        await expect(
          read(route, { caller: windowCaller }, mainWork),
        ).rejects.toMatchObject(refusal);
        expect(mainWork).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
      },
    );

    it.each(EVERY_READ)(
      'still reads %s in main for a paired device',
      async (_label, read) => {
        route.dispose();
        await expect(
          read(route, { caller: pairedCaller }, mainWork),
        ).rejects.toThrow('Main did the work itself.');
        expect(mainWork).toHaveBeenCalledTimes(1);
        expect(connect).not.toHaveBeenCalled();
      },
    );

    it("gives the window's Git check the same refusal, with no check in main", async () => {
      const query = jest.fn<Promise<never>, []>(() =>
        Promise.reject(new Error('Main checked for Git itself.')),
      );
      route.dispose();
      await expect(
        getGitExecutableStatus(
          { query },
          windowCaller,
          { recheck: true },
          { ...request, route },
        ),
      ).rejects.toMatchObject(refusal);
      expect(query).not.toHaveBeenCalled();
    });
  });
}
