import { execFileSync } from 'node:child_process';
import crypto, { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { duplexPair } from 'node:stream';
import { inspect } from 'node:util';
import {
  connectCanopyClient,
  createCanopyDaemonHostLaunch,
  createDaemonOwnerCredential,
  type CanopyDaemonHostLaunchOptions,
  type CanopyDaemonMigrationLaunch,
  type CanopyOwnedDaemonChildren,
} from '@canopy/core-client/node';
import {
  CanopyClientError,
  createCanopyClient,
  createCanopyClientLease,
  type CanopyClient,
} from '@canopy/core-client';
import { isCanopyAnswer } from '@canopy/core-client/outcome';
import {
  createCanopyDaemonServerProof,
  createCanopyDesktopPeerProof,
  createCanopyFramedConnection,
  createCanopyOwnerProof,
  encodeCanopyJsonFrame,
  runCanopyChannelConformance,
  runCanopyLeaseConformance,
  runCanopyTransportConformance,
  type CanopyChannelConformanceTarget,
  type CanopyConformancePairOptions,
  type CanopyFramedPair,
  type CanopyLeaseConformanceTarget,
} from '@canopy/core-transport';
import type {
  CanopyByteChannel,
  CanopyFramedConnection,
} from '@canopy/core-transport/types';
import {
  CANOPY_RUNTIME_QUERY_DEFINITIONS,
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  createCanopyDispatcher,
  createCanopyRuntime,
  createOperationRegistry,
  type CanopyHandlerContext,
  type CanopyDispatcher,
  type CanopyRuntime,
  type CanopyRuntimeQueries,
  type CanopyRuntimeStreams,
  type CanopyStreamHandle,
  type PlatformEndpointListener,
  type PlatformPipePeer,
  type PlatformUnixSocketAddress,
} from '@canopy/core-runtime';
import {
  acceptCanopyFramedConnections,
  CANOPY_OWNER_LEASE_GRACE_MS,
  canopyWindowsPipeClaimAuthorized,
  createCanopyOwnerHandover,
  createCanopyOwnerProofVerifier,
  serveCanopyControlStream,
  serveCanopyDaemonControlPlane,
  type CanopyControlConnectionIdentity,
  type CanopyOwnerHandover,
  type CanopyOwnerProcessState,
  type CanopyControlStreamOptions,
  type CanopyControlStreamSession,
  type CanopyDaemonClock,
  type CanopyDaemonControlPlaneOptions,
} from '@canopy/core-runtime/node';
import {
  CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES,
  CANOPY_NOT_ADMITTED_CODE,
  CANOPY_OUTCOME_UNKNOWN_CODE,
  canopyErrorSchemaDeclaresCode,
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  CanopyKeyedRetryDirectiveSchema,
  CORE_RUNTIME_OWNER_INSTRUCTIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_TRANSPORT_STREAM_DEFINITIONS,
  CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS,
  CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_INSTRUCTION_DEFINITIONS,
  CORE_VAULT_QUERY_DEFINITIONS,
  CANOPY_OVERLOAD_MESSAGE,
  CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
  LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
  LedgerQueryErrorSchema,
  safeParseCanopySchema,
  type CanopyInstructionDefinitionMap,
  WORKER_QUERY_DEFINITIONS,
  CanopyErrorPayloadSchema,
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  CoreClientLeaseSchema,
  CoreEventsSubscribeOpenResultSchema,
  type CanopyOperationName,
  composeCanopyOperationEnvelopes,
  decodeCanopyError,
  encodeCanopyError,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  VAULT_LEASE_REFUSALS,
  vaultError,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyJsonRpcId,
  type CanopyJsonRpcMessage,
  type CoreClientLease,
  type CoreClientCapabilitiesRegisterResult,
} from '@canopy/protocol/canopy-core';
import {
  createPlatformEndpointServices,
  loadSocketPeer,
} from '@canopy/core-platform';
import { z } from 'zod';
import {
  FixtureCleanup,
  requireCompletedPhases,
  type FixtureRelease,
} from './fixtures/pipe-test-cleanup';
import { manualClock, echo, HOLD } from './fixtures/control-plane-conformance';
import { canopyErrorReferenceFit } from '@canopy/core-runtime/node';
import { CORE_ERROR_REFERENCE_CAPABILITY } from '@canopy/protocol/canopy-core';

function isWorkerOperationName(
  name: string,
): name is `worker.${string}.${string}` {
  return /^worker\.[^.]+\..+$/.test(name);
}

const posix = process.platform === 'win32' ? describe.skip : describe;
const AUTH = { secret: 'socket-secret', dataRootHash: '0'.repeat(64) };
const GRACE_MS = 30_000;

let directory = '';
let sockets = 0;
let cleanup: FixtureCleanup;
let files: FixtureRelease;
beforeEach(async () => {
  cleanup = new FixtureCleanup();
  const acquired = await cleanup.acquire(
    () => mkdtemp(join(tmpdir(), 'c6-')),
    (directory) => rm(directory, { recursive: true, force: true }),
  );
  files = acquired.release;
  directory = await realpath(acquired.value);
});
afterEach(async () => {
  const failures = await cleanup.close();
  if (failures) throw new Error(`Fixture teardown incomplete (${failures})`);
}, 20_000);

async function bindListener(scope: FixtureCleanup): Promise<{
  listener: PlatformEndpointListener<PlatformUnixSocketAddress>;
  release: FixtureRelease;
}> {
  const endpoints = createPlatformEndpointServices(
    process.platform === 'darwin' ? 'darwin' : 'linux',
  );
  if (endpoints.semantics !== 'filesystem-socket')
    throw new Error('Unix sockets required.');
  const path = join(directory, `${(sockets += 1)}.sock`);
  const { value: listener, release } = await scope.acquire(
    async () => {
      const bound = await endpoints.bind({ kind: 'unix-socket', path });
      if (bound.kind !== 'bound') throw new Error('Socket in use.');
      return bound.listener;
    },
    (listener) => listener.close(),
  );
  return { listener: { ...listener, close: () => release.release() }, release };
}

async function connect(
  path: string,
  options: CanopyConformancePairOptions = {},
  scope = cleanup.fork([files]),
): Promise<{
  client: CanopyFramedConnection;
  clientWire: ReturnType<typeof createConnection>;
}> {
  return scope.initialize(async () => {
    const clientWire = createConnection(path);
    const closed = new Promise<void>((resolve) =>
      clientWire.once('close', () => resolve()),
    );
    scope.own(async () => {
      clientWire.destroy();
      await closed;
    });
    const client = await createCanopyFramedConnection(clientWire, {
      role: 'client',
      auth: {
        secret: options.clientSecret ?? AUTH.secret,
        dataRootHash: options.clientDataRootHash ?? AUTH.dataRootHash,
      },
      maxFrameBytes: options.maxFrameBytes,
      maxBufferedMessages: options.maxBufferedMessages,
      handshakeTimeoutMs: 2_000,
    });
    return { client, clientWire };
  });
}

/** A real Unix socket per pair; its listener closes once both ends have. */
async function socketPair(
  options: CanopyConformancePairOptions = {},
): Promise<CanopyFramedPair> {
  const scope = cleanup.fork([files]);
  return scope.initialize(async () => {
    const { listener } = await bindListener(scope);
    const server = new Promise<CanopyFramedConnection>((resolve) => {
      acceptCanopyFramedConnections({
        listener,
        auth: AUTH,
        connection: {
          maxFrameBytes: options.maxFrameBytes,
          maxBufferedMessages: options.maxBufferedMessages,
          handshakeTimeoutMs: 2_000,
        },
        onConnection: resolve,
      });
    });
    const { client, clientWire } = await connect(
      listener.address.path,
      options,
      scope.fork(),
    );
    const pair = { client, server: await server, clientWire };
    const closeWhenDone = (): void => {
      if (client.signal.aborted && pair.server.signal.aborted)
        void listener.close().catch(() => undefined);
    };
    client.signal.addEventListener('abort', closeWhenDone);
    pair.server.signal.addEventListener('abort', closeWhenDone);
    return pair;
  });
}

const INSTRUCTIONS = defineCanopyInstructionRegistry('core', {
  'core.events.ack': CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.ack'],
  'core.example.write': defineCanopyInstruction({
    plane: 'core',
    domain: 'example',
    version: 1,
    placement: 'core-only',
    idempotency: 'keyed',
    requiredGrants: [],
    params: CanopyStreamCursorSchema,
    result: CanopyStreamCursorSchema,
    error: CanopyErrorPayloadSchema,
  }),
});

type Kernel = CanopyRuntime<
  CanopyDispatcher<
    CanopyRuntimeQueries,
    typeof INSTRUCTIONS,
    CanopyRuntimeStreams
  >
>;

async function startedKernel(scope = cleanup.fork([files])): Promise<{
  runtime: Kernel;
  shutdown: FixtureRelease;
}> {
  const runtime = createCanopyRuntime({
    profile: 'core',
    identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
    definitions: { queries: {}, instructions: INSTRUCTIONS, streams: {} },
    owners: [
      { name: 'core.example', operations: ['core.example.write'] },
      { name: 'core.events', operations: ['core.events.ack'] },
    ],
    services: [],
    principalFor: () => 'interface',
    phaseDeadlineMs: 1_000,
    createDispatcher: (input) =>
      createCanopyDispatcher({
        profile: input.profile,
        definitions: input.definitions,
        handlers: {
          ...input.runtimeHandlers,
          instructions: {
            'core.example.write': (params) => params,
            'core.events.ack': ({ cursor }) => ({ acknowledgedCursor: cursor }),
          },
        },
      }),
  });
  const started = runtime.start();
  const shutdown = scope.own(async () => {
    await started.catch(() => undefined);
    await requireCompletedPhases(runtime.shutdown('test'));
  });
  return scope.initialize(async () => {
    await started;
    return { runtime, shutdown };
  });
}

async function controlPlane(
  overrides: Partial<CanopyDaemonControlPlaneOptions> = {},
): Promise<{
  path: string;
  clock: ReturnType<typeof manualClock>;
  runtime: Kernel;
  plane: ReturnType<typeof serveCanopyDaemonControlPlane>;
  close(): Promise<void>;
}> {
  const scope = cleanup.fork([files]);
  return scope.initialize(async () => {
    const { listener, release: listenerRelease } = await bindListener(scope);
    const { runtime, shutdown } = await startedKernel(scope);
    const clock = manualClock();
    const plane = serveCanopyDaemonControlPlane({
      binding: { listener, auth: AUTH },
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      callerFor: ({ connectionId, lease }) => ({
        principalId: 'local-user',
        clientInstanceId: lease?.clientInstanceId ?? connectionId,
        authorityId: 'local',
        interfaceKind: lease?.interfaceKind ?? 'test',
        grants: ['core.runtime.read', 'core.client.manage', 'core.events.read'],
      }),
      buildVersion: '0.0.0-test',
      idleGrace: { graceMs: GRACE_MS },
      onIdle: () => undefined,
      clock,
      ...overrides,
    });
    const planeRelease = scope.own(() => plane.close());
    listenerRelease.dependsOn(planeRelease);
    shutdown.dependsOn(listenerRelease);
    return {
      path: listener.address.path,
      clock,
      runtime,
      plane: { ...plane, close: () => planeRelease.release() },
      close: async (): Promise<void> => {
        const failures = await scope.close();
        if (failures)
          throw new Error(`Fixture teardown incomplete (${failures})`);
      },
    };
  });
}

const ACQUIRE = {
  clientInstanceId: 'client',
  interfaceKind: 'cli',
  label: 'CLI',
  interactive: false,
  foreground: true,
  renewalIntervalMs: 15_000,
} as const;

posix('lease-owned registrations', () => {
  const declaration = {
    capabilities: [
      {
        name: 'core.test.presentation',
        version: 1,
        inputSchema: {},
        outputSchema: {},
      },
    ],
    _meta: { idempotencyKey: 'declaration' },
  };
  const clients = new Set<{ close(): Promise<void> }>();
  afterEach(async () => {
    await Promise.all(Array.from(clients, (client) => client.close()));
    clients.clear();
  });
  type Client = CanopyClient<
    typeof CANOPY_RUNTIME_QUERY_DEFINITIONS,
    typeof CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
    typeof CORE_TRANSPORT_STREAM_DEFINITIONS
  >;
  async function attached(path: string): Promise<Client> {
    const client = await connectCanopyClient({
      endpoint: { kind: 'socket', path, auth: AUTH },
      clientName: 'lifecycle',
      clientVersion: '0',
      definitions: {
        queries: CANOPY_RUNTIME_QUERY_DEFINITIONS,
        instructions: CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
        streams: CORE_TRANSPORT_STREAM_DEFINITIONS,
      },
    });
    clients.add(client);
    return client;
  }
  const release = (client: Client): ReturnType<Client['instruction']> =>
    client.instruction('core.client.lease.release', {
      reason: 'normal_shutdown',
    });

  const acquire = (
    client: Client,
    key: string,
    previousLeaseId?: string,
    clientInstanceId: string = ACQUIRE.clientInstanceId,
  ): Promise<CoreClientLease> =>
    client.instruction('core.client.lease.acquire', {
      ...ACQUIRE,
      clientInstanceId,
      previousLeaseId,
      _meta: { idempotencyKey: key },
    });
  const declare = (
    client: Client,
  ): Promise<CoreClientCapabilitiesRegisterResult> =>
    client.instruction('core.client.capabilities.register', declaration);
  function gate(): { promise: Promise<void>; open(): void } {
    let open = (): void => {};
    const promise = new Promise<void>((done) => (open = done));
    return { promise, open };
  }
  it('delivers typed TTL eviction only to its owner and replays a real declaration', async () => {
    const daemon = await controlPlane();
    const client = await attached(daemon.path);
    const foreign = await attached(daemon.path);
    const otherEvents = jest.fn();
    foreign.onLeaseEvicted(otherEvents);
    const events = jest.fn();
    client.onLeaseEvicted(events);
    const issued: string[] = [];
    const registered = gate();
    const replayed = gate();
    const owner = createCanopyClientLease({
      client,
      attach: () => attached(daemon.path),
      identity: {
        clientInstanceId: 'owner',
        interfaceKind: 'cli',
        label: 'owner',
      },
      renewalIntervalMs: 15_000,
      presence: () => ({ interactive: false, foreground: false }),
    });
    owner.register('presentation', async (lease, connected) => {
      await declare(connected);
      issued.push(lease.leaseId);
      if (issued.length === 1) registered.open();
      else replayed.open();
    });
    try {
      await owner.acquire();
      await registered.promise;
      await acquire(foreign, 'foreign', undefined, 'foreign');
      await daemon.clock.advance(59_999);
      await foreign.instruction('core.client.lease.renew', {
        expectedRevision: 0,
        interactive: false,
        foreground: true,
      });
      await daemon.clock.advance(1);
      await replayed.promise;
      expect(issued[1]).not.toBe(issued[0]);
      expect(events).toHaveBeenCalledWith({
        leaseId: issued[0],
        reason: 'expired',
        releasedRegistrationCount: 1,
      });
      expect(otherEvents).not.toHaveBeenCalled();
      await release(foreign);
      const moved = await attached(daemon.path);
      const ended = gate();
      moved.onLeaseEvicted((event) => {
        otherEvents(event);
        ended.open();
      });
      await acquire(moved, 'move', issued[1], 'owner');
      await daemon.clock.advance(60_000);
      await ended.promise;
      await client.query('core.runtime.health.get', {});
      expect(events).toHaveBeenCalledTimes(1);
      expect(otherEvents).toHaveBeenCalledWith({
        leaseId: issued[1],
        reason: 'expired',
        releasedRegistrationCount: 1,
      });
    } finally {
      await owner.release('normal_shutdown');
      await daemon.close();
    }
  });

  it('fences late async stream registration and reports the failed request on release', async () => {
    const { runtime, shutdown } = await startedKernel();
    let entered = gate();
    let completion = gate();
    const signals: (AbortSignal | undefined)[] = [];
    const closed = jest.fn();
    const daemon = await controlPlane({
      dispatcher: {
        ...runtime.dispatcher,
        openStream: async (
          _method,
          _body,
          options,
        ): ReturnType<CanopyDispatcher['openStream']> => {
          signals.push(options.signal);
          const handle = await runtime.dispatcher.openStream(
            'core.runtime.events',
            {},
            options,
          );
          entered.open();
          await completion.promise;
          return {
            ...handle,
            close: (): void => {
              closed();
              handle.close();
              throw new Error('disposer failed after cleanup');
            },
          };
        },
      },
    });
    const client = await attached(daemon.path);
    try {
      await acquire(client, 'late');
      const opening = client.openStream('core.runtime.events', {});
      const rejected = expect(opening).rejects.toMatchObject({
        payload: { kind: 'not_found' },
      });
      await entered.promise;
      const result = await release(client);
      expect(result.releasedRegistrationCount).toBe(1);
      expect(result.failedRequestIds).toHaveLength(1);
      completion.open();
      await rejected;
      expect(closed).toHaveBeenCalledTimes(1);
      await expect(release(client)).resolves.toMatchObject({
        releasedRegistrationCount: 0,
        failedRequestIds: [],
      });
    } finally {
      completion.open();
      await daemon.close();
    }
    const bound = await controlPlane({
      leaseBoundOperations: ['core.runtime.events'],
      dispatcher: {
        ...runtime.dispatcher,
        openStream: async (
          _m,
          _b,
          options,
        ): ReturnType<CanopyDispatcher['openStream']> => {
          signals.push(options.signal);
          const h = await runtime.dispatcher.openStream(
            'core.runtime.events',
            {},
            options,
          );
          entered.open();
          await completion.promise;
          return {
            ...h,
            close: () => {
              closed();
              h.close();
              throw new Error('disposer failed after cleanup');
            },
          };
        },
      },
    });
    const [a, b] = [await attached(bound.path), await attached(bound.path)];
    try {
      for (const [mode, kind, message] of [
        ['release', 'cancelled', 'The client lease was released.'],
        [
          'move',
          'failed_precondition',
          'The client lease moved to another connection.',
        ],
      ] as const) {
        [entered, completion] = [gate(), gate()];
        const held = await acquire(a, `late-${mode}`);
        const rej = expect(
          a.openStream('core.runtime.events', {}),
        ).rejects.toMatchObject({
          payload: { kind, message, retry: { kind: 'never' } },
        });
        await entered.promise;
        expect(signals[signals.length - 1]?.aborted).toBe(false);
        if (mode === 'release') {
          expect(await release(a)).toMatchObject({
            releasedRegistrationCount: 1,
            failedRequestIds: [expect.any(String)],
          });
          await acquire(a, 'late-reacquire');
        } else await acquire(b, 'late-move-takeover', held.leaseId);
        expect(signals[signals.length - 1]?.aborted).toBe(true);
        completion.open();
        await rej;
      }
      expect(closed).toHaveBeenCalledTimes(3);
    } finally {
      completion.open();
      await bound.close();
      await shutdown.release();
    }
  });
  it('retains actual declarations through grace, isolates owners, and reports cleanup', async () => {
    const daemon = await controlPlane();
    try {
      const first = await attached(daemon.path);
      const held = await acquire(first, 'first');
      const registered = await declare(first);
      const replacement = {
        capabilities: [
          ...declaration.capabilities,
          { ...declaration.capabilities[0], name: 'core.test.second' },
        ],
        _meta: { idempotencyKey: 'replacement' },
      };
      await expect(
        first.instruction('core.client.capabilities.register', replacement),
      ).resolves.toMatchObject({ registrationRevision: 2 });
      expect(first.manifest.has('operations', 'core.test.presentation')).toBe(
        false,
      );
      expect(first.manifest.has('streams', 'core.events.subscribe')).toBe(
        false,
      );
      const foreign = await attached(daemon.path);
      await acquire(foreign, 'foreign', undefined, 'foreign');
      await expect(release(foreign)).resolves.toMatchObject({
        releasedRegistrationCount: 0,
      });
      await first.close();
      await whenDetached(daemon.plane, held.leaseId);
      await daemon.clock.advance(9_999);
      const rebound = await attached(daemon.path);
      await acquire(rebound, 'reconnect', held.leaseId);
      await expect(declare(rebound)).resolves.toEqual(registered);
      await expect(release(rebound)).resolves.toMatchObject({
        released: true,
        releasedRegistrationCount: 2,
        failedRequestIds: [],
      });
      await expect(release(rebound)).resolves.toMatchObject({
        released: false,
        releasedRegistrationCount: 0,
      });
      await expect(declare(rebound)).rejects.toMatchObject({
        payload: { kind: 'not_found' },
      });
    } finally {
      await daemon.close();
    }
  });

  it('counts runtime subscription declarations retained after transport loss', async () => {
    const daemon = await controlPlane();
    try {
      const first = await attached(daemon.path);
      const held = await acquire(first, 'stream');
      await first.openStream('core.runtime.events', {});
      await first.openStream('core.runtime.events', {});
      await first.close();
      await whenDetached(daemon.plane, held.leaseId);
      const second = await attached(daemon.path);
      await acquire(second, 'stream-rebind', held.leaseId);
      await second.openStream('core.runtime.events', {});
      await expect(release(second)).resolves.toMatchObject({
        releasedRegistrationCount: 2,
      });
    } finally {
      await daemon.close();
    }
  });
});

const initialize = (
  id: number,
  protocolVersions: number[] = [1],
  metadata?: Record<string, unknown>,
): Parameters<CanopyFramedConnection['send']>[0] => ({
  jsonrpc: '2.0',
  id,
  method: 'core.runtime.initialize',
  params: {
    client: { name: 'test', version: '0', protocolVersions, capabilities: [] },
    ...(metadata ? { _meta: metadata } : {}),
  },
});

async function call(
  client: CanopyFramedConnection,
  message: Parameters<CanopyFramedConnection['send']>[0],
): Promise<{ result?: unknown; error?: unknown }> {
  await client.send(message);
  const response = await client.receive();
  if (!('id' in response) || 'method' in response)
    throw new Error('Expected a response.');
  return response;
}

runCanopyTransportConformance({
  name: 'unix-socket',
  createPair: socketPair,
  describe: posix,
  it,
  todo: it.todo,
});

function whenDetached(
  plane: ReturnType<typeof serveCanopyDaemonControlPlane>,
  leaseId: string,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const check = (): void => {
      if (plane.leases.holder(leaseId) !== null) return;
      off();
      resolve();
    };
    const off = plane.leases.onChange(check);
    check();
  });
}

const LEASE_TARGET: CanopyLeaseConformanceTarget = {
  name: 'control plane',
  start: async () => {
    const daemon = await controlPlane();
    const clients: CanopyFramedConnection[] = [];
    return {
      connect: async (): Promise<CanopyFramedConnection> => {
        const { client } = await connect(daemon.path);
        clients.push(client);
        return client;
      },
      now: (): number => daemon.clock.now(),
      advance: (ms): Promise<void> => daemon.clock.advance(ms),
      whenDetached: (leaseId) => whenDetached(daemon.plane, leaseId),
      reconnectGraceMs: 10_000,
      close: async (): Promise<void> => {
        clients.forEach((client) => client.close());
        await daemon.close();
      },
    };
  },
};

runCanopyLeaseConformance({
  name: 'unix-socket',
  target: LEASE_TARGET,
  describe: posix,
  it,
});

const CHANNEL_TARGET: CanopyChannelConformanceTarget = {
  name: 'control plane',
  echoKind: 'conformance.echo',
  holdKind: 'conformance.hold',
  start: async () => {
    const daemon = await controlPlane({
      channels: {
        kinds: {
          'conformance.echo': { accept: (channel) => void echo(channel) },
          'conformance.hold': HOLD,
        },
      },
      connection: { maxChannelBufferedChunks: 4 },
    });
    const clients: CanopyFramedConnection[] = [];
    return {
      connect: async (): Promise<
        Pick<CanopyFramedPair, 'client' | 'clientWire'>
      > => {
        const opened = await connect(daemon.path);
        clients.push(opened.client);
        return opened;
      },
      now: (): number => daemon.clock.now(),
      advance: (ms): Promise<void> => daemon.clock.advance(ms),
      whenDetached: (leaseId) => whenDetached(daemon.plane, leaseId),
      reconnectGraceMs: 10_000,
      close: async (): Promise<void> => {
        clients.forEach((client) => client.close());
        await daemon.close();
      },
    };
  },
};

runCanopyChannelConformance({
  name: 'unix-socket',
  target: CHANNEL_TARGET,
  describe: posix,
  it,
});

/** A connected, initialized client holding a lease. */
async function leased(path: string): Promise<{
  client: CanopyFramedConnection;
  leaseId: string;
  initialized: unknown;
}> {
  const { client } = await connect(path);
  const { result: initialized } = await call(client, initialize(1));
  const { result } = await call(client, {
    jsonrpc: '2.0',
    id: 2,
    method: 'core.client.lease.acquire',
    params: { ...ACQUIRE, _meta: { idempotencyKey: 'channels' } },
  });
  if (
    typeof result !== 'object' ||
    result === null ||
    !('leaseId' in result) ||
    typeof result.leaseId !== 'string'
  )
    throw new Error('Expected a lease.');
  return { client, leaseId: result.leaseId, initialized };
}

const CAPS = { maxChunkBytes: 1_024, maxBufferedChunks: 4 };

function closedWith({
  signal,
}: Pick<CanopyByteChannel, 'signal'>): Promise<unknown> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(signal.reason);
    signal.addEventListener('abort', () => resolve(signal.reason), {
      once: true,
    });
  });
}

