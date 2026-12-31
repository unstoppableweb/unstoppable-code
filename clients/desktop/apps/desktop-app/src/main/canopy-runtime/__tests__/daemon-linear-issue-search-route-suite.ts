import {
  createCanopyDispatcher,
  createInProcessCanopyClient,
} from '@canopy/core-runtime';
import { LINEAR_GRAPHQL_ENDPOINT } from '@canopy/core-runtime/node/linear';
import {
  CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  type CoreIntegrationLinearCredentialCheckParams,
  type CoreIntegrationLinearCredentialCheckResult,
  type CoreIntegrationLinearIssuesSearchErrorCode,
  type CoreIntegrationLinearIssuesSearchParams,
  type CoreIntegrationLinearIssuesSearchResult,
} from '@canopy/protocol/canopy-core';
import {
  checkStoredLinearTokenInDaemon,
  DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS,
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
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import { validateStoredLinearTokenForIpc } from '../linear-integration-dispatch';
import {
  readLinearCredentialPresenceOnDaemon,
  readLinearTokenForExecutionOnDaemon,
} from '../daemon-linear-token-route';

const QUERY = 'core.integration.linear.issues.search';
const CHECK = 'core.integration.linear.credential.check';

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

function makeCheckClient(
  onQuery: (
    params: CoreIntegrationLinearCredentialCheckParams,
    options?: QueryCallOptions,
  ) => Promise<CoreIntegrationLinearCredentialCheckResult>,
  offered = true,
): LinearIssueSearchClient {
  return {
    manifest: { has: (_kind, name) => offered && name === CHECK },
    query: ((
      name: string,
      params: CoreIntegrationLinearCredentialCheckParams,
      options?: QueryCallOptions,
    ) => {
      if (name !== CHECK) throw new Error(`unexpected ${name}`);
      return onQuery(params, options);
    }) as unknown as LinearIssueSearchClient['query'],
  };
}

const OPEN_ROUTE: LinearIssueSearchRoute = {
  isLatched: () => false,
  isEgressBlocked: () => Promise.resolve(false),
  isGuardedEgress: () => false,
  resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
  platform: () => 'darwin',
};

const POOL_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:linear-issue-search',
  authorityId: 'local',
  interfaceKind: 'desktop' as const,
  grants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
};

/** What one attach of a fake daemon offers and answers. */
interface FakePooledDaemon {
  readonly offers: (name: string) => boolean;
  readonly query: (
    name: string,
    options?: QueryCallOptions,
  ) => Promise<unknown>;
}

