import { CanopyClientError } from '@canopy/core-client';
import {
  parsePullRequestId,
  parseRepositoryId,
} from '@canopy/core-runtime/node/github/pull-request-ids';
import type {
  CanopyCallerDescriptor,
  CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import * as electronDaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../../canopy-runtime/electron-daemon-health';
import {
  getRepoSlugForIpc,
  listPullRequestsForIpc,
  resolvePullRequestForIpc,
  searchPullRequestsForIpc,
  type GitHubPullRequestIpcDispatcher,
} from '../../canopy-runtime/github-pull-request-dispatch';
import * as workerGitDispatch from '../../canopy-runtime/worker-git-dispatch';
import { getGitHubBroker } from '../github-broker';
import * as recordedRepo from '../workspace-recorded-repo';

const REPO = '/repos/widgets';
const LIST = 'core.pullRequest.picker.list';
const RESOLVE = 'core.pullRequest.picker.resolve';
const SUMMARY = {
  number: 7,
  title: 'Change 7',
  headRefName: 'feature-7',
  baseRefName: 'main',
  url: 'https://github.com/acme/widgets/pull/7',
  authorLogin: 'octocat',
  isDraft: false,
  isCrossRepo: false,
  updatedAt: '2026-12-03T00:00:00Z',
};
const RESOLVED = {
  number: 7,
  title: 'Change 7',
  url: SUMMARY.url,
  headBranch: 'feature-7',
  baseBranch: 'main',
  headRepository: 'Acme/widgets',
};
const caller: CanopyCallerDescriptor = {
  principalId: 'paired-device',
  clientInstanceId: 'remote-bridge:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [],
};

export function registerPullRequestPickerRouteSuite(): void {
  describe("the window's pull request list, search and resolve (CAN-9913)", () => {
    const spies: jest.SpyInstance[] = [];
    const query = jest.fn<Promise<unknown>, [string, Record<string, string>]>();
    const mainRead = jest.fn(() =>
      Promise.reject(new Error('Main asked GitHub itself.')),
    );
    const dispatcher = {
      query: mainRead,
      instruction: mainRead,
    } as unknown as GitHubPullRequestIpcDispatcher;
    const resolveCaller = jest.fn(() => caller);
    let offers = true;

    const reads = (): readonly (readonly [
      string,
      () => Promise<unknown>,
    ])[] => [
      ['list', () => listPullRequestsForIpc(resolveCaller, { repoPath: REPO })],
      [
        'search',
        () =>
          searchPullRequestsForIpc(resolveCaller, {
            repoPath: REPO,
            query: ' login ',
          }),
      ],
      [
        'resolve',
        () =>
          resolvePullRequestForIpc(dispatcher, resolveCaller, {
            repoPath: REPO,
            reference: '#7',
          }),
      ],
    ];

    const refuse = (payload: CanopyErrorPayload): void => {
      query.mockRejectedValue(new CanopyClientError(payload));
    };

    beforeEach(() => {
      offers = true;
      query.mockReset();
      mainRead.mockClear();
      resolveCaller.mockReset().mockReturnValue(caller);
      const connections = {
        get: () =>
          Promise.resolve({
            client: {
              query,
              signal: new AbortController().signal,
              manifest: { has: () => offers },
            },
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
        jest
          .spyOn(recordedRepo, 'findRecordedRepository')
          .mockResolvedValue({ workspaceId: 'workspace-one' }),
        jest
          .spyOn(workerGitDispatch, 'readRepositoryRemoteUrl')
          .mockResolvedValue({
            remoteUrl: 'git@github.com:acme/widgets.git',
          }),
        jest.spyOn(getGitHubBroker(), 'execute').mockImplementation(mainRead),
      );
    });

    afterEach(() => {
      expect(mainRead).not.toHaveBeenCalled();
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    it("returns core-daemon's rows for the project's own repository", async () => {
      query.mockImplementation((operation) =>
        Promise.resolve(
          operation === LIST ? { pullRequests: [SUMMARY] } : RESOLVED,
        ),
      );
      const [list, search, resolve] = reads();
      await expect(list[1]()).resolves.toEqual({ pullRequests: [SUMMARY] });
      await expect(search[1]()).resolves.toEqual({ pullRequests: [SUMMARY] });
      await expect(resolve[1]()).resolves.toEqual({
        number: 7,
        title: 'Change 7',
        headRefName: 'feature-7',
        baseRefName: 'main',
        url: SUMMARY.url,
      });
      const sent = query.mock.calls;
      expect(sent.map(([operation]) => operation)).toEqual([
        LIST,
        LIST,
        RESOLVE,
      ]);
      expect(parseRepositoryId(sent[0][1].repositoryId)).toEqual({
        workspaceId: 'workspace-one',
      });
      expect(sent[0][1]).not.toHaveProperty('query');
      expect(sent[1][1].query).toBe('login');
      expect(parsePullRequestId(sent[2][1].pullRequestId)).toEqual({
        repository: { workspaceId: 'workspace-one' },
        github: { owner: 'acme', repo: 'widgets' },
        number: 7,
      });
    });

    it('says that a repository couldn’t be read when it is asked to, instead of answering that it has no GitHub remote (CAN-11203)', async () => {
      jest.mocked(workerGitDispatch.readRepositoryRemoteUrl).mockRestore();
      const routing = {
        route: { remoteGet: () => Promise.reject(new Error('offline')) },
      } as unknown as workerGitDispatch.GitReadRouteRequest;
      for (const route of [undefined, routing]) {
        const read = (failWhenUnreadable?: true): Promise<unknown> =>
          getRepoSlugForIpc(
            dispatcher,
            resolveCaller,
            {
              repoPath: '/repos/unreadable',
              fresh: true,
              ...(failWhenUnreadable ? { failWhenUnreadable } : {}),
            },
            route,
          );
        await expect(read()).resolves.toBeNull();
        await expect(read(true)).rejects.toThrow();
      }
      mainRead.mockClear();
    });

    it('refuses a pull request whose branch lives in a fork', async () => {
      query.mockResolvedValue({ ...RESOLVED, headRepository: 'fork/widgets' });
      await expect(reads()[2][1]()).rejects.toThrow(
        'lives in a fork (fork/widgets)',
      );
    });

    it('refuses as unavailable during an outage and with an older service', async () => {
      const latched = jest
        .spyOn(getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(true);
      for (const [, read] of reads())
        await expect(read()).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
      latched.mockReturnValue(false);
      offers = false;
      for (const [, read] of reads())
        await expect(read()).rejects.toMatchObject({
          payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
        });
      expect(query).not.toHaveBeenCalled();
    });

    it('keeps the signed-out answer and never reads with a sign-in only main has', async () => {
      refuse({
        kind: 'failed_precondition',
        code: 'core.pullRequest.noCredential',
        message: 'No GitHub credential is configured.',
        retry: { kind: 'after_refresh', resource: 'github-credential' },
      });
      for (const [, read] of reads())
        await expect(read()).rejects.toMatchObject({
          code: 'not_authenticated',
          message:
            'No GitHub token is available. Configure a PAT or sign in with the GitHub CLI.',
        });
    });

    it('keeps a rate limit and when to try again', async () => {
      refuse({
        kind: 'resource_exhausted',
        message: 'GitHub rate limited the request.',
        retry: { kind: 'same_request', delayMs: 60_000 },
      });
      const before = Date.now();
      for (const [, read] of reads()) {
        const error: unknown = await read().catch((reason: unknown) => reason);
        expect(error).toMatchObject({ code: 'rate_limited' });
        const retryAt: unknown = Reflect.get(Object(error), 'retryAt');
        expect(retryAt).toBeGreaterThanOrEqual(before + 60_000);
      }
    });

    it('says when a repository has no GitHub origin', async () => {
      refuse({
        kind: 'failed_precondition',
        code: 'core.pullRequest.repositoryUnavailable',
        message: 'The repository record is gone.',
        retry: { kind: 'after_refresh', resource: 'workspace-repository' },
      });
      const [list, search] = reads();
      await expect(list[1]()).rejects.toThrow(
        'This repository has no GitHub origin remote, so pull requests cannot be listed.',
      );
      await expect(search[1]()).rejects.toThrow(
        'This repository has no GitHub origin remote, so pull requests cannot be searched.',
      );
    });

    it('asks core-daemon nothing for a refused caller or a path no project records', async () => {
      resolveCaller.mockImplementation(() => {
        throw new Error('Refused caller.');
      });
      for (const [, read] of reads())
        await expect(read()).rejects.toThrow('Refused caller.');
      resolveCaller.mockReturnValue(caller);
      jest.mocked(recordedRepo.findRecordedRepository).mockResolvedValue(null);
      for (const [, read] of reads())
        await expect(read()).rejects.toMatchObject({
          payload: { code: 'core.pullRequest.repositoryUnavailable' },
        });
      expect(query).not.toHaveBeenCalled();
    });
  });
}
