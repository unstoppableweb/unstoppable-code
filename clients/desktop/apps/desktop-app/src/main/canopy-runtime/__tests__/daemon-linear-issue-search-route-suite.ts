import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  createInProcessCanopyClient,
} from '@canopy/core-runtime';
import {
  createOwnedLinearCredentialModule,
  type VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import type {
  CanopyClientError,
  decodeCanopyClientResponseError,
} from '@canopy/core-client';
import { buildAppErrorPostHogProperties } from '@canopy/desktop-instrumentation';
import type * as DesktopInstrumentationNode from '@canopy/desktop-instrumentation/node';
import {
  appErrorException,
  createAppErrorHandler,
  type AppErrorHandler,
} from '@canopy/protocol/app-errors';
import { LINEAR_GRAPHQL_ENDPOINT } from '@canopy/core-runtime/node/linear';
import {
  CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS,
  CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT,
  encodeCanopyError,
  LINEAR_CREDENTIAL_WRITE_GRANT,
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
  saveLinearTokenOnDaemon,
  readLinearTokenForExecutionOnDaemon,
} from '../daemon-linear-token-route';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';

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

    it('rechecks desktop egress before retry and preserves the same wire deadlineAt across the stale retry', async () => {
      const deadlines: (string | undefined)[] = [];
      let attempts = 0;
      let egressChecks = 0;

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
              title: 'Retried after stale',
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
        isEgressBlocked: () => {
          egressChecks += 1;
          return Promise.resolve(false);
        },
        isGuardedEgress: () => false,
        resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
        platform: () => 'darwin',
      });

      expect(attempts).toBe(2);
      expect(egressChecks).toBe(2);
      expect(deadlines[0]).toBeDefined();
      expect(deadlines[1]).toBe(deadlines[0]);
      expect(issues.map((issue) => issue.identifier)).toEqual(['CAN-77']);

      // If desktop egress blocks before the retry, the retry must NOT be dispatched
      attempts = 0;
      egressChecks = 0;
      await expect(
        searchLinearIssuesInDaemon('CAN-77', {
          client: () => Promise.resolve(client),
          isLatched: () => false,
          isEgressBlocked: () => {
            egressChecks += 1;
            return Promise.resolve(egressChecks > 1);
          },
          isGuardedEgress: () => true,
          resolveEndpoint: () => LINEAR_GRAPHQL_ENDPOINT,
          platform: () => 'darwin',
        }),
      ).rejects.toThrow('Couldn’t reach Linear. Try again.');
      expect(egressChecks).toBe(2);
      expect(attempts).toBe(1);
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

    it.each(['darwin', 'linux', 'win32'] as const)(
      'settings:save-linear-token sends a single peer instruction per Linear save or clear on %s and never replays a lost reply',
      async (platform) => {
        const sends: string[] = [];
        const save = 'core.integration.linear.credential.save';
        const client: LinearIssueSearchClient = {
          ...peerClient(
            () => Promise.reject(new Error('unexpected query')),
            [save],
          ),
          instruction: (name, { secret }, options) => {
            expect(name).toBe(save);
            expect(options.metadata.idempotencyKey).toBeTruthy();
            expect(options.metadata.deadlineAt).toBeTruthy();
            sends.push(secret);
            if (secret === 'lost') return Promise.reject(new Error('lost'));
            return Promise.resolve({ configured: Boolean(secret) });
          },
        };
        const route: LinearIssueSearchRoute = {
          ...PEER_ROUTE,
          platform: () => platform,
          client: () => Promise.resolve(client),
        };
        await saveLinearTokenOnDaemon('  value  ', route);
        await saveLinearTokenOnDaemon('   ', route);
        await expect(saveLinearTokenOnDaemon('lost', route)).rejects.toThrow(
          'lost',
        );
        expect(sends).toEqual(['value', '', 'lost']);
      },
    );

    // CAN-10688: the handler the app registers for settings:save-linear-token,
    // over main's own daemon access. Whatever stops the daemon save, it shows
    // the existing generic failure and reports it; nothing reports a save the
    // daemon never confirmed.
    describe('settings:save-linear-token registered handler (CAN-10688)', () => {
      const SAVE = 'core.integration.linear.credential.save';
      const MOCKED = [
        '../electron-daemon-access',
        '../electron-daemon-owner',
        '@canopy/core-platform',
        '@canopy/desktop-instrumentation/node',
        '../../observability/secure-storage-failure-reporter',
        '../../lib/github-pat-env',
        '../../ipc/register',
      ];
      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => unknown
      >();
      // Main's daemon attach: the files context, then the pooled session.
      const filesContext = jest.fn<Promise<{ authorityId: string }>, []>();
      const attach = jest.fn<
        Promise<{ client: LinearIssueSearchClient }>,
        [unknown, unknown, unknown]
      >();
      const adoptOwner = jest.fn<Promise<unknown>, [unknown]>();
      // The value main reports, its context and the report the handler made.
      const reported = jest.fn<void, [unknown, unknown, unknown]>();
      // Built as createMainAppErrorHandler builds main's. The sink keeps what
      // captureMainAppError (not exported) sends, from the same two builders:
      // the app error properties and the exception. Its gates and caps aren't
      // run, and it always builds the exception, so it can only keep more.
      const emitted: string[] = [];
      const appErrorHandler = (): AppErrorHandler =>
        createAppErrorHandler({
          host: 'main',
          appVersion: 'test',
          sinks: [],
          diagnosticSink: (record, frames) => {
            const exception = appErrorException(record, frames);
            emitted.push(
              JSON.stringify([
                buildAppErrorPostHogProperties(record),
                exception.name,
                exception.message,
                exception.stack,
              ]),
            );
          },
          scheduler: { schedule: () => () => undefined },
        });
      let appErrors = appErrorHandler();
      let decodeResponseError:
        | typeof decodeCanopyClientResponseError
        | undefined;
      const storageReported = jest.fn<void, [unknown, unknown]>();
      let latched = false;
      let latchSpy: jest.SpyInstance | undefined;
      let supportedHost = true;
      let answer: (secret: string) => Promise<{ configured: boolean }> = (
        secret,
      ) => Promise.resolve({ configured: Boolean(secret) });
      const sends: string[] = [];
      const daemon = (
        offered: readonly string[] = [SAVE],
        instructions = true,
      ): LinearIssueSearchClient => ({
        ...peerClient(
          () => Promise.reject(new Error('unexpected query')),
          offered,
        ),
        ...(instructions
          ? {
              instruction: (
                _name: typeof SAVE,
                { secret }: { secret: string },
              ): Promise<{ configured: boolean }> => {
                sends.push(secret);
                return answer(secret);
              },
            }
          : {}),
      });

      beforeAll(async () => {
        jest.doMock('../electron-daemon-access', () => ({
          ...jest.requireActual<object>('../electron-daemon-access'),
          getElectronDaemonFilesContext: (): Promise<{ authorityId: string }> =>
            filesContext(),
          getElectronDaemonConnections: (): {
            get: (...args: [unknown, unknown, unknown]) => unknown;
          } => ({
            get: (
              caller: unknown,
              owner: unknown,
              options: unknown,
            ): Promise<{ client: LinearIssueSearchClient }> =>
              attach(caller, owner, options),
          }),
        }));
        jest.doMock('../electron-daemon-owner', () => ({
          ...jest.requireActual<object>('../electron-daemon-owner'),
          getDaemonOwnerSession: (options: unknown): Promise<unknown> =>
            adoptOwner(options),
        }));
        jest.doMock('@canopy/core-platform', () => ({
          ...jest.requireActual<object>('@canopy/core-platform'),
          hostPlatformOperatingSystem: (): string => {
            if (!supportedHost) throw new Error('Unsupported host.');
            return 'darwin';
          },
        }));
        jest.doMock('@canopy/desktop-instrumentation/node', () => {
          const actual = jest.requireActual<typeof DesktopInstrumentationNode>(
            '@canopy/desktop-instrumentation/node',
          );
          return {
            ...actual,
            reportMainAppError: (
              ...args: Parameters<typeof actual.reportMainAppError>
            ): ReturnType<typeof actual.reportMainAppError> => {
              const report = appErrors.report(...args);
              reported(args[0], args[1], report);
              return report;
            },
          };
        });
        jest.doMock(
          '../../observability/secure-storage-failure-reporter',
          () => ({
            ...jest.requireActual<object>(
              '../../observability/secure-storage-failure-reporter',
            ),
            reportSecureStorageFailure: (
              store: unknown,
              failure: unknown,
            ): void => storageReported(store, failure),
          }),
        );
        jest.doMock('../../lib/github-pat-env', () => ({
          ...jest.requireActual<object>('../../lib/github-pat-env'),
          initializeGitHubPatEnvRuntime: (): void => undefined,
        }));
        jest.doMock('../../ipc/register', () => ({
          registerIpcHandler: (
            channel: string,
            handler: (event: unknown, ...args: unknown[]) => unknown,
          ): void => {
            handlers.set(channel, handler);
          },
        }));
        await jest.isolateModulesAsync(async () => {
          // The socket client's error class, as the handler's modules see it.
          ({ decodeCanopyClientResponseError: decodeResponseError } =
            await import('@canopy/core-client'));
          const { getElectronDaemonHealth } =
            await import('../electron-daemon-health');
          latchSpy = jest
            .spyOn(getElectronDaemonHealth(), 'isLatched')
            .mockImplementation(() => latched);
          const { registerSettingsHandlers } =
            await import('../../ipc/settings');
          registerSettingsHandlers({
            dispatcher: createCanopyDispatcher({
              profile: 'core',
              definitions: { queries: {}, instructions: {}, streams: {} },
              handlers: { queries: {}, instructions: {}, streams: {} },
            }),
            resolveCaller: () => {
              throw new Error('The Linear key save needs no caller.');
            },
          });
        });
      });
      afterAll(() => {
        latchSpy?.mockRestore();
        for (const path of MOCKED) jest.dontMock(path);
      });
      beforeEach(() => {
        latched = false;
        supportedHost = true;
        answer = (secret): Promise<{ configured: boolean }> =>
          Promise.resolve({ configured: Boolean(secret) });
        sends.length = 0;
        filesContext.mockReset().mockResolvedValue({ authorityId: 'local' });
        attach.mockReset().mockResolvedValue({ client: daemon() });
        adoptOwner
          .mockReset()
          .mockRejectedValue(new Error('No surviving daemon owner.'));
        reported.mockReset();
        storageReported.mockReset();
      });

      async function settingsSave(token: string): Promise<unknown> {
        const handler = handlers.get(IPC_CHANNELS.settingsSaveLinearToken);
        if (!handler) throw new Error('Missing Linear key save handler.');
        return await handler({ sender: { id: 1 } }, token);
      }
      const GENERIC = { success: false, error: "Couldn't save credentials." };
      const KEY = 'lin_api_saved';
      // The generic failure, reported once through main's reporter, whose one
      // emitted diagnostic never carries the key. `keyInCause` marks a cause
      // whose own text carries it, so that check is live.
      async function failsGenerically(
        token: string,
        keyInCause = false,
      ): Promise<void> {
        // A fresh handler: a repeat in one window folds and emits nothing.
        appErrors = appErrorHandler();
        emitted.length = 0;
        const before = reported.mock.calls.length;
        await expect(settingsSave(token)).resolves.toEqual(GENERIC);
        expect(reported.mock.calls.slice(before)).toEqual([
          [
            expect.any(Error),
            { source: 'settings.linear-token.save' },
            expect.anything(),
          ],
        ]);
        const [cause, , report] = reported.mock.calls[before] ?? [];
        expect(report).toHaveProperty('error.code');
        if (keyInCause)
          expect(cause instanceof Error ? cause.message : '').toContain(KEY);
        expect(emitted).toHaveLength(1);
        expect(emitted.join('\n')).not.toContain(KEY);
        expect(storageReported).not.toHaveBeenCalled();
      }
      type Outcome = Awaited<ReturnType<VaultFamilyAuthority['set']>>;
      // The daemon's own save handler refusing behind a vault outcome: its
      // dispatcher's payload, encoded as the control plane answers and
      // decoded as the socket client does. `message` swaps in other text.
      const refusal = async (
        secret: string,
        outcome: Outcome,
        message?: string,
      ): Promise<CanopyClientError> => {
        if (!decodeResponseError) throw new Error('Missing error decoder.');
        const write = (): Promise<Outcome> => Promise.resolve(outcome);
        const owned = createOwnedLinearCredentialModule({
          identity: { brandId: 'canopy', build: 'development' },
          authority: {
            resolve: () =>
              Promise.resolve({ kind: 'blocked', reason: 'denied' }),
            set: write,
            clear: write,
            importIfAbsent: write,
          },
          mirror: { clear: write },
        });
        const refused: unknown = await createCanopyDispatcher({
          profile: 'core',
          definitions: owned.definitions,
          handlers: owned.handlers,
        })
          .instruction(
            SAVE,
            { secret },
            {
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-main:linear-issue-search',
                authorityId: 'local',
                interfaceKind: 'desktop',
                grants: [LINEAR_CREDENTIAL_WRITE_GRANT],
              },
              metadata: { idempotencyKey: randomUUID() },
            },
          )
          .then(
            () => null,
            (error: unknown) => error,
          );
        if (!(refused instanceof CanopyOperationError))
          throw new Error('The daemon handler did not refuse.');
        return decodeResponseError(
          encodeCanopyError({
            ...refused.payload,
            ...(message !== undefined && { message }),
          }),
        );
      };

      it('saves and clears through the daemon with nothing reported', async () => {
        await expect(settingsSave('  lin_api_saved  ')).resolves.toEqual({
          success: true,
        });
        await expect(settingsSave('   ')).resolves.toEqual({ success: true });
        expect(sends).toEqual(['lin_api_saved', '']);
        expect(attach).toHaveBeenCalledTimes(2);
        expect(reported).not.toHaveBeenCalled();
        expect(storageReported).not.toHaveBeenCalled();
      });

      it('fails generically before attaching while latched or on an unsupported host', async () => {
        for (const guard of [
          (): void => {
            latched = true;
          },
          (): void => {
            supportedHost = false;
          },
        ]) {
          latched = false;
          supportedHost = true;
          guard();
          for (const token of ['lin_api_saved', '']) {
            await failsGenerically(token);
            expect(filesContext).not.toHaveBeenCalled();
            expect(attach).not.toHaveBeenCalled();
            expect(adoptOwner).not.toHaveBeenCalled();
          }
        }
        expect(sends).toEqual([]);
      });

      it('fails generically and sends nothing to an older daemon or a client without instructions', async () => {
        // An older daemon: one owner adoption that fails, never a send.
        attach.mockResolvedValue({ client: daemon([]) });
        for (const token of ['lin_api_saved', ''])
          await failsGenerically(token);
        expect(adoptOwner).toHaveBeenCalledTimes(2);
        attach.mockResolvedValue({ client: daemon([SAVE], false) });
        for (const token of ['lin_api_saved', ''])
          await failsGenerically(token);
        expect(sends).toEqual([]);
      });

      it('fails generically when main never attaches to the daemon', async () => {
        const unreachable = [
          (): void => {
            filesContext.mockRejectedValue(
              new Error('No daemon files context.'),
            );
          },
          (): void => {
            filesContext.mockResolvedValue({ authorityId: 'local' });
            attach.mockRejectedValue(new Error('The daemon is unreachable.'));
          },
        ];
        for (const fail of unreachable) {
          fail();
          for (const token of [KEY, '']) await failsGenerically(token);
        }
        expect(filesContext).toHaveBeenCalledTimes(4);
        expect(attach).toHaveBeenCalledTimes(2);
        expect(sends).toEqual([]);
      });

      it('fails generically for each daemon refusal and a reply that contradicts the request', async () => {
        const storage = { step: 'write', io: 'access_denied' } as const;
        const refusing =
          (outcome: Outcome, message?: string) =>
          async (secret: string): Promise<{ configured: boolean }> => {
            throw await refusal(secret, outcome, message);
          };
        // The decoded refusals Settings gets: only a storage one has details.
        const payload = (
          code: string,
          details?: typeof storage,
        ): Record<string, unknown> => ({
          kind: 'unavailable',
          code: `core.integration.credential.${code}`,
          message: 'Credential storage could not complete the request.',
          ...(details && { details }),
          retry: { kind: 'never' },
        });
        expect(
          (await refusal(KEY, { kind: 'blocked', reason: 'unconfirmed' }))
            .payload,
        ).toEqual(payload('writeFailed'));
        expect(
          (await refusal('', { kind: 'blocked', reason: 'unconfirmed' }))
            .payload,
        ).toEqual(payload('removeFailed'));
        for (const secret of [KEY, ''])
          expect(
            (
              await refusal(secret, {
                kind: 'blocked',
                reason: 'locked',
                storage,
              })
            ).payload,
          ).toEqual(payload('storageUnavailable', storage));
        const answers: ((
          secret: string,
        ) => Promise<{ configured: boolean }>)[] = [
          refusing({ kind: 'blocked', reason: 'unconfirmed' }),
          refusing({ kind: 'blocked', reason: 'locked', storage }),
          (secret) => Promise.resolve({ configured: !secret }),
        ];
        for (const next of answers) {
          answer = next;
          for (const token of [KEY, '']) await failsGenerically(token);
        }
        // A refusal whose own text carries the key: main's emitted
        // diagnostic still omits it.
        answer = refusing(
          { kind: 'blocked', reason: 'unconfirmed' },
          `Credential storage refused ${KEY}.`,
        );
        for (const token of [KEY, '']) await failsGenerically(token, true);
        expect(sends).toEqual([...answers, answer].flatMap(() => [KEY, '']));
      });

      // The handler's own deadline, cut to 20 ms so a silent daemon ends it.
      it('fails generically when the daemon never answers before the deadline', async () => {
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const deadlines = jest
          .spyOn(AbortSignal, 'timeout')
          .mockImplementation((ms) => timeout(Math.min(ms, 20)));
        try {
          answer = (): Promise<{ configured: boolean }> =>
            new Promise(() => undefined);
          for (const token of ['lin_api_saved', ''])
            await failsGenerically(token);
          expect(deadlines).toHaveBeenCalledTimes(2);
          expect(sends).toEqual(['lin_api_saved', '']);
        } finally {
          deadlines.mockRestore();
        }
      });
    });

    it('takes the vault’s answer as final when it says nothing is saved', async () => {
      let searches = 0;
      await expect(
        searchLinearIssuesInDaemon('CAN-123', {
          ...OPEN_ROUTE,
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
          ...OPEN_ROUTE,
          client: () =>
            Promise.resolve(
              makeCheckClient(() => {
                checks += 1;
                return Promise.resolve({ valid: false, errorKind: 'absent' });
              }),
            ),
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'absent' });
      expect([searches, checks]).toEqual([1, 1]);
    });

    it('retries a stale answer once on the daemon alone, rechecking egress', async () => {
      let egressChecks = 0;
      const owned: LinearIssueSearchRoute = {
        ...OPEN_ROUTE,
        isEgressBlocked: () => {
          egressChecks += 1;
          return Promise.resolve(false);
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
      expect([checks, egressChecks]).toEqual([2, 2]);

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
      expect([searches, egressChecks]).toEqual([2, 2]);

      checks = 0;
      egressChecks = 0;
      await expect(
        checkStoredLinearTokenInDaemon({
          ...owned,
          client: () =>
            Promise.resolve(
              makeCheckClient(() => {
                checks += 1;
                return Promise.reject(stale());
              }),
            ),
        }),
      ).resolves.toEqual({ valid: false, errorKind: 'unreachable' });
      expect([checks, egressChecks]).toEqual([2, 2]);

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
      expect([checks, egressChecks]).toEqual([1, 2]);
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
