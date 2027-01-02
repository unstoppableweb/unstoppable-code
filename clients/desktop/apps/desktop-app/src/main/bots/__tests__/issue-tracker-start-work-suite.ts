import { preservesLegacyErrorText } from '../../ipc/legacy-error-text-contracts';
import type { SingleRepoSidebarItem } from '@canopy/desktop-shared/types';
import type * as IssueTrackerSearchRouteModule from '../../canopy-runtime/daemon-issue-tracker-search-route';
import type * as LinearIssueSearchRouteModule from '../../canopy-runtime/daemon-linear-issue-search-route';
import type * as LinearTokenRouteModule from '../../canopy-runtime/daemon-linear-token-route';
import type * as ReferencePreviewsModule from '../../ipc/reference-previews';
import type * as IssueTrackersModule from '../../../renderer/src/lib/issueTrackers';
import type * as CreateFromSourceModule from '../../../renderer/src/lib/createFromSource';
import type * as HomeLinkTargetModule from '../../../renderer/src/components/home/homeLinkTarget';
import type * as OfferedIssueTrackersModule from '../../../renderer/src/lib/offeredIssueTrackers';
import { CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES } from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { forgetDoMock } from './orchestrator-golden-test-helpers';
import type { IssueTrackerIssueSummary } from '@canopy/protocol/issue-trackers';
import type * as AppErrorRejectionModule from '../../ipc/app-error-rejection';
import type * as UiStateModule from '../../../renderer/src/lib/current-ui-state/buildCurrentUiStateSnapshot';

interface DaemonCall {
  readonly operation: string;
  readonly params: unknown;
  readonly clientInstanceId: string;
  readonly grants: readonly string[];
}

type DaemonAnswer = (operation: string, params: unknown) => unknown;

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;

interface MainRoutes {
  readonly search: typeof IssueTrackerSearchRouteModule;
  readonly linear: typeof LinearIssueSearchRouteModule;
  readonly token: typeof LinearTokenRouteModule;
  readonly previews: typeof ReferencePreviewsModule;
  readonly rejection: typeof AppErrorRejectionModule;
  readonly ipc: Map<string, IpcHandler>;
  readonly calls: DaemonCall[];
}

function operationError(code: string, kind: string): Error {
  return Object.assign(new Error('refused'), {
    payload: {
      kind,
      code,
      message: 'refused',
      retry: { kind: kind === 'unavailable' ? 'same_request' : 'never' },
    },
  });
}

interface FakeCaller {
  readonly clientInstanceId: string;
  readonly grants: readonly string[];
}

interface FakeDaemonClient {
  readonly manifest: { readonly has: () => boolean };
  readonly query: (operation: string, params: unknown) => Promise<unknown>;
}

function fakeDaemonClient(
  caller: FakeCaller,
  answer: DaemonAnswer,
  calls: DaemonCall[],
): FakeDaemonClient {
  return {
    manifest: { has: (): boolean => true },
    query: (operation: string, params: unknown): Promise<unknown> => {
      calls.push({
        operation,
        params,
        clientInstanceId: caller.clientInstanceId,
        grants: caller.grants,
      });
      try {
        return Promise.resolve(answer(operation, params));
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    },
  };
}

const MOCKED_MAIN_MODULES = [
  '../../canopy-runtime/electron-daemon-access',
  '../../canopy-runtime/electron-daemon-health',
  '../../canopy-runtime/electron-daemon-owner',
  '../../local-only/egress-policy',
  '../../canopy-runtime/issue-tracker-rollout',
  '../../ipc/register',
];

async function loadMainRoutes(
  answer: DaemonAnswer,
  jiraOffered = false,
): Promise<MainRoutes> {
  const calls: DaemonCall[] = [];
  const ipc = new Map<string, IpcHandler>();
  let loaded: MainRoutes | null = null;
  try {
    await loadIsolated();
  } finally {
    for (const path of MOCKED_MAIN_MODULES) forgetDoMock(path);
  }
  if (loaded === null) throw new Error('routes did not load');
  return loaded;

  async function loadIsolated(): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
          Promise.resolve({ authorityId: 'authority' }),
        getElectronDaemonConnections: (): {
          get: (caller: FakeCaller) => Promise<{ client: FakeDaemonClient }>;
        } => ({
          get: (caller: FakeCaller): Promise<{ client: FakeDaemonClient }> =>
            Promise.resolve({
              client: fakeDaemonClient(caller, answer, calls),
            }),
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): { isLatched: () => boolean } => ({
          isLatched: (): boolean => false,
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-owner', () => ({
        getDaemonOwnerSession: (): Promise<undefined> =>
          Promise.resolve(undefined),
      }));
      jest.doMock('../../local-only/egress-policy', () => ({
        isDesktopEgressGuarded: (): boolean => false,
        localOnlyBlockedHost: (): Promise<null> => Promise.resolve(null),
      }));
      jest.doMock('../../canopy-runtime/issue-tracker-rollout', () => ({
        isIssueTrackerOffered: (providerId: string): boolean =>
          providerId !== 'jira' || jiraOffered,
      }));
      jest.doMock('../../ipc/register', () => ({
        registerIpcHandler: (channel: string, handler: IpcHandler): void => {
          ipc.set(channel, handler);
        },
        onIpcMessage: (): void => undefined,
      }));
      loaded = {
        search:
          await import('../../canopy-runtime/daemon-issue-tracker-search-route'),
        linear:
          await import('../../canopy-runtime/daemon-linear-issue-search-route'),
        token: await import('../../canopy-runtime/daemon-linear-token-route'),
        previews: await import('../../ipc/reference-previews'),
        rejection: await import('../../ipc/app-error-rejection'),
        ipc,
        calls,
      };
    });
  }
}

function param(params: unknown, key: string): unknown {
  return typeof params === 'object' && params !== null
    ? Reflect.get(params, key)
    : undefined;
}

const SEARCH = 'core.integration.issueTracker.issues.search';
const SEARCH_ITEM = {
  id: 'issue-1',
  identifier: 'ABC-12',
  title: 'Fix the picker',
  description: 'Steps',
  url: 'https://linear.app/acme/issue/ABC-12/fix-the-picker',
  priority: 2,
  priorityLabel: 'High',
};

