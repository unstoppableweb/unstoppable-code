import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT,
  type CoreIntegrationGitHubRepositoriesReadResult,
} from '@canopy/protocol/canopy-core';
import { createCoreIntegrationHandlers } from '@canopy/core-runtime/node/github';
import {
  deriveDesktopIpcCaller,
  type DesktopAppWindow,
  type DesktopIpcFrame,
  type DesktopIpcSender,
} from '../canopy-runtime/desktop-ipc-caller';
import type * as DaemonAccessModule from '../canopy-runtime/electron-daemon-access';
import type * as DaemonHealthModule from '../canopy-runtime/electron-daemon-health';
import type * as RequestHandleModule from '../github/request-handle';

/*
 * CAN-9912 L6 (Ruling 12:22/12:38): `github:list-user-repos` and main's
 * `core.integration.resource.list` GitHub port both read core-daemon's
 * `core.integration.github.repositories.read`; main holds no GitHub listing
 * reader and reads nothing in process when the daemon cannot answer.
 * Registered from github-merge-local-ipc-golden.test.ts, which registers the
 * real IPC handlers and runtime; the jest golden layer is at its cap.
 */

type Handler = (event: unknown, request?: unknown) => Promise<unknown>;
type Dispatcher = {
  query(
    name: string,
    params: unknown,
    options: { caller: CanopyCallerDescriptor },
  ): Promise<unknown>;
};

const OPERATION = 'core.integration.github.repositories.read';

function row(index: number): CoreIntegrationGitHubRepositoriesReadResult {
  const name = `repo-${index}`;
  return {
    snapshotId: 'unused',
    repos: [
      {
        fullName: `octo/${name}`,
        ownerLogin: 'octo',
        name,
        description: index % 2 ? null : `Repo ${index}`,
        cloneUrl: `https://github.com/octo/${name}.git`,
        sshUrl: `git@github.com:octo/${name}.git`,
        htmlUrl: `https://github.com/octo/${name}`,
        isPrivate: index % 2 === 0,
        isFork: false,
        isArchived: false,
        defaultBranch: 'main',
        updatedAt: '2026-12-15T12:00:00Z',
      },
    ],
    access: [
      {
        fullName: `octo/${name}`,
        htmlUrl: `https://github.com/octo/${name}`,
        permissions: { pull: true, push: index % 2 === 0, admin: false },
        updatedAt: '2026-12-15T12:00:00Z',
      },
    ],
  };
}

const SNAPSHOT: CoreIntegrationGitHubRepositoriesReadResult = {
  snapshotId: 'daemon-snapshot-7',
  repos: [1, 2, 3].flatMap((index) => row(index).repos),
  access: [1, 2, 3].flatMap((index) => row(index).access),
};

