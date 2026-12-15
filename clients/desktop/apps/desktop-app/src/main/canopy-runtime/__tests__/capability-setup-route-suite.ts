/**
 * CAN-9911: Electron main's daemon route for the organization capability
 * setup and admin recommended-connector operations. Registered inside the
 * MCP curated route block of daemon-route-telemetry.test.ts, which mocks the
 * daemon connection, health and host platform (win32 by default).
 */
import type * as McpCuratedRouteModule from '../../lib/daemon-mcp-curated-route';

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

export function registerCapabilitySetupRouteCases(
  context: CapabilitySetupRouteContext,
): void {
  const session = (
    advertised = true,
    signal: AbortSignal = new AbortController().signal,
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
      manifest: { has: (): boolean => advertised },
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
}
