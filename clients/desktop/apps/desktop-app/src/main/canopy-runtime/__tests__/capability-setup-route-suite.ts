/**
 * CAN-9911: Electron main's daemon route for the organization capability
 * setup and admin recommended-connector operations. Registered inside the
 * MCP curated route block of daemon-route-telemetry.test.ts, which mocks the
 * daemon connection, health and host platform (win32 by default).
 */
import type * as McpCuratedRouteModule from '../../lib/daemon-mcp-curated-route';
import type {
  OrganizationCapabilityCache,
  OrganizationCapabilityService,
} from '../../organization-capabilities/service';

export interface CapabilitySetupRouteContext {
  route(): typeof McpCuratedRouteModule;
  readonly mockGet: jest.Mock<Promise<{ client: unknown }>, [unknown, unknown]>;
  setLatched(latched: boolean): void;
}

const ORG = 'org-capability-setup';

const READS = [
  [
    'core.catalog.organizationDefaults.get',
    { organizationId: ORG },
    'core.catalog.capabilitySetup',
  ],
  [
    'core.catalog.projectSetup.get',
    { projectId: 'project-capability-setup' },
    'core.catalog.capabilitySetup',
  ],
  [
    'core.catalog.recommendedConnectors.candidates',
    { scope: { kind: 'organization', organizationId: ORG } },
    'core.catalog.recommendedConnectors',
  ],
  [
    'core.catalog.recommendedConnectors.organization.list',
    { organizationId: ORG },
    'core.catalog.recommendedConnectors',
  ],
] as const;

const WRITES = [
  [
    'core.catalog.organizationDefaults.update',
    { organizationId: ORG, expectedRevision: 3, items: [] },
    'core.catalog.capabilitySetup',
  ],
  [
    'core.catalog.projectSetup.update',
    {
      projectId: 'project-capability-setup',
      expectedRevision: 5,
      added: [],
      removed: [],
      dismissedRecommendations: [],
    },
    'core.catalog.capabilitySetup',
  ],
  [
    'core.catalog.recommendedConnectors.projects.update',
    {
      organizationId: ORG,
      serverKey: 'github',
      everyProject: true,
      expectedEveryProject: false,
      changes: [],
    },
    'core.catalog.recommendedConnectors',
  ],
] as const;

/**
 * CAN-9913: the operations whose window callers fail closed. The
 * `recommended-connectors:list` and `recommended-connectors:dismiss` IPC
 * handlers (IPC_CHANNELS.recommendedConnectorsList and
 * IPC_CHANNELS.recommendedConnectorsDismiss, reached only by this computer's
 * windows), the main window's suggested-Bot Hide, and the capability setup
 * settings reads and writes pass `failClosed`.
 */
const FAIL_CLOSED = [
  [
    'core.catalog.recommendedConnectors.list',
    'read',
    'core.catalog.recommendedConnectors',
  ],
  [
    'core.catalog.recommendedConnectors.dismiss',
    'keyedWrite',
    'core.catalog.recommendedConnectors',
  ],
  [
    'core.catalog.suggestedBots.hide',
    'keyedWrite',
    'core.catalog.suggestedBots',
  ],
  ...READS.map(([operation, , codes]) => [operation, 'read', codes] as const),
  ...WRITES.map(
    ([operation, , codes]) => [operation, 'keyedWrite', codes] as const,
  ),
] as const;

