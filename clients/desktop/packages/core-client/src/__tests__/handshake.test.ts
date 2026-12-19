import {
  CanopyClientError,
  decodeCanopyClientResponseError,
  toCanopyClientError,
} from '../errors';
import {
  acceptCanopyInitializeResult,
  buildCanopyInitializeParams,
  toCanopyInitializeError,
} from '../handshake';
import {
  canonicalInitializeResult,
  serveCanonicalCore,
} from './fixtures/canonical-core';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import {
  createCanopyDaemonServerProof,
  createInMemoryFramedPair,
} from '@canopy/core-transport';
import {
  CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL,
  CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
  CORE_ERROR_REFERENCE_CAPABILITY,
  CORE_QUERY_DEFINITIONS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS,
  CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL,
  type CoreWorkspaceItemRollbackPromotedParams,
  type CoreWorkspaceItemRollbackPromotedResult,
  WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION,
  WORKER_GIT_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createCanopyClient } from '../index';
import { CanopyOutcomeUnknownError } from '../outcome';
import type { CanopyClient, CanopyServerIdentity } from '../types';
import { FakeLeaseCore } from './fixtures/lease-core';

const accept = { protocolVersions: [1], connectionId: 'conn-1' } as const;

function canonicalResult(
  overrides: Record<string, unknown> = {},
  runtime: Record<string, unknown> = {},
): Record<string, unknown> {
  const base = canonicalInitializeResult();
  return {
    ...base,
    runtime: { ...base.runtime, ...runtime },
    capabilities: {
      operations: ['core.runtime.initialize', 'core.runtime.health.get'],
      events: [],
      streams: ['core.events.subscribe'],
    },
    ...overrides,
  };
}

function failure(run: () => unknown): CanopyClientError {
  try {
    run();
  } catch (error) {
    if (error instanceof CanopyClientError) return error;
  }
  throw new Error('expected a CanopyClientError');
}