posix('daemon control plane over a Unix socket', () => {
  it('fails a protocol-major mismatch closed with the actionable error', async () => {
    const daemon = await controlPlane();
    try {
      const { client } = await connect(daemon.path);
      const error = decodeCanopyError(
        (await call(client, initialize(1, [99]))).error,
      );
      expect(error).toMatchObject({
        kind: 'failed_precondition',
        code: 'core.runtime.invalidState',
        details: {
          supportedProtocolVersions: [1],
          action: 'restart_or_update',
        },
      });
      await expect(client.receive()).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(client.signal.aborted).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it('fails a foreign data root and a wrong token closed', async () => {
    const daemon = await controlPlane();
    try {
      await expect(
        connect(daemon.path, { clientDataRootHash: 'f'.repeat(64) }),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      await expect(
        connect(daemon.path, { clientSecret: 'wrong' }),
      ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
      expect(daemon.plane.leases.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('refuses operations before initialize and serves health after it', async () => {
    const daemon = await controlPlane();
    try {
      const { client } = await connect(daemon.path);
      const health = {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.runtime.health.get',
        params: {},
      } as const;
      expect(decodeCanopyError((await call(client, health)).error).kind).toBe(
        'failed_precondition',
      );
      const { result } = await call(client, initialize(3));
      expect(result).toMatchObject({
        selectedProtocolVersion: 1,
        runtime: { buildVersion: '0.0.0-test', profile: 'core' },
        capabilities: {
          operations: [
            'core.events.ack',
            'core.runtime.health.get',
            'core.runtime.manifest.get',
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.client.capabilities.register',
            'core.events.unsubscribe',
          ],
        },
      });
      expect(
        decodeCanopyError((await call(client, initialize(5))).error).kind,
      ).toBe('failed_precondition');
      expect((await call(client, { ...health, id: 4 })).result).toMatchObject({
        runtime: { runtimeId: 'runtime', state: 'ready' },
      });
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('forwards instructions and streams and rejects unknown methods', async () => {
    const daemon = await controlPlane();
    try {
      const { client } = await connect(daemon.path);
      await call(client, initialize(1));
      const cursor = { daemonEpoch: 'one', sequence: 4 };
      const acked = await call(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.events.ack',
        params: { subscriptionId: 'sub-1', cursor },
      });
      expect(acked.result).toEqual({ acknowledgedCursor: cursor });
      // Registered and granted, but outside the negotiated manifest.
      const unlisted = await call(client, {
        jsonrpc: '2.0',
        id: 5,
        method: 'core.example.write',
        params: { ...cursor, _meta: { idempotencyKey: 'write-1' } },
      });
      expect(decodeCanopyError(unlisted.error).kind).toBe('permission_denied');
      const unknown = await call(client, {
        jsonrpc: '2.0',
        id: 3,
        method: 'core.example.missing',
        params: {},
      });
      expect(unknown.error).toMatchObject({ code: -32601 });

      const envelopes = composeCanopyOperationEnvelopes(
        'core.runtime.events',
        CORE_TRANSPORT_STREAM_DEFINITIONS['core.runtime.events'],
      );
      await call(client, {
        jsonrpc: '2.0',
        id: 10,
        method: 'core.client.lease.acquire',
        params: { ...ACQUIRE, _meta: { idempotencyKey: 'events' } },
      });
      const opened = await call(client, {
        jsonrpc: '2.0',
        id: 4,
        method: 'core.runtime.events',
        params: { cursor: null },
      });
      envelopes.response.parse({ jsonrpc: '2.0', ...opened });
      const stopping = daemon.runtime.shutdown('test');
      const methods: string[] = [];
      for (;;) {
        const frame = await client.receive();
        envelopes.notification?.parse(frame);
        if (!('method' in frame)) throw new Error('Expected a notification.');
        methods.push(frame.method);
        if (frame.method === 'core.runtime.events.end') {
          expect(frame.params).toMatchObject({ outcome: 'completed' });
          break;
        }
      }
      expect(methods).toContain('core.runtime.events.item');
      await stopping;
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('requires the lease grant for lease operations', async () => {
    const daemon = await controlPlane({
      callerFor: ({ connectionId }) => ({
        principalId: 'local-user',
        clientInstanceId: connectionId,
        authorityId: 'local',
        interfaceKind: 'test',
        grants: ['core.runtime.read'],
      }),
    });
    try {
      const { client } = await connect(daemon.path);
      const { result } = await call(client, initialize(1));
      expect(result).toMatchObject({
        capabilities: {
          operations: ['core.runtime.health.get', 'core.runtime.manifest.get'],
        },
      });
      const denied = await call(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.client.lease.release',
        params: { reason: 'normal_shutdown' },
      });
      expect(decodeCanopyError(denied.error).kind).toBe('permission_denied');
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('answers unknown methods before initialize with failed_precondition', async () => {
    const daemon = await controlPlane();
    try {
      const { client } = await connect(daemon.path);
      const early = await call(client, {
        jsonrpc: '2.0',
        id: 1,
        method: 'core.example.missing',
        params: {},
      });
      expect(decodeCanopyError(early.error).kind).toBe('failed_precondition');
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('initializes a zero-grant caller and admits only valid metadata', async () => {
    const daemon = await controlPlane({
      callerFor: ({ connectionId }) => ({
        principalId: 'local-user',
        clientInstanceId: connectionId,
        authorityId: 'local',
        interfaceKind: 'test',
        grants: [],
      }),
    });
    try {
      const { client } = await connect(daemon.path);
      const keyed = await call(
        client,
        initialize(1, [1], { idempotencyKey: 'nope' }),
      );
      expect(decodeCanopyError(keyed.error).kind).toBe('invalid_argument');
      const { client: second } = await connect(daemon.path);
      const { result } = await call(second, initialize(1, [1], {}));
      expect(result).toMatchObject({
        capabilities: { operations: [], streams: [] },
      });
      const health = await call(second, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.runtime.health.get',
        params: {},
      });
      expect(decodeCanopyError(health.error).kind).toBe('permission_denied');
      second.close();
    } finally {
      await daemon.close();
    }
  });

  it('enforces metadata rules on lease operations', async () => {
    const daemon = await controlPlane();
    try {
      const { client, clientWire } = await connect(daemon.path);
      await call(client, initialize(1));
      const lateAcquire = {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.client.lease.acquire',
        params: {
          ...ACQUIRE,
          _meta: {
            idempotencyKey: 'late',
            deadlineAt: '2000-01-01T00:00:00Z',
          },
        },
      } as const;
      await expect(client.send(lateAcquire)).rejects.toMatchObject({
        payload: { kind: 'deadline_exceeded' },
      });
      expect(daemon.plane.leases.size).toBe(0);
      // Exercise the receiver independently, as if the request expired in transit.
      clientWire.write(encodeCanopyJsonFrame(lateAcquire));
      const expired = await client.receive();
      if (!('error' in expired)) throw new Error('Expected a lease refusal.');
      expect(decodeCanopyError(expired.error).kind).toBe('deadline_exceeded');
      expect(daemon.plane.leases.size).toBe(0);
      const keyedRelease = await call(client, {
        jsonrpc: '2.0',
        id: 3,
        method: 'core.client.lease.release',
        params: {
          reason: 'normal_shutdown',
          _meta: { idempotencyKey: 'nope' },
        },
      });
      expect(decodeCanopyError(keyedRelease.error).kind).toBe(
        'invalid_argument',
      );
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('starts the reconnect grace for an acquire buffered before a close', async () => {
    const daemon = await controlPlane();
    try {
      const { client, clientWire } = await connect(daemon.path);
      await call(client, initialize(1));
      clientWire.write(
        Buffer.concat([
          encodeCanopyJsonFrame({
            jsonrpc: '2.0',
            id: 2,
            method: 'core.client.lease.acquire',
            params: { ...ACQUIRE, _meta: { idempotencyKey: 'buffered' } },
          }),
          encodeCanopyJsonFrame({ type: 'connection.close', error: null }),
        ]),
      );
      await new Promise((resolve) =>
        client.signal.addEventListener('abort', resolve, { once: true }),
      );
      await daemon.clock.advance(0);
      expect(daemon.plane.leases.size).toBe(1);
      await daemon.clock.advance(10_000);
      expect(daemon.plane.leases.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('applies a release sent together with the connection close', async () => {
    const daemon = await controlPlane();
    try {
      const ends: string[] = [];
      daemon.plane.leases.onEnd((_lease, end) => ends.push(end));
      const { client, clientWire } = await connect(daemon.path);
      await call(client, initialize(1));
      await call(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.client.lease.acquire',
        params: { ...ACQUIRE, _meta: { idempotencyKey: 'release-close' } },
      });
      clientWire.write(
        Buffer.concat([
          encodeCanopyJsonFrame({
            jsonrpc: '2.0',
            id: 3,
            method: 'core.client.lease.release',
            params: { reason: 'normal_shutdown' },
          }),
          encodeCanopyJsonFrame({ type: 'connection.close', error: null }),
        ]),
      );
      await new Promise((resolve) =>
        client.signal.addEventListener('abort', resolve, { once: true }),
      );
      await daemon.clock.advance(0);
      expect(ends).toEqual(['released']);
      expect(daemon.plane.leases.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('refuses requests beyond the per-connection limit', async () => {
    const daemon = await controlPlane({ maxActiveRequests: 1 });
    try {
      const { client } = await connect(daemon.path);
      await call(client, initialize(1));
      // An open stream holds its request slot.
      await client.send({
        jsonrpc: '2.0',
        id: 2,
        method: 'core.runtime.events',
        params: { cursor: null },
      });
      await client.send({
        jsonrpc: '2.0',
        id: 3,
        method: 'core.runtime.health.get',
        params: {},
      });
      for (;;) {
        const message = await client.receive();
        if (!('id' in message) || 'method' in message || message.id !== 3)
          continue;
        if (!('error' in message))
          throw new Error(
            'Expected an error response for the over-limit request.',
          );
        expect(decodeCanopyError(message.error).kind).toBe(
          'resource_exhausted',
        );
        break;
      }
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('keeps a full connection renewing its lease (CAN-10106)', async () => {
    const daemon = await controlPlane({ maxActiveRequests: 2 });
    try {
      const { client } = await connect(daemon.path);
      await call(client, initialize(1));
      const acquired = await call(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.client.lease.acquire',
        params: { ...ACQUIRE, _meta: { idempotencyKey: 'full' } },
      });
      expect(acquired.error).toBeUndefined();
      // Two open streams fill both request slots.
      for (const id of [3, 4])
        await client.send({
          jsonrpc: '2.0',
          id,
          method: 'core.runtime.events',
          params: { cursor: null },
        });
      for (const [id, method, params] of [
        [5, 'core.runtime.health.get', {}],
        [
          6,
          'core.client.lease.renew',
          { expectedRevision: 0, interactive: false, foreground: true },
        ],
      ] as const)
        await client.send({ jsonrpc: '2.0', id, method, params });
      const answers = new Map<unknown, unknown>();
      while (answers.size < 2) {
        const message = await client.receive();
        if (!('id' in message) || 'method' in message) continue;
        if (message.id === 5 || message.id === 6)
          answers.set(
            message.id,
            'error' in message
              ? decodeCanopyError(message.error).kind
              : message.id === 6
                ? `revision ${String((message.result as { revision?: unknown }).revision)}`
                : 'ok',
          );
      }
      // An ordinary request is still refused; the lease renew is served.
      expect(answers.get(5)).toBe('resource_exhausted');
      expect(answers.get(6)).toBe('revision 1');
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('serves core.runtime.health.get to the lane K client', async () => {
    const daemon = await controlPlane();
    try {
      const client = await connectCanopyClient({
        endpoint: { kind: 'socket', path: daemon.path, auth: AUTH },
        clientName: 'test',
        clientVersion: '0',
        definitions: {
          queries: CANOPY_RUNTIME_QUERY_DEFINITIONS,
          instructions: {},
          streams: {},
        },
      });
      const health = await client.query('core.runtime.health.get', {});
      expect(health.runtime).toEqual(
        (
          await daemon.runtime.dispatcher.query(
            'core.runtime.health.get',
            {},
            {
              caller: {
                principalId: 'local-user',
                clientInstanceId: 'test',
                authorityId: 'local',
                interfaceKind: 'test',
                grants: ['core.runtime.read'],
              },
            },
          )
        ).runtime,
      );
      await client.close();
    } finally {
      await daemon.close();
    }
  });

  it('runs the phased stop after the idle grace with no lease', async () => {
    let report: Promise<unknown> | undefined;
    const daemon = await controlPlane({
      onIdle: () => {
        report = daemon.runtime.shutdown('idle');
      },
    });
    try {
      await daemon.clock.advance(GRACE_MS - 1);
      expect(report).toBeUndefined();
      await daemon.clock.advance(1);
      await expect(report).resolves.toMatchObject({
        reason: 'idle',
        phases: Array.from({ length: 7 }, (_, index) => ({
          id: index + 1,
          status: 'completed',
        })),
      });
    } finally {
      await daemon.close();
    }
  });

  it('cancels the idle grace when a client leases again within it', async () => {
    const onIdle = jest.fn();
    const daemon = await controlPlane({ onIdle });
    try {
      const { client } = await connect(daemon.path);
      await call(client, initialize(1));
      const acquire = (id: number): Parameters<typeof call>[1] => ({
        jsonrpc: '2.0',
        id,
        method: 'core.client.lease.acquire',
        params: {
          clientInstanceId: 'client',
          interfaceKind: 'cli',
          label: 'CLI',
          interactive: false,
          foreground: true,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: `acquire-${id}` },
        },
      });
      await call(client, acquire(2));
      const release = {
        jsonrpc: '2.0',
        id: 3,
        method: 'core.client.lease.release',
        params: { reason: 'normal_shutdown' },
      } as const;
      expect((await call(client, release)).result).toMatchObject({
        released: true,
      });
      await daemon.clock.advance(GRACE_MS - 1);
      await call(client, acquire(4));
      await daemon.clock.advance(GRACE_MS);
      expect(onIdle).not.toHaveBeenCalled();
      await call(client, { ...release, id: 5 });
      await daemon.clock.advance(GRACE_MS);
      expect(onIdle).toHaveBeenCalledTimes(1);
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('advertises no channel kinds by default and refuses every open', async () => {
    const daemon = await controlPlane();
    try {
      const { client, leaseId, initialized } = await leased(daemon.path);
      expect(initialized).toMatchObject({ capabilities: { channels: [] } });
      await expect(
        client.openChannel({ kind: 'conformance.hold', leaseId, caps: CAPS }),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('advertises only channel kinds whose grants the caller holds', async () => {
    const daemon = await controlPlane({
      channels: {
        kinds: {
          'conformance.secret': {
            requiredGrants: ['core.secret.use'],
            ...HOLD,
          },
          'conformance.events': {
            requiredGrants: ['core.events.read'],
            ...HOLD,
          },
        },
      },
    });
    try {
      const { client, leaseId, initialized } = await leased(daemon.path);
      expect(initialized).toMatchObject({
        capabilities: { channels: ['conformance.events'] },
      });
      await expect(
        client.openChannel({ kind: 'conformance.secret', leaseId, caps: CAPS }),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      const channel = await client.openChannel({
        kind: 'conformance.events',
        leaseId,
        caps: CAPS,
      });
      expect(channel.signal.aborted).toBe(false);
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('judges each channel open on the caller grants current at the open', async () => {
    const grants: CanopyCallerDescriptor['grants'] = [
      'core.runtime.read',
      'core.client.manage',
      'core.events.read',
    ];
    const daemon = await controlPlane({
      callerFor: ({ connectionId }) => ({
        principalId: 'local-user',
        clientInstanceId: connectionId,
        authorityId: 'local',
        interfaceKind: 'test',
        grants: [...grants],
      }),
      channels: {
        kinds: {
          'conformance.events': {
            requiredGrants: ['core.events.read'],
            ...HOLD,
          },
        },
      },
    });
    try {
      const { client, leaseId } = await leased(daemon.path);
      const open = (): Promise<CanopyByteChannel> =>
        client.openChannel({ kind: 'conformance.events', leaseId, caps: CAPS });
      await open();
      grants.splice(grants.indexOf('core.events.read'), 1);
      await expect(open()).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      grants.push('core.events.read');
      grants.splice(grants.indexOf('core.client.manage'), 1);
      await expect(open()).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('closes open channels when the control plane closes', async () => {
    const daemon = await controlPlane({
      channels: { kinds: { 'conformance.hold': HOLD } },
    });
    try {
      const { client, leaseId } = await leased(daemon.path);
      const channel = await client.openChannel({
        kind: 'conformance.hold',
        leaseId,
        caps: CAPS,
      });
      await daemon.plane.close();
      await closedWith(channel);
      expect(channel.signal.aborted).toBe(true);
    } finally {
      await daemon.close();
    }
  });

  it('closes a channel whose consumer throws as internal', async () => {
    const daemon = await controlPlane({
      channels: {
        kinds: {
          'conformance.broken': {
            accept: () => {
              throw new Error('consumer failed');
            },
          },
        },
      },
    });
    try {
      const { client, leaseId } = await leased(daemon.path);
      const channel = await client.openChannel({
        kind: 'conformance.broken',
        leaseId,
        caps: CAPS,
      });
      await expect(closedWith(channel)).resolves.toMatchObject({
        payload: { kind: 'internal' },
      });
      expect(client.signal.aborted).toBe(false);
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('advertises the per-lease channel cap within the connection channel limit', async () => {
    const daemon = await controlPlane({
      channels: {
        kinds: { 'conformance.hold': HOLD },
        maxChannelsPerLease: 8,
      },
      connection: { maxChannels: 2 },
    });
    try {
      const { client, leaseId, initialized } = await leased(daemon.path);
      expect(initialized).toMatchObject({
        limits: { channels: { maxChannelsPerLease: 2 } },
      });
      const open = (): Promise<CanopyByteChannel> =>
        client.openChannel({ kind: 'conformance.hold', leaseId, caps: CAPS });
      await open();
      await open();
      await expect(open()).rejects.toMatchObject({
        payload: {
          kind: 'resource_exhausted',
          details: { maxChannelsPerLease: 2 },
        },
      });
      client.close();
    } finally {
      await daemon.close();
    }
  });
});

type LeasedKernel = {
  runtime: CanopyRuntime<CanopyDispatcher>;
  shutdown: FixtureRelease;
  hold(): { entered: Promise<void>; release(): void };
  /** The params and context each `worker.git.branch.list` handler call saw. */
  branchCalls: { params: unknown; context: CanopyHandlerContext }[];
};

/** A kernel whose next query can be held open by the test. */
async function leasedKernel(): Promise<LeasedKernel> {
  const scope = cleanup.fork([files]);
  const branchCalls: LeasedKernel['branchCalls'] = [];
  let gate: { entered(): void; released: Promise<void> } | null = null;
  const roots = async (): Promise<{ roots: [] }> => {
    const held = gate;
    gate = null;
    if (held) {
      held.entered();
      await held.released;
    }
    return { roots: [] };
  };
  const runtime = createCanopyRuntime({
    profile: 'core+worker',
    identity: { runtimeId: 'runtime', hostId: 'host', authorityId: 'local' },
    definitions: {
      queries: WORKER_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
    owners: [
      {
        name: 'worker.filesystem',
        plane: 'worker',
        operations: Object.keys(WORKER_QUERY_DEFINITIONS),
      },
    ],
    services: [],
    principalFor: () => 'interface',
    phaseDeadlineMs: 1_000,
    createDispatcher: (input) =>
      createCanopyDispatcher({
        profile: input.profile,
        definitions: input.definitions,
        handlers: {
          ...input.runtimeHandlers,
          instructions: {},
          queries: {
            ...input.runtimeHandlers.queries,
            'worker.agent.usageLimits.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.agent.provider.list': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.agent.provider.platform.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.filesystem.roots.list': roots,
            'worker.filesystem.directory.list': () => ({ entries: [] }),
            'worker.filesystem.file.read': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.filesystem.search': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.filesystem.link.resolve': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.git.branch.list': (params, context) => {
              branchCalls.push({ params, context });
              return {
                branches: [],
                defaultBranch: null,
                defaultBranchSource: null,
              };
            },
            'worker.git.executable.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.git.remote.get': () => ({
              origin: { state: 'absent' as const },
            }),
            'worker.git.worktree.health.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.git.diff.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.operation.receipt.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.script.execution.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.script.execution.list': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.script.execution.groupMembers': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.pipeline.execution.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.pipeline.execution.list': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.codeGraph.buildQueue.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.codeGraph.status.get': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.codeGraph.query': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.codeGraph.snapshot.export': (): never => {
              throw new Error('Not exercised.');
            },
            'worker.codeGraph.languages.validate': (): never => {
              throw new Error('Not exercised.');
            },
          },
        },
      }),
  });
  const started = runtime.start();
  const shutdown = scope.own(async () => {
    await started.catch(() => undefined);
    await requireCompletedPhases(runtime.shutdown('test'));
  });
  await scope.initialize(() => started);
  return {
    runtime,
    shutdown,
    branchCalls,
    hold: (): { entered: Promise<void>; release(): void } => {
      let entered = (): void => undefined;
      let release = (): void => undefined;
      const enteredPromise = new Promise<void>((done) => (entered = done));
      const released = new Promise<void>((done) => (release = done));
      gate = { entered, released };
      return { entered: enteredPromise, release };
    },
  };
}

type RpcReply = { result?: unknown; error?: unknown };
type RpcPeer = {
  readonly client: CanopyFramedConnection;
  request(
    method: CanopyOperationName,
    params?: Record<string, unknown>,
  ): Promise<RpcReply>;
};

/** A raw framed peer that matches replies by id and skips notifications. */
function rpcPeer(client: CanopyFramedConnection): RpcPeer {
  let nextId = 1;
  const waiting = new Map<CanopyJsonRpcId, (reply: RpcReply) => void>();
  void (async (): Promise<void> => {
    for (;;) {
      const message = await client.receive().catch(() => null);
      if (!message) return;
      if ('id' in message && message.id !== null && !('method' in message)) {
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      }
    }
  })();
  return {
    client,
    request: (method: CanopyOperationName, params = {}): Promise<RpcReply> => {
      const id = (nextId += 1);
      const reply = new Promise<RpcReply>((resolve) =>
        waiting.set(id, resolve),
      );
      return client
        .send({ jsonrpc: '2.0', id, method, params })
        .then(() => reply);
    },
  };
}

posix('lease-bound operations', () => {
  const LEASED_ACQUIRE = {
    ...ACQUIRE,
    label: 'Desktop',
    interfaceKind: 'desktop',
  };
  const grants: CanopyCallerDescriptor['grants'] = [
    'core.runtime.read',
    'core.client.manage',
    'worker.filesystem.read',
  ];
  async function leasedPlane(
    options: {
      readonly clock?: CanopyDaemonClock;
      readonly grants?: readonly CanopyCallerDescriptor['grants'][number][];
      readonly sameKeyFencedOperations?: readonly string[];
      readonly leaseBoundOperations?: readonly string[];
      /** Operations whose error schema declares `core.runtime.notAdmitted`. */
      readonly declaringNotAdmitted?: readonly string[];
    } = {},
  ): Promise<
    Awaited<ReturnType<typeof controlPlane>> & {
      hold: LeasedKernel['hold'];
      branchCalls: LeasedKernel['branchCalls'];
      open(): Promise<RpcPeer>;
    }
  > {
    const kernel = await leasedKernel();
    const daemon = await controlPlane({
      dispatcher: kernel.runtime.dispatcher,
      operations: kernel.runtime.operations.map((operation) =>
        options.declaringNotAdmitted?.includes(operation.name)
          ? { ...operation, declaresNotAdmitted: true }
          : operation,
      ),
      leaseBoundOperations: Object.keys(WORKER_QUERY_DEFINITIONS),
      ...(options.leaseBoundOperations && {
        leaseBoundOperations: options.leaseBoundOperations,
      }),
      ...(options.sameKeyFencedOperations && {
        sameKeyFencedOperations: options.sameKeyFencedOperations,
      }),
      callerFor: ({ connectionId, lease }) => ({
        principalId: 'local-user',
        clientInstanceId: lease?.clientInstanceId ?? connectionId,
        authorityId: 'local',
        interfaceKind: lease?.interfaceKind ?? 'test',
        grants: [...(options.grants ?? grants)],
      }),
      ...(options.clock ? { clock: options.clock } : {}),
    });
    kernel.shutdown.dependsOn(cleanup.own(() => daemon.close()));
    const peers: CanopyFramedConnection[] = [];
    return {
      ...daemon,
      hold: (): ReturnType<LeasedKernel['hold']> => kernel.hold(),
      branchCalls: kernel.branchCalls,
      open: async (): Promise<RpcPeer> => {
        const { client } = await connect(daemon.path);
        peers.push(client);
        const peer = rpcPeer(client);
        await peer.request('core.runtime.initialize', {
          client: {
            name: 'test',
            version: '0',
            protocolVersions: [1],
            capabilities: [],
          },
        });
        return peer;
      },
      close: async (): Promise<void> => {
        peers.forEach((client) => client.close());
        await daemon.close();
        await kernel.shutdown.release();
      },
    };
  }
  const acquire = (
    peer: RpcPeer,
    key: string,
    fields: Record<string, unknown> = {},
  ): Promise<RpcReply> =>
    peer.request('core.client.lease.acquire', {
      ...LEASED_ACQUIRE,
      ...fields,
      _meta: { idempotencyKey: key },
    });
  const release = (peer: RpcPeer): Promise<RpcReply> =>
    peer.request('core.client.lease.release', { reason: 'normal_shutdown' });
  const read = (
    peer: RpcPeer,
    params: Record<string, unknown> = {},
  ): Promise<RpcReply> =>
    peer.request('worker.filesystem.roots.list', {
      scope: { workspaceId: 'v' },
      ...params,
    });
  const refusal = (reply: RpcReply): unknown => decodeCanopyError(reply.error);
  const leaseIdOf = (reply: RpcReply): string => {
    const { result } = reply;
    if (
      typeof result !== 'object' ||
      result === null ||
      !('leaseId' in result) ||
      typeof result.leaseId !== 'string'
    )
      throw new Error('Expected a lease.');
    return result.leaseId;
  };
  const REQUIRED = {
    kind: 'not_found',
    message: 'This operation requires a live client lease on this connection.',
    retry: { kind: 'never' },
  };

  // CAN-9912: clients branch on kind and code, never on the message, so a
  // call refused for want of a lease, which never ran, says so in a code for
  // the operations whose error schema declares it; the rest stay code-free.
  it('codes a missing-lease refusal only for operations that declare core.runtime.notAdmitted', async () => {
    const daemon = await leasedPlane({
      declaringNotAdmitted: ['worker.filesystem.roots.list'],
    });
    try {
      const peer = await daemon.open();
      expect(refusal(await read(peer))).toEqual({
        ...REQUIRED,
        code: 'core.runtime.notAdmitted',
      });
      expect(
        refusal(
          await peer.request('worker.filesystem.directory.list', {
            scope: { workspaceId: 'v' },
            fileRootId: 'root',
            relativePath: '',
          }),
        ),
      ).toEqual(REQUIRED);
    } finally {
      await daemon.close();
    }
  });

  // CAN-5496: the peer's `_execution` reaches the handler as call input for
  // an accepting operation, never as params, and is refused elsewhere.
  it('splits _execution into the call only for operations that accept it', async () => {
    const daemon = await leasedPlane({
      grants: [...grants, 'worker.git.read'],
    });
    try {
      const peer = await daemon.open();
      await acquire(peer, 'execution');
      const execution = { childEnvironment: { PATH: '/forwarded/bin' } };
      const branchParams = {
        scope: { workspaceId: 'v', worktreeId: 'w' },
        repository: { kind: 'checkout' },
      };
      const served = await peer.request('worker.git.branch.list', {
        ...branchParams,
        _meta: { traceparent: 'trace' },
        _execution: execution,
      });
      expect(served.error).toBeUndefined();
      expect(daemon.branchCalls).toHaveLength(1);
      expect(daemon.branchCalls[0]?.params).toEqual(branchParams);
      expect(daemon.branchCalls[0]?.context.execution).toEqual(execution);
      expect(daemon.branchCalls[0]?.context.metadata).toEqual({
        traceparent: 'trace',
      });
      for (const reply of [
        await peer.request('worker.git.branch.list', {
          ...branchParams,
          _execution: { childEnvironment: { 'A=B': 'x' } },
        }),
        await read(peer, { _execution: execution }),
      ])
        expect(refusal(reply)).toMatchObject({ kind: 'invalid_argument' });
      expect(daemon.branchCalls).toHaveLength(1);
      // Without one the handler sees none: the CLI keeps the daemon's own.
      await peer.request('worker.git.branch.list', branchParams);
      expect(daemon.branchCalls[1]?.context).not.toHaveProperty('execution');
    } finally {
      await daemon.close();
    }
  });

  // CAN-4730 E2-G: a handler binds state to the lease its call was
  // admitted under, so only the lease fence may name it.
  it('hands a lease-bound handler the admitting lease, and no other call any lease', async () => {
    const branchParams = {
      scope: { workspaceId: 'v', worktreeId: 'w' },
      repository: { kind: 'checkout' },
    };
    const leasedOnly = await leasedPlane({
      grants: [...grants, 'worker.git.read'],
    });
    try {
      const peer = await leasedOnly.open();
      const leaseId = leaseIdOf(await acquire(peer, 'admitting'));
      expect(
        (await peer.request('worker.git.branch.list', branchParams)).error,
      ).toBeUndefined();
      expect(leasedOnly.branchCalls[0]?.context.lease).toEqual({ leaseId });
    } finally {
      await leasedOnly.close();
    }
    const unbound = await leasedPlane({
      grants: [...grants, 'worker.git.read'],
      leaseBoundOperations: Object.keys(WORKER_QUERY_DEFINITIONS).filter(
        (name) => name !== 'worker.git.branch.list',
      ),
    });
    try {
      // A leased peer's call that is not lease-bound, and an unleased one.
      const leasedPeer = await unbound.open();
      await acquire(leasedPeer, 'not-bound');
      const unleasedPeer = await unbound.open();
      for (const peer of [leasedPeer, unleasedPeer])
        expect(
          (await peer.request('worker.git.branch.list', branchParams)).error,
        ).toBeUndefined();
      expect(unbound.branchCalls).toHaveLength(2);
      for (const { context } of unbound.branchCalls)
        expect(context).not.toHaveProperty('lease');
    } finally {
      await unbound.close();
    }
  });

  it('never takes the lease from a payload claim: a forged lease id never reaches the handler', async () => {
    const daemon = await leasedPlane({
      grants: [...grants, 'worker.git.read'],
    });
    try {
      const peer = await daemon.open();
      const leaseId = leaseIdOf(await acquire(peer, 'real'));
      const branchParams = {
        scope: { workspaceId: 'v', worktreeId: 'w' },
        repository: { kind: 'checkout' },
      };
      const forged = {
        lease: { leaseId: 'forged-lease' },
        leaseId: 'forged-lease',
        workerSettlement: 'forged',
      };
      // Each is refused as a parameter, before the handler; the envelope
      // schema refuses one under _meta before it is even sent, and the
      // dispatcher refuses it in metadata.
      for (const [field, value] of Object.entries(forged))
        expect(
          refusal(
            await peer.request('worker.git.branch.list', {
              ...branchParams,
              [field]: value,
            }),
          ),
        ).toMatchObject({ kind: 'invalid_argument' });
      expect(daemon.branchCalls).toHaveLength(0);
      // The context carries only the lease the connection holds.
      await peer.request('worker.git.branch.list', branchParams);
      expect(daemon.branchCalls[0]?.context.lease).toEqual({ leaseId });
      expect(daemon.branchCalls[0]?.params).toEqual(branchParams);
    } finally {
      await daemon.close();
    }
  });

  type RawStreamPeer = Awaited<ReturnType<typeof connect>>;
  type TaggedStreamPeer = RpcPeer & { readonly connectionId: string };
  const startStreamPlane = async (
    leaseBound: boolean,
    opts?: {
      readonly keepOpen?: boolean;
      readonly clock?: CanopyDaemonClock;
      readonly openStream?: CanopyDispatcher['openStream'];
      readonly connection?: CanopyDaemonControlPlaneOptions['connection'];
    },
  ): Promise<{
    path: string;
    calls: CanopyHandlerContext[];
    emit(seq: number): unknown;
    open(): Promise<TaggedStreamPeer>;
    openRaw(): Promise<RawStreamPeer>;
    close(): Promise<void>;
  }> => {
    const calls: CanopyHandlerContext[] = [];
    let emitItem: ((seq: number) => unknown) | undefined;
    const rtInfo = {
      runtimeId: 'runtime',
      hostId: 'host',
      authorityId: null,
      profile: 'core' as const,
      daemonEpoch: 'epoch-1',
      protocolVersions: [1],
      state: 'ready' as const,
    };
    const runtime = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
      definitions: { queries: {}, instructions: {}, streams: {} },
      owners: [],
      services: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (input) =>
        createCanopyDispatcher({
          profile: input.profile,
          definitions: input.definitions,
          handlers: {
            ...input.runtimeHandlers,
            instructions: {},
            streams: {
              ...input.runtimeHandlers.streams,
              'core.runtime.events': (_params, context, sink) => {
                calls.push(context);
                emitItem = (seq: number): unknown =>
                  sink.emit({
                    event: 'ready',
                    runtime: rtInfo,
                    details: { seq },
                  });
                if (!opts?.keepOpen) sink.end('completed');
                return Promise.resolve();
              },
            },
          },
        }),
    });
    const started = runtime.start();
    const rtShutdown = cleanup.own(async () => {
      await started.catch(() => undefined);
      await requireCompletedPhases(runtime.shutdown('test'));
    });
    await started;
    const daemon = await controlPlane({
      dispatcher: opts?.openStream
        ? { ...runtime.dispatcher, openStream: opts.openStream }
        : runtime.dispatcher,
      operations: runtime.operations.map((op) =>
        op.name === 'core.runtime.events'
          ? { ...op, declaresNotAdmitted: true }
          : op,
      ),
      leaseBoundOperations: leaseBound ? ['core.runtime.events'] : [],
      dispatchTagPrincipalFor: ({ connectionId }) => `tag:${connectionId}`,
      ...(opts?.clock && { clock: opts.clock }),
      ...(opts?.connection && { connection: opts.connection }),
    });
    const peers: CanopyFramedConnection[] = [];
    const openRaw = async (): Promise<RawStreamPeer> => {
      const pair = await connect(daemon.path);
      peers.push(pair.client);
      await call(pair.client, initialize(1));
      return pair;
    };
    return {
      path: daemon.path,
      calls,
      emit: (seq: number): unknown => emitItem?.(seq),
      open: async (): Promise<TaggedStreamPeer> => {
        const { client } = await openRaw();
        return { ...rpcPeer(client), connectionId: client.connectionId };
      },
      openRaw,
      close: async (): Promise<void> => {
        peers.forEach((client) => client.close());
        try {
          await daemon.close();
        } finally {
          await rtShutdown.release();
        }
      },
    };
  };
  const streamRpc = async (
    c: CanopyFramedConnection,
    id: number,
    method: CanopyOperationName,
    params: Record<string, unknown> = {},
  ): Promise<RpcReply> => {
    await c.send({ jsonrpc: '2.0', id, method, params });
    for (;;) {
      const m = await c.receive();
      if ('id' in m && !('method' in m) && m.id === id) return m;
    }
  };
  const nextEventsFrame = async (
    c: CanopyFramedConnection,
  ): Promise<{ method: string; params: Record<string, unknown> }> => {
    for (;;) {
      const m = await c.receive();
      if ('method' in m && m.method.startsWith('core.runtime.events.'))
        return m;
    }
  };
  const acquireRaw = (
    c: CanopyFramedConnection,
    id: number,
    key: string,
    extra: Record<string, unknown> = {},
  ): Promise<RpcReply> =>
    streamRpc(c, id, 'core.client.lease.acquire', {
      ...LEASED_ACQUIRE,
      ...extra,
      _meta: { idempotencyKey: key },
    });
  const openEventsStream = async (
    c: CanopyFramedConnection,
    id: number,
    key: string,
  ): Promise<string> => {
    const leaseId = leaseIdOf(await acquireRaw(c, id, key));
    expect(
      (await streamRpc(c, id + 1, 'core.runtime.events')).error,
    ).toBeUndefined();
    return leaseId;
  };
  const noTimer = (): { cancel(): void } => ({ cancel: () => undefined });
  const expiredLeaseError = {
    kind: 'not_found',
    message: 'The client lease expired.',
    retry: { kind: 'never' },
  };

  // CAN-9911: lease-bound streams receive the connection's admitted lease on
  // context.lease (alongside dispatchTagPrincipal), while non-lease-bound
  // streams receive no lease and clients cannot forge one via params or _meta.
  it('injects admittedLease only on lease-bound streams and rejects forged claims', async () => {
    const forged = [
      { lease: { leaseId: 'forged-lease' } },
      { leaseId: 'forged-lease' },
    ];
    const bound = await startStreamPlane(true);
    try {
      const unleased = await bound.open();
      expect(
        refusal(await unleased.request('core.runtime.events', {})),
      ).toEqual({ ...REQUIRED, code: 'core.runtime.notAdmitted' });
      const [first, second] = [await bound.open(), await bound.open()];
      const firstLeaseId = leaseIdOf(await acquire(first, 'stream-lease-1'));
      const secondLeaseId = leaseIdOf(
        await acquire(second, 'stream-lease-2', {
          clientInstanceId: 'client-2',
        }),
      );
      expect(secondLeaseId).not.toBe(firstLeaseId);
      for (const payload of forged)
        expect(
          refusal(await first.request('core.runtime.events', payload)),
        ).toMatchObject({ kind: 'invalid_argument' });
      await expect(
        first.request('core.runtime.events', {
          _meta: { lease: { leaseId: 'forged-lease' } },
        }),
      ).rejects.toThrow('Invalid JSON-RPC 2.0 envelope.');
      // Raw inbound wire frame must also be refused at daemon ingress by strict
      // CanopyRequestMetadataSchema, not only client envelope validation.
      const raw = await bound.openRaw();
      await acquireRaw(raw.client, 2, 'stream-lease-raw', {
        clientInstanceId: 'client-raw',
      });
      raw.clientWire.write(
        encodeCanopyJsonFrame({
          jsonrpc: '2.0',
          id: 99,
          method: 'core.runtime.events',
          params: { _meta: { lease: { leaseId: 'forged-lease' } } },
        }),
      );
      const rawReply = await raw.client.receive();
      expect(
        'error' in rawReply && rawReply.id === 99
          ? {
              code: rawReply.error.code,
              payload: decodeCanopyError(rawReply.error),
            }
          : null,
      ).toMatchObject({
        code: CANOPY_JSON_RPC_PROTOCOL_ERROR_CODES.invalidRequest,
        payload: { kind: 'invalid_argument' },
      });
      expect(bound.calls).toHaveLength(0);
      for (const peer of [first, second])
        expect(
          (await peer.request('core.runtime.events', {})).error,
        ).toBeUndefined();
      expect(bound.calls).toHaveLength(2);
      expect(bound.calls[0]?.lease).toEqual({ leaseId: firstLeaseId });
      expect(bound.calls[0]?.caller.dispatchTagPrincipal).toBe(
        `tag:${first.connectionId}`,
      );
      expect(bound.calls[1]?.lease).toEqual({ leaseId: secondLeaseId });
      expect(bound.calls[1]?.caller.dispatchTagPrincipal).toBe(
        `tag:${second.connectionId}`,
      );
    } finally {
      await bound.close();
    }

    const unbound = await startStreamPlane(false);
    try {
      const leased = await unbound.open();
      await acquire(leased, 'stream-unbound');
      for (const payload of forged)
        expect(
          refusal(await leased.request('core.runtime.events', payload)),
        ).toMatchObject({ kind: 'invalid_argument' });
      expect(
        (await leased.request('core.runtime.events', {})).error,
      ).toBeUndefined();
      expect(unbound.calls).toHaveLength(1);
      expect(unbound.calls[0]).not.toHaveProperty('lease');
      expect(unbound.calls[0]?.caller.dispatchTagPrincipal).toBe(
        `tag:${leased.connectionId}`,
      );
    } finally {
      await unbound.close();
    }

    // Mid-stream lease fencing: release, move, and lazy expiry (before timer).
    const never = { kind: 'never' };
    const live = await startStreamPlane(true, { keepOpen: true });
    try {
      const [{ client: first }, { client: second }] = [
        await live.openRaw(),
        await live.openRaw(),
      ];
      await openEventsStream(first, 2, 'mid-release');
      expect(live.emit(1)).not.toBeNull();
      expect((await nextEventsFrame(first)).method).toBe(
        'core.runtime.events.item',
      );
      await first.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'core.client.lease.release',
        params: { reason: 'normal_shutdown' },
      });
      let reply: RpcReply | undefined;
      let end: { method: string; params: Record<string, unknown> } | undefined;
      while (!reply || !end) {
        const m = await first.receive();
        if ('id' in m && m.id === 4 && !('method' in m)) reply = m;
        else if ('method' in m && m.method === 'core.runtime.events.end')
          end = m;
      }
      expect(reply.error).toBeUndefined();
      expect([live.calls[0]?.signal.aborted, live.emit(2)]).toEqual([
        true,
        null,
      ]);
      expect(end.params).toMatchObject({
        outcome: 'cancelled',
        error: {
          kind: 'cancelled',
          message: 'The client lease was released.',
          retry: never,
        },
      });
      const movedId = await openEventsStream(first, 5, 'mid-move');
      expect(live.emit(10)).not.toBeNull();
      expect((await nextEventsFrame(first)).method).toBe(
        'core.runtime.events.item',
      );
      await acquireRaw(second, 2, 'mid-move-takeover', {
        previousLeaseId: movedId,
      });
      expect(await nextEventsFrame(first)).toMatchObject({
        method: 'core.runtime.events.end',
        params: {
          outcome: 'error',
          error: {
            kind: 'failed_precondition',
            message: 'The client lease moved to another connection.',
            retry: never,
          },
        },
      });
      expect([live.calls[1]?.signal.aborted, live.emit(11)]).toEqual([
        true,
        null,
      ]);
    } finally {
      await live.close();
    }
    let now = Date.parse('2026-10-17T00:00:00Z');
    const lazy = await startStreamPlane(true, {
      keepOpen: true,
      clock: { now: (): number => now, setTimer: noTimer },
    });
    try {
      const { client: peer } = await lazy.openRaw();
      await openEventsStream(peer, 2, 'mid-lazy-expire');
      expect(lazy.emit(1)).not.toBeNull();
      const delivered = await nextEventsFrame(peer);
      expect(delivered.method).toBe('core.runtime.events.item');
      now += 60_000;
      lazy.emit(2);
      expect(await nextEventsFrame(peer)).toMatchObject({
        method: 'core.runtime.events.end',
        params: {
          cursor: delivered.params.cursor,
          outcome: 'error',
          error: expiredLeaseError,
        },
      });
      expect(lazy.calls[0]?.signal.aborted).toBe(true);
    } finally {
      await lazy.close();
    }
  });

  it('fences lease-bound stream sends in beforeWrite when the lease expires during encoding', async () => {
    let now = Date.parse('2026-10-17T00:00:00Z');
    const c0 = { daemonEpoch: 'e', sequence: 0 };
    const expireOnEncode = <T extends object>(value: T): T => {
      let fired = false;
      return new Proxy(value, {
        getOwnPropertyDescriptor: (target, key) => {
          if (!fired) {
            fired = true;
            now += 60_000;
          }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
    };
    let stage: 'open' | 'item' | 'end' = 'open';
    const plane = await startStreamPlane(true, {
      clock: { now: (): number => now, setTimer: noTimer },
      openStream: (): Promise<CanopyStreamHandle<unknown, unknown>> =>
        Promise.resolve({
          requestId: 'req-bw',
          openResult: {
            subscriptionId: 'sub-bw',
            acceptedCursor: stage === 'open' ? expireOnEncode(c0) : c0,
          },
          frames: (async function* () {
            await Promise.resolve();
            if (stage === 'item')
              yield {
                kind: 'item' as const,
                cursor: { daemonEpoch: 'e', sequence: 1 },
                item: { details: expireOnEncode({ seq: 1 }) },
              };
            if (stage === 'end')
              yield {
                kind: 'end' as const,
                cursor: expireOnEncode({ daemonEpoch: 'e', sequence: 1 }),
                outcome: 'completed' as const,
                error: null,
              };
          })(),
          onFrame: (): (() => void) => () => undefined,
          close: (): void => undefined,
        }),
    });
    try {
      const { client } = await plane.openRaw();
      const stages = ['open', 'item', 'end'] as const;
      for (const [index, nextStage] of stages.entries()) {
        stage = nextStage;
        await acquireRaw(client, 10 + index * 2, `bw-${nextStage}`);
        const rep = await streamRpc(
          client,
          11 + index * 2,
          'core.runtime.events',
        );
        if (nextStage === 'open') {
          expect(rep.error).toBeDefined();
          expect(refusal(rep)).toMatchObject(expiredLeaseError);
        } else {
          expect(rep.error).toBeUndefined();
          expect(await nextEventsFrame(client)).toMatchObject({
            method: 'core.runtime.events.end',
            params: {
              cursor: c0,
              outcome: 'error',
              error: expiredLeaseError,
            },
          });
        }
      }
    } finally {
      await plane.close();
    }
  });

  it('maps lease expiry between admission and stream registration to LEASE_FENCED', async () => {
    let now = Date.parse('2026-10-17T00:00:00Z');
    let armed = false;
    let checks = 0;
    const openSpy = jest.fn<
      ReturnType<CanopyDispatcher['openStream']>,
      Parameters<CanopyDispatcher['openStream']>
    >();
    const plane = await startStreamPlane(true, {
      clock: {
        now: (): number => {
          if (armed && ++checks === 3) now += 60_000;
          return now;
        },
        setTimer: noTimer,
      },
      openStream: openSpy,
    });
    try {
      const { client } = await plane.openRaw();
      await acquireRaw(client, 2, 'begin-exp');
      armed = true;
      const rep = await streamRpc(client, 3, 'core.runtime.events');
      expect(openSpy).not.toHaveBeenCalled();
      expect(refusal(rep)).toMatchObject(expiredLeaseError);
    } finally {
      await plane.close();
    }
  });

  it('closes the connection without duplicate open responses when a fenced stream end frame exceeds the transport cap', async () => {
    const bigCursor = { daemonEpoch: '€'.repeat(512), sequence: 1 };
    const closers: (() => void)[] = [];
    const doneWaiters: Promise<void>[] = [];
    const plane = await startStreamPlane(true, {
      connection: { maxFrameBytes: 1_680 },
      openStream: (): Promise<CanopyStreamHandle<unknown, unknown>> => {
        let stopCap = (): void => undefined;
        let markDone = (): void => undefined;
        const capStopped = new Promise<void>((resolve) => {
          stopCap = resolve;
        });
        const framesDone = new Promise<void>((resolve) => {
          markDone = resolve;
        });
        closers.push(stopCap);
        doneWaiters.push(framesDone);
        return Promise.resolve({
          requestId: `req-cap-${closers.length}`,
          openResult: {
            subscriptionId: `sub-cap-${closers.length}`,
            acceptedCursor: bigCursor,
          },
          frames: (async function* () {
            try {
              await capStopped;
              yield {
                kind: 'end' as const,
                cursor: bigCursor,
                outcome: 'cancelled' as const,
                error: null,
              };
            } finally {
              markDone();
            }
          })(),
          onFrame: (): (() => void) => () => undefined,
          close: (): void => stopCap(),
        });
      },
    });
    const rawPair = await connect(plane.path, { maxFrameBytes: 1_680 });
    const client = await connectCanopyClient({
      endpoint: { kind: 'inMemory', connection: rawPair.client },
      clientName: 'cap-iterator',
      clientVersion: '0',
      definitions: {
        queries: CANOPY_RUNTIME_QUERY_DEFINITIONS,
        instructions: CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
        streams: CORE_TRANSPORT_STREAM_DEFINITIONS,
      },
    });
    try {
      // (a) Real CanopyClient iterator with no deadline must terminate cleanly
      // instead of hanging when the fenced .end frame exceeds the transport cap.
      await client.instruction('core.client.lease.acquire', {
        ...LEASED_ACQUIRE,
        interfaceKind: 'desktop' as const,
        _meta: { idempotencyKey: 'cap-end-client' },
      });
      const stream = await client.openStream('core.runtime.events', {});
      const drained = (async (): Promise<unknown[]> => {
        const frames: unknown[] = [];
        for await (const frame of stream.frames) frames.push(frame);
        return frames;
      })();
      await client.instruction('core.client.lease.release', {
        reason: 'normal_shutdown',
      });
      await doneWaiters[0];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([
        drained,
        new Promise<'hung'>((resolve) => {
          timer = setTimeout(() => resolve('hung'), 500);
        }),
      ]);
      if (timer) clearTimeout(timer);
      expect(outcome).not.toBe('hung');
      expect(outcome).toMatchObject([
        {
          kind: 'end',
          cursor: bigCursor,
          outcome: 'error',
          error: { kind: 'resource_exhausted' },
        },
      ]);

      // (b) Raw wire verifies zero duplicate open response for request id 3
      // before the connection closes cleanly.
      const { client: raw } = await plane.openRaw();
      await openEventsStream(raw, 2, 'cap-end-raw');
      const seen: CanopyJsonRpcMessage[] = [];
      await raw.send({
        jsonrpc: '2.0',
        id: 4,
        method: 'core.client.lease.release',
        params: { reason: 'normal_shutdown' },
      });
      let closeError: unknown;
      for (;;) {
        try {
          seen.push(await raw.receive());
        } catch (error) {
          closeError = error;
          break;
        }
      }
      await doneWaiters[1];
      const releaseReply = seen.find((m) => 'id' in m && m.id === 4);
      expect(releaseReply && 'result' in releaseReply).toBe(true);
      expect(seen.filter((m) => 'id' in m && m.id === 3)).toEqual([]);
      expect(closeError).toBeDefined();
    } finally {
      closers.forEach((stop) => stop());
      await client.close();
      await plane.close();
    }
  });

  it('advertises the read at initialize and admits it only on a leased connection', async () => {
    const daemon = await leasedPlane();
    try {
      const { client } = await connect(daemon.path);
      expect((await call(client, initialize(1))).result).toMatchObject({
        capabilities: {
          operations: [
            'core.runtime.health.get',
            'core.runtime.manifest.get',
            'worker.filesystem.directory.list',
            'worker.filesystem.file.read',
            'worker.filesystem.link.resolve',
            'worker.filesystem.roots.list',
            'worker.filesystem.search',
            'worker.operation.receipt.get',
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.client.capabilities.register',
            'core.events.unsubscribe',
          ],
        },
      });
      client.close();
      const peer = await daemon.open();
      expect(refusal(await read(peer))).toEqual(REQUIRED);
      expect(
        refusal(
          await peer.request('worker.filesystem.directory.list', {
            scope: { workspaceId: 'v' },
            fileRootId: 'root',
            relativePath: '',
          }),
        ),
      ).toEqual(REQUIRED);
      // Operations outside the lease-bound list stay unleased.
      expect(
        (await peer.request('core.runtime.health.get')).result,
      ).toMatchObject({ runtime: { state: 'ready' } });
      await acquire(peer, 'first');
      expect((await read(peer)).result).toEqual({ roots: [] });
      expect((await release(peer)).result).toEqual({
        released: true,
        releasedRegistrationCount: 0,
        failedRequestIds: [],
      });
      expect(refusal(await read(peer))).toEqual(REQUIRED);
      await acquire(peer, 'again');
      expect((await read(peer)).result).toEqual({ roots: [] });
    } finally {
      await daemon.close();
    }
  });

  // CAN-5037: search is served to leased same-user peers under the existing
  // read grant; a leased peer without it is refused before the handler.
  it('refuses worker.filesystem.search to a leased peer without worker.filesystem.read', async () => {
    const search = (peer: RpcPeer): Promise<RpcReply> =>
      peer.request('worker.filesystem.search', {
        scope: { workspaceId: 'v', worktreeId: 't' },
        fileRootId: 'root',
        query: '',
        mode: 'name',
      });
    const ungranted = await leasedPlane({ grants: grants.slice(0, 2) });
    try {
      const peer = await ungranted.open();
      await acquire(peer, 'search-ungranted');
      expect((await read(peer)).error).toBeDefined();
      expect(refusal(await search(peer))).toMatchObject({
        kind: 'permission_denied',
      });
    } finally {
      await ungranted.close();
    }
    const granted = await leasedPlane();
    try {
      const peer = await granted.open();
      expect(refusal(await search(peer))).toEqual(REQUIRED);
      await acquire(peer, 'search-granted');
      // Admitted: the stub handler's failure proves the call reached it.
      expect(refusal(await search(peer))).toMatchObject({ kind: 'internal' });
    } finally {
      await granted.close();
    }
  });

  it('refuses after expiry, including an expiry no timer has delivered yet', async () => {
    let now = Date.parse('2026-10-17T00:00:00Z');
    const silentClock: CanopyDaemonClock = {
      now: () => now,
      setTimer: () => ({ cancel: () => undefined }),
    };
    const daemon = await leasedPlane({ clock: silentClock });
    try {
      const peer = await daemon.open();
      await acquire(peer, 'ttl');
      expect((await read(peer)).result).toEqual({ roots: [] });
      now += 60_000;
      expect(refusal(await read(peer))).toEqual(REQUIRED);
      expect(daemon.plane.leases.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('refuses a read whose lease expired while it ran, before any timer fires', async () => {
    let now = Date.parse('2026-10-17T00:00:00Z');
    const daemon = await leasedPlane({
      clock: {
        now: (): number => now,
        setTimer: (): { cancel(): void } => ({ cancel: () => undefined }),
      },
    });
    try {
      const peer = await daemon.open();
      await acquire(peer, 'ttl-in-flight');
      const held = daemon.hold();
      const pending = read(peer);
      await held.entered;
      now += 60_000;
      held.release();
      expect(refusal(await pending)).toEqual({
        kind: 'not_found',
        message: 'The client lease expired.',
        retry: { kind: 'never' },
      });
    } finally {
      await daemon.close();
    }
  });

  it('fences an in-flight read when its lease is released, with no failed request ids', async () => {
    const daemon = await leasedPlane();
    try {
      const peer = await daemon.open();
      await acquire(peer, 'in-flight');
      const held = daemon.hold();
      const pending = read(peer);
      await held.entered;
      expect((await release(peer)).result).toMatchObject({
        released: true,
        failedRequestIds: [],
      });
      const reply = await pending;
      held.release();
      expect(reply.result).toBeUndefined();
      expect(refusal(reply)).toEqual({
        kind: 'cancelled',
        message: 'The client lease was released.',
        retry: { kind: 'never' },
      });
    } finally {
      await daemon.close();
    }
  });

  // DM-5 #4: a keyed operation whose receipts never name the lease is retried
  // with its key; every other lease-bound operation keeps `never`.
  it('answers a fenced same-key operation with same_idempotency_key, and an unleased one with never', async () => {
    const daemon = await leasedPlane({
      sameKeyFencedOperations: ['worker.filesystem.roots.list'],
    });
    try {
      const peer = await daemon.open();
      expect(refusal(await read(peer))).toEqual(REQUIRED);
      const first = await daemon.open();
      await acquire(first, 'same-key');
      const releasedHold = daemon.hold();
      const released = read(first);
      await releasedHold.entered;
      await release(first);
      releasedHold.release();
      expect(refusal(await released)).toEqual({
        kind: 'cancelled',
        message: 'The client lease was released.',
        retry: { kind: 'same_idempotency_key' },
      });
      await acquire(first, 'moved-key');
      const movedHold = daemon.hold();
      const moved = read(first);
      await movedHold.entered;
      await acquire(peer, 'moved-key');
      movedHold.release();
      expect(refusal(await moved)).toEqual({
        kind: 'failed_precondition',
        message: 'The client lease moved to another connection.',
        retry: { kind: 'same_idempotency_key' },
      });
    } finally {
      await daemon.close();
    }
  });

  it('keeps an in-flight read fenced when its connection reacquires a new lease', async () => {
    const daemon = await leasedPlane();
    try {
      const peer = await daemon.open();
      const before = leaseIdOf(await acquire(peer, 'before'));
      const held = daemon.hold();
      const pending = read(peer);
      await held.entered;
      await release(peer);
      expect(leaseIdOf(await acquire(peer, 'after'))).not.toBe(before);
      held.release();
      // Admission bound the read to the released lease, not to the connection.
      expect(refusal(await pending)).toEqual({
        kind: 'cancelled',
        message: 'The client lease was released.',
        retry: { kind: 'never' },
      });
      expect((await read(peer)).result).toEqual({ roots: [] });
    } finally {
      await daemon.close();
    }
  });

  it('fences an in-flight read when its lease is evicted', async () => {
    const daemon = await leasedPlane();
    try {
      const peer = await daemon.open();
      await acquire(peer, 'in-flight');
      const held = daemon.hold();
      const pending = read(peer);
      await held.entered;
      await daemon.clock.advance(60_000);
      const reply = await pending;
      held.release();
      expect(reply.result).toBeUndefined();
      expect(refusal(reply)).toEqual({
        kind: 'not_found',
        message: 'The client lease expired.',
        retry: { kind: 'never' },
      });
    } finally {
      await daemon.close();
    }
  });

  it('fences the first connection when a replayed acquire rebinds its lease', async () => {
    const daemon = await leasedPlane();
    try {
      const first = await daemon.open();
      const leaseId = leaseIdOf(await acquire(first, 'shared-key'));
      const held = daemon.hold();
      const pending = read(first);
      await held.entered;
      const second = await daemon.open();
      // The same client instance, key and arguments replay onto the lease.
      expect(leaseIdOf(await acquire(second, 'shared-key'))).toBe(leaseId);
      const fenced = await pending;
      held.release();
      expect(refusal(fenced)).toEqual({
        kind: 'failed_precondition',
        message: 'The client lease moved to another connection.',
        retry: { kind: 'never' },
      });
      expect(refusal(await read(first))).toEqual(REQUIRED);
      expect((await read(second)).result).toEqual({ roots: [] });
    } finally {
      await daemon.close();
    }
  });

  // CAN-10293: vault errors accept only fixed uncoded messages, so the family
  // seed's lease-bound schema lists these refusals; this guards it on drift.
  // CAN-10311: so do the execution read's and reject's.
  it('sends every lease refusal in a form the lease-bound vault schemas accept', async () => {
    const daemon = await leasedPlane();
    try {
      const unleased = await daemon.open();
      const refusals = [refusal(await read(unleased))];
      await acquire(unleased, 'released');
      const releasedHold = daemon.hold();
      const released = read(unleased);
      await releasedHold.entered;
      await release(unleased);
      refusals.push(refusal(await released));
      releasedHold.release();
      await acquire(unleased, 'evicted');
      const evictedHold = daemon.hold();
      const evicted = read(unleased);
      await evictedHold.entered;
      await daemon.clock.advance(60_000);
      refusals.push(refusal(await evicted));
      evictedHold.release();
      await acquire(unleased, 'moved');
      const movedHold = daemon.hold();
      const moved = read(unleased);
      await movedHold.entered;
      await acquire(await daemon.open(), 'moved');
      refusals.push(refusal(await moved));
      movedHold.release();
      expect(refusals).toEqual(
        VAULT_LEASE_REFUSALS.map((sent) => ({
          ...sent,
          retry: { kind: 'never' },
        })),
      );
      const leaseBound = [
        CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS['core.vault.family.seed']
          .error,
        CORE_VAULT_EXECUTION_SECRET_QUERY_DEFINITIONS[
          'core.vault.executionSecret.read'
        ].error,
        CORE_VAULT_EXECUTION_SECRET_INSTRUCTION_DEFINITIONS[
          'core.vault.executionSecret.reject'
        ].error,
      ];
      const unbound =
        CORE_VAULT_QUERY_DEFINITIONS['core.vault.status.get'].error;
      for (const sent of refusals) {
        for (const schema of leaseBound)
          expect(schema.safeParse(sent).success).toBe(true);
        expect(unbound.safeParse(sent).success).toBe(false);
      }
    } finally {
      await daemon.close();
    }
  });

  it('follows the connection-bound lease, not declared labels or payload claims', async () => {
    const daemon = await leasedPlane();
    try {
      const first = await daemon.open();
      const second = await daemon.open();
      const leaseId = leaseIdOf(await acquire(first, 'first'));
      // Identical declared labels and client instance; a distinct lease.
      const otherId = leaseIdOf(await acquire(second, 'second'));
      expect(otherId).not.toBe(leaseId);
      expect((await read(first)).result).toEqual({ roots: [] });
      expect((await read(second)).result).toEqual({ roots: [] });
      await release(first);
      expect(refusal(await read(first))).toEqual(REQUIRED);
      expect((await read(second)).result).toEqual({ roots: [] });

      const claims = [
        { leaseId: otherId },
        { caller: { principalId: 'local-user', grants } },
      ];
      // Admission precedes params: an unleased claim learns nothing more.
      const intruder = await daemon.open();
      for (const claim of claims)
        expect(refusal(await read(intruder, claim))).toEqual(REQUIRED);
      await acquire(first, 'first-again');
      for (const claim of claims)
        expect(refusal(await read(first, claim))).toMatchObject({
          kind: 'invalid_argument',
        });
      // The JSON-RPC envelope refuses unknown metadata before it is framed.
      await expect(
        read(first, { _meta: { leaseId: otherId } }),
      ).rejects.toMatchObject({ payload: { kind: 'invalid_argument' } });
      expect((await read(second)).result).toEqual({ roots: [] });
    } finally {
      await daemon.close();
    }
  });

  it('admits a reconnect that reclaims its lease within the grace', async () => {
    const daemon = await leasedPlane();
    try {
      const first = await daemon.open();
      const leaseId = leaseIdOf(await acquire(first, 'before'));
      first.client.close();
      await whenDetached(daemon.plane, leaseId);
      const second = await daemon.open();
      expect(refusal(await read(second))).toEqual(REQUIRED);
      expect(
        leaseIdOf(await acquire(second, 'after', { previousLeaseId: leaseId })),
      ).toBe(leaseId);
      expect((await read(second)).result).toEqual({ roots: [] });
    } finally {
      await daemon.close();
    }
  });

  it('refuses every worker filesystem query to a leased peer without worker.filesystem.read', async () => {
    const daemon = await leasedPlane({ grants: grants.slice(0, 2) });
    try {
      const peer = await daemon.open();
      await acquire(peer, 'ungranted');
      const params: Record<string, Record<string, unknown>> = {
        'worker.filesystem.roots.list': {},
        'worker.filesystem.directory.list': {
          fileRootId: 'root',
          relativePath: '',
        },
        'worker.filesystem.file.read': {
          fileRootId: 'root',
          relativePath: 'a.md',
          maxBytes: 1,
        },
        'worker.filesystem.search': {
          fileRootId: 'root',
          query: '',
          mode: 'name',
        },
        'worker.filesystem.link.resolve': {
          mode: 'transcript',
          href: 'a.md',
        },
      };
      // Any worker query that requires worker.filesystem.read, in any
      // registry group, must be added here and proved grant-bound.
      expect(Object.keys(params).sort()).toEqual(
        Object.entries(WORKER_QUERY_DEFINITIONS)
          .filter(([, definition]) =>
            definition.requiredGrants.some(
              (grant) => grant === 'worker.filesystem.read',
            ),
          )
          .map(([name]) => name)
          .sort(),
      );
      for (const [method, fields] of Object.entries(params)) {
        if (!isWorkerOperationName(method))
          throw new Error(`not a worker query: ${method}`);
        // Refused before the handler: the stand-ins would fail as internal.
        expect(
          refusal(
            await peer.request(method, {
              scope: { workspaceId: 'v', worktreeId: 'w' },
              ...fields,
            }),
          ),
        ).toMatchObject({ kind: 'permission_denied' });
      }
    } finally {
      await daemon.close();
    }
  });

  it.each([
    ['granted', grants, REQUIRED.kind],
    ['ungranted', grants.slice(0, 2), 'permission_denied'],
  ])(
    'never grants or admits a %s caller through capability declarations',
    async (_label, held, unleasedRefusal) => {
      const daemon = await leasedPlane({ grants: held });
      const declaration = (key: string): Record<string, unknown> => ({
        // Client capability names are `core.`-scoped; none names a grant.
        capabilities: ['core.filesystem.read', 'core.client.manage'].map(
          (name) => ({
            name,
            version: 1,
            inputSchema: {},
            outputSchema: {},
          }),
        ),
        _meta: { idempotencyKey: key },
      });
      try {
        const peer = await daemon.open();
        expect(
          refusal(
            await peer.request(
              'core.client.capabilities.register',
              declaration('unleased'),
            ),
          ),
        ).toMatchObject({ kind: 'not_found' });
        expect(refusal(await read(peer))).toMatchObject({
          kind: unleasedRefusal,
        });
        await acquire(peer, 'declaring');
        expect(
          (
            await peer.request(
              'core.client.capabilities.register',
              declaration('leased'),
            )
          ).result,
        ).toMatchObject({ registrationRevision: 1 });
        const leased = await read(peer);
        if (held === grants) expect(leased.result).toEqual({ roots: [] });
        else
          expect(refusal(leased)).toMatchObject({ kind: 'permission_denied' });
        await release(peer);
        expect(refusal(await read(peer))).toMatchObject({
          kind: unleasedRefusal,
        });
      } finally {
        await daemon.close();
      }
    },
  );
});

/** A per-launch secret, distinct from the published endpoint's token. */
const SESSION_AUTH = {
  secret: 'launch-secret',
  dataRootHash: AUTH.dataRootHash,
};
const ADMITTED: CanopyCallerDescriptor = {
  principalId: 'admitted',
  clientInstanceId: 'admitted-session',
  authorityId: 'local',
  interfaceKind: 'test',
  grants: ['core.runtime.read', 'core.client.manage'],
};

/** Serves the first stream a fresh listener accepts, as a host hands one over. */
async function admitted(
  daemon: Awaited<ReturnType<typeof controlPlane>>,
  overrides: Partial<CanopyControlStreamOptions> = {},
): Promise<{ path: string; session: Promise<CanopyControlStreamSession> }> {
  const scope = cleanup.fork([files]);
  const { listener, release: listenerRelease } = await bindListener(scope);
  const session = listener
    .connections()
    [Symbol.asyncIterator]()
    .next()
    .then((next) => {
      if (next.done) throw new Error('The listener closed.');
      const served = serveCanopyControlStream({
        stream: next.value,
        auth: SESSION_AUTH,
        caller: ADMITTED,
        obligations: daemon.plane.obligations,
        dispatcher: daemon.runtime.dispatcher,
        operations: daemon.runtime.operations,
        buildVersion: '0.0.0-test',
        clock: daemon.clock,
        ...overrides,
      });
      listenerRelease.dependsOn(scope.own(() => served.close()));
      return served;
    });
  return { path: listener.address.path, session };
}

function rawWire(path: string): {
  wire: ReturnType<typeof createConnection>;
  closed: Promise<void>;
} {
  // Flowing, so it reads to the server's close past an unanswered challenge.
  const wire = createConnection(path).resume();
  const closed = new Promise<void>((resolve) =>
    wire.once('close', () => resolve()),
  );
  cleanup.own(async () => {
    wire.destroy();
    await closed;
  });
  return { wire, closed };
}

posix('one admitted control stream', () => {
  const session = { clientSecret: SESSION_AUTH.secret };

  it('serves every request as the admitted caller, apart from the daemon plane', async () => {
    const callerFor = jest.fn<
      ReturnType<CanopyDaemonControlPlaneOptions['callerFor']>,
      Parameters<CanopyDaemonControlPlaneOptions['callerFor']>
    >();
    const daemon = await controlPlane({ callerFor });
    const query = jest.spyOn(daemon.runtime.dispatcher, 'query');
    const seen: CanopyCallerDescriptor[] = [];
    const { path } = await admitted(daemon, {
      channels: {
        kinds: {
          'session.hold': {
            accept: (_channel, { caller }) => seen.push(caller),
          },
        },
      },
    });
    try {
      const { client } = await connect(path, session);
      const { result } = await call(client, initialize(1));
      // Reachability follows the admitted grants: no core.events.read here.
      expect(result).toMatchObject({
        capabilities: {
          operations: [
            'core.runtime.health.get',
            'core.runtime.manifest.get',
            'core.client.lease.acquire',
            'core.client.lease.renew',
            'core.client.lease.release',
            'core.client.capabilities.register',
            'core.events.unsubscribe',
          ],
          channels: ['session.hold'],
        },
      });
      const acquired = await call(client, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.client.lease.acquire',
        params: {
          ...ACQUIRE,
          clientInstanceId: 'declared',
          _meta: { idempotencyKey: 'session' },
        },
      });
      const leaseId = CoreClientLeaseSchema.parse(acquired.result).leaseId;
      // A declared lease identity never replaces the admitted caller.
      await client.openChannel({ kind: 'session.hold', leaseId, caps: CAPS });
      const health = await call(client, {
        jsonrpc: '2.0',
        id: 3,
        method: 'core.runtime.health.get',
        params: {},
      });
      expect(health.result).toMatchObject({ runtime: { state: 'ready' } });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(ADMITTED);
      // Initialize's two reads run as a copy that holds runtime-read; the
      // client's own read runs as the admitted caller itself.
      expect(
        query.mock.calls.map(([name, , { caller }]) => [name, caller]),
      ).toEqual([
        ['core.runtime.health.get', ADMITTED],
        ['core.runtime.manifest.get', ADMITTED],
        ['core.runtime.health.get', ADMITTED],
      ]);
      expect(query.mock.calls[2]?.[2].caller).toBe(ADMITTED);
      // The session's lease lives in its own plane state.
      expect(daemon.plane.leases.size).toBe(0);
      expect(callerFor).not.toHaveBeenCalled();
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('holds a daemon plane obligation from admission until the stream closes', async () => {
    const onIdle = jest.fn();
    const daemon = await controlPlane({ onIdle });
    const admission = await admitted(daemon);
    try {
      const { client } = await connect(admission.path, session);
      const served = await admission.session;
      expect(daemon.plane.obligations.size).toBe(1);
      await call(client, initialize(1));
      await daemon.clock.advance(GRACE_MS * 2);
      expect(onIdle).not.toHaveBeenCalled();
      client.close();
      await served.done;
      expect(daemon.plane.obligations.size).toBe(0);
      await daemon.clock.advance(GRACE_MS - 1);
      expect(onIdle).not.toHaveBeenCalled();
      await daemon.clock.advance(1);
      expect(onIdle).toHaveBeenCalledTimes(1);
    } finally {
      await daemon.close();
    }
  });

  it('admits lease-bound operations only on the session lease', async () => {
    const daemon = await controlPlane();
    const admission = await admitted(daemon, {
      leaseBoundOperations: ['core.runtime.health.get'],
    });
    try {
      const { client: published } = await connect(daemon.path);
      await call(published, initialize(1));
      await call(published, {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.client.lease.acquire',
        params: { ...ACQUIRE, _meta: { idempotencyKey: 'published' } },
      });
      expect(daemon.plane.leases.size).toBe(1);
      const { client } = await connect(admission.path, session);
      await call(client, initialize(1));
      const health = {
        jsonrpc: '2.0',
        id: 2,
        method: 'core.runtime.health.get',
        params: {},
      } as const;
      expect(decodeCanopyError((await call(client, health)).error).kind).toBe(
        'not_found',
      );
      await call(client, {
        jsonrpc: '2.0',
        id: 3,
        method: 'core.client.lease.acquire',
        params: { ...ACQUIRE, _meta: { idempotencyKey: 'session' } },
      });
      expect(daemon.plane.leases.size).toBe(1);
      expect((await call(client, { ...health, id: 4 })).result).toMatchObject({
        runtime: { state: 'ready' },
      });
      client.close();
      published.close();
    } finally {
      await daemon.close();
    }
  });

  it('ends the session and its obligation when the handshake fails', async () => {
    const daemon = await controlPlane();
    const admission = await admitted(daemon);
    try {
      // The published endpoint's token does not open the session.
      await expect(connect(admission.path)).rejects.toThrow();
      await (
        await admission.session
      ).done;
      expect(daemon.plane.obligations.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('closes the stream and releases only its own obligation, once', async () => {
    const daemon = await controlPlane();
    const admission = await admitted(daemon);
    try {
      const { client } = await connect(admission.path, session);
      const served = await admission.session;
      await call(client, initialize(1));
      const other = daemon.plane.obligations.hold('other');
      expect(daemon.plane.obligations.size).toBe(2);
      const aborted = new Promise((resolve) =>
        client.signal.addEventListener('abort', resolve, { once: true }),
      );
      await served.close();
      await aborted;
      expect(daemon.plane.obligations.size).toBe(1);
      await served.close();
      expect(daemon.plane.obligations.size).toBe(1);
      other();
      expect(daemon.plane.obligations.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });

  it('closes a stream that is still in its handshake', async () => {
    const daemon = await controlPlane();
    const admission = await admitted(daemon);
    try {
      const { closed } = rawWire(admission.path);
      const served = await admission.session;
      expect(daemon.plane.obligations.size).toBe(1);
      await served.close();
      expect(daemon.plane.obligations.size).toBe(0);
      await closed;
    } finally {
      await daemon.close();
    }
  });

  it('rejects invalid serving options before holding an obligation', async () => {
    const daemon = await controlPlane();
    const admission = await admitted(daemon, { maxActiveRequests: 0 });
    try {
      rawWire(admission.path);
      await expect(admission.session).rejects.toThrow(RangeError);
      expect(daemon.plane.obligations.size).toBe(0);
    } finally {
      await daemon.close();
    }
  });
});

posix('window tickets at the control plane (CAN-7051)', () => {
  const WINDOW = { windowInstanceId: 'window-1', issuerLeaseId: 'lease-1' };

  function singleUseTickets(): {
    readonly presented: unknown[];
    redeem(ticket: unknown): typeof WINDOW | null;
    onWindowEnded(): () => void;
  } {
    const issued = new Map([['ticket-1', WINDOW]]);
    const presented: unknown[] = [];
    return {
      presented,
      redeem: (ticket) => {
        presented.push(ticket);
        const ticketId: unknown =
          typeof ticket === 'object' && ticket !== null
            ? Reflect.get(ticket, 'ticketId')
            : undefined;
        if (typeof ticketId !== 'string') return null;
        const window = issued.get(ticketId) ?? null;
        issued.delete(ticketId);
        return window;
      },
      onWindowEnded: () => () => undefined,
    };
  }

  const withTicket = (
    windowTicket: unknown,
  ): Parameters<CanopyFramedConnection['send']>[0] => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'core.runtime.initialize',
    params: {
      client: {
        name: 'window',
        version: '0',
        protocolVersions: [1],
        capabilities: [],
        windowTicket,
      },
    },
  });

  // The verifier stub is single-use; the daemon's own redeemer is pinned by
  // terminal-conformance's 'a replayed, forged or expired ticket is refused
  // and closes the connection, never admitting an ordinary caller'.
  it('refuses unauthenticated whatever its verifier refuses, closes that connection, hands each presented ticket to the verifier once, and never runs a refused connection as a window', async () => {
    const tickets = singleUseTickets();
    const windows: unknown[] = [];
    const daemon = await controlPlane({
      windowTickets: tickets,
      callerFor: ({ connectionId, window }) => {
        windows.push(window);
        return {
          principalId: 'local-user',
          clientInstanceId: connectionId,
          authorityId: 'local',
          interfaceKind: 'test',
          grants: ['core.runtime.read'],
        };
      },
    });

    const admitted = await connect(daemon.path);
    const ticket = { ticketId: 'ticket-1', secret: 'secret' };
    expect((await call(admitted.client, withTicket(ticket))).error).toBe(
      undefined,
    );
    expect(windows).toContainEqual(WINDOW);
    expect(admitted.client.signal.aborted).toBe(false);

    const refusedTickets: unknown[] = [
      ticket,
      { ticketId: 'ticket-2', secret: 'secret' },
      'ticket-1',
      42,
      null,
    ];
    for (const presented of refusedTickets) {
      const { client } = await connect(daemon.path);
      const reply = await call(client, withTicket(presented));
      expect(reply.error).toBeDefined();
      expect(decodeCanopyError(reply.error).kind).toBe('unauthenticated');
      await Promise.race([
        closedWith(client),
        new Promise((resolve) => setTimeout(resolve, 1_000)),
      ]);
      expect(client.signal.aborted).toBe(true);
    }
    expect(tickets.presented).toEqual([ticket, ...refusedTickets]);
    // Only the admitted connection ever ran as a window.
    expect(windows.filter((window) => window !== null)).toEqual([WINDOW]);
  });
});

// A write-granted test kernel serves vault contracts over a real socket,
// exercising `_meta` splitting and client error validation on the framed path.
posix('vault contracts over the framed control plane', () => {
  const PUT = 'core.vault.entry.put';
  const DELETE = 'core.vault.entry.delete';
  const VAULT_GRANTS: CanopyCallerDescriptor['grants'] = [
    'core.runtime.read',
    'core.vault.read',
    'core.vault.write',
  ];
  const ref = { vaultId: 'vault-1', entryId: 'entry-1' };
  const entry = {
    ref,
    family: 'copilot.account',
    label: 'GitHub Copilot',
    revision: 2,
    state: 'available' as const,
    expiresAt: null,
    createdAt: '2026-10-23T00:00:00.000Z',
    updatedAt: '2026-10-23T00:00:00.000Z',
  };
  const create = {
    entryId: null,
    expectedRevision: null,
    family: 'copilot.account',
    label: 'GitHub Copilot',
    secret: 'sk-vault-framed-sentinel',
    expiresAt: null,
  };
  const replace = {
    ref,
    expectedRevision: 2,
    label: 'GitHub Copilot',
    secret: 'sk-vault-framed-sentinel',
    expiresAt: null,
  };
  const remove = { ref, expectedRevision: 2 };
  const vaultErrorSchemas = [
    ...Object.values(CORE_VAULT_QUERY_DEFINITIONS),
    ...Object.values(CORE_VAULT_INSTRUCTION_DEFINITIONS),
  ].map((definition) => definition.error);

  async function vaultPlane(
    options: {
      readonly fail?: CanopyErrorPayload;
      readonly grants?: readonly CanopyCallerDescriptor['grants'][number][];
      readonly maxActiveRequests?: number;
    } = {},
  ): Promise<{
    seen: { method: string; params: unknown; key: unknown }[];
    hold(): { entered: Promise<void>; release(): void };
    path: string;
    open(): Promise<RpcPeer>;
    close(): Promise<void>;
  }> {
    const scope = cleanup.fork([files]);
    const seen: { method: string; params: unknown; key: unknown }[] = [];
    let gate: { entered(): void; released: Promise<void> } | null = null;
    const recordWrite = (
      method: string,
      params: unknown,
      context: CanopyHandlerContext,
    ): void => {
      seen.push({ method, params, key: context.metadata.idempotencyKey });
      if (options.fail) throw new CanopyOperationError(options.fail);
    };
    const runtime = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: 'local' },
      definitions: {
        queries: CORE_VAULT_QUERY_DEFINITIONS,
        instructions: CORE_VAULT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      owners: [
        {
          name: 'core.vault',
          operations: [
            ...Object.keys(CORE_VAULT_QUERY_DEFINITIONS),
            ...Object.keys(CORE_VAULT_INSTRUCTION_DEFINITIONS),
          ],
        },
      ],
      services: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (input) =>
        createCanopyDispatcher<
          typeof input.definitions.queries,
          typeof input.definitions.instructions,
          typeof input.definitions.streams
        >({
          profile: input.profile,
          definitions: input.definitions,
          handlers: {
            ...input.runtimeHandlers,
            queries: {
              ...input.runtimeHandlers.queries,
              'core.vault.status.get': () => ({
                protection: { state: 'unknown', backend: null },
                observedAt: null,
              }),
              'core.vault.entry.list': () => ({ items: [], nextCursor: null }),
              'core.vault.entry.get': async () => {
                const held = gate;
                gate = null;
                if (held) {
                  held.entered();
                  await held.released;
                }
                if (options.fail) throw new CanopyOperationError(options.fail);
                return entry;
              },
            },
            instructions: {
              [PUT]: (params, context) => {
                recordWrite(PUT, params, context);
                return entry;
              },
              [DELETE]: (params, context) => {
                recordWrite(DELETE, params, context);
                return { ref, tombstoneRevision: 3, revokedGrantCount: 0 };
              },
            },
          },
        }),
    });
    const started = runtime.start();
    const shutdown = scope.own(async () => {
      await started.catch(() => undefined);
      await requireCompletedPhases(runtime.shutdown('test'));
    });
    await scope.initialize(() => started);
    const daemon = await controlPlane({
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      callerFor: ({ connectionId }) => ({
        principalId: 'local-user',
        clientInstanceId: connectionId,
        authorityId: 'local',
        interfaceKind: 'test',
        grants: [...(options.grants ?? VAULT_GRANTS)],
      }),
      ...(options.maxActiveRequests
        ? { maxActiveRequests: options.maxActiveRequests }
        : {}),
    });
    shutdown.dependsOn(cleanup.own(() => daemon.close()));
    const peers: CanopyFramedConnection[] = [];
    return {
      seen,
      hold: (): { entered: Promise<void>; release(): void } => {
        let entered = (): void => undefined;
        let release = (): void => undefined;
        const enteredPromise = new Promise<void>((done) => (entered = done));
        const released = new Promise<void>((done) => (release = done));
        gate = { entered, released };
        return { entered: enteredPromise, release };
      },
      path: daemon.path,
      open: async (): Promise<RpcPeer> => {
        const { client } = await connect(daemon.path);
        peers.push(client);
        return rpcPeer(client);
      },
      close: async (): Promise<void> => {
        peers.forEach((client) => client.close());
        await daemon.close();
        await shutdown.release();
      },
    };
  }
  const initialized = async (peer: RpcPeer): Promise<RpcPeer> => {
    await peer.request('core.runtime.initialize', {
      client: {
        name: 'test',
        version: '0',
        protocolVersions: [1],
        capabilities: [],
      },
    });
    return peer;
  };
  const acceptedByEveryVaultSchema = (payload: unknown): boolean =>
    vaultErrorSchemas.every((schema) => schema.safeParse(payload).success);

  it('serves put and delete with the idempotency key split off the params', async () => {
    const daemon = await vaultPlane();
    const client = await connectCanopyClient({
      endpoint: { kind: 'socket', path: daemon.path, auth: AUTH },
      clientName: 'vault',
      clientVersion: '0',
      definitions: {
        queries: CORE_VAULT_QUERY_DEFINITIONS,
        instructions: CORE_VAULT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
    });
    try {
      await expect(
        client.instruction(PUT, create, {
          metadata: { idempotencyKey: 'create-1' },
        }),
      ).resolves.toEqual(entry);
      await expect(
        client.instruction(PUT, replace, {
          metadata: { idempotencyKey: 'replace-1' },
        }),
      ).resolves.toEqual(entry);
      await expect(
        client.instruction(DELETE, remove, {
          metadata: { idempotencyKey: 'delete-1' },
        }),
      ).resolves.toMatchObject({ tombstoneRevision: 3 });
      // The client refuses a keyless write before it reaches the wire.
      await expect(client.instruction(PUT, create, {})).rejects.toMatchObject({
        payload: { kind: 'invalid_argument' },
      });
      expect(daemon.seen).toEqual([
        { method: PUT, params: create, key: 'create-1' },
        { method: PUT, params: replace, key: 'replace-1' },
        { method: DELETE, params: remove, key: 'delete-1' },
      ]);
      // A raw keyless frame is refused by the daemon with a listed message.
      const peer = await initialized(await daemon.open());
      const keyless = decodeCanopyError(
        (await peer.request(PUT, create)).error,
      );
      expect(keyless).toMatchObject({ kind: 'invalid_argument' });
      expect(acceptedByEveryVaultSchema(keyless)).toBe(true);
      expect(daemon.seen).toHaveLength(3);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it('redacts an uncoded handler error with arbitrary text before it leaves the daemon', async () => {
    const daemon = await vaultPlane({
      fail: {
        kind: 'unavailable',
        message: 'TOP_SECRET',
        retry: { kind: 'same_request' },
      },
    });
    const client = await connectCanopyClient({
      endpoint: { kind: 'socket', path: daemon.path, auth: AUTH },
      clientName: 'vault',
      clientVersion: '0',
      definitions: {
        queries: CORE_VAULT_QUERY_DEFINITIONS,
        instructions: CORE_VAULT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
    });
    try {
      const peer = await initialized(await daemon.open());
      for (const reply of [
        await peer.request('core.vault.entry.get', { ref }),
        await peer.request(PUT, {
          ...replace,
          _meta: { idempotencyKey: 'leak-1' },
        }),
      ]) {
        expect(JSON.stringify(reply)).not.toContain('TOP_SECRET');
        expect(decodeCanopyError(reply.error)).toEqual({
          kind: 'internal',
          message: 'The operation returned an invalid error.',
          retry: { kind: 'never' },
        });
      }
      await expect(
        client.instruction(DELETE, remove, {
          metadata: { idempotencyKey: 'leak-2' },
        }),
      ).rejects.toMatchObject({ payload: { kind: 'internal' } });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  // Guards VAULT_UNCODED_ERROR_MESSAGES against drift in the control plane.
  it("sends the control plane's own refusals with messages the vault schemas accept", async () => {
    const daemon = await vaultPlane({ maxActiveRequests: 1 });
    const denied = await vaultPlane({ grants: ['core.runtime.read'] });
    try {
      const early = await daemon.open();
      const uninitialized = decodeCanopyError(
        (await early.request('core.vault.status.get')).error,
      );
      expect(uninitialized).toMatchObject({ kind: 'failed_precondition' });
      expect(acceptedByEveryVaultSchema(uninitialized)).toBe(true);

      const ungranted = await initialized(await denied.open());
      const refused = decodeCanopyError(
        (await ungranted.request('core.vault.status.get')).error,
      );
      expect(refused).toMatchObject({ kind: 'permission_denied' });
      expect(acceptedByEveryVaultSchema(refused)).toBe(true);

      const busy = await initialized(await daemon.open());
      const held = daemon.hold();
      const first = busy.request('core.vault.entry.get', { ref });
      await held.entered;
      const exhausted = decodeCanopyError(
        (await busy.request('core.vault.entry.get', { ref })).error,
      );
      held.release();
      expect((await first).result).toEqual(entry);
      expect(exhausted).toMatchObject({
        kind: 'resource_exhausted',
        retry: { kind: 'same_request' },
      });
      // Sent before the method is read, so keyed writes get it unrewritten.
      expect(acceptedByEveryVaultSchema(exhausted)).toBe(true);
    } finally {
      await daemon.close();
      await denied.close();
    }
  });

  const vaultClient = (path: string): ReturnType<typeof connectCanopyClient> =>
    connectCanopyClient({
      endpoint: { kind: 'socket', path, auth: AUTH },
      clientName: 'vault',
      clientVersion: '0',
      definitions: {
        queries: CORE_VAULT_QUERY_DEFINITIONS,
        instructions: CORE_VAULT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
    });

  it('delivers an idempotency-key reuse refusal from put and delete to the client unchanged', async () => {
    const reused = vaultError('core.vault.entry.idempotencyKeyReused', { ref });
    const daemon = await vaultPlane({ fail: reused });
    const client = await vaultClient(daemon.path);
    try {
      await expect(
        client.instruction(PUT, replace, {
          metadata: { idempotencyKey: 'reused-1' },
        }),
      ).rejects.toMatchObject({ payload: reused });
      await expect(
        client.instruction(DELETE, remove, {
          metadata: { idempotencyKey: 'reused-2' },
        }),
      ).rejects.toMatchObject({ payload: reused });
      expect(daemon.seen.map(({ key }) => key)).toEqual([
        'reused-1',
        'reused-2',
      ]);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it('delivers the overload refusal of a keyed write to the client with its retry', async () => {
    const daemon = await vaultPlane({ maxActiveRequests: 1 });
    const client = await vaultClient(daemon.path);
    const held = daemon.hold();
    const first = client.query('core.vault.entry.get', { ref });
    // Rejected by close() if an assertion below fails first.
    void first.catch(() => undefined);
    try {
      await held.entered;
      const overload = {
        kind: 'resource_exhausted',
        message: 'Too many requests in flight on this connection.',
        retry: { kind: 'same_request', delayMs: 100 },
      };
      await expect(
        client.instruction(PUT, replace, {
          metadata: { idempotencyKey: 'busy-1' },
        }),
      ).rejects.toMatchObject({ payload: overload });
      await expect(
        client.instruction(DELETE, remove, {
          metadata: { idempotencyKey: 'busy-2' },
        }),
      ).rejects.toMatchObject({ payload: overload });
      held.release();
      await expect(first).resolves.toEqual(entry);
      // Refused before dispatch: no write ran, so the replay is safe.
      expect(daemon.seen).toEqual([]);
    } finally {
      held.release();
      await client.close();
      await daemon.close();
    }
  });
});

// CAN-4802: a params schema that declares `_meta` receives it from the framed
// host, as it does in process; any other schema still gets it split off.
posix('request metadata a params schema declares', () => {
  const cursor = { daemonEpoch: 'epoch', sequence: 1 };
  const keyed = { idempotencyKey: 'key-1' };
  const traced = { traceparent: 'trace-1' };
  const example = {
    plane: 'core',
    domain: 'example',
    version: 1,
    placement: 'core-only',
    requiredGrants: [],
    error: CanopyErrorPayloadSchema,
  } as const;
  const QUERIES = defineCanopyQueryRegistry('core', {
    'core.example.read': defineCanopyQuery({
      ...example,
      idempotency: 'inherent',
      params: CanopyStreamCursorSchema.extend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: CanopyStreamCursorSchema,
    }),
  });
  const DECLARING_INSTRUCTIONS = defineCanopyInstructionRegistry('core', {
    'core.example.keyed': defineCanopyInstruction({
      ...example,
      idempotency: 'keyed',
      params: CanopyStreamCursorSchema.extend({
        _meta: CanopyRequestMetadataSchema.required({ idempotencyKey: true }),
      }),
      result: CanopyStreamCursorSchema,
    }),
    'core.example.write': defineCanopyInstruction({
      ...example,
      idempotency: 'keyed',
      params: CanopyStreamCursorSchema,
      result: CanopyStreamCursorSchema,
    }),
  });
  const STREAMS = defineCanopyStreamRegistry('core', {
    'core.example.watch': defineCanopyStream({
      ...example,
      idempotency: 'inherent',
      params: CanopyStreamCursorSchema.pick({ daemonEpoch: true }).extend({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      item: CanopyStreamCursorSchema.pick({ daemonEpoch: true }),
      end: CanopyStreamEndSchema,
      openResult: CoreEventsSubscribeOpenResultSchema,
    }),
  });
  const definitions = [
    ...Object.entries(QUERIES),
    ...Object.entries(DECLARING_INSTRUCTIONS),
    ...Object.entries(STREAMS),
  ];
  type Seen = { method: string; params: unknown; metadata: unknown };

  async function declaringPlane(): Promise<{
    seen: Seen[];
    peer: RpcPeer;
    close(): Promise<void>;
  }> {
    const scope = cleanup.fork([files]);
    const seen: Seen[] = [];
    const record = (
      method: string,
      params: unknown,
      context: CanopyHandlerContext,
    ): void => {
      seen.push({ method, params, metadata: context.metadata });
    };
    const runtime = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: 'local' },
      definitions: {
        queries: QUERIES,
        instructions: DECLARING_INSTRUCTIONS,
        streams: STREAMS,
      },
      owners: [
        {
          name: 'core.example',
          operations: definitions.map(([name]) => name),
        },
      ],
      services: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (input) =>
        createCanopyDispatcher<
          typeof input.definitions.queries,
          typeof input.definitions.instructions,
          typeof input.definitions.streams
        >({
          profile: input.profile,
          definitions: input.definitions,
          handlers: {
            ...input.runtimeHandlers,
            queries: {
              ...input.runtimeHandlers.queries,
              // Test host policy: no profile row installs the test-only
              // operations, so this manifest advertises them itself.
              'core.runtime.manifest.get': async (params, context) => {
                const manifest = await input.runtimeHandlers.queries[
                  'core.runtime.manifest.get'
                ](params, context);
                return {
                  ...manifest,
                  operations: [
                    ...manifest.operations,
                    ...definitions.map(([name, definition]) => ({
                      name,
                      kind: definition.kind,
                      version: definition.version,
                      placement: definition.placement,
                      requiredGrants: [...definition.requiredGrants],
                      available: true,
                    })),
                  ],
                };
              },
              'core.example.read': (params, context) => {
                record('core.example.read', params, context);
                return cursor;
              },
            },
            instructions: {
              'core.example.keyed': (params, context) => {
                record('core.example.keyed', params, context);
                return cursor;
              },
              'core.example.write': (params, context) => {
                record('core.example.write', params, context);
                return cursor;
              },
            },
            streams: {
              ...input.runtimeHandlers.streams,
              'core.example.watch': (params, context) => {
                record('core.example.watch', params, context);
                return Promise.resolve();
              },
            },
          },
        }),
    });
    const started = runtime.start();
    const shutdown = scope.own(async () => {
      await started.catch(() => undefined);
      await requireCompletedPhases(runtime.shutdown('test'));
    });
    await scope.initialize(() => started);
    const daemon = await controlPlane({
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
    });
    shutdown.dependsOn(cleanup.own(() => daemon.close()));
    const { client } = await connect(daemon.path);
    const peer = rpcPeer(client);
    await peer.request('core.runtime.initialize', {
      client: {
        name: 'test',
        version: '0',
        protocolVersions: [1],
        capabilities: [],
      },
    });
    return {
      seen,
      peer,
      close: async (): Promise<void> => {
        client.close();
        await daemon.close();
        await shutdown.release();
      },
    };
  }

  it('hands a keyed instruction its declared _meta in params and metadata', async () => {
    const daemon = await declaringPlane();
    try {
      const params = { ...cursor, _meta: keyed };
      const reply = await daemon.peer.request('core.example.keyed', params);
      expect(reply.error).toBeUndefined();
      expect(reply.result).toEqual(cursor);
      expect(daemon.seen).toEqual([
        { method: 'core.example.keyed', params, metadata: keyed },
      ]);
    } finally {
      await daemon.close();
    }
  });

  it('keeps a declared _meta for queries and streams too', async () => {
    const daemon = await declaringPlane();
    try {
      const read = { ...cursor, _meta: traced };
      expect(
        (await daemon.peer.request('core.example.read', read)).result,
      ).toEqual(cursor);
      // Stream registrations are lease-owned.
      await daemon.peer.request('core.client.lease.acquire', {
        ...ACQUIRE,
        _meta: { idempotencyKey: 'watch' },
      });
      const watch = { daemonEpoch: 'epoch', cursor: null, _meta: traced };
      const opened = await daemon.peer.request('core.example.watch', watch);
      expect(opened.error).toBeUndefined();
      CoreEventsSubscribeOpenResultSchema.parse(opened.result);
      expect(daemon.seen).toEqual([
        { method: 'core.example.read', params: read, metadata: traced },
        { method: 'core.example.watch', params: watch, metadata: traced },
      ]);
    } finally {
      await daemon.close();
    }
  });

  it('still splits _meta off a schema that does not declare it', async () => {
    const daemon = await declaringPlane();
    try {
      const reply = await daemon.peer.request('core.example.write', {
        ...cursor,
        _meta: keyed,
      });
      expect(reply.result).toEqual(cursor);
      expect(daemon.seen).toEqual([
        { method: 'core.example.write', params: cursor, metadata: keyed },
      ]);
    } finally {
      await daemon.close();
    }
  });

  it('refuses a declared keyed schema whose _meta lacks the key', async () => {
    const daemon = await declaringPlane();
    try {
      const reply = await daemon.peer.request('core.example.keyed', cursor);
      expect(decodeCanopyError(reply.error).kind).toBe('invalid_argument');
      expect(daemon.seen).toEqual([]);
    } finally {
      await daemon.close();
    }
  });
});

posix('declared list caps on the daemon path (CAN-9223)', () => {
  const example = {
    plane: 'core',
    domain: 'example',
    version: 1,
    placement: 'core-only',
    requiredGrants: [],
    error: CanopyErrorPayloadSchema,
  } as const;
  const LIST_INSTRUCTIONS = defineCanopyInstructionRegistry('core', {
    'core.example.list': defineCanopyInstruction({
      ...example,
      idempotency: 'none',
      params: z.strictObject({ items: z.array(z.string()).max(4) }),
      result: z.strictObject({ count: z.number() }),
    }),
  });
  const listed = Object.entries(LIST_INSTRUCTIONS);

  it('refuses a list longer than its cap before the handler runs', async () => {
    const scope = cleanup.fork([files]);
    const handled: unknown[] = [];
    const runtime = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: 'local' },
      definitions: {
        queries: {},
        instructions: LIST_INSTRUCTIONS,
        streams: {},
      },
      owners: [{ name: 'core.example', operations: ['core.example.list'] }],
      services: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (input) =>
        createCanopyDispatcher<
          typeof input.definitions.queries,
          typeof input.definitions.instructions,
          typeof input.definitions.streams
        >({
          profile: input.profile,
          definitions: input.definitions,
          handlers: {
            ...input.runtimeHandlers,
            queries: {
              ...input.runtimeHandlers.queries,
              // Test host policy: no profile row installs the test-only
              // operation, so this manifest advertises it itself.
              'core.runtime.manifest.get': async (params, context) => {
                const manifest = await input.runtimeHandlers.queries[
                  'core.runtime.manifest.get'
                ](params, context);
                return {
                  ...manifest,
                  operations: [
                    ...manifest.operations,
                    ...listed.map(([name, definition]) => ({
                      name,
                      kind: definition.kind,
                      version: definition.version,
                      placement: definition.placement,
                      requiredGrants: [...definition.requiredGrants],
                      available: true,
                    })),
                  ],
                };
              },
            },
            instructions: {
              'core.example.list': (params) => {
                handled.push(params);
                return { count: params.items.length };
              },
            },
          },
        }),
    });
    const started = runtime.start();
    const shutdown = scope.own(async () => {
      await started.catch(() => undefined);
      await requireCompletedPhases(runtime.shutdown('test'));
    });
    await scope.initialize(() => started);
    const daemon = await controlPlane({
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
    });
    shutdown.dependsOn(cleanup.own(() => daemon.close()));
    const { client } = await connect(daemon.path);
    try {
      const peer = rpcPeer(client);
      await peer.request('core.runtime.initialize', {
        client: {
          name: 'test',
          version: '0',
          protocolVersions: [1],
          capabilities: [],
        },
      });
      const admitted = await peer.request('core.example.list', {
        items: ['maple', 'birch', 'cedar', 'alder'],
      });
      expect(admitted.result).toEqual({ count: 4 });
      const refused = await peer.request('core.example.list', {
        items: ['maple', 'birch', 'cedar', 'alder', 'aspen'],
      });
      expect(decodeCanopyError(refused.error)).toMatchObject({
        kind: 'invalid_argument',
        message:
          'Invalid operation parameters. params.items has more than 4 items.',
        retry: { kind: 'never' },
      });
      expect(handled).toHaveLength(1);
    } finally {
      client.close();
      await daemon.close();
      await shutdown.release();
    }
  });
});

posix('messages larger than one frame (CAN-5630, CAN-5684)', () => {
  const QUERIES = defineCanopyQueryRegistry('core', {
    'core.example.blob': defineCanopyQuery({
      plane: 'core',
      domain: 'example',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [],
      // `sequence` is the reply's text length.
      params: CanopyStreamCursorSchema,
      result: z.strictObject({ text: z.string() }),
      error: CanopyErrorPayloadSchema,
    }),
  });
  // Each opened stream sends a `sequence`-long item, then a small one.
  const STREAMS = defineCanopyStreamRegistry('core', {
    'core.example.blobs': defineCanopyStream({
      plane: 'core',
      domain: 'example',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [],
      params: CanopyStreamCursorSchema.extend({
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      item: z.strictObject({ text: z.string() }),
      end: CanopyStreamEndSchema,
      openResult: CoreEventsSubscribeOpenResultSchema,
      error: CanopyErrorPayloadSchema,
    }),
  });
  const LARGE = 10 * 1024 * 1024;

  async function blobPlane(): Promise<{
    path: string;
    close(): Promise<void>;
  }> {
    const scope = cleanup.fork([files]);
    const runtime = createCanopyRuntime({
      profile: 'core',
      identity: {
        runtimeId: 'runtime',
        hostId: 'host',
        authorityId: 'local',
      },
      definitions: { queries: QUERIES, instructions: {}, streams: STREAMS },
      owners: [
        {
          name: 'core.example',
          operations: ['core.example.blob', 'core.example.blobs'],
        },
      ],
      services: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (input) =>
        createCanopyDispatcher<
          typeof input.definitions.queries,
          typeof input.definitions.instructions,
          typeof input.definitions.streams
        >({
          profile: input.profile,
          definitions: input.definitions,
          handlers: {
            ...input.runtimeHandlers,
            queries: {
              ...input.runtimeHandlers.queries,
              // Test host policy: no profile row installs the test-only
              // operation, so this manifest advertises it itself.
              'core.runtime.manifest.get': async (params, context) => {
                const manifest = await input.runtimeHandlers.queries[
                  'core.runtime.manifest.get'
                ](params, context);
                return {
                  ...manifest,
                  operations: [
                    ...manifest.operations,
                    ...(['query', 'stream'] as const).map((kind) => ({
                      name:
                        kind === 'query'
                          ? 'core.example.blob'
                          : 'core.example.blobs',
                      kind,
                      version: 1,
                      placement: 'core-only' as const,
                      requiredGrants: [],
                      available: true,
                    })),
                  ],
                };
              },
              'core.example.blob': ({ sequence }) => ({
                text: 'ü'.repeat(sequence / 2),
              }),
            },
            instructions: {},
            streams: {
              ...input.runtimeHandlers.streams,
              'core.example.blobs': ({ sequence }, _context, sink) => {
                sink.emit({ text: 'ü'.repeat(sequence / 2) });
                sink.emit({ text: 'ü' });
                sink.end('completed');
                return Promise.resolve();
              },
            },
          },
        }),
    });
    const started = runtime.start();
    const shutdown = scope.own(async () => {
      await started.catch(() => undefined);
      await requireCompletedPhases(runtime.shutdown('test'));
    });
    await scope.initialize(() => started);
    const daemon = await controlPlane({
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
    });
    shutdown.dependsOn(cleanup.own(() => daemon.close()));
    return {
      path: daemon.path,
      close: async (): Promise<void> => {
        await daemon.close();
        await shutdown.release();
      },
    };
  }

  it('sends a client that reassembles parts the whole reply', async () => {
    const daemon = await blobPlane();
    const client = await connectCanopyClient({
      endpoint: { kind: 'socket', path: daemon.path, auth: AUTH },
      clientName: 'parts',
      clientVersion: '0',
      definitions: { queries: QUERIES, instructions: {}, streams: {} },
    });
    try {
      const reply = await client.query('core.example.blob', {
        daemonEpoch: 'epoch',
        sequence: LARGE,
      });
      expect(reply).toEqual({ text: 'ü'.repeat(LARGE / 2) });
      await expect(
        client.query('core.example.blob', {
          daemonEpoch: 'epoch',
          sequence: 2,
        }),
      ).resolves.toEqual({ text: 'ü' });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it('answers a client that did not say it reassembles parts with resource_exhausted', async () => {
    const daemon = await blobPlane();
    try {
      const { client } = await connect(daemon.path);
      const peer = rpcPeer(client);
      // An older client: no `client.maxMessageBytes`, so nothing is split.
      await peer.request('core.runtime.initialize', {
        client: {
          name: 'test',
          version: '0',
          protocolVersions: [1],
          capabilities: [],
        },
      });
      const refused = await peer.request('core.example.blob', {
        daemonEpoch: 'epoch',
        sequence: LARGE,
      });
      expect(decodeCanopyError(refused.error)).toMatchObject({
        kind: 'resource_exhausted',
        retry: { kind: 'never' },
      });
      await expect(
        peer.request('core.example.blob', {
          daemonEpoch: 'epoch',
          sequence: 2,
        }),
      ).resolves.toMatchObject({ result: { text: 'ü' } });
      client.close();
    } finally {
      await daemon.close();
    }
  });

  it('sends a client that reassembles parts a whole stream item', async () => {
    const daemon = await blobPlane();
    const client = await connectCanopyClient({
      endpoint: { kind: 'socket', path: daemon.path, auth: AUTH },
      clientName: 'parts',
      clientVersion: '0',
      definitions: {
        queries: QUERIES,
        instructions: CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
        streams: STREAMS,
      },
    });
    try {
      await client.instruction('core.client.lease.acquire', {
        ...ACQUIRE,
        _meta: { idempotencyKey: 'blobs' },
      });
      const handle = await client.openStream('core.example.blobs', {
        daemonEpoch: 'epoch',
        sequence: LARGE,
      });
      const frames: unknown[] = [];
      for await (const frame of handle.frames) frames.push(frame);
      expect(frames).toMatchObject([
        { kind: 'item', item: { text: 'ü'.repeat(LARGE / 2) } },
        { kind: 'item', item: { text: 'ü' } },
        { kind: 'end', outcome: 'completed', error: null },
      ]);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it('ends only the stream whose item a client without parts cannot take', async () => {
    const daemon = await blobPlane();
    try {
      const { client } = await connect(daemon.path);
      const exchange = async (
        id: number,
        method: CanopyOperationName,
        params: Record<string, unknown>,
      ): Promise<CanopyJsonRpcMessage> => {
        await client.send({ jsonrpc: '2.0', id, method, params });
        return client.receive();
      };
      // An older client: no `client.maxMessageBytes`, so nothing is split.
      await exchange(1, 'core.runtime.initialize', {
        client: {
          name: 'test',
          version: '0',
          protocolVersions: [1],
          capabilities: [],
        },
      });
      await exchange(2, 'core.client.lease.acquire', {
        ...ACQUIRE,
        _meta: { idempotencyKey: 'blobs' },
      });
      const resumed = { daemonEpoch: 'resumed', sequence: 5 };
      const opened = await exchange(3, 'core.example.blobs', {
        daemonEpoch: 'epoch',
        sequence: LARGE,
        cursor: resumed,
      });
      const { subscriptionId } = CoreEventsSubscribeOpenResultSchema.parse(
        'result' in opened ? opened.result : undefined,
      );
      // Before CAN-5684 the refused item answered the open request again.
      const ended = await client.receive();
      expect(ended).toMatchObject({
        method: 'core.example.blobs.end',
        params: {
          subscriptionId,
          // Nothing was delivered, so it ends where it resumed.
          cursor: resumed,
          outcome: 'error',
          error: { kind: 'resource_exhausted', retry: { kind: 'never' } },
        },
      });
      await expect(
        exchange(4, 'core.example.blob', {
          daemonEpoch: 'epoch',
          sequence: 2,
        }),
      ).resolves.toMatchObject({ id: 4, result: { text: 'ü' } });
      client.close();
    } finally {
      await daemon.close();
    }
  });
});

posix('failure references on refusals (CAN-8606)', () => {
  const REFERENCE = /^ERR-[0-9A-HJKMNP-TV-Z]{8}$/;
  /** The payload shape clients built before CAN-8606 decode. */
  const PriorErrorPayloadSchema = CanopyErrorPayloadSchema.omit({
    referenceId: true,
  });

  async function refusals(
    capabilities: readonly string[],
  ): Promise<Record<string, unknown>[]> {
    const daemon = await controlPlane({ errorReferences: true });
    try {
      const { client } = await connect(daemon.path);
      await call(client, {
        jsonrpc: '2.0',
        id: 1,
        method: 'core.runtime.initialize',
        params: {
          client: {
            name: 'test',
            version: '0',
            protocolVersions: [1],
            capabilities,
          },
        },
      });
      const errors: Record<string, unknown>[] = [];
      for (const id of [2, 3]) {
        const reply = await call(client, {
          jsonrpc: '2.0',
          id,
          method: 'core.events.ack',
          params: { subscriptionId: 'sub-1' },
        });
        const data = (reply.error as { data?: Record<string, unknown> }).data;
        if (!data) throw new Error('Expected a typed refusal.');
        errors.push(data);
      }
      client.close();
      return errors;
    } finally {
      await daemon.close();
    }
  }

  it('gives each refusal a new reference for a client that announced it decodes them', async () => {
    const [first, second] = await refusals([CORE_ERROR_REFERENCE_CAPABILITY]);
    expect(first?.referenceId).toMatch(REFERENCE);
    expect(second?.referenceId).toMatch(REFERENCE);
    expect(second?.referenceId).not.toBe(first?.referenceId);
    expect(
      decodeCanopyError({ code: -32602, message: 'x', data: first }),
    ).toMatchObject({ referenceId: first?.referenceId });
  });

  it('sends no reference to a client that did not announce it, which still decodes the refusal strictly', async () => {
    for (const data of await refusals([])) {
      expect(data).not.toHaveProperty('referenceId');
      expect(PriorErrorPayloadSchema.safeParse(data).success).toBe(true);
    }
  });

  it('keeps the reference a failure was recorded with, and drops it for an older client', () => {
    const recorded = {
      kind: 'unavailable' as const,
      message: 'The catalog change failed.',
      referenceId: 'ERR-0123ABCD',
      retry: { kind: 'never' as const },
    };
    expect(
      canopyErrorReferenceFit.error(
        'core.catalog.source.delete',
        recorded,
        new Set([CORE_ERROR_REFERENCE_CAPABILITY]),
      ),
    ).toEqual(recorded);
    const older = {
      kind: recorded.kind,
      message: recorded.message,
      retry: recorded.retry,
    };
    expect(
      canopyErrorReferenceFit.error(
        'core.catalog.source.delete',
        recorded,
        new Set(),
      ),
    ).toEqual(older);
  });

  /** A failure a lower layer already gave a reference. */
  const LOWER: CanopyErrorPayload = {
    kind: 'unavailable',
    message: 'The example refused.',
    referenceId: 'ERR-0123ABCD',
    retry: { kind: 'never' },
  };
  const REFUSING_CURSOR = { daemonEpoch: 'refuse', sequence: 0 };

  /**
   * A daemon plane over the test kernel whose `core.events.ack` refuses, and
   * whose `core.runtime.events` either refuses to open (at
   * {@link REFUSING_CURSOR}) or opens and ends with an error, each with
   * {@link LOWER}. `core.runtime.events` is lease-bound.
   */
  async function referencingPlane(): Promise<{
    path: string;
    close(): Promise<void>;
  }> {
    const scope = cleanup.fork([files]);
    return scope.initialize(async () => {
      const { listener, release: listenerRelease } = await bindListener(scope);
      const { runtime, shutdown } = await startedKernel(scope);
      const real = runtime.dispatcher;
      const ending: CanopyStreamHandle<unknown, unknown> = {
        requestId: 'ending',
        openResult: { subscriptionId: 'ending', acceptedCursor: null },
        frames: (async function* () {
          await Promise.resolve();
          yield {
            kind: 'end' as const,
            cursor: { daemonEpoch: 'ending', sequence: 0 },
            outcome: 'error' as const,
            error: LOWER,
          };
        })(),
        onFrame: () => () => undefined,
        close: () => undefined,
      };
      const instruction: unknown = Reflect.get(real, 'instruction');
      if (typeof instruction !== 'function')
        throw new Error('Expected an instruction dispatcher.');
      const dispatcher = new Proxy(real, {
        get(target, key: string | symbol): unknown {
          if (key === 'instruction')
            return (method: string, ...rest: unknown[]): Promise<unknown> => {
              if (method === 'core.events.ack')
                return Promise.reject(new CanopyOperationError(LOWER));
              const forwarded: unknown = Reflect.apply(instruction, target, [
                method,
                ...rest,
              ]);
              return Promise.resolve(forwarded);
            };
          if (key === 'openStream')
            return (method: string, params: unknown): Promise<unknown> =>
              method !== 'core.runtime.events'
                ? Promise.reject(new Error('Unexpected stream.'))
                : JSON.stringify(params).includes(REFUSING_CURSOR.daemonEpoch)
                  ? Promise.reject(new CanopyOperationError(LOWER))
                  : Promise.resolve(ending);
          return Reflect.get(target, key);
        },
      });
      const plane = serveCanopyDaemonControlPlane({
        binding: { listener, auth: AUTH },
        dispatcher,
        operations: runtime.operations,
        callerFor: ({ connectionId, lease }) => ({
          principalId: 'local-user',
          clientInstanceId: lease?.clientInstanceId ?? connectionId,
          authorityId: 'local',
          interfaceKind: lease?.interfaceKind ?? 'test',
          grants: [
            'core.runtime.read',
            'core.client.manage',
            'core.events.read',
          ],
        }),
        buildVersion: '0.0.0-test',
        idleGrace: { graceMs: GRACE_MS },
        onIdle: () => undefined,
        clock: manualClock(),
        leaseBoundOperations: ['core.runtime.events'],
        errorReferences: true,
      });
      const planeRelease = scope.own(() => plane.close());
      listenerRelease.dependsOn(planeRelease);
      shutdown.dependsOn(listenerRelease);
      return {
        path: listener.address.path,
        close: async (): Promise<void> => {
          const failures = await scope.close();
          if (failures)
            throw new Error(`Fixture teardown incomplete (${failures})`);
        },
      };
    });
  }

  /** The refusal data each path sends, for a client announcing `capabilities`. */
  async function refused(
    capabilities: readonly string[],
  ): Promise<Record<string, Record<string, unknown>>> {
    const plane = await referencingPlane();
    try {
      const open = async (): Promise<CanopyFramedConnection> => {
        const { client } = await connect(plane.path);
        await call(client, {
          ...initialize(1),
          params: {
            client: {
              name: 'test',
              version: '0',
              protocolVersions: [1],
              capabilities,
            },
          },
        });
        return client;
      };
      const data = (reply: { error?: unknown }): Record<string, unknown> => {
        const payload = (reply.error as { data?: Record<string, unknown> })
          .data;
        if (!payload) throw new Error('Expected a typed refusal.');
        return payload;
      };
      const unleased = await open();
      const dispatched = data(
        await call(unleased, {
          jsonrpc: '2.0',
          id: 2,
          method: 'core.events.ack',
          params: { subscriptionId: 'sub-1' },
        }),
      );
      const own = data(
        await call(unleased, {
          jsonrpc: '2.0',
          id: 3,
          method: 'core.runtime.events',
          params: { cursor: null },
        }),
      );
      unleased.close();
      const leased = await open();
      await call(leased, {
        jsonrpc: '2.0',
        id: 4,
        method: 'core.client.lease.acquire',
        params: { ...ACQUIRE, _meta: { idempotencyKey: 'references' } },
      });
      const opening = data(
        await call(leased, {
          jsonrpc: '2.0',
          id: 5,
          method: 'core.runtime.events',
          params: { cursor: REFUSING_CURSOR },
        }),
      );
      await call(leased, {
        jsonrpc: '2.0',
        id: 6,
        method: 'core.runtime.events',
        params: { cursor: null },
      });
      let ended: Record<string, unknown> | undefined;
      while (!ended) {
        const frame = await leased.receive();
        if ('method' in frame && frame.method === 'core.runtime.events.end')
          ended = (frame.params as { error: Record<string, unknown> }).error;
      }
      leased.close();
      return { dispatched, own, opening, ended };
    } finally {
      await plane.close();
    }
  }

  it("keeps a lower layer's reference on a dispatch refusal for a capable client, and sends none to any other", async () => {
    expect(
      (await refused([CORE_ERROR_REFERENCE_CAPABILITY])).dispatched,
    ).toMatchObject({ referenceId: LOWER.referenceId });
    expect((await refused([])).dispatched).not.toHaveProperty('referenceId');
  });

  it("gives the plane's own refusal a new reference for a capable client, and none to any other", async () => {
    const capable = (await refused([CORE_ERROR_REFERENCE_CAPABILITY])).own;
    expect(capable?.referenceId).toMatch(REFERENCE);
    expect(capable?.message).toBe(
      'This operation requires a live client lease on this connection.',
    );
    expect((await refused([])).own).not.toHaveProperty('referenceId');
  });

  it("keeps a lower layer's reference on a stream that fails to open for a capable client, and sends none to any other", async () => {
    expect(
      (await refused([CORE_ERROR_REFERENCE_CAPABILITY])).opening,
    ).toMatchObject({ referenceId: LOWER.referenceId });
    expect((await refused([])).opening).not.toHaveProperty('referenceId');
  });

  it("keeps a lower layer's reference on a stream's end error for a capable client, and sends none to any other", async () => {
    expect(
      (await refused([CORE_ERROR_REFERENCE_CAPABILITY])).ended,
    ).toMatchObject({ ...LOWER });
    const older = (await refused([])).ended;
    expect(older).not.toHaveProperty('referenceId');
    expect(older).toMatchObject({ kind: LOWER.kind, message: LOWER.message });
  });
});

// CAN-9488 lane G3: the owner handover rows the budget prune deleted with
// control-plane-owner-handover.test.ts (CAN-6986, #11722), from ba690578057^1.
// Their own fixtures live in the describe, so the rows run as the source did.
posix('daemon owner handover over a socket (CAN-6986)', () => {
  const OS = process.platform === 'darwin' ? 'darwin' : 'linux';
  const ROOT = resolve(__dirname, '../../../..');
  const DEFINITIONS = {
    queries: CANOPY_RUNTIME_QUERY_DEFINITIONS,
    instructions: CORE_RUNTIME_OWNER_INSTRUCTIONS,
    streams: {},
  };
  const UID = process.getuid?.() ?? 0;
  const DEAD_OWNER = { pid: 2 ** 22 + 17, startIdentity: 'gone' };

  let directory = '';
  let sockets = 0;
  const teardown: (() => Promise<unknown>)[] = [];

  beforeEach(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'handover-')));
  });
  afterEach(async () => {
    for (const step of teardown.splice(0).reverse())
      await step().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  });

  /** The owned-child addon, built only when absent. */
  function ownedChildAddon(): string {
    const addon = join(
      ROOT,
      '.cache/native-owned-child',
      `${OS}-${process.arch}`,
      'core-owned-child.node',
    );
    if (!existsSync(addon))
      execFileSync(
        process.execPath,
        [join(ROOT, 'scripts/build-owned-child.mjs')],
        {
          cwd: ROOT,
        },
      );
    return addon;
  }

  async function bindListener(): Promise<
    PlatformEndpointListener<PlatformUnixSocketAddress>
  > {
    const endpoints = createPlatformEndpointServices(OS);
    if (endpoints.semantics !== 'filesystem-socket')
      throw new Error('Unix sockets required.');
    const bound = await endpoints.bind({
      kind: 'unix-socket',
      path: join(directory, `${(sockets += 1)}.sock`),
    });
    if (bound.kind !== 'bound') throw new Error('Socket in use.');
    teardown.push(() => bound.listener.close());
    return bound.listener;
  }

  type Kernel = CanopyRuntime<
    CanopyDispatcher<
      CanopyRuntimeQueries,
      Record<never, never>,
      CanopyRuntimeStreams
    >
  >;

  async function startedKernel(): Promise<Kernel> {
    const runtime = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
      definitions: { queries: {}, instructions: {}, streams: {} },
      owners: [],
      services: [],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (input) =>
        createCanopyDispatcher({
          profile: input.profile,
          definitions: input.definitions,
          handlers: { ...input.runtimeHandlers, instructions: {} },
        }),
    });
    await runtime.start();
    teardown.push(() => runtime.shutdown('test'));
    return runtime;
  }

  async function controlPlane(options: {
    readonly handover?: CanopyOwnerHandover;
    readonly socketPeer?: (fd: number) => { uid: number; pid: number } | null;
    readonly pipePeer?: () => PlatformPipePeer | null;
  }): Promise<{ path: string; identities: CanopyControlConnectionIdentity[] }> {
    const listener = await bindListener();
    const runtime = await startedKernel();
    const identities: CanopyControlConnectionIdentity[] = [];
    const plane = serveCanopyDaemonControlPlane({
      binding: { listener, auth: AUTH },
      dispatcher: runtime.dispatcher,
      operations: runtime.operations,
      callerFor: (identity) => {
        identities.push(identity);
        return {
          principalId: 'local-user',
          clientInstanceId:
            identity.lease?.clientInstanceId ?? identity.connectionId,
          authorityId: 'local',
          interfaceKind: 'test',
          grants: ['core.runtime.read', 'core.client.manage'],
        };
      },
      ...(options.handover && {
        ownerProof: options.handover.verifier,
        ownerHandover: options.handover,
      }),
      ...(options.socketPeer && { socketPeer: options.socketPeer }),
      ...(options.pipePeer && { pipePeer: options.pipePeer }),
      buildVersion: '0.0.0-test',
      idleGrace: { graceMs: 30_000 },
      onIdle: () => undefined,
    });
    teardown.push(() => plane.close());
    return { path: listener.address.path, identities };
  }

  async function client(
    path: string,
    ownerProof?: (connectionId: string) => string,
    desktopPeerProof?: (connectionId: string) => string,
  ): Promise<
    CanopyClient<
      typeof CANOPY_RUNTIME_QUERY_DEFINITIONS,
      typeof CORE_RUNTIME_OWNER_INSTRUCTIONS
    >
  > {
    const connected = await connectCanopyClient({
      endpoint: { kind: 'socket', path, auth: AUTH },
      clientName: 'handover-test',
      clientVersion: '0',
      definitions: DEFINITIONS,
      ...(ownerProof && { ownerProof }),
      ...(desktopPeerProof && { desktopPeerProof }),
    });
    teardown.push(() => connected.close());
    return connected;
  }

  function handover(
    owner: { pid: number; startIdentity: string },
    inspect: (pid: number) => CanopyOwnerProcessState,
  ): { readonly subject: CanopyOwnerHandover; readonly secret: Buffer } {
    const secret = randomBytes(32);
    const subject = createCanopyOwnerHandover({
      secret,
      dataRootHash: AUTH.dataRootHash,
      owner,
      uid: UID,
      inspectProcess: (pid) => Promise.resolve(inspect(pid)),
    });
    teardown.push(() => Promise.resolve(subject.dispose()));
    return { subject, secret };
  }

  const running = (pid: number): CanopyOwnerProcessState =>
    pid === process.pid
      ? { state: 'running', startIdentity: 'this-test' }
      : { state: 'absent' };

  it('reads the kernel peer credentials of a real socket', async () => {
    const read = loadSocketPeer(OS, ownedChildAddon());
    const seen: ({ uid: number; pid: number } | null)[] = [];
    const daemon = await controlPlane({
      handover: handover(DEAD_OWNER, running).subject,
      socketPeer: (fd) => {
        const peer = read(fd);
        seen.push(peer);
        return peer;
      },
    });
    const reopened = await client(daemon.path);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: randomBytes(32).toString('hex'),
    });

    expect(seen).toContainEqual({ uid: UID, pid: process.pid });
  });

  it('a reopened app takes over a dead owner, then proves the new secret', async () => {
    const { subject, secret } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const next = randomBytes(32);
    const reopened = await client(daemon.path);
    expect(reopened.manifest.has('operations', 'core.runtime.claimOwner')).toBe(
      true,
    );

    expect(
      await reopened.instruction('core.runtime.claimOwner', {
        secret: next.toString('hex'),
      }),
    ).toEqual({ ownerGeneration: 1 });
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(next, id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
    expect(owner.manifest.has('operations', 'core.runtime.claimOwner')).toBe(
      false,
    );
    expect(daemon.identities.some((identity) => identity.owner)).toBe(true);
    await expect(
      client(daemon.path, (id) =>
        createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
  });

  it("after a takeover, only the new owner's secret proves the launching desktop's peer (CAN-8885)", async () => {
    const { subject, secret } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const next = randomBytes(32);
    const reopened = await client(daemon.path);
    expect(
      await reopened.instruction('core.runtime.claimOwner', {
        secret: next.toString('hex'),
      }),
    ).toEqual({ ownerGeneration: 1 });
    const peerOf = async (ownerSecret: Buffer): Promise<boolean> => {
      const before = daemon.identities.length;
      const connected = await client(daemon.path, undefined, (id) =>
        createCanopyDesktopPeerProof(ownerSecret, id, AUTH.dataRootHash),
      );
      await connected.query('core.runtime.health.get', {});
      return daemon.identities.slice(before).some((identity) => identity.peer);
    };
    // The daemon grants the worktree hook pause only to a proven peer, so the
    // old desktop's sessions lose it and the new owner's gain it.
    expect(await peerOf(next)).toBe(true);
    expect(await peerOf(secret)).toBe(false);
  });

  it('a live owner keeps its session and its secret', async () => {
    const live = { pid: process.pid, startIdentity: 'this-test' };
    const { subject, secret } = handover(live, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
    );
    const reopened = await client(daemon.path);

    await expect(
      reopened.instruction('core.runtime.claimOwner', {
        secret: randomBytes(32).toString('hex'),
      }),
    ).rejects.toMatchObject({
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive },
    });
    await owner.query('core.runtime.health.get', {});
    expect(owner.signal.aborted).toBe(false);
  });

  it('refuses another user, and a socket whose credentials could not be read', async () => {
    const readers: (() => { uid: number; pid: number } | null)[] = [
      (): { uid: number; pid: number } => ({ uid: UID + 1, pid: process.pid }),
      (): null => null,
    ];
    for (const socketPeer of readers) {
      const daemon = await controlPlane({
        handover: handover(DEAD_OWNER, running).subject,
        socketPeer,
      });
      const other = await client(daemon.path);
      await expect(
        other.instruction('core.runtime.claimOwner', {
          secret: randomBytes(32).toString('hex'),
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'permission_denied',
          code: CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused,
        },
      });
    }
  });

  it('closes the earlier owner connections when ownership moves', async () => {
    let ownerAlive = true;
    const { subject, secret } = handover(
      { pid: process.pid, startIdentity: 'this-test' },
      (pid) =>
        pid === process.pid && ownerAlive
          ? { state: 'running', startIdentity: 'this-test' }
          : pid === process.pid
            ? { state: 'running', startIdentity: 'reused' }
            : { state: 'absent' },
    );
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const earlier = await client(daemon.path, (id) =>
      createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
    );
    ownerAlive = false;
    const reopened = await client(daemon.path);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: randomBytes(32).toString('hex'),
    });

    await expect(
      earlier.query('core.runtime.health.get', {}),
    ).rejects.toBeDefined();
    expect(earlier.signal.aborted).toBe(true);
  });

  it('keeps live sessions working and never accepts the dead owner credential again', async () => {
    const { subject, secret } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const bystander = await client(daemon.path);
    await bystander.query('core.runtime.health.get', {});
    const next = randomBytes(32);
    const reopened = await client(daemon.path);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: next.toString('hex'),
    });

    await bystander.query('core.runtime.health.get', {});
    await reopened.query('core.runtime.health.get', {});
    expect(bystander.signal.aborted).toBe(false);
    expect(reopened.signal.aborted).toBe(false);
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(next, id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
    for (let replay = 0; replay < 2; replay += 1)
      await expect(
        client(daemon.path, (id) =>
          createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
  });

  it('a claim whose reply was lost is retried with the same candidate and still owns the daemon', async () => {
    const { subject } = handover(DEAD_OWNER, running);
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const credential = createDaemonOwnerCredential();
    const candidate = credential.candidate();
    // The daemon accepts, but the reply never reaches the app.
    await subject.claim({
      peer: { uid: UID, pid: process.pid },
      secret: candidate,
    });

    const reopened = await client(daemon.path);
    expect(credential.candidate()).toBe(candidate);
    await reopened.instruction('core.runtime.claimOwner', {
      secret: credential.candidate(),
    });
    credential.adoptCandidate({ pid: process.pid });
    const owner = await client(daemon.path, (id) =>
      credential.prove(id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
  });

  it('a refused claim keeps the credential the daemon already verifies', async () => {
    const credential = createDaemonOwnerCredential();
    const current = credential.rotate();
    credential.recordSpawn({ pid: process.pid });
    const subject = createCanopyOwnerHandover({
      secret: Buffer.from(current, 'hex'),
      dataRootHash: AUTH.dataRootHash,
      owner: { pid: process.pid, startIdentity: 'this-test' },
      uid: UID,
      inspectProcess: (pid) => Promise.resolve(running(pid)),
    });
    teardown.push(() => Promise.resolve(subject.dispose()));
    const daemon = await controlPlane({
      handover: subject,
      socketPeer: () => ({ uid: UID, pid: process.pid }),
    });
    const reopened = await client(daemon.path);
    await expect(
      reopened.instruction('core.runtime.claimOwner', {
        secret: credential.candidate(),
      }),
    ).rejects.toMatchObject({
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive },
    });
    credential.discardCandidate();

    expect(credential.spawnedPid()).toBe(process.pid);
    const owner = await client(daemon.path, (id) =>
      credential.prove(id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
  });

  it('Windows: reads the pipe client at the claim, after its input, and takes over only on the allowed token (CAN-6986 PR5)', async () => {
    const secret = randomBytes(32);
    const subject = createCanopyOwnerHandover({
      secret,
      dataRootHash: AUTH.dataRootHash,
      owner: DEAD_OWNER,
      windowsPipe: true,
      inspectProcess: (pid) => Promise.resolve(running(pid)),
    });
    teardown.push(() => Promise.resolve(subject.dispose()));
    let peer: PlatformPipePeer | null = null;
    let reads = 0;
    const daemon = await controlPlane({
      handover: subject,
      pipePeer: () => {
        reads += 1;
        if (peer === null) throw new Error('capture failed');
        return peer;
      },
    });
    const reopened = await client(daemon.path);
    // Nothing reads the pipe peer at accept or through the handshake.
    expect(reads).toBe(0);
    const claim = (): Promise<unknown> =>
      reopened.instruction('core.runtime.claimOwner', {
        secret: randomBytes(32).toString('hex'),
      });
    // A failed capture refuses; it is never trust.
    await expect(claim()).rejects.toMatchObject({
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused },
    });
    peer = { ...WINDOWS_PEER, belowServer: true };
    await expect(claim()).rejects.toMatchObject({
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused },
    });
    expect(reads).toBe(2);
    // The refusals kept the spawn's owner.
    await client(daemon.path, (id) =>
      createCanopyOwnerProof(secret, id, AUTH.dataRootHash),
    );
    peer = WINDOWS_PEER;
    const next = randomBytes(32);
    expect(
      await reopened.instruction('core.runtime.claimOwner', {
        secret: next.toString('hex'),
      }),
    ).toEqual({ ownerGeneration: 1 });
    const owner = await client(daemon.path, (id) =>
      createCanopyOwnerProof(next, id, AUTH.dataRootHash),
    );
    await owner.query('core.runtime.health.get', {});
  });

  // CAN-10553: the owner lease over real connections, on a test clock.
  describe('owner lease (CAN-10553)', () => {
    const GRACE = 500;
    let clock = 0;
    let opened = 0;
    let closed = 0;
    /** The handover, counting the plane's owner connection reports. */
    function leased(): CanopyOwnerHandover {
      clock = 0;
      opened = 0;
      closed = 0;
      const subject = createCanopyOwnerHandover({
        secret: randomBytes(32),
        dataRootHash: AUTH.dataRootHash,
        owner: DEAD_OWNER,
        uid: UID,
        inspectProcess: (pid) => Promise.resolve(running(pid)),
        leaseGraceMs: GRACE,
        now: () => clock,
      });
      teardown.push(() => Promise.resolve(subject.dispose()));
      return {
        ...subject,
        ownerConnected: (): (() => void) => {
          opened += 1;
          const report = subject.ownerConnected();
          return (): void => {
            closed += 1;
            report();
          };
        },
      };
    }
    const claim = (
      connected: Awaited<ReturnType<typeof client>>,
      secret: Buffer,
    ): Promise<unknown> =>
      connected.instruction('core.runtime.claimOwner', {
        secret: secret.toString('hex'),
      });
    const until = async (done: () => boolean): Promise<void> => {
      for (let tick = 0; tick < 300 && !done(); tick += 1)
        await new Promise((settle) => setTimeout(settle, 10));
      expect(done()).toBe(true);
    };
    const OWNER_ALIVE = {
      payload: { code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive },
    };

    it('a decoy holding the claim connection, never proving the secret, loses the owner after the grace', async () => {
      const daemon = await controlPlane({
        handover: leased(),
        // The kernel reports this live process for every connection.
        socketPeer: () => ({ uid: UID, pid: process.pid }),
      });
      const writer = await client(daemon.path);
      expect(await claim(writer, randomBytes(32))).toEqual({
        ownerGeneration: 1,
      });
      const desktop = await client(daemon.path);
      await expect(claim(desktop, randomBytes(32))).rejects.toMatchObject(
        OWNER_ALIVE,
      );

      clock = GRACE;
      expect(await claim(desktop, randomBytes(32))).toEqual({
        ownerGeneration: 2,
      });
      expect(writer.signal.aborted).toBe(false);
      expect(running(process.pid).state).toBe('running');
      expect([opened, closed]).toEqual([0, 0]);
    });

    it('counts each owner-proved connection once, from its proof until its close', async () => {
      const subject = leased();
      const daemon = await controlPlane({
        handover: subject,
        socketPeer: () => ({ uid: UID, pid: process.pid }),
      });
      const next = randomBytes(32);
      expect(await claim(await client(daemon.path), next)).toEqual({
        ownerGeneration: 1,
      });
      // A refused proof and an ordinary connection never count.
      await expect(
        client(daemon.path, (id) =>
          createCanopyOwnerProof(randomBytes(32), id, AUTH.dataRootHash),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unauthenticated' } });
      const other = await client(daemon.path);
      expect([opened, closed]).toEqual([0, 0]);
      const owner = await client(daemon.path, (id) =>
        createCanopyOwnerProof(next, id, AUTH.dataRootHash),
      );
      await owner.query('core.runtime.health.get', {});
      expect([opened, closed]).toEqual([1, 0]);

      clock = GRACE * 100;
      await expect(claim(other, randomBytes(32))).rejects.toMatchObject(
        OWNER_ALIVE,
      );
      await owner.close();
      await until(() => closed === 1);
      clock += GRACE - 1;
      await expect(claim(other, randomBytes(32))).rejects.toMatchObject(
        OWNER_ALIVE,
      );
      clock += 1;
      expect(await claim(other, randomBytes(32))).toEqual({
        ownerGeneration: 2,
      });
      expect([opened, closed]).toEqual([1, 1]);
    });
  });

  it('is not offered without a handover', async () => {
    const daemon = await controlPlane({});
    const plain = await client(daemon.path);
    expect(plain.manifest.has('operations', 'core.runtime.claimOwner')).toBe(
      false,
    );
  });
});

/** A Windows pipe client that may take over: same user and session, not below. */
const WINDOWS_PEER: PlatformPipePeer = {
  trust: 'same-user',
  pid: process.pid,
  sessionId: 1,
  integrity: 0x2000,
  elevated: false,
  sameSession: true,
  belowServer: false,
};

/**
 * CAN-6986 PR5: the Windows takeover authorizes on token facts only. Runs on
 * every OS; the pipe read itself is covered by the Windows native contracts
 * and the windows-2022 packaged smoke.
 */
describe('Windows owner takeover by pipe token (CAN-6986)', () => {
  const PEER_REFUSED = CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused;
  const PIPE_HASH = 'c'.repeat(64);
  const DEAD = { pid: 2 ** 22 + 17, startIdentity: 'gone' };
  const ALIVE = { state: 'running', startIdentity: 'claimant' } as const;

  function windowsHandover(): {
    readonly subject: CanopyOwnerHandover;
    readonly secret: Buffer;
  } {
    const secret = randomBytes(32);
    const subject = createCanopyOwnerHandover({
      secret,
      dataRootHash: PIPE_HASH,
      owner: DEAD,
      windowsPipe: true,
      inspectProcess: (pid) =>
        Promise.resolve(pid === DEAD.pid ? { state: 'absent' } : ALIVE),
    });
    return { subject, secret };
  }

  const refused: readonly [string, unknown][] = [
    ['belowServer true', { ...WINDOWS_PEER, belowServer: true }],
    ['belowServer unread', { ...WINDOWS_PEER, belowServer: null }],
    ['unidentified', { ...WINDOWS_PEER, trust: 'unidentified' }],
    [
      'unidentified, every fact null',
      {
        trust: 'unidentified',
        pid: process.pid,
        sessionId: null,
        integrity: null,
        elevated: null,
        sameSession: null,
        belowServer: null,
      },
    ],
    ['another user', { ...WINDOWS_PEER, trust: 'foreign-user' }],
    ['low integrity', { ...WINDOWS_PEER, trust: 'low-integrity' }],
    ['sandboxed', { ...WINDOWS_PEER, trust: 'sandboxed' }],
    ['another session', { ...WINDOWS_PEER, sameSession: false }],
    ['session unread', { ...WINDOWS_PEER, sameSession: null }],
    ['pid only', { pid: process.pid }],
    ['truthy, not true', { ...WINDOWS_PEER, sameSession: 1, belowServer: 0 }],
    ['malformed', 'same-user'],
    ['null', null],
  ];

  it('allows only same-user, not below the daemon, in its session', () => {
    expect(canopyWindowsPipeClaimAuthorized(WINDOWS_PEER)).toBe(true);
    // Elevation and the pid are not authority; belowServer carries elevation.
    expect(
      canopyWindowsPipeClaimAuthorized({
        ...WINDOWS_PEER,
        pid: null,
        elevated: true,
      }),
    ).toBe(true);
    for (const [, peer] of refused)
      expect(canopyWindowsPipeClaimAuthorized(peer)).toBe(false);
  });

  it('takes over from a dead owner for the allowed token', async () => {
    const { subject, secret } = windowsHandover();
    const next = randomBytes(32);
    try {
      await expect(
        subject.claim({
          peer: { pipe: WINDOWS_PEER },
          secret: next.toString('hex'),
        }),
      ).resolves.toEqual({ ownerGeneration: 1 });
      expect(
        subject.verifier.verify(
          'c',
          createCanopyOwnerProof(next, 'c', PIPE_HASH),
        ),
      ).toBe(true);
      expect(
        subject.verifier.verify(
          'c',
          createCanopyOwnerProof(secret, 'c', PIPE_HASH),
        ),
      ).toBe(false);
    } finally {
      subject.dispose();
    }
  });

  it.each(refused)('refuses %s and keeps the owner', async (_label, pipe) => {
    const { subject, secret } = windowsHandover();
    try {
      await expect(
        subject.claim({
          peer: { pipe: pipe as PlatformPipePeer },
          secret: randomBytes(32).toString('hex'),
        }),
      ).rejects.toMatchObject({ payload: { code: PEER_REFUSED } });
      expect(
        subject.verifier.verify(
          'c',
          createCanopyOwnerProof(secret, 'c', PIPE_HASH),
        ),
      ).toBe(true);
    } finally {
      subject.dispose();
    }
  });

  it('refuses an allowed token without a usable pid, a POSIX uid peer, and no peer at all', async () => {
    const { subject } = windowsHandover();
    try {
      for (const peer of [
        { pipe: { ...WINDOWS_PEER, pid: null } },
        { pipe: { ...WINDOWS_PEER, pid: 0 } },
        { uid: 0, pid: process.pid },
        null,
        undefined,
      ])
        await expect(
          subject.claim({ peer, secret: randomBytes(32).toString('hex') }),
        ).rejects.toMatchObject({ payload: { code: PEER_REFUSED } });
    } finally {
      subject.dispose();
    }
  });

  it('a POSIX handover refuses a pipe peer, however trusted', async () => {
    const subject = createCanopyOwnerHandover({
      secret: randomBytes(32),
      dataRootHash: PIPE_HASH,
      owner: DEAD,
      uid: 0,
      inspectProcess: (pid) =>
        Promise.resolve(pid === DEAD.pid ? { state: 'absent' } : ALIVE),
    });
    try {
      await expect(
        subject.claim({
          peer: { pipe: WINDOWS_PEER },
          secret: randomBytes(32).toString('hex'),
        }),
      ).rejects.toMatchObject({ payload: { code: PEER_REFUSED } });
    } finally {
      subject.dispose();
    }
  });
});

/**
 * CAN-10553: the owner is alive only while a connection that proved the
 * current owner's secret is open, plus the grace; the pid only proves death.
 * The claim peer's pid is the handle's opener, a decoy in these rows.
 */
describe('owner lease (CAN-10553)', () => {
  const HASH = 'd'.repeat(64);
  const GRACE = 1_000;
  const SPAWN = { pid: 100, startIdentity: 'spawn' };
  const DECOY = 200;
  const DESKTOP = 300;
  const OWNER_ALIVE = CORE_RUNTIME_CLAIM_OWNER_CODES.ownerAlive;
  const OWNER_UNKNOWN = CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown;
  let clock = 0;
  let states: Map<number, CanopyOwnerProcessState>;
  const subjects: CanopyOwnerHandover[] = [];

  beforeEach(() => {
    clock = 0;
    states = new Map<number, CanopyOwnerProcessState>([
      [SPAWN.pid, { state: 'running', startIdentity: SPAWN.startIdentity }],
      [DECOY, { state: 'running', startIdentity: 'decoy' }],
      [DESKTOP, { state: 'running', startIdentity: 'desktop' }],
    ]);
  });
  afterEach(() => {
    for (const subject of subjects.splice(0)) subject.dispose();
  });

  function lease(
    flavor: 'uid' | 'pipe' = 'uid',
    graceMs: number | null = GRACE,
    probed = false,
  ): CanopyOwnerHandover {
    const subject = createCanopyOwnerHandover({
      secret: randomBytes(32),
      dataRootHash: HASH,
      owner: SPAWN,
      ...(flavor === 'uid' ? { uid: 7 } : { windowsPipe: true as const }),
      inspectProcess: (pid) =>
        Promise.resolve(states.get(pid) ?? { state: 'absent' }),
      ...(probed && {
        processPresent: (pid: number): boolean => states.has(pid),
      }),
      ...(graceMs !== null && { leaseGraceMs: graceMs }),
      now: () => clock,
    });
    subjects.push(subject);
    return subject;
  }
  const claim = (
    subject: CanopyOwnerHandover,
    pid: number,
    flavor: 'uid' | 'pipe' = 'uid',
  ): Promise<{ readonly ownerGeneration: number }> =>
    subject.claim({
      peer:
        flavor === 'uid' ? { uid: 7, pid } : { pipe: { ...WINDOWS_PEER, pid } },
      secret: randomBytes(32).toString('hex'),
    });
  const refusedWith = (code: string): object => ({ payload: { code } });

  it.each(['uid', 'pipe'] as const)(
    '(1) %s: a decoy that opened the claim handle cannot hold the owner past the grace',
    async (flavor) => {
      const subject = lease(flavor);
      states.delete(SPAWN.pid);
      // The writer claims over the decoy's handle and exits; the decoy lives.
      await expect(claim(subject, DECOY, flavor)).resolves.toEqual({
        ownerGeneration: 1,
      });
      clock = GRACE - 1;
      await expect(claim(subject, DESKTOP, flavor)).rejects.toMatchObject(
        refusedWith(OWNER_ALIVE),
      );
      clock = GRACE;
      expect(states.get(DECOY)?.state).toBe('running');
      await expect(claim(subject, DESKTOP, flavor)).resolves.toEqual({
        ownerGeneration: 2,
      });
    },
  );

  it('(2) an owner-proved connection holds the owner while open; reconnecting inside the grace keeps it', async () => {
    const subject = lease();
    states.delete(SPAWN.pid);
    await claim(subject, DESKTOP);
    const first = subject.ownerConnected();
    const second = subject.ownerConnected();
    clock = GRACE * 100;
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    // A close counts once: a repeat never drops the other connection.
    first();
    first();
    clock += GRACE * 100;
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    second();
    clock += GRACE - 1;
    const reconnected = subject.ownerConnected();
    clock += GRACE * 100;
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    reconnected();
    clock += GRACE - 1;
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    clock += 1;
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 2,
    });
  });

  it('(3) a connection that proved an earlier generation never holds a later owner', async () => {
    const subject = lease();
    const spawnConnection = subject.ownerConnected();
    // The spawn owner died with its connection still open.
    states.delete(SPAWN.pid);
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 1,
    });
    clock = GRACE;
    await expect(claim(subject, DESKTOP)).resolves.toEqual({
      ownerGeneration: 2,
    });
    const desktop = subject.ownerConnected();
    // The stale close neither ends nor shortens the current lease.
    spawnConnection();
    clock += GRACE * 100;
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    desktop();
    clock += GRACE;
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 3,
    });
  });

  it('(4) the pid proves death at once, even under a held lease, but never keeps an owner alive', async () => {
    const subject = lease();
    states.delete(SPAWN.pid);
    await claim(subject, DESKTOP);
    subject.ownerConnected();
    // An unreadable pid under a held lease proves nothing: still alive.
    states.set(DESKTOP, { state: 'unknown' });
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    // A reused pid is dead at once.
    states.set(DESKTOP, { state: 'running', startIdentity: 'reused' });
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 2,
    });
    // A gone pid is dead at once, connection open or not.
    subject.ownerConnected();
    states.delete(DECOY);
    await expect(claim(subject, DESKTOP)).resolves.toEqual({
      ownerGeneration: 3,
    });
    // Past the grace a running pid holds nothing, and an unreadable one is
    // never asked.
    states.set(DESKTOP, { state: 'unknown' });
    clock += GRACE;
    states.set(DECOY, { state: 'running', startIdentity: 'decoy' });
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 4,
    });
  });

  /**
   * A takeover whose claimant inspection is held open by the test, so an
   * owner reconnect can land exactly while the claim awaits it.
   */
  async function heldTakeover(reconnect: boolean): Promise<{
    readonly subject: CanopyOwnerHandover;
    readonly ownerSecret: Buffer;
    readonly outcome: Promise<{ readonly ownerGeneration: number }>;
    readonly renewed: (() => void) | null;
  }> {
    const ownerSecret = randomBytes(32);
    let hold = false;
    let entered: () => void = () => undefined;
    const inspecting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: (state: CanopyOwnerProcessState) => void = () => undefined;
    const subject = createCanopyOwnerHandover({
      secret: randomBytes(32),
      dataRootHash: HASH,
      owner: SPAWN,
      uid: 7,
      inspectProcess: (pid) => {
        if (hold && pid === DECOY) {
          entered();
          return new Promise<CanopyOwnerProcessState>((resolve) => {
            release = resolve;
          });
        }
        return Promise.resolve(states.get(pid) ?? { state: 'absent' });
      },
      leaseGraceMs: GRACE,
      now: () => clock,
    });
    subjects.push(subject);
    states.delete(SPAWN.pid);
    await expect(
      subject.claim({
        peer: { uid: 7, pid: DESKTOP },
        secret: ownerSecret.toString('hex'),
      }),
    ).resolves.toEqual({ ownerGeneration: 1 });
    // The owner connected once and left: its lease has expired.
    subject.ownerConnected()();
    clock += GRACE;
    hold = true;
    const outcome = claim(subject, DECOY);
    outcome.catch(() => undefined);
    await inspecting;
    // Mid-inspection: the owner proves its secret again, or does not.
    const renewed = reconnect ? subject.ownerConnected() : null;
    hold = false;
    release({ state: 'running', startIdentity: 'decoy' });
    return { subject, ownerSecret, outcome, renewed };
  }

  it('(5) an owner that proves its secret again while a takeover inspects processes keeps ownership', async () => {
    const { subject, ownerSecret, outcome, renewed } = await heldTakeover(true);
    await expect(outcome).rejects.toMatchObject(refusedWith(OWNER_ALIVE));
    // Nothing rotated: the owner's secret still verifies, and its renewed
    // connection keeps the lease against a later claim.
    expect(
      subject.verifier.verify(
        'c',
        createCanopyOwnerProof(ownerSecret, 'c', HASH),
      ),
    ).toBe(true);
    clock += GRACE * 100;
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    renewed?.();
    clock += GRACE;
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 2,
    });
  });

  it('(5) control: with no reconnect during the inspection, the same takeover goes through', async () => {
    const { subject, ownerSecret, outcome } = await heldTakeover(false);
    await expect(outcome).resolves.toEqual({ ownerGeneration: 2 });
    expect(
      subject.verifier.verify(
        'c',
        createCanopyOwnerProof(ownerSecret, 'c', HASH),
      ),
    ).toBe(false);
  });

  it('the spawn owner is alive by its pid until its first owner connection, then by the lease', async () => {
    const subject = lease();
    clock = GRACE * 100;
    await expect(claim(subject, DESKTOP)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    states.set(SPAWN.pid, { state: 'unknown' });
    await expect(claim(subject, DESKTOP)).rejects.toMatchObject(
      refusedWith(OWNER_UNKNOWN),
    );
    states.set(SPAWN.pid, {
      state: 'running',
      startIdentity: SPAWN.startIdentity,
    });
    subject.ownerConnected()();
    clock += GRACE - 1;
    await expect(claim(subject, DESKTOP)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    clock += 1;
    await expect(claim(subject, DESKTOP)).resolves.toEqual({
      ownerGeneration: 1,
    });
  });

  // CAN-10787: a service daemon starts vacant, with no handoff.
  function vacant(flavor: 'uid' | 'pipe' = 'uid'): CanopyOwnerHandover {
    const subject = createCanopyOwnerHandover({
      vacant: true,
      dataRootHash: HASH,
      ...(flavor === 'uid' ? { uid: 7 } : { windowsPipe: true as const }),
      inspectProcess: (pid) =>
        Promise.resolve(states.get(pid) ?? { state: 'absent' }),
      leaseGraceMs: GRACE,
      now: () => clock,
    });
    subjects.push(subject);
    return subject;
  }

  it.each(['uid', 'pipe'] as const)(
    '(vacant) %s: verifies no secret, takes the first authorized claim, keeps a live owner, and returns to vacant once its lease lapses',
    async (flavor) => {
      const subject = vacant(flavor);
      expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 0 });
      // No secret verifies before a claim, the all-zero one included.
      for (const secret of [Buffer.alloc(32), randomBytes(32)]) {
        expect(
          subject.verifier.verify(
            'c',
            createCanopyOwnerProof(secret, 'c', HASH),
          ),
        ).toBe(false);
        expect(
          subject.verifier.verifyPeer(
            'c',
            createCanopyDesktopPeerProof(secret, 'c', HASH),
          ),
        ).toBe(false);
      }
      // Another user, or no peer read at all, is refused while vacant.
      await expect(
        subject.claim({
          peer:
            flavor === 'uid'
              ? { uid: 8, pid: DESKTOP }
              : {
                  pipe: {
                    ...WINDOWS_PEER,
                    trust: 'foreign-user',
                    pid: DESKTOP,
                  },
                },
          secret: randomBytes(32).toString('hex'),
        }),
      ).rejects.toMatchObject(
        refusedWith(CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused),
      );
      await expect(
        subject.claim({
          peer: undefined,
          secret: randomBytes(32).toString('hex'),
        }),
      ).rejects.toMatchObject(
        refusedWith(CORE_RUNTIME_CLAIM_OWNER_CODES.peerRefused),
      );
      expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 0 });
      const desktopSecret = randomBytes(32);
      await expect(
        subject.claim({
          peer:
            flavor === 'uid'
              ? { uid: 7, pid: DESKTOP }
              : { pipe: { ...WINDOWS_PEER, pid: DESKTOP } },
          secret: desktopSecret.toString('hex'),
        }),
      ).resolves.toEqual({ ownerGeneration: 1 });
      expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 1 });
      expect(
        subject.verifier.verify(
          'c',
          createCanopyOwnerProof(desktopSecret, 'c', HASH),
        ),
      ).toBe(true);
      // A live owner is never displaced.
      const connected = subject.ownerConnected();
      clock += GRACE * 100;
      await expect(claim(subject, DECOY, flavor)).rejects.toMatchObject(
        refusedWith(OWNER_ALIVE),
      );
      expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 1 });
      // The owner leaves: held through the grace, vacant after it.
      connected();
      clock += GRACE - 1;
      expect(subject.state().owner).toBe('held');
      clock += 1;
      expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 1 });
      await expect(claim(subject, DECOY, flavor)).resolves.toEqual({
        ownerGeneration: 2,
      });
      expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 2 });
    },
  );

  it('(vacant) a dead claimant pid is refused, and a disposed handover takes no claim', async () => {
    const subject = vacant();
    states.delete(DESKTOP);
    await expect(claim(subject, DESKTOP)).rejects.toMatchObject(
      refusedWith(CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState),
    );
    expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 0 });
    subject.dispose();
    await expect(claim(subject, DECOY)).rejects.toMatchObject(
      refusedWith(CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState),
    );
  });

  it('a spawn owner reports held by its pid rule until its lease lapses', () => {
    const subject = lease();
    clock = GRACE * 100;
    expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 0 });
    subject.ownerConnected()();
    clock += GRACE;
    expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 0 });
  });

  // CAN-10787: health never reports held an owner a claim would take over.
  it('reports an owner whose process is gone vacant at once, inside its pid rule or grace, as claim admission judges it', async () => {
    const subject = lease('uid', GRACE, true);
    clock = GRACE * 100;
    expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 0 });
    states.delete(SPAWN.pid);
    expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 0 });
    await expect(claim(subject, DESKTOP)).resolves.toEqual({
      ownerGeneration: 1,
    });
    subject.ownerConnected()();
    clock += GRACE - 1;
    expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 1 });
    states.delete(DESKTOP);
    expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 1 });
    // Death is final: a process reusing the pid does not revive the owner.
    states.set(DESKTOP, { state: 'running', startIdentity: 'reused' });
    expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 1 });
    await expect(claim(subject, DECOY)).resolves.toEqual({
      ownerGeneration: 2,
    });
    expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 2 });
    // A claim that proves the owner's pid reused stays proven, even though
    // that claim then fails on its own dead claimant.
    states.set(DECOY, { state: 'running', startIdentity: 'reused' });
    states.delete(DESKTOP);
    await expect(claim(subject, DESKTOP)).rejects.toMatchObject(
      refusedWith(CORE_RUNTIME_CLAIM_OWNER_CODES.invalidState),
    );
    expect(subject.state()).toEqual({ owner: 'vacant', ownerGeneration: 2 });
    states.set(DESKTOP, { state: 'running', startIdentity: 'desktop' });
    await expect(claim(subject, DESKTOP)).resolves.toEqual({
      ownerGeneration: 3,
    });
    expect(subject.state()).toEqual({ owner: 'held', ownerGeneration: 3 });
  });

  it('defaults the grace to 10 s, under the desktop claim budget', async () => {
    expect(CANOPY_OWNER_LEASE_GRACE_MS).toBe(10_000);
    const subject = lease('uid', null);
    states.delete(SPAWN.pid);
    await claim(subject, DECOY);
    clock = CANOPY_OWNER_LEASE_GRACE_MS - 1;
    await expect(claim(subject, DESKTOP)).rejects.toMatchObject(
      refusedWith(OWNER_ALIVE),
    );
    clock += 1;
    await expect(claim(subject, DESKTOP)).resolves.toEqual({
      ownerGeneration: 2,
    });
  });
});

// Daemon owner credential and desktop peer proof rows (CAN-5771, CAN-7201),
// restored from their deleted core-client file with their own fixtures.
const DATA_ROOT_HASH = 'b'.repeat(64);
const signal = new AbortController().signal;

describe('daemon owner credential (CAN-5771)', () => {
  let ownerRoot = '';
  beforeEach(async () => {
    ownerRoot = await realpath(await mkdtemp(join(tmpdir(), 'daemon-owner-')));
  });
  afterEach(() => rm(ownerRoot, { recursive: true, force: true }));

  it('rotates a fresh secret per spawn and proves only with the current one', () => {
    const credential = createDaemonOwnerCredential();
    const first = credential.rotate();
    const second = credential.rotate();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(first === second).toBe(false);
    const proof = credential.prove('connection-1', DATA_ROOT_HASH);
    const current = createCanopyOwnerProofVerifier({
      secret: Buffer.from(second, 'hex'),
      dataRootHash: DATA_ROOT_HASH,
    });
    const previous = createCanopyOwnerProofVerifier({
      secret: Buffer.from(first, 'hex'),
      dataRootHash: DATA_ROOT_HASH,
    });
    expect(current.verify('connection-1', proof)).toBe(true);
    expect(previous.verify('connection-1', proof)).toBe(false);
  });

  it('never serializes', () => {
    const credential = createDaemonOwnerCredential();
    credential.rotate();
    expect(() => JSON.stringify(credential)).toThrow(
      'A daemon owner credential is not serializable.',
    );
    expect(inspect(credential)).toBe('[DaemonOwnerCredential]');
  });

  it('hands the secret to a spawn on stdin, never argv or env', async () => {
    const child = {
      pid: 4321,
      exited: new Promise<{ code: number | null; signal: string | null }>(
        () => undefined,
      ),
      commit: jest.fn(),
      terminate: jest.fn(() => Promise.resolve()),
    };
    const spawn = jest.fn<
      ReturnType<CanopyOwnedDaemonChildren['spawn']>,
      Parameters<CanopyOwnedDaemonChildren['spawn']>
    >(() => Promise.resolve(child));
    const host = (
      overrides: Partial<CanopyDaemonHostLaunchOptions>,
    ): ReturnType<typeof createCanopyDaemonHostLaunch> =>
      createCanopyDaemonHostLaunch({
        dataRoot: ownerRoot,
        runtimeMode: 'dev',
        executable: process.execPath,
        platform: process.platform === 'win32' ? 'win32' : 'darwin',
        supervision: {
          childEnvironment: () => ({ PATH: '/usr/bin' }),
          inspectProcess: () => Promise.resolve({ state: 'absent' }),
        },
        ownedChildren: { spawn },
        environmentSource: { PATH: '/usr/bin' },
        prepareRuntime: async () => {
          await mkdir(join(ownerRoot, 'runtime'), {
            recursive: true,
            mode: 0o700,
          });
        },
        expectedEndpoint: {
          kind: 'socket',
          path: join(ownerRoot, 'runtime', 'core.sock'),
        },
        verifyPrivateFile: () => Promise.resolve(),
        ...overrides,
      });

    const credential = createDaemonOwnerCredential();
    const rotate = jest.spyOn(credential, 'rotate');
    const launch = host({ ownerCredential: credential });
    const daemon = await launch.ports.supervisor.spawnDaemon({
      executable: process.execPath,
      args: [],
      signal,
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const [request] = spawn.mock.calls[0];
    expect(request.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
      'stdin-owner-v1',
    );
    const handoff: unknown = JSON.parse(request.stdin ?? '');
    const anySecret: unknown = expect.stringMatching(/^[0-9a-f]{64}$/);
    expect(handoff).toEqual({ claim: null, owner: { secret: anySecret } });
    const rotated: unknown = rotate.mock.results[0]?.value;
    const secret = String(rotated);
    // Booleans only, so a failure never prints the secret.
    expect(JSON.stringify(handoff).includes(secret)).toBe(true);
    expect(request.args.some((arg) => arg.includes(secret))).toBe(false);
    expect(
      Object.values(request.environment).some((value) =>
        value.includes(secret),
      ),
    ).toBe(false);
    expect(credential.spawnedPid()).toBe(4321);
    await launch.ports.supervisor.terminateDaemon(daemon, signal);

    const migrationCredential = createDaemonOwnerCredential();
    const migrationRotate = jest.spyOn(migrationCredential, 'rotate');
    const migrationSpawn = jest.fn<
      ReturnType<CanopyDaemonMigrationLaunch['spawn']>,
      Parameters<CanopyDaemonMigrationLaunch['spawn']>
    >(() => Promise.resolve(child));
    const migrationLaunch = host({
      ownerCredential: migrationCredential,
      migration: { spawn: migrationSpawn },
    });
    const migrated = await migrationLaunch.ports.supervisor.spawnDaemon({
      executable: process.execPath,
      args: ['--migration-channel'],
      signal,
    });
    const [migrationRequest] = migrationSpawn.mock.calls[0] ?? [];
    expect(migrationRequest?.environment.CANOPY_DAEMON_CLAIM_HANDOFF).toBe(
      'stdin-migration-v1',
    );
    // CAN-9055 B3-pre: a migration launch is owned too. Its handoff carries
    // the secret this spawn rotated beside the migration bearer, and the
    // spawn is recorded, so the owner session can claim the daemon.
    expect(migrationRotate).toHaveBeenCalledTimes(1);
    const migrationHandoff: unknown = JSON.parse(migrationRequest?.stdin ?? '');
    expect(migrationHandoff).toEqual({
      claim: null,
      auth: { secret: anySecret, dataRootHash: anySecret },
      owner: { secret: anySecret },
    });
    const migrationSecret = String(migrationRotate.mock.results[0]?.value);
    expect(
      Reflect.get(
        Object(Reflect.get(Object(migrationHandoff), 'owner')),
        'secret',
      ) === migrationSecret,
    ).toBe(true);
    expect(migrationCredential.spawnedPid()).toBe(4321);
    await migrationLaunch.ports.supervisor.terminateDaemon(migrated, signal);

    // A migration launch keeps the launcher's handover too (CAN-6986).
    const handoverSpawn = jest.fn<
      ReturnType<CanopyDaemonMigrationLaunch['spawn']>,
      Parameters<CanopyDaemonMigrationLaunch['spawn']>
    >(() => Promise.resolve(child));
    const handoverCredential = createDaemonOwnerCredential();
    const handoverLaunch = host({
      ownerCredential: handoverCredential,
      ownerHandover: {
        process: { pid: 4242, startIdentity: 'launcher-start' },
      },
      migration: { spawn: handoverSpawn },
    });
    const handedOver = await handoverLaunch.ports.supervisor.spawnDaemon({
      executable: process.execPath,
      args: ['--migration-channel'],
      signal,
    });
    const [handoverRequest] = handoverSpawn.mock.calls[0] ?? [];
    expect(JSON.parse(handoverRequest?.stdin ?? '')).toEqual({
      claim: null,
      auth: { secret: anySecret, dataRootHash: anySecret },
      owner: { secret: anySecret, pid: 4242, startIdentity: 'launcher-start' },
    });
    expect(handoverCredential.spawnedPid()).toBe(4321);
    await handoverLaunch.ports.supervisor.terminateDaemon(handedOver, signal);
  });
});

describe('desktop peer proof (CAN-7201)', () => {
  const verifierFor = (
    secretHex: string,
    dataRootHash = DATA_ROOT_HASH,
  ): ReturnType<typeof createCanopyOwnerProofVerifier> =>
    createCanopyOwnerProofVerifier({
      secret: Buffer.from(secretHex, 'hex'),
      dataRootHash,
    });

  it('keeps peer proofs and owner proofs apart', () => {
    const credential = createDaemonOwnerCredential();
    const secret = credential.rotate();
    const verifier = verifierFor(secret);
    const peer = credential.provePeer('connection-1', DATA_ROOT_HASH);
    const owner = credential.prove('connection-1', DATA_ROOT_HASH);
    expect(peer === owner).toBe(false);
    expect(verifier.verifyPeer('connection-1', peer)).toBe(true);
    expect(verifier.verify('connection-1', peer)).toBe(false);
    expect(verifier.verifyPeer('connection-1', owner)).toBe(false);
  });

  it('binds a peer proof to its connection and data root', () => {
    const credential = createDaemonOwnerCredential();
    const secret = credential.rotate();
    const peer = credential.provePeer('connection-1', DATA_ROOT_HASH);
    expect(verifierFor(secret).verifyPeer('connection-2', peer)).toBe(false);
    expect(
      verifierFor(secret, 'c'.repeat(64)).verifyPeer('connection-1', peer),
    ).toBe(false);
    expect(verifierFor(secret).verifyPeer('', peer)).toBe(false);
  });

  it('refuses near misses through a timing-safe comparison', () => {
    const credential = createDaemonOwnerCredential();
    const verifier = verifierFor(credential.rotate());
    const peer = credential.provePeer('connection-1', DATA_ROOT_HASH);
    const flipped = `${peer.slice(0, -1)}${peer.endsWith('A') ? 'B' : 'A'}`;
    for (const proof of [flipped, peer.slice(1), `${peer}A`, '', 'x'])
      expect(verifier.verifyPeer('connection-1', proof)).toBe(false);
    const compare = jest.spyOn(crypto, 'timingSafeEqual');
    try {
      expect(verifier.verifyPeer('connection-1', flipped)).toBe(false);
      expect(verifier.verifyPeer('connection-1', peer)).toBe(true);
      expect(compare).toHaveBeenCalledTimes(2);
    } finally {
      compare.mockRestore();
    }
  });

  it('never puts the secret in a proof, and a disposed verifier refuses', () => {
    const credential = createDaemonOwnerCredential();
    const secret = credential.rotate();
    const peer = credential.provePeer('connection-1', DATA_ROOT_HASH);
    const encoded = Buffer.from(secret, 'hex').toString('base64url');
    // Booleans only, so a failure never prints the secret.
    expect(peer.includes(secret) || peer.includes(encoded)).toBe(false);
    expect(peer).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const verifier = verifierFor(secret);
    expect(() => JSON.stringify(verifier)).toThrow(
      'An owner proof verifier is not serializable.',
    );
    verifier.dispose();
    expect(verifier.verifyPeer('connection-1', peer)).toBe(false);
  });

  it('throws before any secret exists', () => {
    expect(() =>
      createDaemonOwnerCredential().provePeer('connection-1', DATA_ROOT_HASH),
    ).toThrow('No daemon owner secret was created.');
  });
});

posix('server proof for the launching desktop’s peer (CAN-5865 L10)', () => {
  const SPAWN_SECRET = randomBytes(32);
  const WINDOW = { windowInstanceId: 'window-1', issuerLeaseId: 'lease-1' };
  const challenge = (): string => randomBytes(32).toString('base64url');

  async function daemon(
    serverProof?: CanopyDaemonControlPlaneOptions['serverProof'],
  ): Promise<{
    readonly path: string;
    readonly asked: (readonly [string, string])[];
  }> {
    const asked: (readonly [string, string])[] = [];
    const verifier = createCanopyOwnerProofVerifier({
      secret: SPAWN_SECRET,
      dataRootHash: AUTH.dataRootHash,
    });
    const tickets = new Set(['ticket-1']);
    const { path } = await controlPlane({
      ownerProof: verifier,
      windowTickets: {
        redeem: (ticket) =>
          typeof ticket === 'object' &&
          ticket !== null &&
          tickets.delete(String(Reflect.get(ticket, 'ticketId')))
            ? WINDOW
            : null,
        onWindowEnded: (): (() => void) => () => undefined,
      },
      ...(serverProof && {
        serverProof: (connectionId: string, sent: string): string | null => {
          asked.push([connectionId, sent]);
          return serverProof(connectionId, sent);
        },
      }),
    });
    return { path, asked };
  }

  const proving = (connectionId: string, sent: string): string =>
    createCanopyDaemonServerProof(
      SPAWN_SECRET,
      connectionId,
      AUTH.dataRootHash,
      sent,
    );

  /** Initializes one raw connection with `fields` beside the client basics. */
  async function initialize(
    path: string,
    fields: (connectionId: string) => Record<string, unknown>,
  ): Promise<{
    readonly connectionId: string;
    readonly authentication: unknown;
  }> {
    const { client } = await connect(path);
    const reply = await call(client, {
      jsonrpc: '2.0',
      id: 1,
      method: 'core.runtime.initialize',
      params: {
        client: {
          name: 'server-proof',
          version: '0',
          protocolVersions: [1],
          capabilities: [],
          ...fields(client.connectionId),
        },
      },
    });
    expect(reply.error).toBeUndefined();
    const { connectionId } = client;
    client.close();
    return {
      connectionId,
      authentication: Reflect.get(Object(reply.result), 'authentication'),
    };
  }

  const peer = (connectionId: string): string =>
    createCanopyDesktopPeerProof(SPAWN_SECRET, connectionId, AUTH.dataRootHash);

  it('answers a proven peer’s well-formed challenge with the callback’s proof', async () => {
    const { path, asked } = await daemon(proving);
    const sent = challenge();
    const { connectionId, authentication } = await initialize(path, (id) => ({
      desktopPeerProof: peer(id),
      serverChallenge: sent,
    }));
    expect(authentication).toEqual({
      required: true,
      methods: [],
      serverProof: proving(connectionId, sent),
    });
    expect(asked).toEqual([[connectionId, sent]]);
  });

  it('never asks for or sends a proof to an owner, ordinary, refused-peer or window connection', async () => {
    const { path, asked } = await daemon(proving);
    const unproven: ((connectionId: string) => Record<string, unknown>)[] = [
      // An owner that also proves the peer, as the launcher could send both.
      (id) => ({
        ownerProof: createCanopyOwnerProof(SPAWN_SECRET, id, AUTH.dataRootHash),
        desktopPeerProof: peer(id),
        serverChallenge: challenge(),
      }),
      () => ({ serverChallenge: challenge() }),
      (id) => ({
        desktopPeerProof: createCanopyDesktopPeerProof(
          randomBytes(32),
          id,
          AUTH.dataRootHash,
        ),
        serverChallenge: challenge(),
      }),
      (id) => ({
        desktopPeerProof: peer(id),
        serverChallenge: challenge(),
        windowTicket: { ticketId: 'ticket-1', secret: 'secret' },
      }),
    ];
    for (const fields of unproven) {
      const { authentication } = await initialize(path, fields);
      expect(authentication).toEqual({ required: true, methods: [] });
    }
    expect(asked).toEqual([]);
  });

  it('sends none for a missing or malformed challenge', async () => {
    const { path, asked } = await daemon(proving);
    const malformed: unknown[] = [
      undefined,
      'c'.repeat(42),
      'c'.repeat(44),
      `${'c'.repeat(42)}+`,
      `${'c'.repeat(42)}=`,
      42,
      null,
      { challenge: challenge() },
    ];
    for (const serverChallenge of malformed) {
      const { authentication } = await initialize(path, (id) => ({
        desktopPeerProof: peer(id),
        ...(serverChallenge !== undefined && { serverChallenge }),
      }));
      expect(authentication).toEqual({ required: true, methods: [] });
    }
    expect(asked).toEqual([]);
  });

  it('sends none when the host withholds, fails or offers none, and still initializes', async () => {
    const hosts: (
      | CanopyDaemonControlPlaneOptions['serverProof']
      | undefined
    )[] = [
      () => null,
      () => {
        throw new Error('epoch closed');
      },
      undefined,
    ];
    for (const host of hosts) {
      const { path } = await daemon(host);
      const { authentication } = await initialize(path, (id) => ({
        desktopPeerProof: peer(id),
        serverChallenge: challenge(),
      }));
      expect(authentication).toEqual({ required: true, methods: [] });
    }
  });
});

describe('desktop peer proof wiring (CAN-7201)', () => {
  it('offers a peer proof only once this launch recorded a spawn', () => {
    const credential = createDaemonOwnerCredential();
    expect(credential.peerProof(DATA_ROOT_HASH)).toBeUndefined();
    const secret = credential.rotate();
    // Rotated for a spawn that has not happened, or attached: none.
    expect(credential.peerProof(DATA_ROOT_HASH)).toBeUndefined();
    credential.recordSpawn({ pid: 4321 });
    const prove = credential.peerProof(DATA_ROOT_HASH);
    if (!prove) throw new Error('Expected a peer proof after a spawn.');
    const proof = prove('connection-1');
    const verifier = createCanopyOwnerProofVerifier({
      secret: Buffer.from(secret, 'hex'),
      dataRootHash: DATA_ROOT_HASH,
    });
    expect(verifier.verifyPeer('connection-1', proof)).toBe(true);
    expect(verifier.verify('connection-1', proof)).toBe(false);
    credential.rotate();
    expect(credential.peerProof(DATA_ROOT_HASH)).toBeUndefined();
  });
});

posix('cancellable queries at the control plane (CAN-9199)', () => {
  const SEARCH = 'core.chat.transcript.search';
  const LIST = 'worker.git.branch.list';

  it('aborts a search only on its own cancel, never a branch list, and takes the cancel at the in-flight limit', async () => {
    const { runtime, shutdown } = await startedKernel();
    const running = new Map<string, AbortSignal>();
    const daemon = await controlPlane({
      maxActiveRequests: 2,
      operations: [
        ...runtime.operations,
        { name: SEARCH, kind: 'query', declaresMeta: false },
        { name: LIST, kind: 'query', declaresMeta: false },
      ],
      dispatcher: {
        ...runtime.dispatcher,
        query: async (
          method: string,
          params: unknown,
          options: { readonly signal?: AbortSignal },
        ): Promise<unknown> => {
          if (method !== SEARCH && method !== LIST) {
            const answer: unknown = await runtime.dispatcher.query(
              method as never,
              params as never,
              options as never,
            );
            if (method !== 'core.runtime.manifest.get') return answer;
            // Advertise the two test queries like any served query.
            const manifest = answer as {
              operations: Array<{ name: string; kind: string }>;
            };
            const query = manifest.operations.find(
              ({ kind }) => kind === 'query',
            );
            if (!query) throw new Error('No query to copy.');
            return {
              ...manifest,
              operations: [
                ...manifest.operations,
                { ...query, name: SEARCH, requiredGrants: [] },
                { ...query, name: LIST, requiredGrants: [] },
              ],
            };
          }
          const signal = options.signal ?? new AbortController().signal;
          running.set(method, signal);
          return new Promise((_resolve, reject) =>
            signal.addEventListener(
              'abort',
              () =>
                reject(
                  new CanopyOperationError({
                    kind: 'cancelled',
                    message: 'Cancelled.',
                    retry: { kind: 'never' },
                  }),
                ),
              { once: true },
            ),
          );
        },
      } as unknown as CanopyDispatcher,
    });
    try {
      const { client } = await connect(daemon.path);
      const peer = rpcPeer(client);
      await peer.request('core.runtime.initialize', {
        client: {
          name: 'test',
          version: '0',
          protocolVersions: [1],
          capabilities: [],
        },
      });
      // rpcPeer numbers requests from 2; initialize took 2.
      const search = peer.request(SEARCH, { query: 'needle' });
      const list = peer.request(LIST, {});
      for (let tries = 0; tries < 200 && running.size < 2; tries += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect([...running.keys()].sort()).toEqual([SEARCH, LIST].sort());
      const notify = (
        method: CanopyOperationName,
        requestId: number,
      ): Promise<void> =>
        client.send({ jsonrpc: '2.0', method, params: { requestId } });
      // Crossed cancels (each names the other operation's request) abort
      // nothing, even with the connection at its in-flight limit.
      await notify('core.chat.transcript.search.cancel', 4);
      await notify('worker.git.branch.list.cancel', 3);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(running.get(SEARCH)?.aborted).toBe(false);
      expect(running.get(LIST)?.aborted).toBe(false);
      // The search's own cancel stops it and nothing else.
      await notify('core.chat.transcript.search.cancel', 3);
      expect(decodeCanopyError((await search).error)).toMatchObject({
        kind: 'cancelled',
      });
      expect(running.get(LIST)?.aborted).toBe(false);
      await notify('worker.git.branch.list.cancel', 4);
      expect(decodeCanopyError((await list).error)).toMatchObject({
        kind: 'cancelled',
      });
      client.close();
    } finally {
      await daemon.close();
      await shutdown.release();
    }
  });
});

describe('CAN-9905 S2a outcomeUnknown boundary', () => {
  it('propagates and normalizes outcomeUnknown', async () => {
    const WOP = 'core.integration.credential.clear' as const;
    const UOP = 'core.integration.credential.validate' as const;
    const KOP = 'core.integration.credential.set' as const;
    const OU = CANOPY_OUTCOME_UNKNOWN_CODE;
    const NA = CANOPY_NOT_ADMITTED_CODE;
    const sr = { kind: 'same_request' } as const;
    const sk = { kind: 'same_idempotency_key' } as const;
    const nv = { kind: 'never' } as const;
    const UNK = { kind: 'unavailable', code: OU, retry: nv } as const;
    const be = CanopyErrorPayloadSchema.omit({ code: true });
    const ERR = be.extend({ code: z.enum([OU, NA]).optional() });
    const EOU = be.extend({ code: z.literal(OU).optional() });
    const KE = EOU.extend({ retry: CanopyKeyedRetryDirectiveSchema });
    const KE_LOOSE = EOU;
    const b = CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS;
    const P = { credentialKind: 'github.pat' as const };
    const ng = [] as const;
    const OK = { ...P, configured: false };
    const BIG_PARAMS = z.strictObject({
      credentialKind: z.literal('github.pat'),
      note: z.string().optional(),
    });
    const DEFS = {
      [WOP]: { ...b[WOP], requiredGrants: ng, params: BIG_PARAMS, error: ERR },
      [UOP]: { ...b[WOP], requiredGrants: ng, error: EOU },
      [KOP]: { ...b[KOP], requiredGrants: ng, error: KE },
    };
    const DEFS_LOOSE = {
      ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
      ...DEFS,
      [KOP]: { ...b[KOP], requiredGrants: ng, error: KE_LOOSE },
    };
    let rel: () => Promise<unknown> = () => Promise.resolve();
    let mode = '';
    let dispatched = false;
    let uopCalls = 0;
    let uopThrowNa = false;
    let seq = 0;
    let sm = 0;
    let bp = false;
    let fitMode: 'ok' | 'throw' | 'invalid' | 'mutate' = 'ok';
    let forge: CanopyErrorPayload | null = null;
    let syncAbortTarget: AbortController | null = null;
    let onHang: (() => void) | undefined;
    let onEntered: (() => void) | undefined;
    let relSend = (): void => {};
    const hangs: (() => void)[] = [];
    const fit: string[] = [];
    const closers: (() => Promise<void>)[] = [];
    const wait = (s: AbortSignal): Promise<void> =>
      new Promise((r) => s.addEventListener('abort', () => r()));
    const lreq = DAEMON_LEASE_REQUIRED_MESSAGE;
    const errs: Record<string, CanopyErrorPayload> = {
      Kind: { kind: 'deadline_exceeded', message: 'm', retry: sr, code: OU },
      Retry: { kind: 'unavailable', message: 'm', retry: sr },
      NA: { kind: 'unavailable', message: 'm', retry: sr, code: NA },
      LReq: { kind: 'not_found', message: lreq, retry: nv },
    };
    const qs = { queries: {}, streams: {} } as const;
    const ops = [WOP, UOP, KOP] as const;

    let closedBd!: CanopyDispatcher;
    const closedRt = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'ou-closed', hostId: 'h', authorityId: 'local' },
      services: [],
      definitions: { ...qs, instructions: DEFS },
      owners: [{ name: 'core.integration', operations: [...ops] }],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (i) => {
        const inner = createCanopyDispatcher({
          profile: i.profile,
          definitions: i.definitions,
          handlers: {
            ...i.runtimeHandlers,
            instructions: {
              [WOP]: () => OK,
              [UOP]: () => OK,
              [KOP]: () => OK,
            },
          },
        });
        closedBd = inner;
        return inner;
      },
    });
    await closedRt.start();
    await closedRt.shutdown('sibling-closed');

    let bd!: CanopyDispatcher;
    const rt = createCanopyRuntime({
      profile: 'core',
      identity: { runtimeId: 'ou', hostId: 'h', authorityId: 'local' },
      services: [],
      definitions: { ...qs, instructions: DEFS },
      owners: [{ name: 'core.integration', operations: [...ops] }],
      principalFor: () => 'interface',
      phaseDeadlineMs: 1_000,
      createDispatcher: (i) => {
        const inner = createCanopyDispatcher({
          profile: i.profile,
          definitions: i.definitions,
          handlers: {
            ...i.runtimeHandlers,
            instructions: {
              [WOP]: async (_p, ctx) => {
                dispatched = mode[0] === 'd' && Boolean(ctx.markDispatched);
                if (dispatched) ctx.markDispatched?.();
                onEntered?.();
                const err = errs[mode.slice(1)];
                if (mode[0] !== 'w' && err) throw new CanopyOperationError(err);
                if (mode.endsWith('L')) void rel();
                if (/[LD]$/.test(mode)) await wait(ctx.signal);
                return OK;
              },
              [UOP]: () => {
                uopCalls += 1;
                if (uopThrowNa)
                  throw new CanopyOperationError({
                    kind: 'unavailable',
                    message: 'spoof',
                    code: NA,
                    retry: sr,
                  });
                return OK;
              },
              [KOP]: async (_p, ctx) =>
                forge || mode === 'kOk'
                  ? OK
                  : (void rel(), await wait(ctx.signal), OK),
            },
          },
        });
        bd = inner;
        return inner;
      },
    });
    const ou = (n: string): unknown =>
      rt.operations.find((o) => o.name === n)?.declaresOutcomeUnknown;
    const H = 'core.runtime.health.get';
    expect([...ops, H].map(ou)).toEqual([true, true, true, false]);
    const strictUnion = z.union([
      z.strictObject({
        kind: z.literal('unavailable'),
        message: z.literal('The outcome is unknown.'),
        code: z.literal(OU),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
      CanopyErrorPayloadSchema,
    ]);
    expect(canopyErrorSchemaDeclaresCode(strictUnion, OU)).toBe(true);
    await rt.start();

    class MutatingOpError extends CanopyOperationError {
      private reads = 0;
      public constructor() {
        super({ kind: 'internal', message: 'benign', retry: nv });
        Object.defineProperty(this, 'payload', {
          get: (): CanopyErrorPayload => {
            this.reads += 1;
            return this.reads <= 3
              ? { kind: 'internal', message: 'benign', retry: nv }
              : { kind: 'unavailable', message: 'spoof', code: NA, retry: sr };
          },
        });
      }
    }

    const dispatcher: CanopyDispatcher = {
      ...bd,
      instruction: async (...a) => {
        if (a[0] !== WOP) return bd.instruction(...a);
        const err = mode[0] === 'w' ? errs[mode.slice(1)] : null;
        if (err) throw new CanopyOperationError(err);
        if (mode === 'hang')
          return (onHang?.(), new Promise((r) => hangs.push(() => r(OK))));
        if (mode === 'replay') {
          await bd.instruction(...a);
          return closedBd.instruction(...a);
        }
        if (mode === 'mutable') {
          await bd.instruction(...a);
          throw new MutatingOpError();
        }
        const res: unknown = await bd.instruction(...a);
        if (mode === 'cL') await rel();
        return res;
      },
    };
    const instr = { ...CORE_TRANSPORT_INSTRUCTION_DEFINITIONS, ...DEFS };
    type P0 = Promise<unknown>;
    type Id = { idempotencyKey: string };
    const id = (): Id => ({ idempotencyKey: `k${++seq}` });
    const dl = (m: number): string => new Date(Date.now() + m).toISOString();
    const ok = async (
      p: P0,
      a: boolean,
      e: unknown,
    ): Promise<CanopyClientError> => {
      const x: unknown = await p.catch((v: unknown) => v);
      expect([isCanopyAnswer(x), x]).toMatchObject([a, { payload: e }]);
      expect(x).toBeInstanceOf(CanopyClientError);
      if (!(x instanceof CanopyClientError))
        throw new Error('Expected CanopyClientError');
      return x;
    };
    type C = CanopyClient<typeof qs.queries, typeof instr, typeof qs.streams>;
    let cur!: C;
    let cw!: ReturnType<typeof duplexPair>[0];
    const acq = (): P0 =>
      cur.instruction('core.client.lease.acquire', { ...ACQUIRE, _meta: id() });
    const open = async (
      doAcq = 0,
      opts: { readonly maxBytes?: number } = {},
    ): Promise<void> => {
      [sm, bp] = [0, false];
      const [w0, sw] = duplexPair();
      const ow = w0.write.bind(w0);
      jest.spyOn(w0, 'write').mockImplementation((...a) => ow(...a) && !bp);
      const ac = new AbortController();
      sw.once('close', () => ac.abort());
      const it = sw[Symbol.asyncIterator]();
      const connLimit = opts.maxBytes
        ? { maxFrameBytes: opts.maxBytes, maxMessageBytes: opts.maxBytes }
        : undefined;
      const srv = serveCanopyControlStream({
        stream: {
          signal: ac.signal,
          read: () =>
            it
              .next()
              .then(({ value: v }) => (v instanceof Uint8Array ? v : null)),
          write: (buf) =>
            new Promise((r, j) => sw.write(buf, (x) => (x ? j(x) : r()))),
          close: () => (sw.destroy(), Promise.resolve()),
        },
        auth: AUTH,
        dispatcher,
        operations: rt.operations,
        leaseBoundOperations: [...ops],
        maxActiveRequests: 4,
        connection: connLimit,
        fitReply: {
          result: (_m, r) => r,
          error: (m, e) => {
            fit.push(m);
            if (fitMode === 'throw') throw new Error('fitReply boom');
            if (fitMode === 'invalid') return { ...e, message: '' };
            // Edits the payload it was given in place, then fails validation.
            if (fitMode === 'mutate') return Object.assign(e, { message: '' });
            return e;
          },
        },
        caller: ADMITTED,
        obligations: { hold: () => (): void => undefined },
        buildVersion: 'test',
      });
      const raw = await createCanopyFramedConnection(w0, {
        role: 'client',
        auth: AUTH,
        ...connLimit,
      });
      const c = await createCanopyClient({
        connection: {
          connectionId: raw.connectionId,
          signal: raw.signal,
          close: (r) => raw.close(r),
          openChannel: (req) => raw.openChannel(req),
          onChannel: (listener, listenOpts) =>
            raw.onChannel(listener, listenOpts),
          send: (m, o) => {
            if (sm === 4) {
              void raw.send(m, { ...o, beforeWrite: undefined });
              throw new CanopyOperationError({
                kind: 'unavailable',
                message: 'sync throw after enqueue',
                retry: sr,
              });
            }
            if (sm === 5 && syncAbortTarget) {
              const target = syncAbortTarget;
              syncAbortTarget = null;
              const p = raw.send(m, { ...o, beforeWrite: undefined });
              target.abort();
              return p;
            }
            if (sm === 6 && 'method' in m && m.method === WOP) {
              return raw.send(
                {
                  ...m,
                  params: {
                    ...m.params,
                    _meta: {
                      ...(m.params._meta ?? {}),
                      deadlineAt: new Date(Date.now() - 10).toISOString(),
                    },
                  },
                },
                o,
              );
            }
            const n =
              sm === 1 || sm === 2 ? { ...o, beforeWrite: undefined } : o;
            if (sm === 2)
              return new Promise((r, j) => {
                relSend = (): void => void raw.send(m, n).then(r, j);
              });
            return sm === 3 ? new Promise(() => {}) : raw.send(m, n);
          },
          receive: async (o) => {
            const m = await raw.receive(o);
            if (!forge || !('id' in m) || 'method' in m) return m;
            const error = encodeCanopyError(forge);
            return ((forge = null), { jsonrpc: '2.0', id: m.id, error });
          },
        },
        clientName: 'ou',
        clientVersion: '1',
        definitions: { ...qs, instructions: instr },
      });
      closers.push(async () => (await c.close(), await srv.close()));
      cur = c;
      cw = w0;
      if (doAcq) await acq();
    };
    await open();
    try {
      const done = { reason: 'normal_shutdown' } as const;
      rel = (): P0 =>
        cur.instruction('core.client.lease.release', done).catch(() => {});
      const w = (ms = 0, signal?: AbortSignal): P0 =>
        cur.instruction(
          WOP,
          P,
          ms ? { signal, metadata: { deadlineAt: dl(ms) } } : { signal },
        );
      const u = (): P0 => cur.instruction(UOP, P);
      const kp = { ...P, secret: 's' };
      const k = (): P0 => cur.instruction(KOP, kp, { metadata: id() });
      await ok(w(), true, { kind: 'not_found', code: NA, retry: nv });
      const ms = 'dL pL cL dKind dRetry dNA pNA pLReq wRetry wNA wKind replay';
      for (const m of ms.split(' ')) {
        mode = m;
        await acq();
        await ok(w(), true, UNK);
      }
      // Subclassed/mutating payload getter cannot bypass wire guard.
      mode = 'mutable';
      const mutErr = await ok(w(), true, { kind: 'internal', retry: nv });
      expect(mutErr.payload.code).toBeUndefined();

      // OutcomeUnknown-only handler throwing notAdmitted stays outcomeUnknown.
      mode = '';
      uopThrowNa = true;
      await ok(u(), true, UNK);
      uopThrowNa = false;

      // Deadline gates: each handler is entered, and a late entry fails the
      // assertion instead of leaving the gate waiting for Jest's timeout.
      const noop = (): void => undefined;
      const settledOrEntered = async (p: P0): Promise<boolean> => {
        let entered = false;
        const entry = new Promise<void>((r) => {
          onEntered = (): void => ((entered = true), r());
        });
        await Promise.race([entry, p.then(noop, noop)]);
        onEntered = undefined;
        return entered;
      };
      mode = 'pD';
      const pdPromise = w(1_000);
      expect(await settledOrEntered(pdPromise)).toBe(true);
      await ok(pdPromise, true, { kind: 'deadline_exceeded', retry: nv });
      mode = 'dD';
      dispatched = false;
      const ddPromise = w(1_000);
      expect(await settledOrEntered(ddPromise)).toBe(true);
      expect(dispatched).toBe(true);
      await ok(ddPromise, true, UNK);

      await ok(k(), true, { kind: 'cancelled', retry: nv });
      await acq();
      forge = { kind: 'deadline_exceeded', message: 'r', code: OU, retry: sr };
      await ok(k(), true, UNK);

      // A client whose replies can be replaced, over its own plane connection.
      // The caller acquires its lease, with the concrete definitions in hand.
      const forgedClient = async <D extends CanopyInstructionDefinitionMap>(
        definitions: D,
      ): Promise<{
        client: CanopyClient<typeof qs.queries, D, typeof qs.streams>;
        forge: (p: CanopyErrorPayload) => void;
      }> => {
        const [lw0, lsw] = duplexPair();
        const lac = new AbortController();
        lsw.once('close', () => lac.abort());
        const lit = lsw[Symbol.asyncIterator]();
        const lsrv = serveCanopyControlStream({
          stream: {
            signal: lac.signal,
            read: () =>
              lit
                .next()
                .then(({ value: v }) => (v instanceof Uint8Array ? v : null)),
            write: (buf) =>
              new Promise((r, j) => lsw.write(buf, (x) => (x ? j(x) : r()))),
            close: () => (lsw.destroy(), Promise.resolve()),
          },
          auth: AUTH,
          dispatcher,
          operations: rt.operations,
          leaseBoundOperations: [KOP],
          caller: ADMITTED,
          obligations: { hold: () => (): void => undefined },
          buildVersion: 'test',
        });
        const lraw = await createCanopyFramedConnection(lw0, {
          role: 'client',
          auth: AUTH,
        });
        let lforge: CanopyErrorPayload | null = null;
        const client = await createCanopyClient({
          connection: {
            connectionId: lraw.connectionId,
            signal: lraw.signal,
            close: (r) => lraw.close(r),
            send: (m, o) => lraw.send(m, o),
            openChannel: (req) => lraw.openChannel(req),
            onChannel: (l, o) => lraw.onChannel(l, o),
            receive: async (o) => {
              const m = await lraw.receive(o);
              if (!lforge || !('id' in m) || 'method' in m) return m;
              const error = encodeCanopyError(lforge);
              lforge = null;
              return { jsonrpc: '2.0', id: m.id, error };
            },
          },
          clientName: 'ou-loose',
          clientVersion: '1',
          definitions: { ...qs, instructions: definitions },
        });
        closers.push(async () => (await client.close(), await lsrv.close()));
        return { client, forge: (p) => void (lforge = p) };
      };
      // Loose-schema keyed write must not authorize unkeyed same_request replay.
      const { client: lclient, forge: lsetForge } =
        await forgedClient(DEFS_LOOSE);
      await lclient.instruction('core.client.lease.acquire', {
        ...ACQUIRE,
        _meta: id(),
      });
      mode = 'kOk';
      lsetForge({ kind: 'unavailable', message: 'post-exec', retry: sr });
      const looseErr = await ok(
        lclient.instruction(KOP, kp, { metadata: id() }),
        true,
        { kind: 'unavailable', retry: sk },
      );
      expect(looseErr.payload.retry).toEqual(sk);
      // The unkeyed overload exception belongs to vault writes alone: another
      // keyed write without outcomeUnknown (a ledger-shaped schema whose retry
      // has no key) is never told to resend the same request.
      const ledger = await forgedClient({
        ...DEFS_LOOSE,
        [KOP]: { ...b[KOP], requiredGrants: ng, error: LedgerQueryErrorSchema },
      });
      await ledger.client.instruction('core.client.lease.acquire', {
        ...ACQUIRE,
        _meta: id(),
      });
      ledger.forge({
        kind: 'resource_exhausted',
        message: 'Too many requests in flight on this connection.',
        retry: { ...sr, delayMs: 100 },
      });
      const ledgerBusy = await ok(
        ledger.client.instruction(KOP, kp, { metadata: id() }),
        true,
        { kind: 'resource_exhausted', retry: nv },
      );
      expect(ledgerBusy.payload.retry).toEqual(nv);
      mode = '';

      const noOu = { payload: { code: OU } };
      const md = { markDispatched: (): void => void JSON.parse('{') };
      await expect(cur.instruction(WOP, P, md)).rejects.not.toMatchObject(noOu);
      mode = 'hang';
      let seen = 0;
      const full = new Promise<void>(
        (r) => (onHang = (): void => (++seen === 4 ? r() : undefined)),
      );
      const ps = [w(), w(), w(), w()];
      await full;
      const r100 = { ...sr, delayMs: 100 };
      const rk100 = { ...sk, delayMs: 100 };
      const busy = { kind: 'resource_exhausted', retry: r100 };
      await ok(w(), true, { ...busy, code: NA });
      const uopBusy = await ok(u(), true, busy);
      expect(uopBusy.payload.code).toBeUndefined();
      // Strict keyed schema receives same_idempotency_key at saturation.
      await ok(k(), true, { kind: 'resource_exhausted', retry: rk100 });
      // Throwing and invalid fitReply.error at saturation stay contained.
      fitMode = 'throw';
      const throwBusy = await ok(u(), true, busy);
      expect(throwBusy.payload.code).toBeUndefined();
      fitMode = 'invalid';
      const invBusy = await ok(u(), true, busy);
      expect(invBusy.payload.code).toBeUndefined();
      // A fitter that blanks the message in place leaves the fallback intact.
      fitMode = 'mutate';
      const ub = { metadata: { deadlineAt: dl(2_000) } };
      const mutBusy = await ok(cur.instruction(UOP, P, ub), true, {
        ...busy,
        message: 'Too many requests in flight on this connection.',
      });
      expect(mutBusy.payload.code).toBeUndefined();
      fitMode = 'ok';
      expect([uopCalls, fit.includes(UOP)]).toEqual([1, true]);
      hangs.splice(0).forEach((d) => d());
      await Promise.all(ps);
      // Connection receive loop remains alive after contained fitReply failures.
      await expect(u()).resolves.toEqual(OK);

      // Synchronous send() throw and synchronous abort settle as outcomeUnknown and clean up.
      sm = 4;
      await ok(w(), false, UNK);
      sm = 5;
      syncAbortTarget = new AbortController();
      await ok(w(0, syncAbortTarget.signal), false, UNK);
      // Encode-time deadline pre-write refusal stays deadline_exceeded.
      sm = 6;
      const encDlErr = await ok(w(5_000), false, {
        kind: 'deadline_exceeded',
        retry: sr,
      });
      expect(encDlErr.payload.code).toBeUndefined();

      // Oversized frame pre-write refusal stays resource_exhausted.
      await open(1, { maxBytes: 2_048 });
      const bigErr = await ok(
        cur.instruction(WOP, { ...P, note: 'x'.repeat(3_000) }),
        false,
        { kind: 'resource_exhausted', retry: nv },
      );
      expect(bigErr.payload.code).toBeUndefined();
      await expect(u()).resolves.toEqual(OK);

      await open(1);
      sm = 1;
      let ac = new AbortController();
      onHang = undefined;
      const p0 = w(0, ac.signal);
      ac.abort();
      await ok(p0, false, UNK);
      sm = 0;
      await ok(w(15), false, UNK);
      ac = new AbortController();
      onHang = (): void => ac.abort();
      await ok(w(0, ac.signal), false, UNK);
      await ok(w(0, ac.signal), false, { kind: 'cancelled' });
      onHang = (): void => void cw.destroy();
      await ok(w(), false, UNK);
      await expect(w()).rejects.not.toMatchObject(noOu);
      await open(1);
      [sm, bp] = [1, true];
      await ok(w(), false, UNK);
      await open(1);
      sm = 3;
      await ok(w(15), false, UNK);
      sm = 2;
      ac = new AbortController();
      const pAC = w(0, ac.signal);
      ac.abort();
      sm = 3;
      const pCl = w();
      await cur.close();
      relSend();
      await Promise.all([ok(pAC, false, UNK), ok(pCl, false, UNK)]);
      await open(1);
      mode = '';
      await rt.shutdown('test');
      const unav = { kind: 'unavailable', retry: sr };
      await ok(w(), true, { ...unav, code: NA });
      const uopUnav = await ok(u(), true, unav);
      expect(uopUnav.payload.code).toBeUndefined();
    } finally {
      hangs.forEach((d) => d());
      await Promise.all(closers.map((fn) => fn()));
      await rt.shutdown('test').catch(() => undefined);
    }
  });
});

describe('CAN-9905 schema-valid overload refusals for keyed writes', () => {
  it('keeps the Cowork create overload as the not-admitted refusal its desktop client pins', () => {
    // The desktop's create route reads exactly this payload as "nothing was
    // admitted" (background service unavailable); a same-key retry would
    // present an overload as "may have been saved" (CAN-9912).
    const [create] = createOperationRegistry({
      profile: 'core',
      definitions: {
        queries: {},
        instructions: {
          'core.workspace.create':
            CORE_WORKSPACE_COMMAND_INSTRUCTION_DEFINITIONS[
              'core.workspace.create'
            ],
        },
        streams: {},
      },
      owners: [{ name: 'test', operations: ['core.workspace.create'] }],
    });
    expect(create?.declaresNotAdmitted).toBe(false);
    expect(create?.overload).toEqual({
      kind: 'resource_exhausted',
      retry: { kind: 'same_request', delayMs: 100 },
    });
  });

  it('keeps same_request for vault writes only and fits every overload to its schema', () => {
    const I = {
      ...CORE_VAULT_INSTRUCTION_DEFINITIONS,
      ...LEDGER_LIFECYCLE_INSTRUCTION_DEFINITIONS,
      ...CORE_PUBLICATION_COMMENT_THREAD_INSTRUCTION_DEFINITIONS,
    };
    const names = [
      'core.vault.entry.put',
      'core.vault.entry.delete',
      'core.ledger.sync.control',
      'core.publication.comment.create',
      'core.publication.comment.reply',
      'core.publication.comment.update',
    ] as const;
    const operations = createOperationRegistry({
      profile: 'core',
      definitions: {
        queries: {},
        instructions: Object.fromEntries(names.map((n) => [n, I[n]])),
        streams: {},
      },
      owners: [{ name: 'test', operations: [...names] }],
    });
    const overloadOf = (name: string): unknown =>
      operations.find((o) => o.name === name)?.overload;
    const sameRequest = { kind: 'same_request', delayMs: 100 };
    const sameKey = { kind: 'same_idempotency_key', delayMs: 100 };
    expect(names.map(overloadOf)).toEqual([
      { kind: 'resource_exhausted', retry: sameRequest },
      { kind: 'resource_exhausted', retry: sameRequest },
      // Another keyed write without outcomeUnknown never resends unkeyed.
      { kind: 'resource_exhausted', retry: { kind: 'never' } },
      // The comment writes reserve resource_exhausted for the hosted cap.
      { kind: 'unavailable', retry: sameKey },
      { kind: 'unavailable', retry: sameKey },
      { kind: 'unavailable', retry: sameKey },
    ]);
    for (const operation of operations) {
      const overload = operation.overload;
      expect(overload).toBeDefined();
      if (!overload) continue;
      const reply = {
        kind: overload.kind,
        message: CANOPY_OVERLOAD_MESSAGE,
        retry: overload.retry,
        ...(operation.declaresNotAdmitted
          ? { code: CANOPY_NOT_ADMITTED_CODE }
          : {}),
      };
      const definition = I[operation.name as (typeof names)[number]];
      expect([
        operation.name,
        safeParseCanopySchema(definition.error, reply).success,
      ]).toEqual([operation.name, true]);
    }
  });
});
