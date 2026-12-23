import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { catalogMaterializationIdentity } from '@canopy/core-runtime/node/catalog';
import {
  mcpServerEntryId,
  WORKER_CATALOG_INSTRUCTION_DEFINITIONS,
  WORKER_CATALOG_QUERY_DEFINITIONS,
  type CatalogMaterializationMcpServerDescriptor,
  type WorkerCatalogMaterialization,
} from '@canopy/protocol/canopy-core';
import {
  createWorkerCatalogAdapter,
  DAEMON_WORKER_CATALOG_PLATFORMS,
  type WorkerCatalogCloudAccountState,
  type WorkerCatalogDaemonClient,
} from '../worker-catalog-adapter';

const SCOPE = {
  workspaceId: 'ws-route-1',
  worktreeId: 'wt-route-1',
  chatId: 'chat-route-1',
} as const;

function makeContext(
  signal?: AbortSignal,
  metadata: CanopyHandlerContext['metadata'] = {},
): CanopyHandlerContext {
  return {
    requestId: 'test-adapter-req',
    caller: {
      principalId: 'core',
      clientInstanceId: 'desktop-core',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['worker.catalog.read', 'worker.catalog.write'],
    },
    signal: signal ?? new AbortController().signal,
    metadata,
  };
}

export function registerWorkerCatalogAdapterSuite(): void {
  describe('CAN-9911 worker-catalog-adapter daemon-only owner routing', () => {
    it('enables daemon routing on darwin, linux, and win32 with zero local bundle reader', () => {
      expect(DAEMON_WORKER_CATALOG_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      const adapter = createWorkerCatalogAdapter({
        platform: 'win32',
        client: () => Promise.reject(new Error('unused')),
        resolveCloudAccount: () => Promise.resolve({ kind: 'signed_out' }),
      });
      expect('reader' in adapter).toBe(false);
    });

    it('forwards materialize, get and release with signal, deadline, idempotencyKey and bound cloud account across platforms', async () => {
      const accountDescriptor: CatalogMaterializationMcpServerDescriptor = {
        kind: 'mcp_server',
        entryId: mcpServerEntryId({
          serverId: 'linear',
          configId: 'default',
        }),
        serverId: 'linear',
        configId: 'default',
        transport: 'http',
        binding: 'account',
        configRevision: 'rev-account-1',
        secretRefs: [],
      };
      const { fingerprint, materializationId } = catalogMaterializationIdentity(
        [accountDescriptor],
        SCOPE,
      );
      const reply: WorkerCatalogMaterialization = {
        materializationId,
        state: 'ready',
        fingerprint,
        effectiveItems: [],
        diagnostics: [],
      };
      const calls: {
        kind: string;
        operation: string;
        params: unknown;
        options: {
          signal?: AbortSignal;
          metadata?: Record<string, unknown>;
        };
      }[] = [];
      const fakeClient: WorkerCatalogDaemonClient = {
        query: ((
          operation: string,
          params: unknown,
          options: { signal?: AbortSignal; metadata?: Record<string, unknown> },
        ) => {
          calls.push({ kind: 'query', operation, params, options });
          return Promise.resolve(reply);
        }) as WorkerCatalogDaemonClient['query'],
        instruction: ((
          operation: string,
          params: unknown,
          options: { signal?: AbortSignal; metadata?: Record<string, unknown> },
        ) => {
          calls.push({ kind: 'instruction', operation, params, options });
          return Promise.resolve(
            operation === 'worker.catalog.materialization.release'
              ? { released: true }
              : reply,
          );
        }) as WorkerCatalogDaemonClient['instruction'],
      };

      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const startIndex = calls.length;
        const adapter = createWorkerCatalogAdapter({
          platform,
          client: () => Promise.resolve(fakeClient),
          resolveCloudAccount: () =>
            Promise.resolve({ kind: 'ok', accountId: 'account-main-1' }),
        });
        const abort = new AbortController();
        const deadlineAt = new Date(Date.now() + 30_000).toISOString();
        const ctx = makeContext(abort.signal, { deadlineAt });
        const materialize =
          adapter.instructions?.['worker.catalog.materialize'];
        const get = adapter.queries?.['worker.catalog.materialization.get'];
        const release =
          adapter.instructions?.['worker.catalog.materialization.release'];
        if (!materialize || !get || !release) {
          throw new Error('Expected worker.catalog handlers');
        }

        const materialized = await materialize(
          {
            materializationId,
            scope: SCOPE,
            itemDescriptors: [accountDescriptor],
            expectedFingerprint: fingerprint,
            _meta: { idempotencyKey: materializationId },
          },
          ctx,
        );
        expect(materialized).toEqual(reply);

        const fetched = await get({ materializationId }, ctx);
        expect(fetched).toEqual(reply);

        const released = await release({ materializationId }, ctx);
        expect(released).toEqual({ released: true });

        const platformCalls = calls.slice(startIndex);
        // The request bodies go out exactly as the caller built them.
        expect(platformCalls.map((c) => c.params)).toEqual([
          {
            materializationId,
            scope: SCOPE,
            itemDescriptors: [accountDescriptor],
            expectedFingerprint: fingerprint,
            _meta: { idempotencyKey: materializationId },
          },
          { materializationId },
          { materializationId },
        ]);
        expect(platformCalls.map((c) => c.operation)).toEqual([
          'worker.catalog.materialize',
          'worker.catalog.materialization.get',
          'worker.catalog.materialization.release',
        ]);
        for (const call of platformCalls) {
          expect(call.options.signal).toBe(abort.signal);
          expect(call.options.metadata?.deadlineAt).toBe(deadlineAt);
          expect(call.options.metadata?.expectedCloudAccountId).toBe(
            'account-main-1',
          );
        }
        expect(platformCalls[0]?.options.metadata?.idempotencyKey).toBe(
          materializationId,
        );
      }
    });

    it('preserves operation replies, maps no-live-daemon acquisition failures to retryable unavailable, and fails closed on unreadable account state', async () => {
      const accountDescriptor: CatalogMaterializationMcpServerDescriptor = {
        kind: 'mcp_server',
        entryId: mcpServerEntryId({
          serverId: 'linear',
          configId: 'default',
        }),
        serverId: 'linear',
        configId: 'default',
        transport: 'http',
        binding: 'account',
        configRevision: 'rev-account-2',
        secretRefs: [],
      };
      const { fingerprint, materializationId } = catalogMaterializationIdentity(
        [accountDescriptor],
        SCOPE,
      );
      const conflictAdapter = createWorkerCatalogAdapter({
        platform: 'linux',
        resolveCloudAccount: () =>
          Promise.resolve({ kind: 'ok', accountId: 'account-main-1' }),
        client: () =>
          Promise.resolve({
            query: () =>
              Promise.reject(
                new CanopyClientError({
                  kind: 'not_found',
                  code: 'worker.catalog.materialization.notFound',
                  message: 'This materialization is not on this worker.',
                  retry: { kind: 'never' },
                }),
              ),
            instruction: () =>
              Promise.reject(
                new CanopyClientError({
                  kind: 'conflict',
                  code: 'worker.catalog.revisionConflict',
                  message: 'Changed since resolution.',
                  retry: {
                    kind: 'after_refresh',
                    resource: 'core.catalog.snapshot',
                  },
                }),
              ),
          }),
      });

      const ctx = makeContext();
      const conflictMaterialize =
        conflictAdapter.instructions?.['worker.catalog.materialize'];
      const conflictGet =
        conflictAdapter.queries?.['worker.catalog.materialization.get'];
      if (!conflictMaterialize || !conflictGet) {
        throw new Error('Expected conflictAdapter handlers');
      }
      const conflictRefusal = await Promise.resolve(
        conflictMaterialize(
          {
            materializationId,
            scope: SCOPE,
            itemDescriptors: [accountDescriptor],
            expectedFingerprint: fingerprint,
            _meta: { idempotencyKey: materializationId },
          },
          ctx,
        ),
      ).catch((error: unknown) => error);
      expect(conflictRefusal).toBeInstanceOf(CanopyOperationError);
      expect((conflictRefusal as CanopyOperationError).payload).toEqual({
        kind: 'conflict',
        code: 'worker.catalog.revisionConflict',
        message: 'Changed since resolution.',
        retry: {
          kind: 'after_refresh',
          resource: 'core.catalog.snapshot',
        },
      });
      const getRefusal = await Promise.resolve(
        conflictGet({ materializationId }, ctx),
      ).catch((error: unknown) => error);
      expect(getRefusal).toBeInstanceOf(CanopyOperationError);
      expect((getRefusal as CanopyOperationError).payload).toEqual({
        kind: 'not_found',
        code: 'worker.catalog.materialization.notFound',
        message: 'This materialization is not on this worker.',
        retry: { kind: 'never' },
      });

      // Production no-live-daemon error (`ownerUnavailable`: failed_precondition, retry: never)
      // maps to retryable `unavailable` with op-appropriate retry directives.
      const noLiveDaemonAdapter = createWorkerCatalogAdapter({
        platform: 'linux',
        resolveCloudAccount: () =>
          Promise.resolve({ kind: 'ok', accountId: 'account-main-1' }),
        client: () =>
          Promise.reject(
            new CanopyClientError({
              kind: 'failed_precondition',
              message: "This app is not the background service's owner.",
              retry: { kind: 'never' },
            }),
          ),
      });
      const outageMaterialize =
        noLiveDaemonAdapter.instructions?.['worker.catalog.materialize'];
      const outageGet =
        noLiveDaemonAdapter.queries?.['worker.catalog.materialization.get'];
      const outageRelease =
        noLiveDaemonAdapter.instructions?.[
          'worker.catalog.materialization.release'
        ];
      if (!outageMaterialize || !outageGet || !outageRelease) {
        throw new Error('Expected noLiveDaemonAdapter handlers');
      }
      const matErr = await Promise.resolve(
        outageMaterialize(
          {
            materializationId,
            scope: SCOPE,
            itemDescriptors: [accountDescriptor],
            expectedFingerprint: fingerprint,
            _meta: { idempotencyKey: materializationId },
          },
          ctx,
        ),
      ).catch((error: unknown) => error);
      expect(matErr).toBeInstanceOf(CanopyOperationError);
      const unavailablePayload = (
        retry: 'same_request' | 'same_idempotency_key',
      ): CanopyOperationError['payload'] => ({
        kind: 'unavailable',
        message:
          'Catalog materialization requires the background service, which is unavailable right now.',
        retry: { kind: retry },
      });
      expect((matErr as CanopyOperationError).payload).toEqual(
        unavailablePayload('same_idempotency_key'),
      );
      for (const run of [
        (): unknown => outageGet({ materializationId }, ctx),
        (): unknown => outageRelease({ materializationId }, ctx),
      ]) {
        const outage = await Promise.resolve(run()).catch(
          (error: unknown) => error,
        );
        expect(outage).toBeInstanceOf(CanopyOperationError);
        expect((outage as CanopyOperationError).payload).toEqual(
          unavailablePayload('same_request'),
        );
      }

      // Definitive ownership refusals stay final, message intact.
      for (const kind of ['unauthenticated', 'permission_denied'] as const) {
        const refusal = {
          kind,
          message: 'Daemon rejected owner proof.',
          retry: { kind: 'never' as const },
        };
        const refusedOwnerAdapter = createWorkerCatalogAdapter({
          platform: 'linux',
          resolveCloudAccount: () => Promise.resolve({ kind: 'signed_out' }),
          client: () => Promise.reject(new CanopyClientError(refusal)),
        });
        const refused = await Promise.resolve(
          refusedOwnerAdapter.queries?.['worker.catalog.materialization.get']?.(
            { materializationId },
            ctx,
          ),
        ).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(CanopyOperationError);
        expect((refused as CanopyOperationError).payload).toEqual(refusal);
      }

      // Unreadable desktop cloud account fails closed before opening owner session for account-bound MCP items.
      let clientCalled = false;
      const unreadableAccountAdapter = createWorkerCatalogAdapter({
        platform: 'linux',
        resolveCloudAccount: (): Promise<WorkerCatalogCloudAccountState> =>
          Promise.resolve({ kind: 'unavailable' }),
        client: () => {
          clientCalled = true;
          return Promise.reject(new Error('should not be called'));
        },
      });
      await expect(
        unreadableAccountAdapter.instructions?.['worker.catalog.materialize']?.(
          {
            materializationId,
            scope: SCOPE,
            itemDescriptors: [accountDescriptor],
            expectedFingerprint: fingerprint,
            _meta: { idempotencyKey: materializationId },
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(clientCalled).toBe(false);
    });

    it('keeps every worker.catalog materialization op off the renderer relay and refuses renderer grants against a live record', async () => {
      const { isAdminMethod, relayAllows } =
        await import('../renderer-relay/surface-allowlist');
      const { RENDERER_RELAY_GRANTS } =
        await import('../../ipc/canopy-core-relay');
      const ops = [
        ['instruction', 'worker.catalog.materialize'],
        ['query', 'worker.catalog.materialization.get'],
        ['instruction', 'worker.catalog.materialization.release'],
      ] as const;
      for (const [kind, method] of ops) {
        expect(isAdminMethod(method)).toBe(true);
        for (const surface of ['main', 'app-advisor'] as const) {
          for (const mode of [
            'authority',
            'replica',
            'delegated-execution',
            'read-only',
            'owner',
          ] as const) {
            expect(relayAllows(surface, kind, method, mode)).toBe(false);
          }
        }
      }
      expect(RENDERER_RELAY_GRANTS).not.toContain('worker.catalog.read');
      expect(RENDERER_RELAY_GRANTS).not.toContain('worker.catalog.write');

      // A live ready record behind the adapter: the owner reads it, a caller
      // holding exactly the renderer relay grants is refused before the
      // daemon is reached.
      const liveIdentity = catalogMaterializationIdentity([], SCOPE);
      const live: WorkerCatalogMaterialization = {
        materializationId: liveIdentity.materializationId,
        state: 'ready',
        fingerprint: liveIdentity.fingerprint,
        effectiveItems: [],
        diagnostics: [],
      };
      const reached: string[] = [];
      const adapter = createWorkerCatalogAdapter({
        platform: 'linux',
        resolveCloudAccount: () => Promise.resolve({ kind: 'signed_out' }),
        client: () =>
          Promise.resolve({
            query: ((operation: string) => {
              reached.push(operation);
              return Promise.resolve(live);
            }) as WorkerCatalogDaemonClient['query'],
            instruction: ((operation: string) => {
              reached.push(operation);
              return Promise.resolve({ released: true });
            }) as WorkerCatalogDaemonClient['instruction'],
          }),
      });
      const get = adapter.queries?.['worker.catalog.materialization.get'];
      const release =
        adapter.instructions?.['worker.catalog.materialization.release'];
      if (!get || !release) throw new Error('Expected adapter handlers');
      const dispatcher = createCanopyDispatcher({
        profile: 'worker',
        definitions: {
          queries: WORKER_CATALOG_QUERY_DEFINITIONS,
          instructions: {
            'worker.catalog.materialization.release':
              WORKER_CATALOG_INSTRUCTION_DEFINITIONS[
                'worker.catalog.materialization.release'
              ],
          },
          streams: {},
        },
        handlers: {
          queries: { 'worker.catalog.materialization.get': get },
          instructions: { 'worker.catalog.materialization.release': release },
          streams: {},
        },
      });
      const renderer = {
        principalId: 'local-desktop-renderer:main',
        clientInstanceId: 'electron-web-contents:9',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop' as const,
        grants: [...RENDERER_RELAY_GRANTS],
      };
      await expect(
        dispatcher.query(
          'worker.catalog.materialization.get',
          { materializationId: live.materializationId },
          { caller: renderer },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      await expect(
        dispatcher.instruction(
          'worker.catalog.materialization.release',
          { materializationId: live.materializationId },
          { caller: renderer },
        ),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
      expect(reached).toEqual([]);
      await expect(
        dispatcher.query(
          'worker.catalog.materialization.get',
          { materializationId: live.materializationId },
          { caller: makeContext().caller },
        ),
      ).resolves.toEqual(live);
      expect(reached).toEqual(['worker.catalog.materialization.get']);
      await dispatcher.shutdown();
    });

    it('binds every request to trusted desktop account state and refuses conflicting caller metadata', async () => {
      const accountDescriptor: CatalogMaterializationMcpServerDescriptor = {
        kind: 'mcp_server',
        entryId: mcpServerEntryId({ serverId: 'linear', configId: 'default' }),
        serverId: 'linear',
        configId: 'default',
        transport: 'http',
        binding: 'account',
        configRevision: 'rev-account-bind',
        secretRefs: [],
      };
      const { fingerprint, materializationId } = catalogMaterializationIdentity(
        [accountDescriptor],
        SCOPE,
      );
      const materializeParams = {
        materializationId,
        scope: SCOPE,
        itemDescriptors: [accountDescriptor],
        expectedFingerprint: fingerprint,
        _meta: { idempotencyKey: materializationId },
      };
      const forwarded: (Record<string, unknown> | undefined)[] = [];
      const make = (
        state: WorkerCatalogCloudAccountState,
      ): ReturnType<typeof createWorkerCatalogAdapter> =>
        createWorkerCatalogAdapter({
          platform: 'linux',
          resolveCloudAccount: () => Promise.resolve(state),
          client: () =>
            Promise.resolve({
              query: ((
                _operation: string,
                _params: unknown,
                options: { metadata?: Record<string, unknown> },
              ) => {
                forwarded.push(options.metadata);
                return Promise.resolve({
                  materializationId,
                  state: 'ready',
                  fingerprint,
                  effectiveItems: [],
                  diagnostics: [],
                });
              }) as WorkerCatalogDaemonClient['query'],
              instruction: ((
                operation: string,
                _params: unknown,
                options: { metadata?: Record<string, unknown> },
              ) => {
                forwarded.push(options.metadata);
                return Promise.resolve(
                  operation === 'worker.catalog.materialization.release'
                    ? { released: true }
                    : {
                        materializationId,
                        state: 'ready',
                        fingerprint,
                        effectiveItems: [],
                        diagnostics: [],
                      },
                );
              }) as WorkerCatalogDaemonClient['instruction'],
            }),
        });
      const handlersOf = (
        adapter: ReturnType<typeof createWorkerCatalogAdapter>,
      ): {
        materialize: NonNullable<
          NonNullable<typeof adapter.instructions>['worker.catalog.materialize']
        >;
        get: NonNullable<
          NonNullable<
            typeof adapter.queries
          >['worker.catalog.materialization.get']
        >;
        release: NonNullable<
          NonNullable<
            typeof adapter.instructions
          >['worker.catalog.materialization.release']
        >;
      } => {
        const materialize =
          adapter.instructions?.['worker.catalog.materialize'];
        const get = adapter.queries?.['worker.catalog.materialization.get'];
        const release =
          adapter.instructions?.['worker.catalog.materialization.release'];
        if (!materialize || !get || !release)
          throw new Error('Expected handlers');
        return { materialize, get, release };
      };
      const claiming = (account: string): CanopyHandlerContext =>
        makeContext(undefined, { expectedCloudAccountId: account });

      // Signed in: a conflicting claim is refused on every operation, and a
      // matching or absent claim forwards the trusted account.
      const signedIn = handlersOf(make({ kind: 'ok', accountId: 'acct-1' }));
      await expect(
        signedIn.materialize(materializeParams, claiming('acct-2')),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'worker.catalog.invalidState',
          message:
            'This request names a cloud account other than the active one.',
          retry: { kind: 'never' },
        },
      });
      for (const run of [
        (): unknown => signedIn.get({ materializationId }, claiming('acct-2')),
        (): unknown =>
          signedIn.release({ materializationId }, claiming('acct-2')),
      ]) {
        await expect(run()).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            code: 'worker.catalog.materialization.invalidState',
            retry: { kind: 'never' },
          },
        });
      }
      expect(forwarded).toEqual([]);
      await signedIn.materialize(materializeParams, claiming('acct-1'));
      await signedIn.get({ materializationId }, makeContext());
      await signedIn.release({ materializationId }, makeContext());
      expect(forwarded.map((m) => m?.expectedCloudAccountId)).toEqual([
        'acct-1',
        'acct-1',
        'acct-1',
      ]);

      // Signed out: any claim is refused; account-backed work needs sign-in;
      // get and release forward unbound for device-only records.
      forwarded.length = 0;
      const signedOut = handlersOf(make({ kind: 'signed_out' }));
      await expect(
        signedOut.get({ materializationId }, claiming('acct-1')),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'worker.catalog.materialization.invalidState',
        },
      });
      await expect(
        signedOut.materialize(materializeParams, makeContext()),
      ).rejects.toMatchObject({
        payload: {
          kind: 'failed_precondition',
          code: 'worker.catalog.invalidState',
          message: 'Account MCP servers need a signed-in cloud account.',
        },
      });
      await signedOut.get({ materializationId }, makeContext());
      await signedOut.release({ materializationId }, makeContext());
      expect(forwarded).toEqual([{}, {}]);

      // Unreadable: a claim cannot be verified, so it is retryable.
      forwarded.length = 0;
      const unreadable = handlersOf(make({ kind: 'unavailable' }));
      await expect(
        unreadable.release({ materializationId }, claiming('acct-1')),
      ).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      await unreadable.get({ materializationId }, makeContext());
      expect(forwarded).toEqual([{}]);
    });

    it('produces a descriptor for a saved account-routed server that core-daemon materializes', async () => {
      const { describeMcpServerForMaterialization } =
        await import('../../mcp/mcp-materialization');
      const { createDaemonCatalogMaterialization } =
        await import('../../../../../core-daemon/src/catalog-materialization');
      const { McpServerDiskRepository } =
        await import('@canopy/core-runtime/node/catalog/mcp-servers');
      const connection = {
        id: 'conn-saved',
        serverKey: 'linear',
        configId: 'default',
        displayName: 'Linear',
        status: 'CONNECTED' as const,
        routeId: 'route-saved',
        enabledTools: null,
        kind: 'CURATED' as const,
        enabled: true,
        isDefault: true,
      };
      const index = {
        version: 1,
        servers: [
          {
            id: 'linear',
            scope: 'account',
            authHandler: 'account',
            accountConnectionId: connection.id,
            curatedKey: 'linear',
            name: 'Linear (saved)',
            description: 'Saved on this device',
            type: 'http',
            updatedAt: '2026-12-18T12:00:00.000Z',
            configs: [
              { id: 'default', name: 'Work', enabled: true },
              { id: 'other', name: 'Other', enabled: false },
            ],
          },
        ],
      };
      const dataRoot = await mkdtemp(join(tmpdir(), 'c9911-saved-account-'));
      try {
        await mkdir(join(dataRoot, 'mcp-servers'), { recursive: true });
        await writeFile(
          join(dataRoot, 'mcp-servers', 'index.json'),
          JSON.stringify(index),
          'utf8',
        );
        const described = await describeMcpServerForMaterialization(
          { serverId: 'linear', configId: 'default' },
          {
            readFile: (path) =>
              path.endsWith('index.json')
                ? Promise.resolve(JSON.stringify(index))
                : Promise.reject(new Error(`unexpected read ${path}`)),
            loadAccountConnections: () => Promise.resolve([connection]),
          },
        );
        if (described === null) throw new Error('Expected a descriptor');
        expect(described.descriptor.binding).toBe('account');
        let connections = [connection];
        const composed = createDaemonCatalogMaterialization({
          dataRoot,
          os: 'linux',
          bundledSkillsDir: () => undefined,
          mcpServerRepository: new McpServerDiskRepository(dataRoot),
          readCloudAccount: () =>
            Promise.resolve({ kind: 'ok', accountId: 'acct-1' }),
          listAccountMcpConnections: () => Promise.resolve(connections),
        });
        const materialize =
          composed.module.handlers.instructions['worker.catalog.materialize'];
        if (!materialize) throw new Error('Expected materialize');
        const { fingerprint, materializationId } =
          catalogMaterializationIdentity([described.descriptor], SCOPE);
        const params = {
          materializationId,
          scope: SCOPE,
          itemDescriptors: [described.descriptor],
          expectedFingerprint: fingerprint,
          _meta: { idempotencyKey: materializationId },
        };
        const accountContext = makeContext(undefined, {
          expectedCloudAccountId: 'acct-1',
        });
        await expect(materialize(params, accountContext)).resolves.toEqual({
          materializationId,
          state: 'ready',
          fingerprint,
          effectiveItems: [
            {
              entryId: described.descriptor.entryId,
              kind: 'mcp_server',
              transport: 'http',
            },
          ],
          diagnostics: [],
        });
        const bundle = composed.reader.resolve(materializationId, 'acct-1');
        expect(bundle?.mcpServers[0]?.server).toEqual(described.pinned);
        // The saved row's pinned connection must exist under the bound account.
        await composed.module.handlers.instructions[
          'worker.catalog.materialization.release'
        ]?.({ materializationId }, accountContext);
        connections = [{ ...connection, id: 'conn-elsewhere' }];
        await expect(materialize(params, accountContext)).rejects.toMatchObject(
          {
            payload: {
              kind: 'conflict',
              code: 'worker.catalog.revisionConflict',
            },
          },
        );
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    });

    it("produces a descriptor for a device server that core-daemon materializes, from the daemon's view of a file carrying a field the view drops (CAN-10797)", async () => {
      const { describeMcpServerForMaterialization } =
        await import('../../mcp/mcp-materialization');
      const { createDaemonCatalogMaterialization } =
        await import('../../../../../core-daemon/src/catalog-materialization');
      const { McpServerDiskRepository } =
        await import('@canopy/core-runtime/node/catalog/mcp-servers');
      const serverId = '7d1e0c4a-2b3f-4c5d-8e9f-0a1b2c3d4e5f';
      const configId = 'cfg-device-1';
      const updatedAt = '2026-12-18T12:00:00.000Z';
      const index = {
        version: 1,
        servers: [
          {
            id: serverId,
            name: 'Device example',
            description: '',
            type: 'http',
            updatedAt,
            configs: [{ id: configId, name: 'Default', enabled: true }],
          },
        ],
      };
      const file = {
        version: 1,
        server: {
          definition: {
            id: serverId,
            name: 'Device example',
            description: '',
            type: 'http',
            url: 'https://mcp.example.com/mcp',
            // A newer save keeps fields this build doesn't know, at both
            // levels. Main's old raw-file projection kept both; the daemon's
            // old one dropped this one and kept the config's; the view drops
            // both. Any host off the view disagrees with the other.
            extensionField: { kept: true },
            createdAt: updatedAt,
            updatedAt,
          },
          configs: [
            {
              id: configId,
              name: 'Default',
              description: '',
              enabled: true,
              envVars: {},
              extraArgs: [],
              extraHeaders: {},
              extensionField: { kept: true },
              createdAt: updatedAt,
              updatedAt,
            },
          ],
        },
      };
      const dataRoot = await mkdtemp(join(tmpdir(), 'c10797-device-'));
      try {
        await mkdir(join(dataRoot, 'mcp-servers'), { recursive: true });
        await writeFile(
          join(dataRoot, 'mcp-servers', 'index.json'),
          JSON.stringify(index),
          'utf8',
        );
        await writeFile(
          join(dataRoot, 'mcp-servers', `server-${serverId}.json`),
          JSON.stringify(file),
          'utf8',
        );
        const repository = new McpServerDiskRepository(dataRoot);
        const described = await describeMcpServerForMaterialization(
          { serverId, configId },
          {
            readFile: (path) =>
              path.endsWith('index.json')
                ? Promise.resolve(JSON.stringify(index))
                : path.endsWith(`server-${serverId}.json`)
                  ? Promise.resolve(JSON.stringify(file))
                  : Promise.reject(new Error(`unexpected read ${path}`)),
            // What `core.catalog.mcpServer.get` serves main.
            readServerView: async (id) => ({
              kind: 'found',
              file: await repository.loadServerView(id),
            }),
            loadAccountConnections: () =>
              Promise.reject(new Error('unexpected account read')),
          },
        );
        if (described === null) throw new Error('Expected a descriptor');
        expect(described.descriptor.binding).toBe('device');
        const composed = createDaemonCatalogMaterialization({
          dataRoot,
          os: 'linux',
          bundledSkillsDir: () => undefined,
          mcpServerRepository: repository,
          readCloudAccount: () => Promise.resolve({ kind: 'signed_out' }),
          listAccountMcpConnections: () => Promise.resolve([]),
        });
        const materialize =
          composed.module.handlers.instructions['worker.catalog.materialize'];
        if (!materialize) throw new Error('Expected materialize');
        const { fingerprint, materializationId } =
          catalogMaterializationIdentity([described.descriptor], SCOPE);
        await expect(
          materialize(
            {
              materializationId,
              scope: SCOPE,
              itemDescriptors: [described.descriptor],
              expectedFingerprint: fingerprint,
              _meta: { idempotencyKey: materializationId },
            },
            makeContext(),
          ),
        ).resolves.toEqual({
          materializationId,
          state: 'ready',
          fingerprint,
          effectiveItems: [
            {
              entryId: described.descriptor.entryId,
              kind: 'mcp_server',
              transport: 'http',
            },
          ],
          diagnostics: [],
        });
        expect(
          composed.reader.resolve(materializationId)?.mcpServers[0]?.server,
        ).toEqual(described.pinned);
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    });

    it('refuses a request whose trusted account changed after its last account read was taken', async () => {
      const accountDescriptor: CatalogMaterializationMcpServerDescriptor = {
        kind: 'mcp_server',
        entryId: mcpServerEntryId({ serverId: 'linear', configId: 'default' }),
        serverId: 'linear',
        configId: 'default',
        transport: 'http',
        binding: 'account',
        configRevision: 'rev-account-switch',
        secretRefs: [],
      };
      const { fingerprint, materializationId } = catalogMaterializationIdentity(
        [accountDescriptor],
        SCOPE,
      );
      const sent: string[] = [];
      const switchingAdapter = (): ReturnType<
        typeof createWorkerCatalogAdapter
      > => {
        let reads = 0;
        // Main's account cache: signed in until sign-out lands.
        let cached: WorkerCatalogCloudAccountState = {
          kind: 'ok',
          accountId: 'acct-1',
        };
        return createWorkerCatalogAdapter({
          platform: 'linux',
          // Both reads capture acct-1 before yielding. Sign-out lands while
          // the second read's await resumes, after its snapshot was taken
          // and before the request is sent.
          resolveCloudAccount: (): Promise<WorkerCatalogCloudAccountState> => {
            reads += 1;
            const snapshot = cached;
            if (reads === 2) {
              queueMicrotask(() => {
                cached = { kind: 'signed_out' };
              });
            }
            return Promise.resolve(snapshot);
          },
          peekCloudAccount: () => cached,
          client: () =>
            Promise.resolve({
              query: (operation: string) => {
                sent.push(operation);
                return Promise.reject(new Error('must not send'));
              },
              instruction: (operation: string) => {
                sent.push(operation);
                return Promise.reject(new Error('must not send'));
              },
            }),
        });
      };
      const changed = (
        retry: 'same_request' | 'same_idempotency_key',
      ): CanopyOperationError['payload'] => ({
        kind: 'unavailable',
        message:
          'The active cloud account changed while this request was sent.',
        retry: { kind: retry },
      });
      const refusal = async (run: () => unknown): Promise<unknown> => {
        const error = await Promise.resolve(run()).catch(
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(CanopyOperationError);
        return (error as CanopyOperationError).payload;
      };
      await expect(
        refusal(() =>
          switchingAdapter().instructions?.['worker.catalog.materialize']?.(
            {
              materializationId,
              scope: SCOPE,
              itemDescriptors: [accountDescriptor],
              expectedFingerprint: fingerprint,
              _meta: { idempotencyKey: materializationId },
            },
            makeContext(),
          ),
        ),
      ).resolves.toEqual(changed('same_idempotency_key'));
      await expect(
        refusal(() =>
          switchingAdapter().queries?.['worker.catalog.materialization.get']?.(
            { materializationId },
            makeContext(),
          ),
        ),
      ).resolves.toEqual(changed('same_request'));
      await expect(
        refusal(() =>
          switchingAdapter().instructions?.[
            'worker.catalog.materialization.release'
          ]?.({ materializationId }, makeContext()),
        ),
      ).resolves.toEqual(changed('same_request'));
      expect(sent).toEqual([]);
    });

    it('produces a descriptor for a promoted account server that core-daemon materializes and misses on a route change', async () => {
      const { describeMcpServerForMaterialization } =
        await import('../../mcp/mcp-materialization');
      const { createDaemonCatalogMaterialization } =
        await import('../../../../../core-daemon/src/catalog-materialization');
      const { McpServerDiskRepository } =
        await import('@canopy/core-runtime/node/catalog/mcp-servers');
      // Promotion keeps the device server's id and local config id, and
      // creates its cloud connection with config `default`.
      const serverId = '0d5f3a8e-6a51-4c2b-9b1e-3f2a7c9d4e10';
      const connection = {
        id: 'conn-promoted',
        serverKey: 'custom:promoted-example',
        configId: 'default',
        displayName: 'Example',
        status: 'CONNECTED' as const,
        routeId: 'route-promoted',
        enabledTools: null,
        kind: 'CUSTOM' as const,
        enabled: true,
        isDefault: true,
      };
      const index = {
        version: 1,
        servers: [
          {
            id: serverId,
            name: 'Example',
            description: '',
            type: 'http',
            configs: [{ id: 'cfg-local-1', name: 'Default', enabled: true }],
            url: 'https://mcp.example.com/mcp',
            scope: 'account',
            authHandler: 'account',
            accountConnectionId: connection.id,
            updatedAt: '2026-12-18T12:00:00.000Z',
          },
        ],
      };
      const dataRoot = await mkdtemp(join(tmpdir(), 'c9911-promoted-'));
      try {
        await mkdir(join(dataRoot, 'mcp-servers'), { recursive: true });
        await writeFile(
          join(dataRoot, 'mcp-servers', 'index.json'),
          JSON.stringify(index),
          'utf8',
        );
        let connections = [connection];
        const describe = (): ReturnType<
          typeof describeMcpServerForMaterialization
        > =>
          describeMcpServerForMaterialization(
            { serverId, configId: 'cfg-local-1' },
            {
              readFile: (path) =>
                path.endsWith('index.json')
                  ? Promise.resolve(JSON.stringify(index))
                  : Promise.reject(new Error(`unexpected read ${path}`)),
              loadAccountConnections: () => Promise.resolve(connections),
            },
          );
        const described = await describe();
        if (described === null) throw new Error('Expected a descriptor');
        expect(described.descriptor.binding).toBe('account');
        const composed = createDaemonCatalogMaterialization({
          dataRoot,
          os: 'linux',
          bundledSkillsDir: () => undefined,
          mcpServerRepository: new McpServerDiskRepository(dataRoot),
          readCloudAccount: () =>
            Promise.resolve({ kind: 'ok', accountId: 'acct-1' }),
          listAccountMcpConnections: () => Promise.resolve(connections),
        });
        const materialize =
          composed.module.handlers.instructions['worker.catalog.materialize'];
        if (!materialize) throw new Error('Expected materialize');
        const { fingerprint, materializationId } =
          catalogMaterializationIdentity([described.descriptor], SCOPE);
        const params = {
          materializationId,
          scope: SCOPE,
          itemDescriptors: [described.descriptor],
          expectedFingerprint: fingerprint,
          _meta: { idempotencyKey: materializationId },
        };
        const accountContext = makeContext(undefined, {
          expectedCloudAccountId: 'acct-1',
        });
        await expect(materialize(params, accountContext)).resolves.toEqual({
          materializationId,
          state: 'ready',
          fingerprint,
          effectiveItems: [
            {
              entryId: described.descriptor.entryId,
              kind: 'mcp_server',
              transport: 'http',
            },
          ],
          diagnostics: [],
        });
        // A moved route changes both resolvers' revision: the cached record
        // is not replayed, and the desktop's new descriptor materializes.
        connections = [{ ...connection, routeId: 'route-moved' }];
        await expect(materialize(params, accountContext)).rejects.toMatchObject(
          {
            payload: {
              kind: 'conflict',
              code: 'worker.catalog.revisionConflict',
            },
          },
        );
        const moved = await describe();
        if (moved === null) throw new Error('Expected a descriptor');
        expect(moved.descriptor.configRevision).not.toBe(
          described.descriptor.configRevision,
        );
        const movedIdentity = catalogMaterializationIdentity(
          [moved.descriptor],
          SCOPE,
        );
        await expect(
          materialize(
            {
              materializationId: movedIdentity.materializationId,
              scope: SCOPE,
              itemDescriptors: [moved.descriptor],
              expectedFingerprint: movedIdentity.fingerprint,
              _meta: { idempotencyKey: movedIdentity.materializationId },
            },
            accountContext,
          ),
        ).resolves.toMatchObject({ state: 'ready' });
      } finally {
        await rm(dataRoot, { recursive: true, force: true });
      }
    });
  });
}