describe('initialize handshake', () => {
  it('builds canonical params and rejects an empty version offer', () => {
    expect(
      buildCanopyInitializeParams({
        clientName: 'web',
        clientVersion: '9',
        protocolVersions: [1],
        clientCapabilities: ['streams'],
      }),
    ).toEqual({
      client: {
        name: 'web',
        version: '9',
        protocolVersions: [1],
        capabilities: ['streams'],
      },
    });
    expect(
      failure(() =>
        buildCanopyInitializeParams({
          clientName: 'web',
          clientVersion: '9',
          protocolVersions: [],
          clientCapabilities: [],
        }),
      ).payload.kind,
    ).toBe('invalid_argument');
  });

  it('keeps authority, runtime, host, and epoch identities independent', () => {
    const { identity, runtime } = acceptCanopyInitializeResult(
      canonicalResult({}, { authorityId: null, hostId: 'h', runtimeId: 'r' }),
      accept,
    );
    expect(identity).toEqual({
      connectionId: 'conn-1',
      authorityId: null,
      runtimeId: 'r',
      hostId: 'h',
      daemonEpoch: 'epoch-1',
      profile: 'core+worker',
      buildVersion: '0.0.0-canonical',
      protocolVersion: 1,
    });
    expect(runtime.runtimeId).toBe('r');
    expect(Object.isFrozen(identity)).toBe(true);
  });

  it('gates on a private manifest snapshot that public sets cannot widen', () => {
    const { manifest } = acceptCanopyInitializeResult(
      canonicalResult(),
      accept,
    );
    expect(manifest.has('operations', 'core.runtime.health.get')).toBe(true);
    expect(manifest.has('operations', 'core.chat.send')).toBe(false);
    expect(manifest.has('streams', 'core.events.subscribe')).toBe(true);
    expect(manifest.has('events', 'core.events.subscribe')).toBe(false);
    if (manifest.operations instanceof Set)
      manifest.operations.add('core.chat.send');
    expect(manifest.operations.has('core.chat.send')).toBe(true);
    expect(manifest.has('operations', 'core.chat.send')).toBe(false);
    const probe: { has(kind: string, name: string): boolean } = manifest;
    expect(probe.has('constructor', 'x')).toBe(false);
  });

  it('accepts additive fields, extra advertised versions, and reduced capabilities', () => {
    const { identity, manifest } = acceptCanopyInitializeResult(
      canonicalResult(
        {
          futureField: { a: 1 },
          capabilities: { operations: [], events: [], streams: [] },
        },
        { protocolVersions: [1, 2], futureRuntimeField: 'x' },
      ),
      { protocolVersions: [1, 2], connectionId: 'c' },
    );
    expect(identity.protocolVersion).toBe(1);
    expect(manifest.has('operations', 'core.runtime.initialize')).toBe(false);
  });

  it('reads the minor schema revisions a runtime advertises, and none when it advertises none', () => {
    const advertised = acceptCanopyInitializeResult(
      canonicalResult({
        capabilities: {
          operations: [],
          events: [],
          streams: ['core.chat.live.events'],
          schemaRevisions: {
            'core.chat.live.events': 2,
            'core.bad.revision': '2',
          },
        },
      }),
      accept,
    );
    expect([...(advertised.manifest.schemaRevisions ?? [])]).toEqual([
      ['core.chat.live.events', 2],
    ]);
    const older = acceptCanopyInitializeResult(canonicalResult(), accept);
    expect(older.manifest.schemaRevisions?.size ?? 0).toBe(0);
  });

  it('rejects results missing buildVersion or capabilities', () => {
    const bindingOnly = {
      selectedProtocolVersion: 1,
      runtime: { runtimeId: 'r' },
    };
    expect(
      failure(() => acceptCanopyInitializeResult(bindingOnly, accept)).payload
        .kind,
    ).toBe('internal');
    const withoutCapabilities = Object.fromEntries(
      Object.entries(canonicalResult()).filter(
        ([key]) => key !== 'capabilities',
      ),
    );
    expect(() =>
      acceptCanopyInitializeResult(withoutCapabilities, accept),
    ).toThrow(CanopyClientError);
    expect(() =>
      acceptCanopyInitializeResult(
        canonicalResult({}, { buildVersion: undefined }),
        accept,
      ),
    ).toThrow(CanopyClientError);
    expect(() => acceptCanopyInitializeResult('nope', accept)).toThrow(
      CanopyClientError,
    );
  });

  it('fails an unoffered or unadvertised version with a restart/update hint', () => {
    for (const result of [
      canonicalResult(
        { selectedProtocolVersion: 2 },
        { protocolVersions: [2] },
      ),
      canonicalResult({}, { protocolVersions: [3] }),
    ]) {
      const { payload } = failure(() =>
        acceptCanopyInitializeResult(result, accept),
      );
      expect(payload.kind).toBe('failed_precondition');
      expect(payload.code).toBe('core.runtime.invalidState');
      expect(payload.retry).toEqual({ kind: 'never' });
      expect(payload.message).toMatch(
        /restart the daemon or update this client/i,
      );
    }
  });

  it('adds the hint to a daemon mismatch and preserves other taxonomy', () => {
    const daemon = new CanopyClientError({
      kind: 'failed_precondition',
      message: 'Protocol version mismatch: no common version.',
      code: 'core.runtime.invalidState',
      retry: { kind: 'never' },
    });
    const hinted = toCanopyInitializeError(daemon, [1]);
    expect(hinted.payload).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.runtime.invalidState',
    });
    expect(hinted.message).toMatch(/client offers 1.*restart the daemon/i);
    expect(toCanopyInitializeError(hinted, [1])).toBe(hinted);
    const auth = new CanopyClientError({
      kind: 'unauthenticated',
      message: 'Bad token.',
      retry: { kind: 'never' },
    });
    expect(toCanopyInitializeError(auth, [1])).toBe(auth);
  });

  it('keeps the offered versions negotiable while bounding their diagnostics', () => {
    const many = Array.from({ length: 2_000 }, (_, index) => index + 1);
    const accepted = acceptCanopyInitializeResult(canonicalResult(), {
      protocolVersions: many,
      connectionId: 'c',
    });
    expect(accepted.identity.protocolVersion).toBe(1);
    const { payload } = failure(() =>
      acceptCanopyInitializeResult(
        canonicalResult({ selectedProtocolVersion: 3_000 }),
        { protocolVersions: many, connectionId: 'c' },
      ),
    );
    expect(payload).toMatchObject({
      kind: 'failed_precondition',
      code: 'core.runtime.invalidState',
      retry: { kind: 'never' },
    });
    expect(payload.message.length).toBeLessThanOrEqual(4_096);
    expect(payload.message).toMatch(/client offers 1, 2.*more/);
    expect(payload.message).toMatch(
      /restart the daemon or update this client/i,
    );
  });

  it('bounds the daemon-advertised versions when the selection is missing', () => {
    const advertised = Array.from({ length: 2_000 }, (_, index) => index + 10);
    const { payload } = failure(() =>
      acceptCanopyInitializeResult(
        canonicalResult({}, { protocolVersions: advertised }),
        accept,
      ),
    );
    expect(payload.kind).toBe('failed_precondition');
    expect(payload.message.length).toBeLessThanOrEqual(4_096);
    expect(payload.message).toMatch(/advertised 10, 11.*more/);
    expect(payload.message).toMatch(
      /restart the daemon or update this client/i,
    );
  });

  it('keeps the guidance when the daemon message fills the payload limit', () => {
    const full = new CanopyClientError({
      kind: 'failed_precondition',
      message: `Protocol version mismatch: ${'x'.repeat(4_096)}`.slice(
        0,
        4_096,
      ),
      code: 'core.runtime.invalidState',
      retry: { kind: 'never' },
    });
    const huge = Array.from({ length: 2_000 }, (_, index) => index + 1);
    for (const offers of [[1], huge]) {
      const hinted = toCanopyInitializeError(full, offers);
      expect(hinted.payload).toMatchObject({
        kind: 'failed_precondition',
        code: 'core.runtime.invalidState',
      });
      expect(hinted.message.length).toBeLessThanOrEqual(4_096);
      expect(hinted.message).toMatch(/^Protocol version mismatch: x/);
      expect(hinted.message).toMatch(/client offers 1.*restart the daemon/i);
    }
  });
});