export function registerCapabilitySetupRouteCases(
  context: CapabilitySetupRouteContext,
): void {
  describe('organization installation receipts (CAN-9911)', () => {
    const scope = { organizationId: ORG, projectId: null };
    const workspace = { kind: 'org-workspace', organizationId: ORG } as const;
    const skillRef = { sourceId: `org:${ORG}`, skillName: 'notes' };

    async function installer(): Promise<{
      service: OrganizationCapabilityService;
      read: jest.Mock<Promise<OrganizationCapabilityCache>, []>;
      removeOrganizationAgent: jest.Mock<Promise<never>, [string]>;
    }> {
      const { createOrganizationCapabilityService } =
        await import('../../organization-capabilities/service');
      let cache: OrganizationCapabilityCache = {
        revision: 'original',
        snapshots: [
          {
            scope,
            accountId: 'account',
            setupRevision: null,
            defaultsRevision: 1,
            fetchedAt: 1,
            items: [
              {
                key: 'skill:notes',
                name: 'Notes',
                source: 'organization',
                status: 'installed',
                skillRef,
              },
            ],
          },
        ],
        pendingAgentRemovals: [],
      };
      const read = jest.fn<Promise<OrganizationCapabilityCache>, []>(() =>
        Promise.resolve(cache),
      );
      const removeOrganizationAgent = jest.fn<Promise<never>, [string]>(() =>
        Promise.reject(new Error('Removal unavailable')),
      );
      let installed = false;
      const service = createOrganizationCapabilityService({
        accountId: () => Promise.resolve('account'),
        now: () => 1,
        store: {
          read,
          write: (next) => {
            if (next.revision !== cache.revision)
              return Promise.reject(new Error('Revision conflict'));
            cache = { ...next, revision: 'published' };
            return Promise.resolve(cache.revision);
          },
        },
        fetchEntries: () =>
          Promise.resolve({
            kind: 'ok',
            setupRevision: null,
            defaultsRevision: 2,
            switchedOffPipelines: [],
            connections: [],
            entries: [
              {
                source: 'organization',
                item: {
                  ref: { kind: 'agent', id: 'shared' },
                  name: 'Helper',
                  description: null,
                  available: true,
                },
              },
            ],
          }),
        install: {
          agentsEnabled: () => true,
          agentsSettledOff: () => false,
          importOrganizationAgent: () => {
            // The daemon restarts after saving the copy but before its first receipt.
            if (!installed) cache = { ...cache, revision: 'restarted' };
            const existedBefore = installed;
            installed = true;
            return Promise.resolve({ agentId: 'copy', existedBefore });
          },
          removeOrganizationAgent,
          publishAgentChanges: () => Promise.resolve(),
          listSkills: () => Promise.resolve([]),
          getSharedSkill: jest.fn(),
          getSharedPluginRef: jest.fn(),
          importMarketplacePlugin: jest.fn(),
          writeSkill: jest.fn(),
          removeSkill: jest.fn(),
          skillExists: jest.fn(),
        },
      });
      return { service, read, removeOrganizationAgent };
    }

    it('keeps organization receipts and connector scope off the renderer relay', async () => {
      const relay = await import('../renderer-relay/surface-allowlist');
      for (const method of [
        'core.catalog.organizationLayer.fetch',
        'core.catalog.organizationLayer.receipts',
        'core.catalog.organizationLayer.overlay',
        'core.catalog.organizationLayer.publish',
        'core.catalog.connectorScope.get',
      ])
        expect(relay.isAdminMethod(method)).toBe(true);
    });

    it('keeps a workspace skill available during another layer read and revokes it on failure', async () => {
      const { service, read } = await installer();
      await service.layerFor('workspace', workspace);
      expect(await service.skillAllowed('workspace', skillRef)).toBe(true);
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<OrganizationCapabilityCache>();
      read.mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
      const concurrent = service.layerFor('workspace', workspace);
      await started.promise;
      const allowed = await service.skillAllowed('workspace', skillRef);
      pending.reject(new Error('Read failed'));
      await expect(concurrent).rejects.toThrow('Read failed');
      expect(allowed).toBe(true);
      expect(await service.skillAllowed('workspace', skillRef)).toBe(false);
    });

    it('keeps an unrecorded Agent out of Personal and records it on the next pass', async () => {
      const { service, read, removeOrganizationAgent } = await installer();
      const personal = (): Promise<boolean> =>
        service.agentAllowed('personal', 'copy', () =>
          Promise.resolve({ kind: 'personal' }),
        );
      await expect(service.refresh(scope)).rejects.toThrow('Revision conflict');
      const allowedAfterConflict = await personal();
      await service.reconcileAgents();
      expect({
        allowedAfterConflict,
        due: (await read()).pendingAgentRemovals,
      }).toEqual({ allowedAfterConflict: false, due: ['copy'] });
      expect(removeOrganizationAgent).toHaveBeenCalledWith('copy');
      expect(await personal()).toBe(false);
      await service.refresh(scope);
      expect((await read()).pendingAgentRemovals).toEqual([]);
      expect(
        await service.agentAllowed('workspace', 'copy', () =>
          Promise.resolve(workspace),
        ),
      ).toBe(true);
      expect(await personal()).toBe(false);
    });
  });

  const session = (
    advertised = true,
    signal: AbortSignal = new AbortController().signal,
    schemaRevision = 2,
  ): {
    query: jest.Mock<Promise<unknown>, [string, unknown, unknown]>;
    instruction: jest.Mock<Promise<unknown>, [string, unknown]>;
  } => {
    const client = {
      query: jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
        Promise.resolve({ fromDaemon: true }),
      ),
      instruction: jest.fn<Promise<unknown>, [string, unknown]>(() =>
        Promise.resolve({ fromDaemon: true }),
      ),
      manifest: {
        has: (): boolean => advertised,
        schemaRevisions: new Map(
          FAIL_CLOSED.map(([op]) => [op, schemaRevision]),
        ),
      },
      signal,
    };
    context.mockGet.mockResolvedValue({ client });
    return client;
  };

  it.each(READS)(
    'CAN-9911: %s goes through the daemon bound to the signed-in account on win32, and runs in process only on a pre-effect decline',
    async (operation, params, codes) => {
      const { readCapabilitySetupInDaemon } = context.route();
      // The route's own instance: the block mocks @canopy/core-client.
      const { CanopyClientError } = await import('@canopy/core-client');
      const inProcess = jest.fn(() => Promise.resolve({ inProcess: true }));
      const client = session();

      await expect(
        readCapabilitySetupInDaemon(operation, params, 'account-a', inProcess),
      ).resolves.toEqual({ fromDaemon: true });
      expect(client.query).toHaveBeenCalledWith(operation, params, {
        metadata: { expectedCloudAccountId: 'account-a' },
      });
      expect(context.mockGet).toHaveBeenCalledWith(
        expect.objectContaining({
          grants: ['core.catalog.read'],
          interfaceKind: 'desktop',
        }),
        expect.anything(),
      );
      expect(inProcess).not.toHaveBeenCalled();

      // Nothing was sent: no credential, the web core does not serve it, a
      // non-peer caller, or another account. Main asks in process.
      for (const payload of [
        {
          kind: 'capability_unavailable' as const,
          code: `${codes}.hostUnattached` as const,
          message: 'No cloud account.',
          retry: { kind: 'never' as const },
        },
        {
          kind: 'failed_precondition' as const,
          code: `${codes}.accountMismatch` as const,
          message: 'Another account.',
          retry: { kind: 'never' as const },
        },
      ]) {
        client.query.mockRejectedValueOnce(new CanopyClientError(payload));
        await expect(
          readCapabilitySetupInDaemon(
            operation,
            params,
            'account-a',
            inProcess,
          ),
        ).resolves.toEqual({ inProcess: true });
      }
      expect(inProcess).toHaveBeenCalledTimes(2);

      // The web core's own refusal after the daemon sent the read stays the
      // client error the in-process call would have thrown, and main does not
      // ask again.
      client.query.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'permission_denied',
          message: 'Not an admin.',
          retry: { kind: 'never' },
        }),
      );
      const refused: unknown = await readCapabilitySetupInDaemon(
        operation,
        params,
        'account-a',
        inProcess,
      ).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(CanopyClientError);
      expect(refused).toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      expect(inProcess).toHaveBeenCalledTimes(2);

      // A daemon that does not advertise it to this caller, or a latched
      // daemon: in process, with nothing sent.
      const unadvertised = session(false);
      await expect(
        readCapabilitySetupInDaemon(operation, params, 'account-a', inProcess),
      ).resolves.toEqual({ inProcess: true });
      expect(unadvertised.query).not.toHaveBeenCalled();
      context.setLatched(true);
      const latched = session();
      await expect(
        readCapabilitySetupInDaemon(operation, params, 'account-a', inProcess),
      ).resolves.toEqual({ inProcess: true });
      expect(latched.query).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(4);
    },
  );

  it.each(WRITES)(
    'CAN-9911: %s is sent through the daemon with the bound account and never again in process once it may have been sent',
    async (operation, params, codes) => {
      const { writeCapabilitySetupInDaemon } = context.route();
      // The route's own instance: the block mocks @canopy/core-client.
      const { CanopyClientError } = await import('@canopy/core-client');
      const inProcess = jest.fn(() => Promise.resolve({ inProcess: true }));
      // The rows are readonly literals; the route takes the wire shape.
      const request = {
        ...params,
        _meta: { idempotencyKey: 'key-1' },
      } as never;
      const client = session();

      await expect(
        writeCapabilitySetupInDaemon(
          operation,
          request,
          'account-a',
          inProcess,
        ),
      ).resolves.toEqual({ fromDaemon: true });
      expect(client.instruction).toHaveBeenCalledWith(operation, {
        ...params,
        _meta: { idempotencyKey: 'key-1', expectedCloudAccountId: 'account-a' },
      });
      expect(context.mockGet).toHaveBeenCalledWith(
        expect.objectContaining({
          grants: ['core.catalog.read', 'core.catalog.write'],
        }),
        expect.anything(),
      );

      // A pre-effect decline (nothing sent): in process.
      client.instruction.mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'capability_unavailable',
          code: `${codes}.hostUnattached` as const,
          message: 'No cloud account.',
          retry: { kind: 'never' },
        }),
      );
      await expect(
        writeCapabilitySetupInDaemon(
          operation,
          request,
          'account-a',
          inProcess,
        ),
      ).resolves.toEqual({ inProcess: true });
      expect(inProcess).toHaveBeenCalledTimes(1);

      // The web core's own refusal, or an unknown outcome after a lost reply:
      // surfaced as the client error, never run again in process.
      for (const payload of [
        {
          kind: 'conflict' as const,
          code: 'core.catalog.capabilitySetup.revisionConflict' as const,
          message: 'Stale.',
          retry: { kind: 'never' as const },
        },
        {
          kind: 'unavailable' as const,
          message: 'Lost.',
          details: { outcome: 'unknown' },
          retry: { kind: 'same_idempotency_key' as const },
        },
      ]) {
        client.instruction.mockRejectedValueOnce(
          new CanopyClientError(payload),
        );
        const error: unknown = await writeCapabilitySetupInDaemon(
          operation,
          request,
          'account-a',
          inProcess,
        ).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(CanopyClientError);
        expect(error).toMatchObject({ payload });
      }

      // The daemon session drops after the write was sent: an unknown
      // outcome retried with the same key, never in process.
      const dropped = new AbortController();
      const lost = session(true, dropped.signal);
      lost.instruction.mockImplementationOnce(() => {
        dropped.abort();
        return Promise.reject(new Error('socket closed'));
      });
      const uncertain: unknown = await writeCapabilitySetupInDaemon(
        operation,
        request,
        'account-a',
        inProcess,
      ).catch((caught: unknown) => caught);
      expect(uncertain).toBeInstanceOf(CanopyClientError);
      expect(uncertain).toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(inProcess).toHaveBeenCalledTimes(1);
    },
  );

  it.each(FAIL_CLOSED)(
    'CAN-9913: %s for a window refuses a daemon outage as a code-free unavailable and runs nothing in process; the hand-backs still run in process',
    async (operation, effect, codes) => {
      const route = context.route();
      // The route's own instances: the block mocks these modules.
      const { CanopyClientError } = await import('@canopy/core-client');
      const { CanopyOperationError, DAEMON_LEASE_REQUIRED_MESSAGE } =
        await import('@canopy/core-runtime');
      const { electronDaemonRefusal, markUnreachable } =
        await import('../electron-daemon-connection');
      const paths = await import('../../lib/paths');
      const inProcess = jest.fn(() => Promise.resolve({ inProcess: true }));
      const setupRead = READS.find(([op]) => op === operation);
      const setupWrite = WRITES.find(([op]) => op === operation);
      const isCapabilitySetup =
        setupRead !== undefined || setupWrite !== undefined;
      const call = (failClosed?: boolean): Promise<unknown> => {
        const options = failClosed === undefined ? undefined : { failClosed };
        // The route takes each operation's wire shape and result.
        const fallback = inProcess as never;
        if (setupRead !== undefined)
          return route.readCapabilitySetupInDaemon(
            setupRead[0],
            setupRead[1],
            'account-a',
            fallback,
            options,
          );
        if (setupWrite !== undefined)
          return route.writeCapabilitySetupInDaemon(
            setupWrite[0],
            {
              ...setupWrite[1],
              _meta: { idempotencyKey: 'key-outage' },
            } as never,
            'account-a',
            fallback,
            options,
          );
        if (operation === 'core.catalog.recommendedConnectors.list')
          return route.listRecommendedConnectorsInDaemon(
            { organizationId: ORG },
            'account-a',
            fallback,
            options,
          );
        if (operation === 'core.catalog.recommendedConnectors.dismiss')
          return route.dismissRecommendedConnectorInDaemon(
            {
              scope: { kind: 'organization', organizationId: ORG },
              serverKey: 'github',
              dismissed: true,
              _meta: { idempotencyKey: 'key-outage' },
            } as never,
            'account-a',
            fallback,
            options,
          );
        return route.hideSuggestedBotInDaemon(
          {
            organizationId: ORG,
            botId: '00000000-0000-4000-8000-00000000e001',
            hidden: true,
            expectedAccountId: 'account-a',
            _meta: { idempotencyKey: 'key-outage' },
          },
          fallback,
          options,
        );
      };
      const refused =
        effect === 'read'
          ? { kind: 'unavailable', retry: { kind: 'same_request' } }
          : {
              kind: 'unavailable',
              retry: { kind: 'same_idempotency_key' },
              details: { idempotencyKey: 'key-outage', outcome: 'not_sent' },
            };
      const expectRefused = async (): Promise<void> => {
        const error: unknown = await call(true).then(
          () => 'answered',
          (caught: unknown) => caught,
        );
        if (isCapabilitySetup) expect(error).toBeInstanceOf(CanopyClientError);
        expect(route.isCuratedPreSendOutageError(error)).toBe(true);
        expect(error).toMatchObject({ payload: refused });
        // Code free, so the operation's error schema passes it through.
        expect(error).not.toHaveProperty('payload.code');
      };
      const sent = (client: ReturnType<typeof session>): jest.Mock =>
        effect === 'read' ? client.query : client.instruction;

      // Latched: nothing is asked of the daemon.
      context.setLatched(true);
      const latched = session();
      await expectRefused();
      expect(sent(latched)).not.toHaveBeenCalled();
      context.setLatched(false);

      // Unreachable before the send: host setup, failed start, or local
      // acquisition refusal (budget/hold/backoff).
      for (const reason of ['host_unavailable', 'start_failed'] as const) {
        context.mockGet.mockRejectedValueOnce(
          markUnreachable(new Error('no daemon'), reason),
        );
        await expectRefused();
      }
      context.mockGet.mockRejectedValueOnce(electronDaemonRefusal());
      await expectRefused();

      // A lapsed lease from a daemon advertising revision 2 (hosted lease
      // replies neutralized), refused before dispatch.
      const client = session();
      sent(client).mockRejectedValueOnce(
        new CanopyClientError({
          kind: 'not_found',
          message: DAEMON_LEASE_REQUIRED_MESSAGE,
          retry: { kind: 'never' },
        }),
      );
      await expectRefused();

      // The daemon serves another data root.
      jest.mocked(paths.isSameDataRoot).mockResolvedValueOnce(false);
      await expectRefused();
      expect(inProcess).not.toHaveBeenCalled();

      // The session drops under the call (plain socket error OR refusal-tagged
      // rejection after session abort): a read refuses offline; a write that
      // may have been sent keeps its unconfirmed refusal.
      for (const midFlightError of [
        new Error('socket closed'),
        electronDaemonRefusal(),
      ]) {
        const dropped = new AbortController();
        const lost = session(true, dropped.signal);
        sent(lost).mockImplementationOnce(() => {
          dropped.abort();
          return Promise.reject(midFlightError);
        });
        if (effect === 'read') {
          await expectRefused();
        } else {
          const droppedError: unknown = await call(true).then(
            () => 'answered',
            (caught: unknown) => caught,
          );
          if (isCapabilitySetup)
            expect(droppedError).toBeInstanceOf(CanopyClientError);
          expect(route.isCuratedPreSendOutageError(droppedError)).toBe(false);
          expect(droppedError).toMatchObject({
            payload: {
              kind: 'unavailable',
              ...(isCapabilitySetup
                ? { code: 'core.catalog.mcpCurated.daemonUnavailable' }
                : {}),
              message:
                "The app's background service stopped before confirming. Try again.",
              retry: { kind: 'same_idempotency_key' },
            },
          });
          expect(droppedError).not.toHaveProperty('payload.details');
        }
      }
      if (effect === 'read') {
        // A mid-call lease fence or untrusted not_sent on a fail-closed read
        // answers offline (same_request).
        for (const payload of [
          {
            kind: 'not_found' as const,
            message: 'The client lease expired.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'unavailable' as const,
            message: 'Hosted claims not sent.',
            details: { outcome: 'not_sent' },
            retry: { kind: 'same_request' as const },
          },
        ]) {
          sent(session()).mockRejectedValueOnce(new CanopyClientError(payload));
          await expectRefused();
        }
      } else {
        // A stale daemon without schemaRevision >= 2 cannot prove hosted
        // control-plane/outcome spoofs or stripped .accountMismatch codes were
        // neutralized, so writes stay unconfirmed with same-key retry.
        for (const payload of [
          {
            kind: 'not_found' as const,
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            code: `${codes}.notFound` as const,
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' as const },
          },
          {
            kind: 'failed_precondition' as const,
            message: 'Account mismatch stripped by stale daemon.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            message: 'Pre-effect code stripped by stale daemon.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'conflict' as const,
            message: 'Pre-effect code stripped by stale daemon.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            code: `${codes}.notFound` as const,
            message: 'Project not found.',
            details: { outcome: 'not_sent' },
            retry: { kind: 'never' as const },
          },
        ]) {
          sent(session(true, undefined, 1)).mockRejectedValueOnce(
            new CanopyClientError(payload),
          );
          const staleError: unknown = await call(true).then(
            () => 'answered',
            (caught: unknown) => caught,
          );
          expect(route.isCuratedPreSendOutageError(staleError)).toBe(false);
          expect(staleError).toMatchObject({
            payload: {
              kind: 'unavailable',
              ...(isCapabilitySetup
                ? { code: 'core.catalog.mcpCurated.daemonUnavailable' }
                : {}),
              retry: { kind: 'same_idempotency_key' },
            },
          });
        }
        // Documented coded 404/409 errors still pass through on a stale daemon.
        for (const coded of [
          {
            kind: 'failed_precondition' as const,
            code: 'core.catalog.recommendedConnectors.changed' as const,
            message: 'List changed.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'not_found' as const,
            code: `${codes}.notFound` as const,
            message: 'Project not found.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'conflict' as const,
            code: 'core.catalog.capabilitySetup.revisionConflict' as const,
            message: 'Revision changed.',
            retry: { kind: 'never' as const },
          },
        ]) {
          sent(session(true, undefined, 1)).mockRejectedValueOnce(
            new CanopyClientError(coded),
          );
          await expect(call(true)).rejects.toMatchObject({
            payload: { kind: coded.kind, code: coded.code },
          });
        }

        // A post-dispatch lease eviction, move, or release on a keyed write
        // stays unconfirmed with same-key retry rather than offline/404/409.
        for (const fenced of [
          {
            kind: 'not_found' as const,
            message: 'The client lease expired.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'failed_precondition' as const,
            message: 'The client lease moved to another connection.',
            retry: { kind: 'never' as const },
          },
          {
            kind: 'cancelled' as const,
            message: 'The client lease was released.',
            retry: { kind: 'never' as const },
          },
        ]) {
          sent(session()).mockRejectedValueOnce(new CanopyClientError(fenced));
          const fencedError: unknown = await call(true).then(
            () => 'answered',
            (caught: unknown) => caught,
          );
          expect(route.isCuratedPreSendOutageError(fencedError)).toBe(false);
          expect(fencedError).toMatchObject({
            payload: {
              kind: 'unavailable',
              ...(isCapabilitySetup
                ? { code: 'core.catalog.mcpCurated.daemonUnavailable' }
                : {}),
              retry: { kind: 'same_idempotency_key' },
            },
          });
        }

        // Ordinary domain 404 and 409 errors still pass through unchanged.
        sent(session()).mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'not_found',
            message: 'Project not found.',
            retry: { kind: 'never' },
          }),
        );
        await expect(call(true)).rejects.toMatchObject({
          payload: { kind: 'not_found', message: 'Project not found.' },
        });
        sent(session()).mockRejectedValueOnce(
          new CanopyClientError({
            kind: 'failed_precondition',
            message: 'Organization is locked.',
            retry: { kind: 'never' },
          }),
        );
        await expect(call(true)).rejects.toMatchObject({
          payload: {
            kind: 'failed_precondition',
            message: 'Organization is locked.',
          },
        });
      }
      expect(inProcess).not.toHaveBeenCalled();

      // The hand-backs are not outages: a daemon without the account, with
      // another account, or not offering the operation.
      const handBack = session();
      for (const payload of [
        {
          kind: 'capability_unavailable' as const,
          code: `${codes}.hostUnattached` as const,
          message: 'No cloud account.',
          retry: { kind: 'never' as const },
        },
        {
          kind: 'failed_precondition' as const,
          code: `${codes}.accountMismatch` as const,
          message: 'Another account.',
          retry: { kind: 'never' as const },
        },
      ]) {
        sent(handBack).mockRejectedValueOnce(new CanopyClientError(payload));
        await expect(call(true)).resolves.toEqual({ inProcess: true });
      }
      const unadvertised = session(false);
      await expect(call(true)).resolves.toEqual({ inProcess: true });
      expect(sent(unadvertised)).not.toHaveBeenCalled();
      expect(inProcess).toHaveBeenCalledTimes(3);

      // Without the option (any other caller), an outage keeps today's
      // in-process path, and a local acquisition refusal keeps its wrapped error.
      context.setLatched(true);
      await expect(call()).resolves.toEqual({ inProcess: true });
      context.setLatched(false);
      context.mockGet.mockRejectedValueOnce(
        markUnreachable(new Error('no daemon'), 'start_failed'),
      );
      await expect(call(false)).resolves.toEqual({ inProcess: true });
      expect(inProcess).toHaveBeenCalledTimes(5);
      if (!isCapabilitySetup) {
        context.mockGet.mockRejectedValueOnce(electronDaemonRefusal());
        await expect(call()).rejects.toBeInstanceOf(CanopyOperationError);
      }
    },
  );

  it('CAN-9913: real connection proxy gate maps pre-forward close/recovery hold to offline (0 transport sends) and post-forward abort to uncertain on writes', async () => {
    const route = context.route();
    const { createElectronDaemonConnectionService } =
      await import('../electron-daemon-connection');
    const inProcess = jest.fn(() => Promise.resolve({ inProcess: true }));
    const writeParams = {
      ...WRITES[0][1],
      _meta: { idempotencyKey: 'key-proxy-gate' },
    };

    const runWithProxy = async (
      mode:
        | 'pre-forward-close-during-get'
        | 'pre-forward-close-before-client'
        | 'pre-forward-close-after-client'
        | 'pre-forward-hold'
        | 'post-forward-close',
      effect: 'write' | 'read',
    ): Promise<{ error: unknown; forwarded: number }> => {
      let currentHold: 'none' | 'recovery' = 'none';
      let forwarded = 0;
      let connectionsRef: ReturnType<
        typeof createElectronDaemonConnectionService
      > | null = null;
      const connections = createElectronDaemonConnectionService({
        enabled: true,
        authorityId: 'local',
        hold: () => currentHold,
        cleanupTimeoutMs: 1_000,
        attach: async (signal) => {
          signal.throwIfAborted();
          if (mode === 'pre-forward-close-during-get') {
            void connectionsRef?.dispose();
            await new Promise<void>((resolve) => setImmediate(resolve));
            signal.throwIfAborted();
          }
          const controller = new AbortController();
          const transport = new AbortController();
          let resolveClosed = (): void => undefined;
          const transportClosed = new Promise<void>((resolve) => {
            resolveClosed = resolve;
          });
          const hangUp = (): void => {
            if (!controller.signal.aborted) controller.abort();
            if (!transport.signal.aborted) transport.abort();
            resolveClosed();
          };
          const client = {
            identity: { authorityId: 'local', profile: 'core' as const },
            signal: controller.signal,
            manifest: {
              has: (): boolean => true,
              schemaRevisions: new Map([[WRITES[0][0], 2]]),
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
                  leaseId: 'lease-1',
                  expiresAt: new Date(Date.now() + 60_000).toISOString(),
                  renewAfterMs: 15_000,
                  revision: 0,
                });
              }
              if (name === 'core.client.lease.release')
                return Promise.resolve({});
              forwarded += 1;
              if (mode === 'post-forward-close') {
                void connectionsRef?.dispose();
                return Promise.reject(new Error('socket closed after send'));
              }
              return Promise.resolve({});
            },
            query: (): Promise<Record<string, unknown>> => {
              forwarded += 1;
              if (mode === 'post-forward-close') {
                void connectionsRef?.dispose();
                return Promise.reject(new Error('socket closed after send'));
              }
              return Promise.resolve({});
            },
            connection: { transportClosed, signal: transport.signal },
            close: (): Promise<void> => {
              hangUp();
              return Promise.resolve();
            },
            drop: hangUp,
          };
          return Promise.resolve(client as never);
        },
      });
      connectionsRef = connections;
      context.mockGet.mockImplementationOnce(async (caller, signal) => {
        const acquired = await connections.get(
          caller as never,
          signal as never,
        );
        if (mode === 'pre-forward-close-before-client') {
          await connections.dispose();
          return acquired;
        }
        const fencedClient = acquired.client;
        if (mode === 'pre-forward-close-after-client')
          await connections.dispose();
        if (mode === 'pre-forward-hold') currentHold = 'recovery';
        return { client: fencedClient };
      });
      const error: unknown = await (
        effect === 'write'
          ? route.writeCapabilitySetupInDaemon(
              WRITES[0][0],
              writeParams as never,
              'account-a',
              inProcess as never,
              { failClosed: true },
            )
          : route.readCapabilitySetupInDaemon(
              READS[0][0],
              READS[0][1],
              'account-a',
              inProcess as never,
              { failClosed: true },
            )
      ).then(
        () => 'answered',
        (caught: unknown) => caught,
      );
      await connections.dispose();
      return { error, forwarded };
    };

    for (const mode of [
      'pre-forward-close-during-get',
      'pre-forward-close-before-client',
      'pre-forward-close-after-client',
      'pre-forward-hold',
    ] as const) {
      const writeOutcome = await runWithProxy(mode, 'write');
      expect(writeOutcome.forwarded).toBe(0);
      expect(writeOutcome.error).toMatchObject({
        payload: {
          kind: 'unavailable',
          details: { idempotencyKey: 'key-proxy-gate', outcome: 'not_sent' },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(route.isCuratedPreSendOutageError(writeOutcome.error)).toBe(true);

      const readOutcome = await runWithProxy(mode, 'read');
      expect(readOutcome.forwarded).toBe(0);
      expect(readOutcome.error).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      expect(route.isCuratedPreSendOutageError(readOutcome.error)).toBe(true);
    }

    const postWrite = await runWithProxy('post-forward-close', 'write');
    expect(postWrite.forwarded).toBe(1);
    expect(route.isCuratedPreSendOutageError(postWrite.error)).toBe(false);
    expect(postWrite.error).toMatchObject({
      payload: {
        kind: 'unavailable',
        code: 'core.catalog.mcpCurated.daemonUnavailable',
        retry: { kind: 'same_idempotency_key' },
      },
    });

    const postRead = await runWithProxy('post-forward-close', 'read');
    expect(postRead.forwarded).toBe(1);
    expect(route.isCuratedPreSendOutageError(postRead.error)).toBe(true);
    expect(postRead.error).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    // Caller-initiated cancellation after acquisition starts stays cancelled
    // without a pre-forward outage tag (exercises get()'s .catch branch).
    const { isElectronDaemonPreForwardRefusal } =
      await import('../electron-daemon-connection');
    const requester = new AbortController();
    let cancelAttachEntered = false;
    const cancelConnections = createElectronDaemonConnectionService({
      enabled: true,
      authorityId: 'local',
      attach: async (signal) => {
        cancelAttachEntered = true;
        requester.abort();
        await new Promise<void>((resolve) => setImmediate(resolve));
        signal.throwIfAborted();
        return Promise.reject(new Error('should have aborted'));
      },
    });
    const cancelError: unknown = await cancelConnections
      .get(
        {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:catalog-mcp-curated',
          authorityId: 'local',
          interfaceKind: 'desktop',
          grants: ['core.catalog.read'],
        },
        requester.signal,
      )
      .then(
        () => 'answered',
        (caught: unknown) => caught,
      );
    expect(cancelAttachEntered).toBe(true);
    expect(cancelError).toMatchObject({ payload: { kind: 'cancelled' } });
    expect(isElectronDaemonPreForwardRefusal(cancelError)).toBe(false);
    await cancelConnections.dispose();
    expect(inProcess).not.toHaveBeenCalled();
  });
}
