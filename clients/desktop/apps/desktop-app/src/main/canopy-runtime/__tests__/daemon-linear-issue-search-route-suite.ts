import {
  createCanopyDispatcher,
  createInProcessCanopyClient,
} from '@canopy/core-runtime';
import { LINEAR_GRAPHQL_ENDPOINT } from '@canopy/core-runtime/node/linear';
import {
  CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  type CoreIntegrationLinearIssuesSearchErrorCode,
  type CoreIntegrationLinearIssuesSearchParams,
  type CoreIntegrationLinearIssuesSearchResult,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS,
  DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS,
  resolveDesktopLinearSearchEndpoint,
  searchLinearIssuesInDaemon,
  type LinearIssueSearchAcquireOptions,
  type LinearIssueSearchClient,
  type LinearIssueSearchRoute,
} from '../daemon-linear-issue-search-route';
import { createElectronDaemonConnectionService } from '../electron-daemon-connection';
import type { ElectronDaemonClient } from '../electron-daemon-host';
import { preservesLegacyErrorText } from '../../ipc/legacy-error-text-contracts';

const QUERY = 'core.integration.linear.issues.search';

type QueryCallOptions = {
  readonly signal?: AbortSignal;
  readonly metadata?: { readonly deadlineAt?: string };
};

function makeClient(
  onQuery: (
    name: string,
    params: CoreIntegrationLinearIssuesSearchParams,
    options?: QueryCallOptions,
  ) => Promise<CoreIntegrationLinearIssuesSearchResult>,
  offered = true,
): LinearIssueSearchClient {
  return {
    manifest: {
      has: (_kind, name) => offered && name === QUERY,
    },
    query: onQuery as unknown as LinearIssueSearchClient['query'],
  };
}

function daemonError(code: CoreIntegrationLinearIssuesSearchErrorCode): Error {
  const err = new Error(code);
  Object.defineProperty(err, 'payload', {
    value: { code },
    configurable: true,
  });
  return err;
}