describe('client errors', () => {
  it('decodes wire errors and fails malformed ones closed', () => {
    const payload = {
      kind: 'permission_denied',
      message: 'No.',
      retry: { kind: 'never' },
    } as const;
    const wire = { code: -32002, message: 'No.', data: payload };
    expect(decodeCanopyClientResponseError(wire).toJSON()).toEqual(payload);
    const mismatched = { ...wire, code: -32003 };
    expect(decodeCanopyClientResponseError(mismatched).payload.kind).toBe(
      'internal',
    );
    expect(decodeCanopyClientResponseError('boom').payload.kind).toBe(
      'internal',
    );
  });

  it('normalizes thrown values without admitting invalid payloads', () => {
    const typed = Object.assign(new Error('x'), {
      payload: { kind: 'not_found', message: 'gone', retry: { kind: 'never' } },
    });
    expect(toCanopyClientError(typed).payload.kind).toBe('not_found');
    const forged = Object.assign(new Error('forged'), {
      payload: { kind: 'bogus', message: 'x' },
    });
    expect(toCanopyClientError(forged).payload.kind).toBe('internal');
    const abort = new Error('aborted');
    abort.name = 'AbortError';
    expect(toCanopyClientError(abort).payload.kind).toBe('cancelled');
    expect(toCanopyClientError(undefined).message).toBe(
      'Canopy client failure.',
    );
    const longAbort = new Error('a'.repeat(5_000));
    longAbort.name = 'AbortError';
    const cancelled = toCanopyClientError(longAbort);
    expect(cancelled.payload.kind).toBe('cancelled');
    expect(cancelled.message).toHaveLength(4_096);
  });
});