/** The real connection pool over fake daemons, one `attachDaemon()` per attach. */
function createFakeDaemonPool(attachDaemon: () => FakePooledDaemon): {
  readonly connections: ReturnType<
    typeof createElectronDaemonConnectionService<ElectronDaemonClient>
  >;
  readonly attaches: () => number;
} {
  let attachCalls = 0;
  const connections =
    createElectronDaemonConnectionService<ElectronDaemonClient>({
      enabled: true,
      authorityId: 'local',
      cleanupTimeoutMs: 1_000,
      attach: (signal) => {
        signal.throwIfAborted();
        attachCalls += 1;
        const daemon = attachDaemon();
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
            has: (_kind: string, name: string): boolean => daemon.offers(name),
          },
          query: (name: string, _params: unknown, options?: QueryCallOptions) =>
            daemon.query(name, options),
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
  return { connections, attaches: () => attachCalls };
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
      let observedCheckDeadlineAt: string | undefined;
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
            'core.integration.linear.credential.check': (
              _params: CoreIntegrationLinearCredentialCheckParams,
              context: {
                readonly metadata: { readonly deadlineAt?: string };
              },
            ): Promise<CoreIntegrationLinearCredentialCheckResult> => {
              observedCheckDeadlineAt = context.metadata.deadlineAt;
              return Promise.resolve({ valid: true, displayName: 'Ada' });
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

      // CAN-10582: the saved-key check crosses the same binding.
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () =>
            Promise.resolve({
              manifest: { has: (_kind, name) => name === CHECK },
              query: ((
                name: 'core.integration.linear.credential.check',
                params: CoreIntegrationLinearCredentialCheckParams,
                options?: QueryCallOptions,
              ) =>
                realClient.query(
                  name,
                  params,
                  options,
                )) as unknown as LinearIssueSearchClient['query'],
            }),
        }),
      ).resolves.toEqual({ valid: true, displayName: 'Ada' });
      expect(Number.isFinite(Date.parse(observedCheckDeadlineAt ?? ''))).toBe(
        true,
      );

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
      let adoptCalls = 0;
      const poolOwner = new AbortController();
      const { connections, attaches } = createFakeDaemonPool(() => {
        const offered = adopted;
        return {
          offers: (name): boolean => offered && name === QUERY,
          query: (name): Promise<unknown> => {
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
        };
      });
      const caller = POOL_CALLER;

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
        expect(attaches()).toBe(2);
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

  describe('Saved Linear token check daemon route (CAN-10582)', () => {
    it('sends only the endpoint guards and wire deadline, and returns the verdict', async () => {
      const seen: {
        params: CoreIntegrationLinearCredentialCheckParams;
        deadlineAt: string | undefined;
      }[] = [];
      const client = makeCheckClient((params, options) => {
        seen.push({ params, deadlineAt: options?.metadata?.deadlineAt });
        return Promise.resolve({ valid: true, displayName: 'Ada' });
      });
      const before = Date.now();
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          isGuardedEgress: () => true,
          client: () => Promise.resolve(client),
        }),
      ).resolves.toEqual({ valid: true, displayName: 'Ada' });
      expect(seen.map((entry) => entry.params)).toEqual([
        {
          expectedEndpoint: LINEAR_GRAPHQL_ENDPOINT,
          requireGuardedEgress: true,
        },
      ]);
      const deadline = Date.parse(seen[0]?.deadlineAt ?? '');
      expect(deadline - before).toBeGreaterThanOrEqual(
        DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS - 1_000,
      );
      expect(DAEMON_LINEAR_CREDENTIAL_CHECK_DEADLINE_MS).toBeGreaterThan(
        20_000,
      );
    });

    it('seeds once on a stale mirror or a restored local key, and never for a key that is not saved', async () => {
      let attempts = 0;
      let seeds = 0;
      const seed = (): Promise<void> => {
        seeds += 1;
        return Promise.resolve();
      };
      const staleThenValid = makeCheckClient(() => {
        attempts += 1;
        return attempts === 1
          ? Promise.reject(
              daemonError('core.integration.linear.credentialStale'),
            )
          : Promise.resolve({ valid: true });
      });
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () => Promise.resolve(staleThenValid),
          seed,
        }),
      ).resolves.toEqual({ valid: true });
      expect([attempts, seeds]).toEqual([2, 1]);

      attempts = 0;
      seeds = 0;
      const alwaysStale = makeCheckClient(() => {
        attempts += 1;
        return Promise.reject(
          daemonError('core.integration.linear.credentialStale'),
        );
      });
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () => Promise.resolve(alwaysStale),
          seed,
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });
      expect([attempts, seeds]).toEqual([2, 1]);

      // Nothing saved is a result: not signed in, with no seed unless main's
      // store holds a key the mirror lacks.
      attempts = 0;
      seeds = 0;
      const absent: CoreIntegrationLinearCredentialCheckResult = {
        valid: false,
        errorKind: 'absent',
      };
      const notSaved = makeCheckClient(() => {
        attempts += 1;
        return Promise.resolve(absent);
      });
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () => Promise.resolve(notSaved),
          hasCurrentStoredToken: () => Promise.resolve(false),
          seed,
        }),
      ).resolves.toEqual(absent);
      expect([attempts, seeds]).toEqual([1, 0]);

      attempts = 0;
      const unseeded = makeCheckClient(() => {
        attempts += 1;
        return Promise.resolve(
          attempts === 1 ? absent : { valid: true, displayName: 'Ada' },
        );
      });
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () => Promise.resolve(unseeded),
          hasCurrentStoredToken: () => Promise.resolve(true),
          seed,
        }),
      ).resolves.toEqual({ valid: true, displayName: 'Ada' });
      expect([attempts, seeds]).toEqual([2, 1]);

      // Once only: still absent after the seed answers absent.
      attempts = 0;
      seeds = 0;
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () => Promise.resolve(notSaved),
          hasCurrentStoredToken: () => Promise.resolve(true),
          seed,
        }),
      ).resolves.toEqual(absent);
      expect([attempts, seeds]).toEqual([2, 1]);

      // Egress closing during the seed stops the retry.
      attempts = 0;
      seeds = 0;
      let blocked = false;
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          isEgressBlocked: () => Promise.resolve(blocked),
          client: () => Promise.resolve(alwaysStale),
          seed: () => {
            seeds += 1;
            blocked = true;
            return Promise.resolve();
          },
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });
      expect([attempts, seeds]).toEqual([1, 1]);
    });

    it('adopts the owner when the daemon lacks the check, and answers unreachable without attaching when it cannot reach the daemon', async () => {
      let adoptions = 0;
      let acquires = 0;
      const old = makeCheckClient(
        () => Promise.resolve({ valid: true }),
        false,
      );
      const fresh = makeCheckClient(() =>
        Promise.resolve({ valid: true, displayName: 'Ada' }),
      );
      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: (options?: LinearIssueSearchAcquireOptions) => {
            acquires += 1;
            return Promise.resolve(options?.reprobe ? fresh : old);
          },
          adoptOwner: () => {
            adoptions += 1;
            return Promise.resolve(true);
          },
        }),
      ).resolves.toEqual({ valid: true, displayName: 'Ada' });
      expect([adoptions, acquires]).toEqual([1, 2]);

      await expect(
        checkStoredLinearTokenInDaemon({
          ...OPEN_ROUTE,
          client: () => Promise.resolve(old),
          adoptOwner: () => Promise.resolve(false),
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });

      const refusals: LinearIssueSearchRoute[] = [
        { ...OPEN_ROUTE, isLatched: () => true },
        { ...OPEN_ROUTE, isEgressBlocked: () => Promise.resolve(true) },
        { ...OPEN_ROUTE, resolveEndpoint: () => null },
        { ...OPEN_ROUTE, platform: () => null },
      ];
      for (const route of refusals) {
        let attached = 0;
        await expect(
          checkStoredLinearTokenInDaemon({
            ...route,
            client: () => {
              attached += 1;
              return Promise.resolve(fresh);
            },
          }),
        ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });
        expect(attached).toBe(0);
      }
    });

    it('never cancels a search in flight, or a concurrent check, on the shared session when an older daemon lacks the check', async () => {
      let adopted = false;
      let releaseSearch = (): void => undefined;
      let searchStarted = (): void => undefined;
      const searching = new Promise<void>((resolve) => {
        searchStarted = resolve;
      });
      const { connections, attaches } = createFakeDaemonPool(() => {
        // Only a daemon attached after adoption offers the check.
        const offersCheck = adopted;
        return {
          offers: (name): boolean =>
            name === QUERY || (offersCheck && name === CHECK),
          query: (name, options): Promise<unknown> => {
            if (name === CHECK && offersCheck) {
              return Promise.resolve({ valid: true, displayName: 'Ada' });
            }
            if (name !== QUERY) {
              return Promise.reject(new Error(`unexpected ${name}`));
            }
            return new Promise((resolve, reject) => {
              options?.signal?.addEventListener(
                'abort',
                () => reject(new Error('search cancelled')),
                { once: true },
              );
              releaseSearch = (): void =>
                resolve({
                  issues: [
                    {
                      id: 'issue-in-flight',
                      identifier: 'CAN-9905',
                      title: 'Search in flight',
                      description: null,
                      url: 'https://linear.app/acme/issue/CAN-9905',
                      priority: 1,
                      priorityLabel: 'Urgent',
                      branchName: 'can-9905',
                    },
                  ],
                });
              searchStarted();
            });
          },
        };
      });
      let idleWaits = 0;
      let checksWaiting = (): void => undefined;
      const waiting = new Promise<void>((resolve) => {
        checksWaiting = resolve;
      });
      // Every operation reaches the pool through production's own route owners.
      const pooled: LinearIssueSearchRoute = {
        ...OPEN_ROUTE,
        session: (getOptions, routeOwner) =>
          connections.get(POOL_CALLER, routeOwner, getOptions),
        waitIdle: (refusal, signal) => {
          idleWaits += 1;
          if (idleWaits === 2) checksWaiting();
          return connections.idle?.(refusal, signal) ?? Promise.resolve(false);
        },
        adoptOwner: () => {
          adopted = true;
          return Promise.resolve(true);
        },
      };

      try {
        const search = searchLinearIssuesInDaemon('CAN-9905', pooled);
        await searching;
        // Two windows check at once, as after a key write, each holding its
        // first session before either finds the check missing.
        let firstSessions = 0;
        let bothAttached = (): void => undefined;
        const attached = new Promise<void>((resolve) => {
          bothAttached = resolve;
        });
        const checkRoute: LinearIssueSearchRoute = {
          ...pooled,
          session: async (getOptions, routeOwner) => {
            const session = await connections.get(
              POOL_CALLER,
              routeOwner,
              getOptions,
            );
            if (getOptions === undefined) {
              firstSessions += 1;
              if (firstSessions === 2) bothAttached();
              await attached;
            }
            return session;
          },
        };
        const first = checkStoredLinearTokenInDaemon(checkRoute);
        const second = checkStoredLinearTokenInDaemon(checkRoute);
        // Both checks adopt, then wait for the busy shared session to idle;
        // a check that settles first ends the wait instead.
        await Promise.race([
          waiting,
          search.catch(() => undefined),
          first,
          second,
        ]);
        releaseSearch();

        await expect(search).resolves.toEqual([
          expect.objectContaining({ id: 'issue-in-flight' }),
        ]);
        // The shared session is replaced once, after the search settled.
        await expect(Promise.all([first, second])).resolves.toEqual([
          { valid: true, displayName: 'Ada' },
          { valid: true, displayName: 'Ada' },
        ]);
        expect([idleWaits, attaches()]).toEqual([2, 2]);
      } finally {
        await connections.dispose();
      }
    });

    it('projects the saved-key verdict for settings:validate-linear-token and refuses Remote Control callers', async () => {
      const local = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main',
        authorityId: 'local',
        interfaceKind: 'desktop' as const,
        grants: [],
      };
      const notSignedIn = {
        authenticated: false,
        displayName: null,
        error: null,
      };
      let checks = 0;
      const answer =
        (
          verdict: CoreIntegrationLinearCredentialCheckResult,
        ): (() => Promise<CoreIntegrationLinearCredentialCheckResult>) =>
        () => {
          checks += 1;
          return Promise.resolve(verdict);
        };

      await expect(
        validateStoredLinearTokenForIpc(
          remoteBridgeCaller({ controllerDeviceId: 'phone', bridgeId: 3 }, []),
          answer({ valid: true, displayName: 'Ada' }),
        ),
      ).resolves.toEqual(notSignedIn);
      expect(checks).toBe(0);

      await expect(
        validateStoredLinearTokenForIpc(
          local,
          answer({ valid: false, errorKind: 'absent' }),
        ),
      ).resolves.toEqual(notSignedIn);
      await expect(
        validateStoredLinearTokenForIpc(
          local,
          answer({ valid: true, displayName: 'Ada' }),
        ),
      ).resolves.toEqual({
        authenticated: true,
        displayName: 'Ada',
        error: null,
      });
      await expect(
        validateStoredLinearTokenForIpc(local, answer({ valid: true })),
      ).resolves.toEqual({ authenticated: true, displayName: '', error: null });
      await expect(
        validateStoredLinearTokenForIpc(
          local,
          answer({ valid: false, errorKind: 'unauthorized' }),
        ),
      ).resolves.toEqual({
        authenticated: false,
        displayName: null,
        error: 'Invalid API key or unable to reach Linear.',
      });
      await expect(
        validateStoredLinearTokenForIpc(
          local,
          answer({ valid: false, errorKind: 'unreachable' }),
        ),
      ).resolves.toEqual({
        authenticated: false,
        displayName: null,
        error: 'Couldn’t reach Linear.',
      });
      await expect(
        validateStoredLinearTokenForIpc(local, () =>
          Promise.reject(new Error('lost')),
        ),
      ).resolves.toEqual({
        authenticated: false,
        displayName: null,
        error: 'Couldn’t reach Linear.',
      });
      expect(checks).toBe(5);
    });
  });

  // CAN-10593 (L-3): main's side of owned custody, compiled off
  // (LINEAR_TOKEN_OWNED_CUSTODY) and exercised here through its seams.
  describe('Linear key owned custody daemon route (CAN-10593)', () => {
    const PRESENCE = 'core.integration.linear.credential.presence';
    const READ = 'core.vault.executionSecret.read';
    const PEER_ROUTE: LinearIssueSearchRoute = {
      isLatched: () => false,
      platform: () => 'darwin',
    };
    function peerClient(
      answer: (name: string, params: unknown) => Promise<unknown>,
      offered: readonly string[] = [PRESENCE, READ],
    ): LinearIssueSearchClient {
      return {
        manifest: { has: (_kind, name) => offered.includes(name) },
        query: ((name: string, params: unknown) =>
          answer(name, params)) as unknown as LinearIssueSearchClient['query'],
      };
    }

    it('never probes the legacy file or seeds when the vault says nothing is saved', async () => {
      let probes = 0;
      let seeds = 0;
      const owned: LinearIssueSearchRoute = {
        ...OPEN_ROUTE,
        ownedCustody: true,
        hasCurrentStoredToken: () => {
          probes += 1;
          return Promise.resolve(true);
        },
        seed: () => {
          seeds += 1;
          return Promise.resolve();
        },
      };
      let searches = 0;
      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          ...owned,
          client: () =>
            Promise.resolve(
              makeClient(() => {
                searches += 1;
                return Promise.reject(
                  daemonError('core.integration.notAuthenticated'),
                );
              }),
            ),
        }),
      ).rejects.toThrow('Connect Linear to look up this issue.');
      let checks = 0;
      await expect(
        checkStoredLinearTokenInDaemon({
          ...owned,
          client: () =>
            Promise.resolve(
              makeCheckClient(() => {
                checks += 1;
                return Promise.resolve({ valid: false, errorKind: 'absent' });
              }),
            ),
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'absent' });
      expect([searches, checks, probes, seeds]).toEqual([1, 1, 0, 0]);
    });

    it('retries a stale answer once on the daemon alone, rechecking egress, with no seed or legacy file read', async () => {
      let probes = 0;
      let seeds = 0;
      let egressChecks = 0;
      const owned: LinearIssueSearchRoute = {
        ...OPEN_ROUTE,
        ownedCustody: true,
        isEgressBlocked: () => {
          egressChecks += 1;
          return Promise.resolve(false);
        },
        hasCurrentStoredToken: () => {
          probes += 1;
          return Promise.resolve(true);
        },
        seed: () => {
          seeds += 1;
          return Promise.resolve();
        },
      };
      const stale = (): Error =>
        daemonError('core.integration.linear.credentialStale');
      let checks = 0;
      await expect(
        checkStoredLinearTokenInDaemon({
          ...owned,
          client: () =>
            Promise.resolve(
              makeCheckClient(() => {
                checks += 1;
                return checks === 1
                  ? Promise.reject(stale())
                  : Promise.resolve({ valid: true, displayName: 'Ada' });
              }),
            ),
        }),
      ).resolves.toEqual({ valid: true, displayName: 'Ada' });
      expect([checks, egressChecks, probes, seeds]).toEqual([2, 2, 0, 0]);

      let searches = 0;
      egressChecks = 0;
      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          ...owned,
          client: () =>
            Promise.resolve(
              makeClient(() => {
                searches += 1;
                return Promise.reject(stale());
              }),
            ),
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
      // One retry only: a second stale answer is final.
      expect([searches, egressChecks, probes, seeds]).toEqual([2, 2, 0, 0]);

      // Egress blocked before the retry: it is never sent.
      checks = 0;
      egressChecks = 0;
      await expect(
        checkStoredLinearTokenInDaemon({
          ...owned,
          isEgressBlocked: () => {
            egressChecks += 1;
            return Promise.resolve(egressChecks > 1);
          },
          client: () =>
            Promise.resolve(
              makeCheckClient(() => {
                checks += 1;
                return Promise.reject(stale());
              }),
            ),
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });
      expect([checks, egressChecks, probes, seeds]).toEqual([1, 2, 0, 0]);
    });

    it('settings:load-linear-token reads core.integration.linear.credential.presence on the peer session, adopting the owner once, and reads unreadable when it cannot ask or the owned copy did not answer', async () => {
      const asked: unknown[] = [];
      await expect(
        readLinearCredentialPresenceOnDaemon({
          ...PEER_ROUTE,
          client: () =>
            Promise.resolve(
              peerClient((name, params) => {
                asked.push([name, params]);
                return Promise.resolve({ state: 'stored', custody: 'owned' });
              }),
            ),
        }),
      ).resolves.toBe('stored');
      expect(asked).toEqual([[PRESENCE, {}]]);
      let adoptions = 0;
      await expect(
        readLinearCredentialPresenceOnDaemon({
          ...PEER_ROUTE,
          client: (options?: LinearIssueSearchAcquireOptions) =>
            Promise.resolve(
              peerClient(
                () => Promise.resolve({ state: 'absent', custody: 'owned' }),
                options?.reprobe ? [PRESENCE] : [],
              ),
            ),
          adoptOwner: () => {
            adoptions += 1;
            return Promise.resolve(true);
          },
        }),
      ).resolves.toBe('absent');
      expect(adoptions).toBe(1);
      // Only an owned row echoes custody: a mirror-only daemon's answer (an
      // older build's) may say stored, then refuse the q-10 read.
      for (const state of ['stored', 'absent'])
        await expect(
          readLinearCredentialPresenceOnDaemon({
            ...PEER_ROUTE,
            client: () =>
              Promise.resolve(peerClient(() => Promise.resolve({ state }))),
          }),
        ).resolves.toBe('unreadable');
      for (const route of [
        { ...PEER_ROUTE, isLatched: (): boolean => true },
        { ...PEER_ROUTE, platform: (): null => null },
      ]) {
        let attached = 0;
        await expect(
          readLinearCredentialPresenceOnDaemon({
            ...route,
            client: () => {
              attached += 1;
              return Promise.reject(new Error('unexpected'));
            },
          }),
        ).resolves.toBe('unreadable');
        expect(attached).toBe(0);
      }
      await expect(
        readLinearCredentialPresenceOnDaemon({
          ...PEER_ROUTE,
          client: () =>
            Promise.resolve(peerClient(() => Promise.reject(new Error('x')))),
        }),
      ).resolves.toBe('unreadable');
    });

    it('reads the key for a pipeline over q-10 only, never caching it, and throws on a refusal', async () => {
      const sent: unknown[] = [];
      let answer: () => Promise<unknown> = () =>
        Promise.resolve({ reads: [{ status: 'ok', value: 'lin_api_owned' }] });
      const route: LinearIssueSearchRoute = {
        ...PEER_ROUTE,
        client: () =>
          Promise.resolve(
            peerClient((name, params) => {
              sent.push([name, params]);
              return answer();
            }),
          ),
      };
      await expect(
        readLinearTokenForExecutionOnDaemon(undefined, route),
      ).resolves.toEqual({ status: 'ok', value: 'lin_api_owned' });
      await expect(
        readLinearTokenForExecutionOnDaemon(undefined, route),
      ).resolves.toEqual({ status: 'ok', value: 'lin_api_owned' });
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual([
        READ,
        {
          purpose: 'pipeline.execution',
          key: expect.stringMatching(/^[0-9a-f-]{36}$/) as unknown,
          sources: [{ kind: 'integration-token', provider: 'linear' }],
        },
      ]);
      answer = (): Promise<unknown> =>
        Promise.resolve({ reads: [{ status: 'missing' }] });
      await expect(
        readLinearTokenForExecutionOnDaemon(undefined, route),
      ).resolves.toEqual({ status: 'missing' });
      for (const refusal of [
        (): Promise<unknown> => Promise.reject(new Error('custodyLegacy')),
        (): Promise<unknown> => Promise.resolve({ reads: [] }),
      ]) {
        answer = refusal;
        await expect(
          readLinearTokenForExecutionOnDaemon(undefined, route),
        ).rejects.toThrow();
      }
      await expect(
        readLinearTokenForExecutionOnDaemon(undefined, {
          ...route,
          isLatched: () => true,
        }),
      ).rejects.toThrow();
    });

    it('ends the q-10 read when the run is cancelled, releasing its route handle, and never sends it for a run already cancelled', async () => {
      const cancelled = new AbortController();
      cancelled.abort(new Error('run cancelled'));
      let attached = 0;
      await expect(
        readLinearTokenForExecutionOnDaemon(cancelled.signal, {
          ...PEER_ROUTE,
          client: () => {
            attached += 1;
            return Promise.reject(new Error('unexpected'));
          },
        }),
      ).rejects.toThrow('run cancelled');
      expect(attached).toBe(0);

      // A read the daemon never answers ends with the run, not the deadline.
      const run = new AbortController();
      let owner: AbortSignal | undefined;
      let querySignal: AbortSignal | undefined;
      let sent = (): void => undefined;
      const querySent = new Promise<void>((resolve) => {
        sent = resolve;
      });
      const read = readLinearTokenForExecutionOnDaemon(run.signal, {
        ...PEER_ROUTE,
        deadlineMs: 60_000,
        session: (_options, routeOwner) => {
          owner = routeOwner;
          return Promise.resolve({
            client: {
              manifest: { has: (_kind, name) => name === READ },
              query: (
                _name: string,
                _params: unknown,
                options?: QueryCallOptions,
              ) => {
                querySignal = options?.signal;
                sent();
                return new Promise<never>(() => undefined);
              },
            },
          });
        },
      });
      await querySent;
      expect(owner?.aborted).toBe(false);
      run.abort(new Error('run cancelled'));
      await expect(read).rejects.toThrow('run cancelled');
      expect(querySignal?.aborted).toBe(true);
      expect(owner?.aborted).toBe(true);
    });
  });
}