export function registerGitHubRepositoriesRouteSuite(options: {
  readonly listUserRepos: () => Handler;
  readonly runtime: () => Dispatcher;
  /** Swaps the handlers' IPC sender check; null restores the fixture's. */
  readonly setResolveCaller: (
    resolve: ((event: unknown) => CanopyCallerDescriptor) | null,
  ) => void;
}): void {
  describe('github:list-user-repos and resource.list read core-daemon only (CAN-9912 L6)', () => {
    let access: typeof DaemonAccessModule;
    let health: ReturnType<typeof DaemonHealthModule.getElectronDaemonHealth>;
    let handle: (typeof RequestHandleModule)['desktopGitHubRequestHandle'];
    const spies: jest.SpyInstance[] = [];
    const callers: CanopyCallerDescriptor[] = [];
    const unavailable = {
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    };

    function session(query: jest.Mock, advertised = true): jest.Mock {
      spies.push(
        jest.spyOn(access, 'getElectronDaemonFilesContext').mockResolvedValue({
          authorityId: 'daemon-authority',
          canonicalDataRoot: '/unused',
        }),
      );
      const get = jest.fn((caller: CanopyCallerDescriptor) => {
        callers.push(caller);
        return Promise.resolve({
          client: {
            query,
            manifest: { has: () => advertised },
            signal: new AbortController().signal,
          },
        });
      });
      spies.push(
        jest
          .spyOn(access, 'getElectronDaemonConnections')
          .mockReturnValue({ get } as never),
      );
      return get;
    }

    beforeAll(async () => {
      access = await import('../canopy-runtime/electron-daemon-access');
      health = (
        await import('../canopy-runtime/electron-daemon-health')
      ).getElectronDaemonHealth();
      handle = (await import('../github/request-handle'))
        .desktopGitHubRequestHandle;
    });
    beforeEach(() => {
      callers.length = 0;
      spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(false));
    });
    afterEach(() => {
      spies.splice(0).forEach((spy) => spy.mockRestore());
    });

    it("answers with the daemon's rows byte for byte, on main's own peer session under the listing grant only", async () => {
      const query = jest.fn(() => Promise.resolve(SNAPSHOT));
      session(query);
      const rows = await options.listUserRepos()({});
      expect(JSON.stringify(rows)).toBe(JSON.stringify(SNAPSHOT.repos));
      expect(query).toHaveBeenCalledWith(OPERATION, {}, undefined);
      expect(callers).toHaveLength(1);
      expect(callers[0]).toMatchObject({
        clientInstanceId: 'electron-main:github-repositories',
        interfaceKind: 'desktop',
        grants: [CORE_INTEGRATION_GITHUB_REPOSITORIES_GRANT],
      });
    });

    it('fails closed with no in-process read: latched, unreachable or unadvertising daemon', async () => {
      spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(true));
      const query = jest.fn(() => Promise.resolve(SNAPSHOT));
      const get = session(query);
      await expect(options.listUserRepos()({})).rejects.toMatchObject(
        unavailable,
      );
      await expect(
        handle.listRepositories({ signal: new AbortController().signal }),
      ).rejects.toMatchObject(unavailable);
      expect(get).not.toHaveBeenCalled();
      spies.splice(0).forEach((spy) => spy.mockRestore());

      spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(false));
      spies.push(
        jest
          .spyOn(access, 'getElectronDaemonFilesContext')
          .mockRejectedValue(new Error('dial failed')),
      );
      await expect(options.listUserRepos()({})).rejects.toMatchObject(
        unavailable,
      );
      spies.splice(0).forEach((spy) => spy.mockRestore());

      spies.push(jest.spyOn(health, 'isLatched').mockReturnValue(false));
      session(query, false);
      await expect(options.listUserRepos()({})).rejects.toMatchObject(
        unavailable,
      );
      expect(query).not.toHaveBeenCalled();
      // The main-side GitHub listing reader is gone.
      expect(() => require.resolve('../lib/github-repo-listing')).toThrow();
    });

    it('refuses an untracked window or a subframe before any daemon query', async () => {
      const page = 'file:///app/index.html';
      const frame = (): DesktopIpcFrame => ({
        url: page,
        detached: false,
        isDestroyed: (): boolean => false,
      });
      const contents = (id: number): DesktopIpcSender => ({
        id,
        mainFrame: frame(),
        getURL: (): string => page,
        isDestroyed: (): boolean => false,
      });
      const app = contents(1);
      const stray = contents(2);
      options.setResolveCaller((event) =>
        deriveDesktopIpcCaller(event as never, {
          getAppWindows: (): DesktopAppWindow[] => [
            { isDestroyed: (): boolean => false, webContents: app },
          ],
          packagedRendererUrls: [page],
        }),
      );
      try {
        const query = jest.fn(() => Promise.resolve(SNAPSHOT));
        const get = session(query);
        for (const event of [
          // A window main does not track, on the expected renderer page.
          { sender: stray, senderFrame: stray.mainFrame },
          // A child frame of the tracked app window.
          { sender: app, senderFrame: frame() },
        ]) {
          await expect(options.listUserRepos()(event)).rejects.toThrow(
            'Untrusted desktop IPC sender.',
          );
        }
        expect(get).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        // The tracked window's own main frame is still served.
        const rows = await options.listUserRepos()({
          sender: app,
          senderFrame: app.mainFrame,
        });
        expect(JSON.stringify(rows)).toBe(JSON.stringify(SNAPSHOT.repos));
        expect(query).toHaveBeenCalledTimes(1);
      } finally {
        options.setResolveCaller(null);
      }
    });

    it("passes the daemon's own refusal through unchanged", async () => {
      const { CanopyClientError } = await import('@canopy/core-client');
      const refusal = new CanopyClientError({
        kind: 'failed_precondition',
        code: 'core.integration.notAuthenticated',
        message: 'No GitHub credential is configured, or GitHub rejected it.',
        retry: { kind: 'after_refresh', resource: 'github-credential' },
      } as never);
      session(jest.fn(() => Promise.reject(refusal)));
      await expect(options.listUserRepos()({})).rejects.toBe(refusal);
      await expect(
        handle.listRepositories({ signal: new AbortController().signal }),
      ).rejects.toBe(refusal);
    });

    // CAN-9907 L0: core-daemon serves resource.list itself (over this same
    // listing); main forwards it and mints no cursor of its own.
    it("forwards main's core.integration.resource.list to core-daemon, cursors intact", async () => {
      const repository = (name: string): object => ({
        integrationId: 'github',
        resourceId: `github-repository.${name}`,
        kind: 'repository',
        name,
        locator: `https://github.com/${name}`,
        capabilities: ['pull'],
        updatedAt: '2026-12-15T12:00:00Z',
      });
      const query = jest.fn(
        (name: string, params: { cursor?: string | null }) =>
          Promise.resolve(
            name !== 'core.integration.resource.list'
              ? SNAPSHOT
              : params.cursor === null
                ? {
                    resources: [
                      repository('octo/repo-1'),
                      repository('octo/repo-2'),
                    ],
                    nextCursor: 'daemon-cursor-1',
                  }
                : { resources: [repository('octo/repo-3')], nextCursor: null },
          ),
      );
      session(query);
      const caller: CanopyCallerDescriptor = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:l6',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.integration.read'],
      };
      const params = {
        integrationId: 'github',
        kinds: ['repository'],
        query: null,
        limit: 2,
      };
      const first = (await options
        .runtime()
        .query(
          'core.integration.resource.list',
          { ...params, cursor: null },
          { caller },
        )) as { resources: unknown[]; nextCursor: string | null };
      expect(first.resources).toHaveLength(2);
      expect(first.nextCursor).toBe('daemon-cursor-1');
      const second = (await options
        .runtime()
        .query(
          'core.integration.resource.list',
          { ...params, cursor: first.nextCursor },
          { caller },
        )) as { resources: unknown[]; nextCursor: string | null };
      expect(second.resources).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
      // Main read no listing of its own for either page.
      expect(query.mock.calls.map(([name, sent]) => [name, sent])).toEqual([
        ['core.integration.resource.list', { ...params, cursor: null }],
        [
          'core.integration.resource.list',
          { ...params, cursor: 'daemon-cursor-1' },
        ],
      ]);
      expect(await handle.listRepositories({})).toEqual({
        snapshotId: 'daemon-snapshot-7',
        repositories: [
          {
            fullName: 'octo/repo-1',
            webUrl: 'https://github.com/octo/repo-1',
            permissions: ['pull'],
            updatedAt: '2026-12-15T12:00:00Z',
          },
          {
            fullName: 'octo/repo-2',
            webUrl: 'https://github.com/octo/repo-2',
            permissions: ['pull', 'push'],
            updatedAt: '2026-12-15T12:00:00Z',
          },
          {
            fullName: 'octo/repo-3',
            webUrl: 'https://github.com/octo/repo-3',
            permissions: ['pull'],
            updatedAt: '2026-12-15T12:00:00Z',
          },
        ],
      });
    });

    it('serves a Linear list from the Linear port, never the GitHub listing', async () => {
      const query = jest.fn(() => Promise.resolve(SNAPSHOT));
      const get = session(query);
      const readTeamKeys = jest.fn(() =>
        Promise.resolve({ status: 'unavailable' } as never),
      );
      const handlers = createCoreIntegrationHandlers({
        authorityId: 'local-desktop',
        github: handle,
        observeGitHubCli: jest.fn(),
        linear: {
          readCredentialState: jest.fn(() =>
            Promise.resolve('stored' as const),
          ),
          readCurrentScope: jest.fn(() => Promise.resolve('scope')),
          readTeamKeys,
          readIssue: jest.fn(),
        },
      });
      await Promise.resolve(
        handlers['core.integration.resource.list'](
          {
            integrationId: 'linear',
            kinds: ['team'],
            query: null,
            cursor: null,
            limit: 10,
          },
          { signal: new AbortController().signal } as never,
        ),
      ).catch(() => undefined);
      expect(readTeamKeys).toHaveBeenCalledTimes(1);
      expect(get).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    });

    it('keeps the listing off the renderer relay', () => {
      const allowlist = readFileSync(
        join(
          __dirname,
          '../canopy-runtime/renderer-relay/interface-allowlist.generated.ts',
        ),
        'utf8',
      );
      expect(allowlist).not.toContain(OPERATION);
    });
  });
}