const PREVIEWED_ISSUE = {
  identifier: 'ABC-12',
  title: 'Fix the picker',
  url: SEARCH_ITEM.url,
  description: 'Steps',
  status: 'In Progress',
  statusType: 'started',
  assignee: 'Ada',
  assigneeAvatarUrl: 'https://avatars.example/ada.png',
  project: 'Pickers',
  updatedAt: '2026-12-25T10:00:00.000Z',
};

const JIRA_SITES = [
  { site: 'acme.atlassian.net', linkHost: 'issues.acme.example' },
  { site: 'beta.atlassian.net', linkHost: null },
];

interface RendererApi {
  issueTrackerConnections: { list: () => Promise<unknown> };
  searchIssueTrackerIssues: jest.Mock<Promise<unknown>, [unknown]>;
  searchLinearIssues: jest.Mock<Promise<unknown>, [string]>;
}

function rendererApi(
  searchIssueTrackerIssues: (request: unknown) => Promise<unknown>,
  searchLinearIssues: (query: string) => Promise<unknown>,
): RendererApi {
  return {
    issueTrackerConnections: {
      list: () => Promise.resolve({ state: 'stored', connections: JIRA_SITES }),
    },
    searchIssueTrackerIssues: jest.fn(searchIssueTrackerIssues),
    searchLinearIssues: jest.fn(searchLinearIssues),
  };
}

interface RendererModules {
  readonly issueTrackers: typeof IssueTrackersModule;
  readonly createFrom: typeof CreateFromSourceModule;
  readonly homeLink: typeof HomeLinkTargetModule;
  readonly uiState: typeof UiStateModule;
  readonly offered: typeof OfferedIssueTrackersModule;
}

const FLAGS_STORE = '../../../renderer/src/stores/featureFlagsStore';

async function withRenderer(
  api: RendererApi,
  run: (modules: RendererModules) => Promise<void>,
  jiraOffered = false,
): Promise<void> {
  const existing: unknown = Reflect.get(globalThis, 'window');
  const host: object =
    typeof existing === 'object' && existing !== null
      ? existing
      : { navigator: { platform: '' }, addEventListener: jest.fn() };
  const hadApi = Reflect.has(host, 'api');
  const previousApi: unknown = Reflect.get(host, 'api');
  Reflect.set(host, 'api', api);
  if (host !== existing) Reflect.set(globalThis, 'window', host);
  try {
    let modules: RendererModules | null = null;
    await jest.isolateModulesAsync(async () => {
      jest.doMock(FLAGS_STORE, () => ({
        useFeatureFlagsStore: {
          getState: (): { isEnabled: (key: string) => boolean } => ({
            isEnabled: (key) =>
              jiraOffered &&
              key === CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key,
          }),
        },
      }));
      modules = {
        offered: await import('../../../renderer/src/lib/offeredIssueTrackers'),
        issueTrackers: await import('../../../renderer/src/lib/issueTrackers'),
        createFrom: await import('../../../renderer/src/lib/createFromSource'),
        homeLink:
          await import('../../../renderer/src/components/home/homeLinkTarget'),
        uiState:
          await import('../../../renderer/src/lib/current-ui-state/buildCurrentUiStateSnapshot'),
      };
    });
    if (modules === null) throw new Error('renderer modules did not load');
    await run(modules);
  } finally {
    forgetDoMock(FLAGS_STORE);
    if (host !== existing) Reflect.deleteProperty(globalThis, 'window');
    else if (hadApi) Reflect.set(host, 'api', previousApi);
    else Reflect.deleteProperty(host, 'api');
  }
}

function olderHostRefusal(): Error {
  return Object.assign(
    new Error('issue-tracker:search-issues is unavailable on this computer.'),
    { code: 'remote_channel_unavailable' },
  );
}

const PROJECT: SingleRepoSidebarItem = {
  type: 'single-repo',
  id: 'project-shop',
  name: 'Shop',
  repoPath: '/repos/shop',
  color: 'blue',
  worktrees: [],
  collapsed: false,
  order: 0,
};

const OTHER_PROJECT: SingleRepoSidebarItem = {
  ...PROJECT,
  id: 'project-docs',
  name: 'Docs',
  repoPath: '/repos/docs',
};