export function registerLinearIssueSearchRouteSuite(): void {
  describe('Linear issue search daemon route (CAN-9905)', () => {
    it('selects macOS, Linux, and Windows by default and budgets both 20s Linear phases', () => {
      expect(DAEMON_LINEAR_ISSUE_SEARCH_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      expect(DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS).toBeGreaterThanOrEqual(
        40_000,
      );
    });

    it('forwards bare identifiers, Linear URLs, keyword queries, expectedEndpoint, requireGuardedEgress, and wire deadlineAt', async () => {
      const seen: {
        params: CoreIntegrationLinearIssuesSearchParams;
        deadlineAt: string | undefined;
      }[] = [];
      const client = makeClient((_name, params, options) => {
        seen.push({ params, deadlineAt: options?.metadata?.deadlineAt });
        return Promise.resolve({
          issues: [
            {
              id: 'issue-1',
              identifier: 'CAN-9905',
              title: 'Linear search on daemon',
              description: null,
              url: 'https://linear.app/acme/issue/CAN-9905/linear-search',
              priority: 2,
              priorityLabel: 'High',
              branchName: 'can-9905-linear-search',
              attachmentsComplete: true,
            },
          ],
        });
      });

      const baseRoute: LinearIssueSearchRoute = {
        client: () => Promise.resolve(client),
        isLatched: () => false,
        isEgressBlocked: () => Promise.resolve(false),
        isGuardedEgress: () => true,
        resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
        platform: () => 'win32',
      };

      const bare = await searchLinearIssuesInDaemon('can-9905', baseRoute);
      expect(bare).toHaveLength(1);

      await searchLinearIssuesInDaemon(
        'https://linear.app/acme/issue/CAN-9905/linear-search',
        baseRoute,
      );
      await searchLinearIssuesInDaemon('oauth timeout', baseRoute);

      expect(seen.map((entry) => entry.params)).toEqual([
        {
          query: 'can-9905',
          exactIdentifier: 'CAN-9905',
          expectedEndpoint: LINEAR_GRAPHQL_ENDPOINT,
          requireGuardedEgress: true,
        },
        {
          query: 'https://linear.app/acme/issue/CAN-9905/linear-search',
          exactIdentifier: 'CAN-9905',
          expectedEndpoint: LINEAR_GRAPHQL_ENDPOINT,
          requireGuardedEgress: true,
        },
        {
          query: 'oauth timeout',
          expectedEndpoint: LINEAR_GRAPHQL_ENDPOINT,
          requireGuardedEgress: true,
        },
      ]);
      for (const entry of seen) {
        expect(typeof entry.deadlineAt).toBe('string');
        expect(Number.isFinite(Date.parse(entry.deadlineAt ?? ''))).toBe(true);
      }
    });

    it('propagates metadata.deadlineAt across a real CanopyClient binding and expires in-flight work at the deadline', async () => {
      let observedSignalAborted: boolean | null = null;
      let observedDeadlineAt: string | undefined;
      let hangForDeadline = false;
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
          instructions: {},
          streams: {},
        },
        handlers: {
          queries: {
            'core.integration.linear.issues.search': (
              _params: CoreIntegrationLinearIssuesSearchParams,
              context: {
                readonly signal: AbortSignal;
                readonly metadata: { readonly deadlineAt?: string };
              },
            ) => {
              observedSignalAborted = context.signal.aborted;
              observedDeadlineAt = context.metadata.deadlineAt;
              if (hangForDeadline) {
                return new Promise<CoreIntegrationLinearIssuesSearchResult>(
                  (_resolve, reject) => {
                    context.signal.addEventListener('abort', () =>
                      reject(new Error('deadline aborted')),
                    );
                  },
                );
              }
              return Promise.resolve({
                issues: [
                  {
                    id: 'issue-real',
                    identifier: 'CAN-9905',
                    title: 'Real client binding',
                    description: null,
                    url: 'https://linear.app/acme/issue/CAN-9905',
                    priority: 2,
                    priorityLabel: 'High',
                    branchName: 'can-9905',
                  },
                ],
              });
            },
          },
          instructions: {},
          streams: {},
        },
      });
      const realClient = createInProcessCanopyClient(dispatcher, {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:linear-issue-search',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
      });

      const beforeMs = Date.now();
      const issues = await searchLinearIssuesInDaemon('CAN-9905', {
        client: () =>
          Promise.resolve({
            manifest: { has: (_kind, name) => name === QUERY },
            query: ((
              name: 'core.integration.linear.issues.search',
              params: CoreIntegrationLinearIssuesSearchParams,
              options?: QueryCallOptions,
            ) =>
              realClient.query(
                name,
                params,
                options,
              )) as unknown as LinearIssueSearchClient['query'],
          }),
        isLatched: () => false,
        isEgressBlocked: () => Promise.resolve(false),
        isGuardedEgress: () => false,
        resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
        platform: () => 'darwin',
        deadlineMs: 10_000,
      });
      const afterMs = Date.now();

      expect(observedSignalAborted).toBe(false);
      expect(typeof observedDeadlineAt).toBe('string');
      const parsedDeadline = Date.parse(observedDeadlineAt ?? '');
      expect(parsedDeadline).toBeGreaterThanOrEqual(beforeMs + 9_500);
      expect(parsedDeadline).toBeLessThanOrEqual(afterMs + 10_500);
      expect(issues.map((issue) => issue.id)).toEqual(['issue-real']);

      hangForDeadline = true;
      await expect(
        searchLinearIssuesInDaemon('CAN-9905', {
          client: () =>
            Promise.resolve({
              manifest: { has: (_kind, name) => name === QUERY },
              query: ((
                name: 'core.integration.linear.issues.search',
                params: CoreIntegrationLinearIssuesSearchParams,
                options?: QueryCallOptions,
              ) =>
                realClient.query(
                  name,
                  params,
                  options,
                )) as unknown as LinearIssueSearchClient['query'],
            }),
          isLatched: () => false,
          isEgressBlocked: () => Promise.resolve(false),
          isGuardedEgress: () => false,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
          deadlineMs: 30,
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
    });

    it('replaces a cached pre-adoption shared connection in the real connection pool after owner adoption and retries busy refusals', async () => {
      let adopted = false;
      let attachCalls = 0;
      let adoptCalls = 0;
      const poolOwner = new AbortController();
      const connections =
        createElectronDaemonConnectionService<ElectronDaemonClient>({
          enabled: true,
          authorityId: 'local',
          cleanupTimeoutMs: 1_000,
          attach: (signal) => {
            signal.throwIfAborted();
            attachCalls += 1;
            const offered = adopted;
            const clientSignal = new AbortController();
            const transportSignal = new AbortController();
            let resolveClosed = (): void => undefined;
            const transportClosed = new Promise<void>((resolve) => {
              resolveClosed = resolve;
            });
            const close = (): Promise<void> => {
              if (!clientSignal.signal.aborted) clientSignal.abort();
              if (!transportSignal.signal.aborted) transportSignal.abort();
              resolveClosed();
              return Promise.resolve();
            };
            const client = {
              identity: { authorityId: 'local', profile: 'core' as const },
              signal: clientSignal.signal,
              manifest: {
                has: (_kind: string, name: string): boolean =>
                  offered && name === QUERY,
              },
              query: (name: string) => {
                if (!offered || name !== QUERY) {
                  return Promise.reject(
                    new Error('unoffered client should not be queried'),
                  );
                }
                return Promise.resolve({
                  issues: [
                    {
                      id: 'issue-peer',
                      identifier: 'CAN-9905',
                      title: 'Proven peer result',
                      description: null,
                      url: 'https://linear.app/acme/issue/CAN-9905',
                      priority: 1,
                      priorityLabel: 'Urgent',
                      branchName: 'can-9905',
                    },
                  ],
                });
              },
              instruction: (
                name: string,
                params: Record<string, unknown>,
              ): Promise<Record<string, unknown>> => {
                if (name === 'core.client.lease.acquire') {
                  const args: Record<string, unknown> = { ...params };
                  delete args._meta;
                  delete args.previousLeaseId;
                  return Promise.resolve({
                    ...args,
                    leaseId: `lease-${attachCalls}`,
                    expiresAt: new Date(Date.now() + 60_000).toISOString(),
                    renewAfterMs: 30_000,
                    revision: 0,
                  });
                }
                if (name === 'core.client.lease.release') {
                  return Promise.resolve({});
                }
                return Promise.resolve({});
              },
              connection: {
                signal: transportSignal.signal,
                transportClosed,
              },
              close,
            } as unknown as ElectronDaemonClient;
            return Promise.resolve(client);
          },
        });

      const caller = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:linear-issue-search',
        authorityId: 'local',
        interfaceKind: 'desktop' as const,
        grants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
      };

      try {
        const issues = await searchLinearIssuesInDaemon('CAN-9905', {
          session: (getOptions) =>
            connections.get(caller, poolOwner.signal, getOptions),
          waitIdle: (refusal, signal) =>
            connections.idle?.(refusal, signal) ?? Promise.resolve(false),
          adoptOwner: () => {
            adoptCalls += 1;
            adopted = true;
            return Promise.resolve(true);
          },
          isLatched: () => false,
          isEgressBlocked: () => Promise.resolve(false),
          isGuardedEgress: () => false,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
        });

        expect(adoptCalls).toBe(1);
        expect(attachCalls).toBe(2);
        expect(issues.map((issue) => issue.id)).toEqual(['issue-peer']);
      } finally {
        poolOwner.abort();
        await connections.dispose();
      }

      // Busy refusal during replacing get waits for idle and retries with the same replacing handle
      const observedOptions: (LinearIssueSearchAcquireOptions | undefined)[] =
        [];
      const unoffered = makeClient(() => {
        throw new Error('unoffered client should not be queried');
      }, false);
      const proven = makeClient(() =>
        Promise.resolve({
          issues: [
            {
              id: 'issue-after-busy',
              identifier: 'CAN-9905',
              title: 'After busy refusal',
              description: null,
              url: 'https://linear.app/acme/issue/CAN-9905',
              priority: 1,
              priorityLabel: 'Urgent',
              branchName: 'can-9905',
            },
          ],
        }),
      );
      const staleSession = { client: unoffered };
      const busyError = new Error('The shared session is in use; retry.');
      let sessionAttempt = 0;
      let waitIdleCalls = 0;

      const afterBusy = await searchLinearIssuesInDaemon('CAN-9905', {
        session: (opts) => {
          observedOptions.push(opts);
          sessionAttempt += 1;
          if (sessionAttempt === 1) return Promise.resolve(staleSession);
          if (sessionAttempt === 2) return Promise.reject(busyError);
          return Promise.resolve({ client: proven });
        },
        waitIdle: (refusal) => {
          waitIdleCalls += 1;
          return Promise.resolve(refusal === busyError);
        },
        adoptOwner: () => Promise.resolve(true),
        isLatched: () => false,
        isEgressBlocked: () => Promise.resolve(false),
        isGuardedEgress: () => false,
        resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
        platform: () => 'darwin',
      });

      expect(waitIdleCalls).toBe(1);
      expect(observedOptions).toEqual([
        undefined,
        { reprobe: true, replacing: [staleSession] },
        { reprobe: true, replacing: [staleSession] },
      ]);
      expect(afterBusy.map((issue) => issue.id)).toEqual(['issue-after-busy']);
    });

    it('resolves E2E endpoints consistently and blocks dispatch before attach when unconfigured or blocked by desktop egress', async () => {
      expect(
        resolveDesktopLinearSearchEndpoint({
          isE2e: true,
          envBaseUrl: 'http://127.0.0.1:4011/graphql',
          bundledBaseUrl: 'http://127.0.0.1:4022/graphql',
        }),
      ).toBe('http://127.0.0.1:4011/graphql');
      expect(
        resolveDesktopLinearSearchEndpoint({
          isE2e: true,
          envBaseUrl: '',
          bundledBaseUrl: 'http://127.0.0.1:4022/graphql',
        }),
      ).toBe('http://127.0.0.1:4022/graphql');
      expect(
        resolveDesktopLinearSearchEndpoint({
          isE2e: true,
          envBaseUrl: '',
          bundledBaseUrl: '',
        }),
      ).toBeNull();

      let clientCalls = 0;
      const neverClient = (): Promise<LinearIssueSearchClient> => {
        clientCalls += 1;
        return Promise.reject(new Error('client should not be contacted'));
      };

      // Unconfigured E2E fails closed before attaching
      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          client: neverClient,
          isLatched: () => false,
          resolveEndpoint: () => null,
          isEgressBlocked: () => Promise.resolve(false),
          platform: () => 'darwin',
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
      expect(clientCalls).toBe(0);

      // Blocked desktop egress fails closed before attaching
      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          client: neverClient,
          isLatched: () => false,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          isEgressBlocked: () => Promise.resolve(true),
          platform: () => 'darwin',
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
      expect(clientCalls).toBe(0);

      await expect(
        searchLinearIssuesInDaemon('auth', {
          client: neverClient,
          isLatched: () => false,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          isEgressBlocked: () => Promise.resolve(true),
          platform: () => 'linux',
        }),
      ).resolves.toEqual([]);
      expect(clientCalls).toBe(0);
    });

    it('rechecks desktop egress before retry and preserves the same wire deadlineAt across seed retry', async () => {
      const deadlines: (string | undefined)[] = [];
      let attempts = 0;
      let seeds = 0;
      let egressBlocked = false;

      const client = makeClient((_name, _params, options) => {
        attempts += 1;
        deadlines.push(options?.metadata?.deadlineAt);
        if (attempts === 1) {
          return Promise.reject(
            daemonError('core.integration.linear.credentialStale'),
          );
        }
        return Promise.resolve({
          issues: [
            {
              id: 'issue-2',
              identifier: 'CAN-77',
              title: 'Retried after seed',
              description: 'ok',
              url: 'https://linear.app/acme/issue/CAN-77/retried',
              priority: 3,
              priorityLabel: 'Medium',
              branchName: 'can-77-retried',
            },
          ],
        });
      });

      const issues = await searchLinearIssuesInDaemon('CAN-77', {
        client: () => Promise.resolve(client),
        isLatched: () => false,
        isEgressBlocked: () => Promise.resolve(egressBlocked),
        isGuardedEgress: () => false,
        resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
        platform: () => 'darwin',
        seed: () => {
          seeds += 1;
          return Promise.resolve();
        },
      });

      expect(attempts).toBe(2);
      expect(seeds).toBe(1);
      expect(deadlines[0]).toBeDefined();
      expect(deadlines[1]).toBe(deadlines[0]);
      expect(issues.map((issue) => issue.identifier)).toEqual(['CAN-77']);

      // If desktop egress blocks during seed, the retry must NOT be dispatched
      attempts = 0;
      seeds = 0;
      await expect(
        searchLinearIssuesInDaemon('CAN-77', {
          client: () => Promise.resolve(client),
          isLatched: () => false,
          isEgressBlocked: () => Promise.resolve(egressBlocked),
          isGuardedEgress: () => true,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
          seed: () => {
            seeds += 1;
            egressBlocked = true;
            return Promise.resolve();
          },
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
      expect(seeds).toBe(1);
      expect(attempts).toBe(1);
    });

    it('seeds once when the current desktop store holds a restored token after explicit recovery and daemon reports notAuthenticated', async () => {
      let attempts = 0;
      let seeds = 0;
      const client = makeClient(() => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(
            daemonError('core.integration.notAuthenticated'),
          );
        }
        return Promise.resolve({
          issues: [
            {
              id: 'issue-recovered',
              identifier: 'CAN-88',
              title: 'Recovered token search',
              description: null,
              url: 'https://linear.app/acme/issue/CAN-88',
              priority: 2,
              priorityLabel: 'High',
              branchName: 'can-88',
            },
          ],
        });
      });

      const issues = await searchLinearIssuesInDaemon('auth', {
        client: () => Promise.resolve(client),
        isLatched: () => false,
        isEgressBlocked: () => Promise.resolve(false),
        isGuardedEgress: () => false,
        resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
        platform: () => 'linux',
        hasCurrentStoredToken: () => Promise.resolve(true),
        seed: () => {
          seeds += 1;
          return Promise.resolve();
        },
      });

      expect(attempts).toBe(2);
      expect(seeds).toBe(1);
      expect(issues.map((issue) => issue.identifier)).toEqual(['CAN-88']);
    });

    it('allows an 18s search plus 15s attachment lookup (33s total) to complete within the overall deadline', async () => {
      jest.useFakeTimers();
      try {
        const client = makeClient(
          () =>
            new Promise((resolve) => {
              setTimeout(
                () =>
                  resolve({
                    issues: [
                      {
                        id: 'issue-slow',
                        identifier: 'CAN-33',
                        title: 'Slow search + attachments',
                        description: null,
                        url: 'https://linear.app/acme/issue/CAN-33',
                        priority: 2,
                        priorityLabel: 'High',
                        branchName: 'can-33',
                        attachmentsComplete: true,
                      },
                    ],
                  }),
                33_000,
              );
            }),
        );

        const pending = searchLinearIssuesInDaemon('CAN-33', {
          client: () => Promise.resolve(client),
          isLatched: () => false,
          isEgressBlocked: () => Promise.resolve(false),
          isGuardedEgress: () => false,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
        });

        await jest.advanceTimersByTimeAsync(33_000);
        await expect(pending).resolves.toHaveLength(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('preserves all four exact legacy error sentences across stable IPC serialization and returns [] for keywords', async () => {
      const cases: readonly [
        CoreIntegrationLinearIssuesSearchErrorCode,
        string,
      ][] = [
        [
          'core.integration.notAuthenticated',
          'Connect Linear to look up this issue.',
        ],
        [
          'core.integration.linear.unauthorized',
          'Reconnect Linear to look up this issue.',
        ],
        [
          'core.integration.linear.rateLimited',
          'Linear is rate limiting requests. Try again shortly.',
        ],
        [
          'core.integration.linear.unreachable',
          'Couldn’t reach Linear. Try again.',
        ],
      ];

      for (const [code, message] of cases) {
        expect(
          preservesLegacyErrorText(
            'settings:search-linear-issues',
            `Error: ${message}`,
          ),
        ).toBe(true);

        const client = makeClient(() => Promise.reject(daemonError(code)));
        await expect(
          searchLinearIssuesInDaemon('CAN-123', {
            client: () => Promise.resolve(client),
            isLatched: () => false,
            isEgressBlocked: () => Promise.resolve(false),
            isGuardedEgress: () => false,
            resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
            hasCurrentStoredToken: () => Promise.resolve(false),
            platform: () => 'linux',
          }),
        ).rejects.toThrow(message);

        await expect(
          searchLinearIssuesInDaemon('auth', {
            client: () => Promise.resolve(client),
            isLatched: () => false,
            isEgressBlocked: () => Promise.resolve(false),
            isGuardedEgress: () => false,
            resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
            hasCurrentStoredToken: () => Promise.resolve(false),
            platform: () => 'linux',
          }),
        ).resolves.toEqual([]);
      }
    });

    it('refuses cleanly without main fallback when daemon is latched, unadvertising after owner adoption, or invalid query', async () => {
      expect(await searchLinearIssuesInDaemon('   ')).toEqual([]);
      expect(await searchLinearIssuesInDaemon(null)).toEqual([]);

      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          isLatched: () => true,
          isEgressBlocked: () => Promise.resolve(false),
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');

      const unoffered = makeClient(
        () => Promise.resolve({ issues: [] }),
        false,
      );
      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          client: () => Promise.resolve(unoffered),
          adoptOwner: () => Promise.resolve(false),
          isLatched: () => false,
          isEgressBlocked: () => Promise.resolve(false),
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
    });
  });
}