describe('failure references a connection asked for (CAN-8606)', () => {
  const REFUSAL = {
    kind: 'unavailable',
    message: 'The lease is busy.',
    referenceId: 'ERR-0123ABCD',
    retry: { kind: 'never' },
  } as const;

  async function refused(capabilities: readonly string[]): Promise<unknown> {
    const core = new FakeLeaseCore();
    core.script('core.client.lease.acquire', REFUSAL);
    const { client: connection, server } = await createInMemoryFramedPair();
    core.serve(server);
    const client = await createCanopyClient({
      connection,
      clientName: 'reference-test',
      clientVersion: '1.0.0',
      clientCapabilities: capabilities,
      definitions: {
        queries: {},
        instructions: CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
    });
    try {
      return await client
        .instruction('core.client.lease.acquire', {
          clientInstanceId: 'reference-test:1',
          interfaceKind: 'desktop',
          label: 'Reference test',
          interactive: false,
          foreground: false,
          renewalIntervalMs: 15_000,
          _meta: { idempotencyKey: 'acquire-1' },
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    } finally {
      await client.close();
    }
  }

  it('keeps a refusal reference only on a connection that announced it decodes them', async () => {
    const asked = await refused([CORE_ERROR_REFERENCE_CAPABILITY]);
    expect(asked).toBeInstanceOf(CanopyClientError);
    expect((asked as CanopyClientError).payload).toEqual(REFUSAL);
    const unasked = await refused([]);
    expect(unasked).toBeInstanceOf(CanopyClientError);
    expect((unasked as CanopyClientError).payload).toEqual({
      kind: REFUSAL.kind,
      message: REFUSAL.message,
      retry: REFUSAL.retry,
    });
  });
});

describe('server proof a launcher asked for (CAN-5865 L10)', () => {
  const SPAWN_SECRET = Buffer.alloc(32, 9);
  const DATA_ROOT_HASH = 'a'.repeat(64);

  /** A launcher-side identity over the spawn secret, recording its calls. */
  function identity(overrides: Partial<CanopyServerIdentity> = {}): {
    readonly serverIdentity: CanopyServerIdentity;
    readonly sealed: unknown[][];
  } {
    const sealed: unknown[][] = [];
    return {
      sealed,
      serverIdentity: {
        challenge: () => randomBytes(32).toString('base64url'),
        verify: (connectionId, challenge, proof) =>
          proof ===
          createCanopyDaemonServerProof(
            SPAWN_SECRET,
            connectionId,
            DATA_ROOT_HASH,
            challenge,
          ),
        seal: (...args) => {
          sealed.push(args);
          return Promise.resolve('cvs1.sealed');
        },
        ...overrides,
      },
    };
  }

  /** A core that answers each challenge with `answer`'s proof, or none. */
  async function connect(
    serverIdentity: CanopyServerIdentity | undefined,
    answer: (connectionId: string, challenge: unknown) => unknown = (
      connectionId,
      challenge,
    ) =>
      typeof challenge === 'string'
        ? createCanopyDaemonServerProof(
            SPAWN_SECRET,
            connectionId,
            DATA_ROOT_HASH,
            challenge,
          )
        : undefined,
  ): Promise<{
    readonly client: CanopyClient;
    readonly sentClient: Record<string, unknown>;
  }> {
    const { client: connection, server } = await createInMemoryFramedPair();
    let sentClient: Record<string, unknown> = {};
    serveCanonicalCore(server, {
      'core.runtime.initialize': (params) => {
        const sent = params.client;
        sentClient =
          typeof sent === 'object' && sent !== null ? { ...sent } : {};
        const proof = answer(server.connectionId, sentClient.serverChallenge);
        const base = canonicalInitializeResult();
        return {
          ...base,
          authentication: {
            ...base.authentication,
            ...(proof !== undefined && { serverProof: proof }),
          },
        };
      },
    });
    const client = await createCanopyClient({
      connection,
      clientName: 'server-proof-test',
      clientVersion: '1.0.0',
      definitions: { queries: {}, instructions: {}, streams: {} },
      ...(serverIdentity && { serverIdentity }),
    });
    return { client, sentClient };
  }

  it('sends a challenge only with a server identity, and reads the proof as sent', () => {
    const base = {
      clientName: 'desktop',
      clientVersion: '1',
      protocolVersions: [1],
      clientCapabilities: [],
    };
    const challenge = 'c'.repeat(43);
    expect(
      buildCanopyInitializeParams({ ...base, serverChallenge: challenge })
        .client.serverChallenge,
    ).toBe(challenge);
    expect(buildCanopyInitializeParams(base).client).not.toHaveProperty(
      'serverChallenge',
    );
    const authentication = (serverProof: unknown): Record<string, unknown> =>
      canonicalResult({
        authentication: { required: true, methods: [], serverProof },
      });
    expect(
      acceptCanopyInitializeResult(authentication('proof-1'), accept)
        .serverProof,
    ).toBe('proof-1');
    expect(
      acceptCanopyInitializeResult(authentication(7), accept).serverProof,
    ).toBeNull();
    expect(
      acceptCanopyInitializeResult(canonicalResult(), accept).serverProof,
    ).toBeNull();
  });

  it('is proven only when the daemon answers this connection’s challenge with the spawn secret', async () => {
    const asked = identity();
    const { client, sentClient } = await connect(asked.serverIdentity);
    try {
      expect(sentClient.serverChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(client.serverProven).toBe(true);
      const material = new Uint8Array([1, 2, 3]);
      await expect(
        client.sealForProvenServer?.('family.mirror', 'f'.repeat(64), material),
      ).resolves.toBe('cvs1.sealed');
      expect(asked.sealed).toEqual([
        ['family.mirror', 'f'.repeat(64), material],
      ]);
    } finally {
      await client.close();
    }
  });

  it('stays unproven, and never seals, without an identity or a valid proof', async () => {
    const plain = await connect(undefined);
    expect(plain.sentClient).not.toHaveProperty('serverChallenge');
    expect(plain.client.serverProven).toBe(false);
    await expect(
      plain.client.sealForProvenServer?.(
        'family',
        'f'.repeat(64),
        Buffer.from('k'),
      ),
    ).rejects.toThrow('The daemon did not prove its spawn secret.');
    await plain.client.close();
    const answers: ((connectionId: string, challenge: unknown) => unknown)[] = [
      () => undefined,
      () => 42,
      (connectionId, challenge) =>
        createCanopyDaemonServerProof(
          Buffer.alloc(32, 1),
          connectionId,
          DATA_ROOT_HASH,
          String(challenge),
        ),
      (_connectionId, challenge) =>
        createCanopyDaemonServerProof(
          SPAWN_SECRET,
          'another-connection',
          DATA_ROOT_HASH,
          String(challenge),
        ),
      (connectionId) =>
        createCanopyDaemonServerProof(
          SPAWN_SECRET,
          connectionId,
          DATA_ROOT_HASH,
          randomBytes(32).toString('base64url'),
        ),
    ];
    for (const answer of answers) {
      const asked = identity();
      const { client } = await connect(asked.serverIdentity, answer);
      expect(client.serverProven).toBe(false);
      await expect(
        client.sealForProvenServer?.(
          'family',
          'f'.repeat(64),
          Buffer.from('k'),
        ),
      ).rejects.toThrow('The daemon did not prove its spawn secret.');
      expect(asked.sealed).toEqual([]);
      await client.close();
    }
  });

  it('leaves the connection ordinary and unproven when the identity fails', async () => {
    // Without a challenge sent, a proof the daemon offers anyway is never
    // checked, even by a verify that would accept it.
    const answersAnyway = (connectionId: string): string =>
      createCanopyDaemonServerProof(
        SPAWN_SECRET,
        connectionId,
        DATA_ROOT_HASH,
        'unsent',
      );
    const failing: Partial<CanopyServerIdentity>[] = [
      {
        challenge: () => {
          throw new Error('rotated');
        },
        verify: () => true,
      },
      { challenge: () => 'too-short', verify: () => true },
      {
        verify: () => {
          throw new Error('rotated');
        },
      },
    ];
    for (const overrides of failing) {
      const asked = identity(overrides);
      const { client, sentClient } = await connect(
        asked.serverIdentity,
        overrides.challenge ? answersAnyway : undefined,
      );
      expect(client.serverProven).toBe(false);
      if (overrides.challenge)
        expect(sentClient).not.toHaveProperty('serverChallenge');
      await expect(
        client.sealForProvenServer?.(
          'family',
          'f'.repeat(64),
          Buffer.from('k'),
        ),
      ).rejects.toThrow('The daemon did not prove its spawn secret.');
      expect(asked.sealed).toEqual([]);
      await client.close();
    }
  });
});

const LIST = 'worker.git.branch.list';
const params = {
  scope: { workspaceId: 'workspace-1' },
  repository: { kind: 'reference' },
} as const;
const answer = {
  branches: [],
  defaultBranch: null,
  defaultBranchSource: null,
};

/**
 * CAN-9912: a revision-2 core that answers each branch list only when the
 * test releases it, as a live connection whose handler is still draining.
 */
async function silentCore(): Promise<{
  client: CanopyClient<typeof WORKER_GIT_QUERY_DEFINITIONS>;
  held: Array<(value: unknown) => void>;
}> {
  const held: Array<(value: unknown) => void> = [];
  const { client: connection, server } = await createInMemoryFramedPair();
  serveCanonicalCore(
    server,
    {
      [LIST]: () => new Promise((resolve) => held.push(resolve)),
    },
    {
      initialize: canonicalInitializeResult({
        capabilities: {
          operations: [LIST],
          events: [],
          streams: [],
          schemaRevisions: { [LIST]: WORKER_GIT_BRANCH_LIST_SCHEMA_REVISION },
        },
      }),
    },
  );
  const client = await createCanopyClient({
    connection,
    clientName: 'branch-list-cancel-test',
    clientVersion: '1.0.0',
    definitions: {
      queries: WORKER_GIT_QUERY_DEFINITIONS,
      instructions: {},
      streams: {},
    },
  });
  return { client, held };
}

function settledFlag(promise: Promise<unknown>): () => boolean {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  return () => settled;
}

const later = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

describe('CAN-9912 revision-2 branch-list cancellation stays bounded', () => {
  it('waits for the core after a cancel, but no longer than the deadline, and a late answer harms no sibling', async () => {
    const { client, held } = await silentCore();
    try {
      const controller = new AbortController();
      const deadlineAt = new Date(Date.now() + 400).toISOString();
      const pending = client.query(LIST, params, {
        signal: controller.signal,
        metadata: { deadlineAt },
      });
      const settled = settledFlag(pending);
      while (held.length === 0) await later(5);
      controller.abort();
      // The core has not answered: the cancel waits for it.
      await later(40);
      expect(settled()).toBe(false);
      // The deadline still bounds that wait on a live, silent connection.
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      // Its late answer is retired as abandoned, not taken as a protocol fault.
      held[0]?.(answer);
      const sibling = client.query(LIST, params);
      while (held.length < 2) await later(5);
      held[1]?.(answer);
      await expect(sibling).resolves.toEqual(answer);
    } finally {
      await client.close();
    }
  });

  it('settles at its own deadline on a silent live connection, and a late answer harms no sibling', async () => {
    const { client, held } = await silentCore();
    try {
      const startedAt = Date.now();
      const pending = client.query(LIST, params, {
        metadata: { deadlineAt: new Date(startedAt + 300).toISOString() },
      });
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'deadline_exceeded' },
      });
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      // It reached the core, which is still silent: the deadline settled it.
      for (let tries = 0; tries < 100 && held.length === 0; tries += 1)
        await later(5);
      expect(held).toHaveLength(1);
      held[0]?.(answer);
      const sibling = client.query(LIST, params);
      while (held.length < 2) await later(5);
      held[1]?.(answer);
      await expect(sibling).resolves.toEqual(answer);
    } finally {
      await client.close();
    }
  });

  it('settles a cancel as soon as the core answers it, before the deadline', async () => {
    const { client, held } = await silentCore();
    try {
      const controller = new AbortController();
      const pending = client.query(LIST, params, {
        signal: controller.signal,
        metadata: { deadlineAt: new Date(Date.now() + 60_000).toISOString() },
      });
      const settled = settledFlag(pending);
      while (held.length === 0) await later(5);
      controller.abort();
      await later(20);
      expect(settled()).toBe(false);
      held[0]?.(answer);
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
    } finally {
      await client.close();
    }
  });
});

const SEARCH = 'core.chat.transcript.search';
const SEARCH_DEFINITIONS = {
  [SEARCH]: CORE_QUERY_DEFINITIONS[SEARCH],
} as const;
const searchParams = {
  scope: { workspaceId: 'ws-1', worktreeId: 'wt-1', chatId: 'chat-1' },
  query: 'needle',
} as const;
const searchAnswer = { matches: [], totalCount: 0 };

/**
 * CAN-9199: a core that serves transcript search at `revision` (none for
 * revision 1), holds every search until the test answers it, and records the
 * notifications the client sends.
 */
async function searchCore(revision?: number): Promise<{
  client: CanopyClient<typeof SEARCH_DEFINITIONS>;
  notifications: Array<{ method: string; params: unknown }>;
  held: Array<(result: unknown) => Promise<void>>;
}> {
  const { client: connection, server } = await createInMemoryFramedPair();
  const notifications: Array<{ method: string; params: unknown }> = [];
  const held: Array<(result: unknown) => Promise<void>> = [];
  void (async (): Promise<void> => {
    for (;;) {
      const message = await server.receive().catch(() => null);
      if (!message) return;
      if (!('method' in message)) continue;
      if (!('id' in message)) {
        notifications.push({ method: message.method, params: message.params });
        continue;
      }
      const { id } = message;
      if (message.method === 'core.runtime.initialize') {
        await server.send({
          jsonrpc: '2.0',
          id,
          result: canonicalInitializeResult({
            capabilities: {
              operations: [SEARCH],
              events: [],
              streams: [],
              ...(revision === undefined
                ? {}
                : { schemaRevisions: { [SEARCH]: revision } }),
            },
          }),
        });
        continue;
      }
      held.push((result) => server.send({ jsonrpc: '2.0', id, result }));
    }
  })();
  const client = await createCanopyClient({
    connection,
    clientName: 'search-cancel-test',
    clientVersion: '1.0.0',
    definitions: { queries: SEARCH_DEFINITIONS, instructions: {}, streams: {} },
  });
  return { client, notifications, held };
}

describe('CAN-9199 revision-2 transcript search cancellation', () => {
  it('settles at once on abort, tells the core to stop, and a late answer harms no sibling', async () => {
    const { client, notifications, held } = await searchCore(
      CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
    );
    try {
      const controller = new AbortController();
      const pending = client.query(SEARCH, searchParams, {
        signal: controller.signal,
        metadata: { deadlineAt: new Date(Date.now() + 60_000).toISOString() },
      });
      while (held.length === 0) await later(5);
      controller.abort();
      // A read has no writes to drain: no wait for the core.
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      for (let tries = 0; tries < 100 && notifications.length === 0; tries += 1)
        await later(5);
      expect(notifications).toEqual([
        {
          method: CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL,
          params: { requestId: expect.anything() as unknown },
        },
      ]);
      await held[0]?.(searchAnswer);
      const sibling = client.query(SEARCH, searchParams);
      while (held.length < 2) await later(5);
      await held[1]?.(searchAnswer);
      await expect(sibling).resolves.toEqual(searchAnswer);
      expect(notifications).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  it('keeps the local abandon and sends no cancel to a revision-1 core', async () => {
    const { client, notifications, held } = await searchCore();
    try {
      const controller = new AbortController();
      const pending = client.query(SEARCH, searchParams, {
        signal: controller.signal,
      });
      while (held.length === 0) await later(5);
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
      await later(30);
      expect(notifications).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it('tells the core to stop when the deadline settles a search', async () => {
    const { client, notifications, held } = await searchCore(
      CORE_CHAT_TRANSCRIPT_SEARCH_SCHEMA_REVISION,
    );
    try {
      const pending = client.query(SEARCH, searchParams, {
        metadata: { deadlineAt: new Date(Date.now() + 200).toISOString() },
      });
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'deadline_exceeded' },
      });
      for (let tries = 0; tries < 100 && notifications.length === 0; tries += 1)
        await later(5);
      expect(held).toHaveLength(1);
      expect(notifications.map(({ method }) => method)).toEqual([
        CORE_CHAT_TRANSCRIPT_SEARCH_CANCEL,
      ]);
    } finally {
      await client.close();
    }
  });
});

const ROLLBACK = 'core.workspace.item.rollbackPromoted';
const rollbackParams: CoreWorkspaceItemRollbackPromotedParams = {
  workspaceId: 'ws-1',
  receipts: [],
};
const rollbackAnswer = { removed: [], kept: [] };

/**
 * CAN-9912: a core serving the Cowork rollback that holds each call, as a
 * handler paused after capture, until the test answers or drops the socket.
 */
async function rollbackCore(): Promise<{
  client: CanopyClient<
    Record<never, never>,
    typeof CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS
  >;
  cancels: unknown[];
  held: Array<(result: unknown) => Promise<void>>;
  drop: () => void;
}> {
  const { client: connection, server } = await createInMemoryFramedPair();
  const cancels: unknown[] = [];
  const held: Array<(result: unknown) => Promise<void>> = [];
  void (async (): Promise<void> => {
    for (;;) {
      const message = await server.receive().catch(() => null);
      if (!message) return;
      if (!('method' in message)) continue;
      if (!('id' in message)) {
        if (message.method === CORE_WORKSPACE_ITEM_ROLLBACK_PROMOTED_CANCEL)
          cancels.push(message.params);
        continue;
      }
      const { id } = message;
      if (message.method === 'core.runtime.initialize') {
        await server.send({
          jsonrpc: '2.0',
          id,
          result: canonicalInitializeResult({
            capabilities: { operations: [ROLLBACK], events: [], streams: [] },
          }),
        });
        continue;
      }
      held.push((result) => server.send({ jsonrpc: '2.0', id, result }));
    }
  })();
  const client = await createCanopyClient({
    connection,
    clientName: 'rollback-drain-test',
    clientVersion: '1.0.0',
    definitions: {
      queries: {},
      instructions: CORE_WORKSPACE_ITEM_ROLLBACK_INSTRUCTIONS,
      streams: {},
    },
  });
  return { client, cancels, held, drop: () => server.close() };
}

describe('CAN-9912 rollbackPromoted cancel drain reports only what the core confirmed', () => {
  async function abortedDrain(deadlineMs = 60_000): Promise<
    Awaited<ReturnType<typeof rollbackCore>> & {
      pending: Promise<CoreWorkspaceItemRollbackPromotedResult>;
    }
  > {
    const core = await rollbackCore();
    const controller = new AbortController();
    const pending = core.client.instruction(ROLLBACK, rollbackParams, {
      signal: controller.signal,
      metadata: {
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      },
    });
    const settled = settledFlag(pending);
    while (core.held.length === 0) await later(5);
    controller.abort();
    while (core.cancels.length === 0) await later(5);
    await later(20);
    // The handler is paused after capture: the drain waits for its answer.
    expect(settled()).toBe(false);
    return { ...core, pending };
  }

  it('settles as cancelled once the core answers the drained id', async () => {
    const { client, held, pending } = await abortedDrain();
    try {
      await held[0]?.(rollbackAnswer);
      await expect(pending).rejects.toMatchObject({
        payload: { kind: 'cancelled' },
      });
    } finally {
      await client.close();
    }
  });

  it('reports outcome unknown, never cancelled, when the socket drops during the drain', async () => {
    const { client, pending, drop } = await abortedDrain();
    try {
      drop();
      const error = await pending.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(error).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
    } finally {
      await client.close();
    }
  });

  it('reports outcome unknown, never cancelled, when the deadline ends the drain', async () => {
    const { client, held, pending } = await abortedDrain(400);
    try {
      const error = await pending.then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(CanopyOutcomeUnknownError);
      expect(error).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      // The late answer is retired as abandoned and harms no sibling.
      await held[0]?.(rollbackAnswer);
      const sibling = client.instruction(ROLLBACK, rollbackParams);
      while (held.length < 2) await later(5);
      await held[1]?.(rollbackAnswer);
      await expect(sibling).resolves.toEqual(rollbackAnswer);
    } finally {
      await client.close();
    }
  });
});