export function registerIssueTrackerStartWorkSuite(): void {
  describe('Start work from an issue on the provider-neutral paths (CAN-11096)', () => {
    it('looks an issue up through the neutral search with each provider’s own exact key, and reports a branch prefix it cannot read', async () => {
      const routes = await loadMainRoutes((operation) => {
        if (operation !== SEARCH) throw new Error(operation);
        return { issues: [SEARCH_ITEM], excluded: false };
      });
      const prefixFailure = new Error('gh is signed out');
      const reported: unknown[] = [];
      const response = await routes.search.searchIssueTrackerIssuesInDaemon(
        { query: 'https://linear.app/acme/issue/abc-12', projectId: 'p1' },
        {
          branchPrefix: (): Promise<string> => Promise.reject(prefixFailure),
          reportBranchPrefixFailure: (error) => reported.push(error),
        },
      );
      expect(
        routes.calls.map(({ params, ...call }) => ({
          ...call,
          providerId: param(params, 'providerId'),
          projectId: param(params, 'projectId'),
          exactIdentifier: param(params, 'exactIdentifier'),
        })),
      ).toEqual([
        {
          operation: SEARCH,
          providerId: 'linear',
          projectId: 'p1',
          exactIdentifier: 'ABC-12',
          clientInstanceId: 'electron-main:issue-tracker-search',
          grants: ['core.integration.issueTracker.read'],
        },
      ]);
      expect(response.failures).toEqual([]);
      expect(response.issues).toEqual([
        expect.objectContaining({
          providerId: 'linear',
          identifier: 'ABC-12',
          priority: 2,
          branchName: 'abc-12-fix-the-picker',
        }),
      ]);
      expect(reported).toEqual([prefixFailure]);
    });

    it('says which tracker a text search could not reach, and still searches when an older daemon refuses the tracker choice (CAN-11062)', async () => {
      const refused = (kind: string, code: string): Error =>
        Object.assign(new Error('refused'), {
          payload: { kind, code, message: 'refused', retry: { kind: 'never' } },
        });
      let jiraError = refused('unavailable', 'unreachable');
      let linear: unknown = { issues: [], excluded: false };
      const routes = await loadMainRoutes((operation, params) => {
        if (operation !== SEARCH) throw new Error(operation);
        if (param(params, 'providerId') === 'jira') throw jiraError;
        if (linear instanceof Error) throw linear;
        return linear;
      }, true);
      const search = (
        query: string,
        isJiraOffered = true,
      ): Promise<{ failures: unknown[] }> =>
        routes.search.searchIssueTrackerIssuesInDaemon(
          { query },
          { isOffered: () => isJiraOffered },
        );
      await expect(search('broken picker')).resolves.toEqual({
        issues: [],
        failures: [{ providerId: 'jira', reason: 'unreachable' }],
      });
      await expect(search('broken picker', false)).resolves.toEqual({
        issues: [],
        failures: [],
      });
      jiraError = refused(
        'failed_precondition',
        CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.notAuthenticated,
      );
      await expect(search('broken picker')).resolves.toEqual({
        issues: [],
        failures: [],
      });
      const jiraMissing = { providerId: 'jira', reason: 'not-connected' };
      linear = { issues: [], excluded: true };
      await expect(search('broken picker')).resolves.toEqual({
        issues: [],
        failures: [jiraMissing],
      });
      linear = jiraError;
      await expect(search('broken picker')).resolves.toEqual({
        issues: [],
        failures: [
          { providerId: 'linear', reason: 'not-connected' },
          jiraMissing,
        ],
      });

      const older = await loadMainRoutes((operation, params) => {
        if (operation !== SEARCH) throw new Error(operation);
        if (param(params, 'trackerChoiceOffered') !== undefined)
          throw refused('invalid_argument', 'invalid_argument');
        return param(params, 'providerId') === 'linear'
          ? { issues: [SEARCH_ITEM], excluded: false }
          : { issues: [], excluded: false };
      }, true);
      const found = await older.search.searchIssueTrackerIssuesInDaemon(
        { query: 'ABC-12' },
        { isOffered: () => true },
      );
      expect(found.issues.map(({ identifier }) => identifier)).toEqual([
        'ABC-12',
      ]);
      expect(found.failures).toEqual([]);
    });

    it('looks a link up in its own tracker when the project uses another one, and leaves a bare key to the project', async () => {
      const routes = await loadMainRoutes((operation, params) => {
        if (operation !== SEARCH) throw new Error(operation);
        return param(params, 'projectId') === undefined
          ? { issues: [SEARCH_ITEM], excluded: false }
          : { issues: [], excluded: true };
      });
      const found = async (request: unknown): Promise<string[]> =>
        (
          await routes.search.searchIssueTrackerIssuesInDaemon(request)
        ).issues.map((issue) => issue.identifier);
      await expect(
        found({ query: 'ABC-12', projectId: 'other-tracker' }),
      ).resolves.toEqual([]);
      await expect(
        found({
          query: 'https://linear.app/acme/issue/ABC-12',
          projectId: 'other-tracker',
        }),
      ).resolves.toEqual(['ABC-12']);
      await expect(
        found({
          query: 'ABC-12',
          projectId: 'other-tracker',
          providerId: 'linear',
        }),
      ).resolves.toEqual(['ABC-12']);
      await expect(
        found({ query: 'ABC-12', providerId: 'test-tracker' }),
      ).resolves.toEqual([]);
    });

    it('answers the Linear search of an older paired desktop with the rows and the exact error text it reads', async () => {
      let failure: Error | undefined;
      const routes = await loadMainRoutes(() => {
        if (failure) throw failure;
        return {
          issues: [{ ...SEARCH_ITEM, branchName: 'abc-12-fix' }],
          excluded: false,
        };
      });
      const search = (query: string): Promise<unknown> =>
        routes.search.searchLinearIssuesThroughIssueTrackers(query);
      await expect(search('picker')).resolves.toEqual([
        {
          id: 'issue-1',
          identifier: 'ABC-12',
          title: 'Fix the picker',
          description: 'Steps',
          url: SEARCH_ITEM.url,
          priority: 2,
          priorityLabel: 'High',
          branchName: 'abc-12-fix',
        },
      ]);
      for (const [code, kind, text, reported] of [
        [
          'core.integration.notAuthenticated',
          'failed_precondition',
          'Connect Linear to look up this issue.',
          'external.sign_in_required',
        ],
        [
          'core.integration.issueTracker.unauthorized',
          'permission_denied',
          'Reconnect Linear to look up this issue.',
          'external.sign_in_required',
        ],
        [
          'core.integration.issueTracker.rateLimited',
          'unavailable',
          'Linear is rate limiting requests. Try again shortly.',
          'external.rate_limited',
        ],
        [
          'core.integration.issueTracker.unreachable',
          'unavailable',
          'Couldn’t reach Linear. Try again.',
          'external.service_unavailable',
        ],
        [
          'core.integration.issueTracker.providerUnknown',
          'not_found',
          'Couldn’t reach Linear. Try again.',
          'app.unexpected',
        ],
      ] as const) {
        failure = operationError(code, kind);
        const refused: unknown = await search('ABC-12').catch(
          (error: unknown) => error,
        );
        expect(refused).toMatchObject({ message: text });
        const { message } = routes.rejection.toIpcRejection(
          'settings:search-linear-issues',
          refused,
        );
        expect(JSON.parse(message)).toMatchObject({
          legacy: `Error: ${text}`,
          appError: { code: reported, detail: { operationCode: code } },
        });
        expect(
          preservesLegacyErrorText(
            'settings:search-linear-issues',
            `Error: ${text}`,
          ),
        ).toBe(true);
      }
      await expect(search('picker')).resolves.toEqual([]);
    });

    it('checks the saved Linear key and reads its presence through the neutral credential operations', async () => {
      let custody: string | undefined = 'owned';
      const routes = await loadMainRoutes((operation) => {
        if (operation === 'core.integration.issueTracker.credential.check')
          return { valid: true, displayName: 'Ada' };
        if (operation === 'core.integration.issueTracker.credential.presence')
          return {
            state: 'stored',
            ...(custody ? { custody } : {}),
            connections: [],
          };
        throw new Error(operation);
      });
      await expect(
        routes.linear.checkStoredLinearTokenInDaemon(),
      ).resolves.toEqual({ valid: true, displayName: 'Ada' });
      await expect(
        routes.token.readLinearCredentialPresenceOnDaemon(),
      ).resolves.toBe('stored');
      custody = undefined;
      await expect(
        routes.token.readLinearCredentialPresenceOnDaemon(),
      ).resolves.toBe('unreadable');
      const [check, ...presence] = routes.calls;
      expect(check).toMatchObject({
        operation: 'core.integration.issueTracker.credential.check',
        params: { providerId: 'linear' },
        clientInstanceId: 'electron-main:issue-tracker-search',
        grants: ['core.integration.issueTracker.read'],
      });
      expect(
        typeof Reflect.get(Object(check?.params), 'expectedEndpoint'),
      ).toBe('string');
      expect(presence).toEqual(
        [1, 2].map(() => ({
          operation: 'core.integration.issueTracker.credential.presence',
          params: { providerId: 'linear' },
          clientInstanceId: 'electron-main:issue-tracker-search',
          grants: ['core.integration.issueTracker.read'],
        })),
      );
    });

    it('reports an older host’s Linear search failure as a typed failure, and resolves create_from against either host', async () => {
      const api = rendererApi(
        () =>
          Promise.resolve({
            issues: [
              {
                providerId: 'linear',
                id: 'issue-1',
                identifier: 'ABC-12',
                title: 'Fix the picker',
                description: 'Steps',
                url: SEARCH_ITEM.url,
                branchName: 'abc-12-fix',
              },
            ],
            failures: [],
          }),
        () =>
          Promise.reject(
            new Error('Error: Reconnect Linear to look up this issue.'),
          ),
      );
      await withRenderer(api, async ({ issueTrackers, createFrom }) => {
        for (const source of ['linear', 'issue'] as const) {
          await expect(
            createFrom.resolveCreateFromTarget(source, 'abc-12', PROJECT),
          ).resolves.toEqual({
            createOptions: { suggestedBranch: 'abc-12-fix' },
            prefillText: 'ABC-12: Fix the picker\n\nSteps',
            resolvedLabel: 'ABC-12 (abc-12-fix)',
          });
        }
        expect(api.searchIssueTrackerIssues.mock.calls).toEqual([
          [{ query: 'abc-12', projectId: PROJECT.id, providerId: 'linear' }],
          [{ query: 'abc-12', projectId: PROJECT.id }],
        ]);

        api.searchIssueTrackerIssues.mockRejectedValue(olderHostRefusal());
        await expect(
          issueTrackers.searchIssueTrackers('ABC-12', PROJECT.id),
        ).resolves.toEqual({
          issues: [],
          failures: [{ providerId: 'linear', reason: 'unauthorized' }],
        });
        await expect(
          createFrom.resolveCreateFromTarget('linear', 'ABC-12', PROJECT),
        ).rejects.toThrow('Reconnect Linear to look up this issue.');
        expect(api.searchLinearIssues).toHaveBeenLastCalledWith('ABC-12');
        for (const [text, reason] of [
          ['Connect Linear to look up this issue.', 'not-connected'],
          [
            'Linear is rate limiting requests. Try again shortly.',
            'rate-limited',
          ],
          ['Couldn’t reach Linear. Try again.', 'unreachable'],
        ]) {
          api.searchLinearIssues.mockRejectedValueOnce(
            new Error(`Error: ${text}`),
          );
          await expect(
            issueTrackers.searchIssueTrackers('ABC-12', PROJECT.id),
          ).resolves.toEqual({
            issues: [],
            failures: [{ providerId: 'linear', reason }],
          });
        }

        expect(
          createFrom.resolveCreateFromReferenceInput(
            'https://linear.app/acme/issue/ABC-12/fix',
            true,
          ),
        ).toEqual({
          detected: { mode: 'issue', value: 'ABC-12' },
          referenceQuery: 'ABC-12',
        });
      });
    });

    it('checks a pasted issue link against the project the work goes to', async () => {
      const api = rendererApi(
        () => Promise.resolve({ issues: [], failures: [] }),
        () => Promise.resolve([]),
      );
      await withRenderer(api, async ({ homeLink }) => {
        const searched: Array<string | null> = [];
        let destinationAnswers = true;
        const deps: HomeLinkTargetModule.HomeLinkResolveDeps = {
          getRepoSlug: (repoPath) =>
            Promise.resolve(
              repoPath === PROJECT.repoPath
                ? { owner: 'acme', repo: 'shop' }
                : { owner: 'acme', repo: 'docs' },
            ),
          resolvePullRequest: () =>
            Promise.reject(new Error('no pull request')),
          listUserGitHubRepos: () => Promise.resolve([]),
          searchIssues: (_query, projectId) => {
            searched.push(projectId);
            return Promise.resolve(
              projectId === PROJECT.id && !destinationAnswers
                ? { issues: [], failures: [] }
                : {
                    issues: [
                      {
                        providerId: 'linear',
                        id: 'issue-1',
                        identifier: 'ABC-12',
                        title: 'Fix the picker',
                        description: null,
                        url: SEARCH_ITEM.url,
                        branchName: 'abc-12-fix',
                        attachments: [{ url: 'https://github.com/acme/shop' }],
                        attachmentsComplete: true,
                      },
                    ],
                    failures: [],
                  },
            );
          },
        };
        const resolve = (
          workspaceId: string | null,
          explicit: boolean,
        ): ReturnType<typeof homeLink.resolveHomeLink> =>
          homeLink.resolveHomeLink(
            homeLink.selectHomeLink(SEARCH_ITEM.url, [], null),
            {
              workspaceId,
              workspaceSelectionExplicit: explicit,
              projects: [PROJECT, OTHER_PROJECT],
              otherScopeProjects: [],
              canCreatePersonalProject: true,
            },
            deps,
          );

        await expect(resolve(OTHER_PROJECT.id, false)).resolves.toMatchObject({
          status: 'ready',
          plan: { kind: 'existing-project', workspaceId: PROJECT.id },
        });
        expect(searched).toEqual([null, PROJECT.id]);

        searched.length = 0;
        destinationAnswers = false;
        await expect(resolve(OTHER_PROJECT.id, false)).resolves.toMatchObject({
          status: 'blocked',
        });
        expect(searched).toEqual([null, PROJECT.id]);
      });
    });

    it('starts work with the issue the destination project’s tracker returns, not the one the unscoped lookup returned (CAN-11147)', async () => {
      const api = rendererApi(
        () => Promise.resolve({ issues: [], failures: [] }),
        () => Promise.resolve([]),
      );
      await withRenderer(api, async ({ homeLink }) => {
        let shopRepository: string | null = 'shop';
        const deps: HomeLinkTargetModule.HomeLinkMaterializeDeps = {
          getRepoSlug: (repoPath) =>
            Promise.resolve({
              owner: 'acme',
              repo:
                repoPath === PROJECT.repoPath
                  ? (shopRepository ?? 'other')
                  : 'docs',
            }),
          resolvePullRequest: () =>
            Promise.reject(new Error('no pull request')),
          listUserGitHubRepos: () =>
            Promise.resolve([
              {
                name: 'shop',
                fullName: 'acme/shop',
                description: null,
                isPrivate: true,
                isArchived: false,
                updatedAt: '2026-12-25T10:00:00.000Z',
                ownerLogin: 'acme',
                cloneUrl: 'https://github.com/acme/shop.git',
                sshUrl: 'git@github.com:acme/shop.git',
                htmlUrl: 'https://github.com/acme/shop',
                isFork: false,
                defaultBranch: 'main',
              },
            ]),
          searchIssues: (_query, projectId) =>
            Promise.resolve({
              issues: [
                {
                  providerId: 'linear',
                  id: `issue-${projectId ?? 'unscoped'}`,
                  identifier: 'ABC-12',
                  title: `Title in ${projectId ?? 'unscoped'}`,
                  description: `Steps in ${projectId ?? 'unscoped'}`,
                  url: `https://tracker.example/${projectId ?? 'unscoped'}/ABC-12`,
                  branchName: `abc-12-${projectId ?? 'unscoped'}`,
                  attachments: [{ url: 'https://github.com/acme/shop' }],
                  attachmentsComplete: true,
                },
              ],
              failures: [],
            }),
          getProjects: () => [PROJECT, OTHER_PROJECT],
          canCreatePersonalProject: () => true,
          getDefaultCloneDirectory: () => Promise.reject(new Error('unused')),
          probeCloneDestination: () => Promise.reject(new Error('unused')),
          addLocalRepo: () => Promise.reject(new Error('unused')),
          addRemoteRepo: () => Promise.reject(new Error('unused')),
          listBranches: () => Promise.resolve([]),
          createJobId: () => 'job',
        };
        const resolve = (): ReturnType<typeof homeLink.resolveHomeLink> =>
          homeLink.resolveHomeLink(
            homeLink.selectHomeLink(SEARCH_ITEM.url, [], null),
            {
              workspaceId: OTHER_PROJECT.id,
              workspaceSelectionExplicit: false,
              projects: [PROJECT, OTHER_PROJECT],
              otherScopeProjects: [],
              canCreatePersonalProject: true,
            },
            deps,
          );
        const branchTarget = {
          kind: 'issue',
          providerId: 'linear',
          identifier: 'ABC-12',
          title: `Title in ${PROJECT.id}`,
          branchName: `abc-12-${PROJECT.id}`,
        };
        const issueContext = {
          providerId: 'linear',
          identifier: 'ABC-12',
          title: `Title in ${PROJECT.id}`,
          description: `Steps in ${PROJECT.id}`,
          url: `https://tracker.example/${PROJECT.id}/ABC-12`,
        };

        await expect(resolve()).resolves.toMatchObject({
          status: 'ready',
          plan: {
            kind: 'existing-project',
            workspaceId: PROJECT.id,
            branchTarget,
            issueContext,
          },
        });

        shopRepository = null;
        const planned = await resolve();
        if (planned.status !== 'ready') throw new Error(planned.status);
        expect(planned.plan.kind).toBe('create-project');
        shopRepository = 'shop';
        await expect(
          homeLink.materializeHomeLinkPlan(planned.plan, deps),
        ).resolves.toMatchObject({
          ok: true,
          workspaceId: PROJECT.id,
          branchTarget,
          issueContext,
        });
      });
    });

    it('takes the pull request and the issue details from the same issue when two trackers share its identifier (CAN-11168)', async () => {
      const api = rendererApi(
        () => Promise.resolve({ issues: [], failures: [] }),
        () => Promise.resolve([]),
      );
      await withRenderer(api, async ({ homeLink }) => {
        const pull = (number: number, repo = 'shop'): { url: string } => ({
          url: `https://github.com/acme/${repo}/pull/${number}`,
        });
        let shopIsKnown = true;
        let shopIssue: { id: string; attachments: { url: string }[] } = {
          id: 'unset',
          attachments: [],
        };
        const issue = (
          providerId: string,
          id: string,
          attachments: { url: string }[],
        ): IssueTrackerIssueSummary => ({
          providerId,
          id,
          identifier: 'ABC-12',
          title: `Title of ${id}`,
          description: `Steps of ${id}`,
          url: `https://tracker.example/${id}/ABC-12`,
          branchName: `abc-12-${id}`,
          attachments,
          attachmentsComplete: true,
        });
        const deps: HomeLinkTargetModule.HomeLinkMaterializeDeps = {
          getRepoSlug: (repoPath) =>
            Promise.resolve({
              owner: 'acme',
              repo:
                repoPath === PROJECT.repoPath && shopIsKnown ? 'shop' : 'docs',
            }),
          resolvePullRequest: (_repoPath, reference) => {
            const number = Number(reference.split('/').at(-1));
            return Promise.resolve({
              number,
              title: `Pull request ${number}`,
              url: reference,
              headRefName: `branch-${number}`,
              baseRefName: 'main',
              headSha: '0'.repeat(40),
              isCrossRepository: false,
              state: 'open',
            });
          },
          listUserGitHubRepos: () =>
            Promise.resolve([
              {
                name: 'shop',
                fullName: 'acme/shop',
                description: null,
                isPrivate: true,
                isArchived: false,
                updatedAt: '2026-12-25T10:00:00.000Z',
                ownerLogin: 'acme',
                cloneUrl: 'https://github.com/acme/shop.git',
                sshUrl: 'git@github.com:acme/shop.git',
                htmlUrl: 'https://github.com/acme/shop',
                isFork: false,
                defaultBranch: 'main',
              },
            ]),
          searchIssues: (_query, projectId) =>
            Promise.resolve({
              issues: [
                issue('other', 'other-issue', [pull(99)]),
                projectId === PROJECT.id
                  ? issue('linear', shopIssue.id, shopIssue.attachments)
                  : issue('linear', 'default-issue', [pull(7)]),
              ],
              failures: [],
            }),
          getProjects: () => [PROJECT, OTHER_PROJECT],
          canCreatePersonalProject: () => true,
          getDefaultCloneDirectory: () => Promise.reject(new Error('unused')),
          probeCloneDestination: () => Promise.reject(new Error('unused')),
          addLocalRepo: () => Promise.reject(new Error('unused')),
          addRemoteRepo: () => Promise.reject(new Error('unused')),
          listBranches: () => Promise.resolve([]),
          createJobId: () => 'job',
        };
        const resolve = (): ReturnType<typeof homeLink.resolveHomeLink> =>
          homeLink.resolveHomeLink(
            homeLink.selectHomeLink(SEARCH_ITEM.url, [], null),
            {
              workspaceId: OTHER_PROJECT.id,
              workspaceSelectionExplicit: false,
              projects: [PROJECT, OTHER_PROJECT],
              otherScopeProjects: [],
              canCreatePersonalProject: true,
            },
            deps,
          );

        for (const [id, attachments, branchTarget] of [
          ['default-issue', [pull(7)], { kind: 'pr', number: 7 }],
          ['shop-issue', [pull(8)], { kind: 'pr', number: 8 }],
          [
            'shop-issue',
            [{ url: 'https://github.com/acme/shop' }],
            { kind: 'issue', branchName: 'abc-12-shop-issue' },
          ],
          [
            'shop-issue',
            [],
            { kind: 'issue', branchName: 'abc-12-shop-issue' },
          ],
        ] as const) {
          shopIssue = { id, attachments: [...attachments] };
          const started = {
            workspaceId: PROJECT.id,
            branchTarget,
            issueContext: {
              providerId: 'linear',
              title: `Title of ${id}`,
              description: `Steps of ${id}`,
            },
          };
          shopIsKnown = true;
          await expect(resolve()).resolves.toMatchObject({
            status: 'ready',
            plan: { kind: 'existing-project', ...started },
          });

          shopIsKnown = false;
          const planned = await resolve();
          if (planned.status !== 'ready') throw new Error(planned.status);
          expect(planned.plan).toMatchObject({
            kind: 'create-project',
            pending: { kind: 'pr', number: 7 },
          });
          shopIsKnown = true;
          await expect(
            homeLink.materializeHomeLinkPlan(planned.plan, deps),
          ).resolves.toMatchObject({ ok: true, ...started });
        }

        for (const [attachments, action] of [
          [[pull(8), pull(9)], 'choose-attachment'],
          [[pull(8, 'elsewhere')], 'choose-project'],
        ] as const) {
          shopIssue = { id: 'shop-issue', attachments: [...attachments] };
          shopIsKnown = true;
          const stopped = await resolve();
          if (stopped.status !== 'blocked') throw new Error(stopped.status);
          expect(stopped.actions.map(({ kind }) => kind)).toContain(action);
          shopIsKnown = false;
          const planned = await resolve();
          if (planned.status !== 'ready') throw new Error(planned.status);
          shopIsKnown = true;
          await expect(
            homeLink.materializeHomeLinkPlan(planned.plan, deps),
          ).resolves.toMatchObject({
            ok: false,
            retryable: false,
            needsChoice: true,
          });
        }
      });
    });

    it('refuses to start work from a bare key two trackers have, naming both, until the tracker is known (CAN-11168)', async () => {
      const issue = (providerId: string): Record<string, unknown> => ({
        providerId,
        id: `${providerId}-issue`,
        identifier: 'ABC-12',
        title: `Fix it in ${providerId}`,
        description: null,
        url: SEARCH_ITEM.url,
        branchName: `abc-12-${providerId}`,
      });
      let issues = [issue('other'), issue('linear')];
      let failures: { providerId: string; reason: string }[] = [];
      const api = rendererApi(
        () => Promise.resolve({ issues, failures }),
        () => Promise.resolve([]),
      );
      await withRenderer(api, async ({ createFrom }) => {
        const start = (
          reference: string,
          providerId?: string,
        ): ReturnType<typeof createFrom.resolveCreateFromTarget> =>
          createFrom.resolveCreateFromTarget(
            'issue',
            reference,
            PROJECT,
            providerId,
          );
        const refusal = await start('abc-12').catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(Error);
        expect(String(refusal)).toMatch(/linear/i);
        expect(String(refusal)).toMatch(/other/i);
        for (const [reference, providerId, tracker] of [
          ['ABC-12', 'other', 'other'],
          ['ABC-12', 'linear', 'linear'],
          [SEARCH_ITEM.url, undefined, 'linear'],
        ] as const)
          await expect(start(reference, providerId)).resolves.toMatchObject({
            createOptions: { suggestedBranch: `abc-12-${tracker}` },
          });
        issues = [issue('other')];
        for (const reason of ['rate-limited', 'unreachable', 'unauthorized']) {
          failures = [{ providerId: 'linear', reason }];
          const unchecked = await start('ABC-12').catch(
            (error: unknown) => error,
          );
          expect(unchecked).toBeInstanceOf(Error);
          expect(String(unchecked)).toMatch(/other/i);
          expect(String(unchecked)).toMatch(/linear/i);
          await expect(start('ABC-12', 'other')).resolves.toMatchObject({
            createOptions: { suggestedBranch: 'abc-12-other' },
          });
        }
        for (const unblocked of [
          [],
          [{ providerId: 'linear', reason: 'not-connected' }],
        ]) {
          failures = unblocked;
          await expect(start('ABC-12')).resolves.toMatchObject({
            createOptions: { suggestedBranch: 'abc-12-other' },
          });
        }
      });
    });

    it('refuses to start work from a bare key two sites of one tracker have, naming both, until a link names the site (CAN-11188)', async () => {
      const link = (site: string): string =>
        `https://linear.app/${site}/issue/ABC-12`;
      const issue = (site: string): IssueTrackerIssueSummary => ({
        providerId: 'linear',
        id: `${site}-issue`,
        identifier: 'ABC-12',
        title: `Fix it in ${site}`,
        description: null,
        url: link(site),
        branchName: `abc-12-${site}`,
      });
      let issues = [issue('acme'), issue('globex')];
      const api = rendererApi(
        () => Promise.resolve({ issues, failures: [] }),
        () => Promise.resolve([]),
      );
      await withRenderer(
        api,
        async ({ createFrom, homeLink, issueTrackers }) => {
          const start = (
            reference: string,
            providerId?: string,
          ): ReturnType<typeof createFrom.resolveCreateFromTarget> =>
            createFrom.resolveCreateFromTarget(
              'issue',
              reference,
              PROJECT,
              providerId,
            );
          const preview = (
            text: string,
          ): ReturnType<typeof homeLink.resolveHomeLink> =>
            homeLink.resolveHomeLink(
              homeLink.selectHomeLink(text, [], null),
              {
                workspaceId: PROJECT.id,
                workspaceSelectionExplicit: true,
                projects: [PROJECT],
                otherScopeProjects: [],
                canCreatePersonalProject: true,
              },
              {
                getRepoSlug: () => Promise.resolve(null),
                resolvePullRequest: () =>
                  Promise.reject(new Error('no pull request')),
                listUserGitHubRepos: () => Promise.resolve([]),
                searchIssues: issueTrackers.searchIssueTrackers,
              },
            );

          for (const providerId of [undefined, 'linear']) {
            const refusal = await start('ABC-12', providerId).catch(
              (error: unknown) => error,
            );
            expect(refusal).toBeInstanceOf(Error);
            expect(String(refusal)).toMatch(/acme/);
            expect(String(refusal)).toMatch(/globex/);
          }
          await expect(
            createFrom.resolveCreateFromTarget('issue', 'ABC-12', {
              ...PROJECT,
              issueTracker: { providerId: 'linear', site: 'globex' },
            }),
          ).resolves.toMatchObject({
            createOptions: { suggestedBranch: 'abc-12-globex' },
          });
          const stopped = await preview('Fix ABC-12');
          if (stopped.status !== 'blocked') throw new Error(stopped.status);
          expect(stopped.message).toMatch(/acme/);
          expect(stopped.message).toMatch(/globex/);

          for (const site of ['acme', 'globex']) {
            await expect(start(link(site))).resolves.toMatchObject({
              createOptions: { suggestedBranch: `abc-12-${site}` },
            });
            await expect(
              preview(`Fix ABC-12 ${link(site)}`),
            ).resolves.toMatchObject({
              status: 'ready',
              plan: { issueContext: { id: `${site}-issue` } },
            });
          }
          await expect(
            preview(`${link('acme')} or ${link('globex')}`),
          ).resolves.toMatchObject({
            status: 'blocked',
            actions: [
              { kind: 'choose-reference' },
              { kind: 'choose-reference' },
            ],
          });

          issues = [issue('acme'), issue('acme')];
          await expect(start('ABC-12')).resolves.toMatchObject({
            createOptions: { suggestedBranch: 'abc-12-acme' },
          });
        },
      );
    });

    it('tells the Orchestrator which tracker the start-work issue is from, and reads the picker under its old name too', async () => {
      const api = rendererApi(
        () => Promise.resolve({ issues: [], failures: [] }),
        () => Promise.resolve([]),
      );
      await withRenderer(api, ({ uiState }) => {
        const home = (
          controls: Record<string, boolean>,
        ): ReturnType<typeof uiState.buildCurrentUiStateSnapshot>['home'] =>
          uiState.buildCurrentUiStateSnapshot({
            'home.surface': {
              targetKind: 'issue',
              issueIdentifier: 'ABC-12',
              issueProviderId: 'linear',
            },
            'home.controls': controls,
          }).home;
        expect(home({ linearPickerOpen: true })).toMatchObject({
          targetKind: 'issue',
          issueIdentifier: 'ABC-12',
          issueProviderId: 'linear',
          issuePickerOpen: true,
          linearPickerOpen: true,
        });
        expect(
          home({ issuePickerOpen: false, linearPickerOpen: true }),
        ).toMatchObject({ issuePickerOpen: false, linearPickerOpen: false });
        return Promise.resolve();
      });
    });
  });

  it('answers the issue previews of paired desktops, older ones included, in the shape they read', async () => {
    const READ = 'core.integration.issueTracker.issue.read';
    const KEYS = 'core.integration.issueTracker.keyPrefixes.list';
    let answer: unknown;
    let scope: string | null = 'scope-1';
    const routes = await loadMainRoutes((operation) => {
      if (operation === 'core.integration.linear.preview.scope')
        return { scope };
      if (operation !== READ && operation !== KEYS) throw new Error(operation);
      if (answer instanceof Error) throw answer;
      return answer;
    });
    routes.previews.registerReferencePreviewHandlers();
    const ask = (channel: string, request?: object): Promise<unknown> =>
      Promise.resolve().then(() => routes.ipc.get(channel)?.({}, request));
    const issue = (identifier = 'ABC-12'): Promise<unknown> =>
      ask('reference-preview:linear-issue', {
        identifier,
        workspaceSlug: 'acme',
      });
    const teams = (): Promise<unknown> => ask('reference-preview:linear-teams');
    const anyIssue = (providerId = 'linear'): Promise<unknown> =>
      ask('reference-preview:issue', { providerId, identifier: 'ABC-12' });
    const keys = (providerId = 'linear'): Promise<unknown> =>
      ask('reference-preview:issue-keys', { providerId, projectId: 'p1' });
    const gone = new Error('daemon gone');
    const limited = {
      status: 'rate-limited',
      scope: 'scope-1',
      retryAfterMs: null,
    };
    const list = {
      status: 'ok',
      scope: 'scope-1',
      keys: ['ABC'],
      fetchedAt: 1_700,
    };
    for (const [read, given, expected] of [
      [
        issue,
        { status: 'ok', scope: 'scope-1', issue: PREVIEWED_ISSUE },
        { status: 'ok', scope: 'scope-1', preview: PREVIEWED_ISSUE },
      ],
      [
        issue,
        { status: 'unavailable', scope: 'scope-1' },
        { status: 'unavailable', scope: 'scope-1' },
      ],
      [
        issue,
        { status: 'rate-limited', retryAfterMs: 4_000 },
        { status: 'rate-limited', retryAfterMs: 4_000 },
      ],
      [issue, gone, { status: 'failed' }],
      [
        anyIssue,
        { status: 'ok', scope: 'scope-1', issue: PREVIEWED_ISSUE },
        { status: 'ok', scope: 'scope-1', preview: PREVIEWED_ISSUE },
      ],
      [keys, list, list],
      [teams, list, list],
      [teams, limited, limited],
      [teams, { status: 'excluded' }, { status: 'disconnected' }],
      [teams, gone, { status: 'failed', scope: 'scope-1' }],
    ] as const) {
      answer = given;
      await expect(read()).resolves.toEqual(expected);
    }
    expect(routes.calls[0]?.params).toEqual({
      providerId: 'linear',
      identifier: 'ABC-12',
      site: 'acme',
    });
    const asked = routes.calls.length;
    for (const read of [anyIssue, keys])
      await expect(read('jira')).resolves.toEqual({ status: 'disconnected' });
    expect(routes.calls).toHaveLength(asked);
    scope = null;
    await expect(teams()).resolves.toEqual({ status: 'disconnected' });
    await expect(issue('not a key')).rejects.toThrow(
      'Invalid Linear issue preview request.',
    );
  });

  describe('Start work from a Jira issue (CAN-11062)', () => {
    const jiraItem = {
      id: 'acme.atlassian.net:10001',
      identifier: 'OPS-7',
      title: 'Rotate the keys',
      description: 'Steps',
      url: 'https://acme.atlassian.net/browse/OPS-7',
    };

    it('searches and previews Jira only while Jira is offered', async () => {
      const preview = {
        ...PREVIEWED_ISSUE,
        identifier: 'OPS-7',
        url: jiraItem.url,
      };
      const answer: DaemonAnswer = (operation, params) =>
        operation === SEARCH
          ? {
              issues: [
                param(params, 'providerId') === 'jira' ? jiraItem : SEARCH_ITEM,
              ],
              excluded: false,
            }
          : { status: 'ok', scope: 'sites-1', issue: preview };
      for (const offered of [false, true]) {
        const routes = await loadMainRoutes(answer, offered);
        const { issues } = await routes.search.searchIssueTrackerIssuesInDaemon(
          { query: 'rotate', projectId: 'p1' },
          { isOffered: (id) => id !== 'jira' || offered },
        );
        expect(issues.map(({ providerId }) => providerId)).toEqual(
          offered ? ['linear', 'jira'] : ['linear'],
        );
        routes.previews.registerReferencePreviewHandlers();
        const read = routes.ipc.get('reference-preview:issue');
        await expect(
          read?.({}, { providerId: 'jira', identifier: 'OPS-7' }),
        ).resolves.toEqual(
          offered
            ? { status: 'ok', scope: 'sites-1', preview }
            : { status: 'disconnected' },
        );
      }
    });

    it('starts work from a Jira link on either address of a site, follows a moved issue, and reads no Jira link while Jira is off', async () => {
      const found = {
        ...jiraItem,
        providerId: 'jira',
        branchName: 'ops-7-rotate-the-keys',
      };
      const api = rendererApi(
        () =>
          Promise.resolve({
            issues: [{ ...found, movedFrom: 'OLD-1' }],
            failures: [],
          }),
        () => Promise.resolve([]),
      );
      const links = [
        'https://issues.acme.example/browse/OPS-7',
        'https://acme.atlassian.net/browse/OLD-1',
      ];
      await withRenderer(
        api,
        async ({ createFrom, homeLink, offered }) => {
          offered.ensureJiraSites();
          await new Promise(setImmediate);
          for (const link of links) {
            await expect(
              createFrom.resolveCreateFromTarget('issue', link, PROJECT),
            ).resolves.toMatchObject({
              createOptions: { suggestedBranch: 'ops-7-rotate-the-keys' },
              resolvedLabel: 'OPS-7 (ops-7-rotate-the-keys)',
            });
            expect(api.searchIssueTrackerIssues).toHaveBeenLastCalledWith({
              query: link,
              projectId: PROJECT.id,
              providerId: 'jira',
            });
            expect(homeLink.selectHomeLink(link, [], null)).toMatchObject({
              kind: 'single',
              bareIdentifier: false,
              reference: { kind: 'issue', providerId: 'jira' },
            });
          }
          await expect(
            createFrom.resolveCreateFromTarget(
              'issue',
              links[0],
              PROJECT,
              'linear',
            ),
          ).rejects.toThrow(
            `"${links[0]}" is a Jira link. Set provider to "jira", or leave it out.`,
          );
        },
        true,
      );
      await withRenderer(api, ({ homeLink }) => {
        for (const link of links)
          expect(homeLink.selectHomeLink(link, [], null).kind).toBe('none');
        return Promise.resolve();
      });
    });
  });
}
