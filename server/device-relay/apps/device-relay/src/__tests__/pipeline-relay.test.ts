import tokenVectors from '../../../../packages/protocol/src/pipeline-relay/fixtures/token-vectors.json';
import {
  PIPELINE_RELAY_ACCEPT_METHOD,
  PIPELINE_RELAY_ATTACHED_METHOD,
  PIPELINE_RELAY_REFUSE_METHOD,
  PipelineRelayAttachedSchema,
  PIPELINE_RELAY_CLOSE_CODES,
  PIPELINE_RELAY_CORE_PATH,
  PIPELINE_RELAY_DETACHED_METHOD,
  PIPELINE_RELAY_RUNNER_PATH,
  PipelineRelayTokenClaimsSchema,
  pipelineRelaySubprotocols,
} from '@canopy/protocol/pipeline-relay';
import { WebSocket } from 'ws';

import {
  createPipelineRelayServer,
  type PipelineRelayServer,
  type PipelineRelayServerOptions,
} from '../pipeline/server';
import {
  signPipelineRelayToken,
  verifyPipelineRelayToken,
} from '../pipeline/token';
import { createMemoryLogger, delay } from '../testing/relay-test-client';

const SECRET = 'pipeline-relay-test-secret-0123456789abcdef';
const DELEGATION = '0d6c3c58-5c0e-4a51-9a51-7f2a7c1b2e01';
const OTHER_DELEGATION = '0d6c3c58-5c0e-4a51-9a51-7f2a7c1b2e02';
const CREDENTIAL = (epoch: number): string =>
  `9b1f6a33-0000-4000-8000-${String(epoch).padStart(12, '0')}`;
const WAIT_MS = 3_000;

const servers: PipelineRelayServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) await server.close();
});

async function startRelay(
  overrides: Partial<PipelineRelayServerOptions> = {},
): Promise<PipelineRelayServer> {
  const server = await createPipelineRelayServer({
    port: 0,
    host: '127.0.0.1',
    tokenSecret: SECRET,
    logger: createMemoryLogger(),
    shutdownGraceMs: 200,
    ...overrides,
  });
  servers.push(server);
  return server;
}

type Role = 'runner' | 'core';
function tokenOf(
  role: Role,
  leaseEpoch = 1,
  delegationId = DELEGATION,
  secret = SECRET,
): string {
  const claims = {
    v: 1,
    delegationId,
    leaseEpoch,
    expiresAt: Date.now() + 60_000,
  } as const;
  return signPipelineRelayToken(
    role === 'core'
      ? { ...claims, role }
      : { ...claims, role, credentialId: CREDENTIAL(leaseEpoch) },
    secret,
  );
}

interface TestLeg {
  readonly socket: WebSocket;
  readonly closed: Promise<number>;
  readonly queue: string[];
  send(message: unknown): void;
  next(): Promise<unknown>;
}

function connect(
  port: number,
  path: string,
  token?: string,
): Promise<TestLeg | number> {
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}${path}`,
    token === undefined ? [] : pipelineRelaySubprotocols(token),
  );
  sockets.push(socket);
  socket.on('error', () => undefined);
  const queue: string[] = [];
  socket.on('message', (data: Buffer) => queue.push(data.toString('utf8')));
  const leg: TestLeg = {
    socket,
    queue,
    closed: new Promise((resolve) => socket.on('close', resolve)),
    send: (message) => socket.send(JSON.stringify(message)),
    next: async () => {
      const deadline = Date.now() + WAIT_MS;
      while (queue.length === 0) {
        if (Date.now() > deadline) throw new Error('No message in time.');
        await delay(2);
      }
      const message: unknown = JSON.parse(queue.shift() ?? '');
      return message;
    },
  };
  return new Promise((resolve) => {
    socket.once('unexpected-response', (_request, response) =>
      resolve(response.statusCode ?? 0),
    );
    socket.once('open', () => resolve(leg));
  });
}

const PATHS = {
  runner: PIPELINE_RELAY_RUNNER_PATH,
  core: PIPELINE_RELAY_CORE_PATH,
};
async function join(
  { port }: PipelineRelayServer,
  role: Role,
  epoch = 1,
  delegationId = DELEGATION,
): Promise<TestLeg> {
  const token = tokenOf(role, epoch, delegationId);
  const leg = await connect(port, PATHS[role], token);
  if (typeof leg === 'number') throw new Error(`Refused with ${String(leg)}`);
  return leg;
}
const refusal = (
  { port }: PipelineRelayServer,
  role: Role,
  epoch = 1,
): Promise<TestLeg | number> =>
  connect(port, PATHS[role], tokenOf(role, epoch));

const frame = (tag: string): Record<string, unknown> => ({
  v: 1,
  t: 'data',
  seq: 0,
  ct: Buffer.from(tag.padEnd(16, '.'), 'utf8').toString('base64url'),
});
const control = (method: string, params: object): object => ({
  jsonrpc: '2.0',
  method,
  params,
});

async function attachedTo(core: TestLeg, epoch = 1): Promise<string> {
  const notice = PipelineRelayAttachedSchema.parse(await core.next());
  expect(notice.params).toMatchObject({
    credentialId: CREDENTIAL(epoch),
    leaseEpoch: epoch,
  });
  return notice.params.attachmentId;
}
async function accept(core: TestLeg, epoch = 1): Promise<string> {
  const attachmentId = await attachedTo(core, epoch);
  core.send(control(PIPELINE_RELAY_ACCEPT_METHOD, { attachmentId }));
  return attachmentId;
}
async function pair(
  relay: PipelineRelayServer,
  epoch = 1,
  delegationId = DELEGATION,
): Promise<{ runner: TestLeg; core: TestLeg; attachmentId: string }> {
  const runner = await join(relay, 'runner', epoch, delegationId);
  const core = await join(relay, 'core', epoch, delegationId);
  return { runner, core, attachmentId: await accept(core, epoch) };
}
async function delivers(
  from: TestLeg,
  to: TestLeg,
  tag: string,
): Promise<void> {
  from.send(frame(tag));
  expect(await to.next()).toEqual(frame(tag));
}

it('signs the shared token vectors, and refuses forged, expired and malformed ones', () => {
  for (const { claims: raw, secret, token } of tokenVectors) {
    const claims = PipelineRelayTokenClaimsSchema.parse(raw);
    expect(signPipelineRelayToken(claims, secret)).toBe(token);
    expect(verifyPipelineRelayToken(token, secret, 0)).toEqual({
      ok: true,
      claims,
    });
  }
  const [{ token, secret }] = tokenVectors;
  for (const [given, key, now, reason] of [
    [token, 'another-secret', 0, 'bad_signature'],
    [token, secret, 1_800_000_000_000, 'expired'],
    ['one.two.three', secret, 0, 'malformed'],
  ] as const)
    expect(verifyPipelineRelayToken(given, key, now)).toEqual({
      ok: false,
      reason,
    });
});

describe('the pipeline relay', () => {
  it('lets a leg in only with a token for its path’s role', async () => {
    const { port } = await startRelay();
    const forged = tokenOf('runner', 1, DELEGATION, 'x'.repeat(40));
    for (const [path, token, status] of [
      [PATHS.runner, undefined, 400],
      [PATHS.runner, forged, 401],
      [PATHS.runner, tokenOf('core'), 401],
      [PATHS.core, tokenOf('runner'), 401],
      ['/v1/connect', tokenOf('core'), 404],
    ] as const)
      expect([path, await connect(port, path, token)]).toEqual([path, status]);
  });

  it('forwards messages unchanged both ways, and only within a delegation', async () => {
    const relay = await startRelay();
    const other = await join(relay, 'runner', 1, OTHER_DELEGATION);
    const { runner, core } = await pair(relay);
    await delivers(core, runner, 'request');
    await delivers(runner, core, 'reply');
    const pong = new Promise((resolve) => runner.socket.once('pong', resolve));
    runner.socket.ping(Buffer.from('are-you-there'));
    expect(String(await pong)).toBe('are-you-there');
    expect([runner.queue, other.queue]).toEqual([[], []]);
  });

  const request = { jsonrpc: '2.0', id: 'x', method: 'm', params: {} };
  const posing = control(PIPELINE_RELAY_ATTACHED_METHOD, {
    credentialId: CREDENTIAL(9),
    leaseEpoch: 1,
  });
  it.each<[string, Role, unknown, boolean]>([
    ['a plaintext request', 'core', request, false],
    ['a plaintext reply', 'runner', { ...request, result: {} }, false],
    ['a runner posing as the relay', 'runner', posing, false],
    ['a batch', 'core', [request], false],
    ['a binary message', 'runner', {}, true],
  ])(
    'closes the sender of %s and forwards nothing',
    async (_, role, message, binary) => {
      const legs = await pair(await startRelay());
      legs[role].socket.send(JSON.stringify(message), { binary });
      expect(await legs[role].closed).toBe(
        PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
      );
      await delay(50);
      expect(legs.runner.queue).toEqual([]);
      expect(legs.core.queue.join()).not.toContain('"id"');
      expect(legs.core.queue.join()).not.toContain(CREDENTIAL(9));
    },
  );

  it('tells the core when its runner leaves and comes back', async () => {
    const relay = await startRelay();
    const { runner, core, attachmentId } = await pair(relay);
    runner.socket.close();
    expect(await core.next()).toEqual(
      control(PIPELINE_RELAY_DETACHED_METHOD, {
        credentialId: CREDENTIAL(1),
        leaseEpoch: 1,
        attachmentId,
      }),
    );
    core.send(frame('lost'));
    await delay(50);
    const again = await join(relay, 'runner');
    expect(await accept(core)).not.toBe(attachmentId);
    await delivers(core, again, 'kept');
  });

  it('closes the legs of an older lease when a newer one connects', async () => {
    const relay = await startRelay();
    const old = await pair(relay);
    const runner = await join(relay, 'runner', 2);
    for (const leg of [old.runner, old.core])
      expect(await leg.closed).toBe(PIPELINE_RELAY_CLOSE_CODES.superseded);
    for (const role of ['runner', 'core'] as const)
      expect(await refusal(relay, role)).toBe(409);
    const core = await join(relay, 'core', 2);
    await accept(core, 2);
    await delivers(core, runner, 'new lease');
  });

  it('replaces a core that reconnects, but never an accepted runner', async () => {
    const relay = await startRelay();
    const { runner, core: first } = await pair(relay);
    const core = await join(relay, 'core');
    expect(await first.closed).toBe(PIPELINE_RELAY_CLOSE_CODES.replaced);
    await accept(core);
    await delivers(runner, core, 'to the new core');
    expect(await refusal(relay, 'runner')).toBe(409);
    await delivers(core, runner, 'still the first');
  });

  it('forwards nothing until the core accepts the runner, and closes one it refuses', async () => {
    const relay = await startRelay();
    const refused = await join(relay, 'runner');
    const core = await join(relay, 'core');
    const attachmentId = await attachedTo(core);
    core.send(frame('early'));
    refused.send(frame('unasked'));
    await delay(50);
    expect([refused.queue, core.queue]).toEqual([[], []]);
    core.send(control(PIPELINE_RELAY_REFUSE_METHOD, { attachmentId }));
    expect(await refused.closed).toBe(PIPELINE_RELAY_CLOSE_CODES.unauthorized);
    expect(await core.next()).toMatchObject({
      method: PIPELINE_RELAY_DETACHED_METHOD,
      params: { attachmentId },
    });
    const next = await join(relay, 'runner');
    await accept(core);
    await delivers(core, next, 'accepted');
  });

  it('ends a burst of runner replacements with the core told of the last one', async () => {
    const relay = await startRelay({
      socketHighWaterBytes: 1,
      maxLegsPerDelegation: 16,
    });
    const core = await join(relay, 'core');
    const runners = await Promise.all(
      Array.from({ length: 10 }, () => join(relay, 'runner')),
    );
    await delay(200);
    const open = runners.filter(
      ({ socket }) => socket.readyState === WebSocket.OPEN,
    );
    expect(open).toHaveLength(1);
    expect(core.queue.length).toBeLessThanOrEqual(20);
    core.queue.splice(0, core.queue.length - 1);
    await accept(core);
    await delivers(core, open[0], 'last');
  });

  it('holds back senders at its memory budget and loses no message', async () => {
    const megabyte = 1024 * 1024;
    const relay = await startRelay({
      socketHighWaterBytes: 64 * megabyte,
      maxQueuedBytes: 2 * megabyte,
    });
    const pairs = [await pair(relay), await pair(relay, 1, OTHER_DELEGATION)];
    for (const { runner } of pairs) runner.socket.pause();
    for (let seq = 0; seq < 24; seq += 1)
      for (const { core } of pairs)
        core.send({ ...frame(''), seq, ct: 'A'.repeat(megabyte) });
    await delay(500);
    expect(relay.queuedBytes()).toBeLessThanOrEqual(
      2 * megabyte + 2 * (megabyte + 1024),
    );
    for (const { runner } of pairs) runner.socket.resume();
    for (const { runner } of pairs)
      for (let seq = 0; seq < 24; seq += 1)
        expect(await runner.next()).toMatchObject({ seq });
  });

  it('bounds the legs of a delegation and ends one that never finishes its close', async () => {
    const relay = await startRelay({
      closeGraceMs: 150,
      maxLegsPerDelegation: 2,
    });
    const stuck = await join(relay, 'runner');
    stuck.socket.pause();
    await join(relay, 'runner');
    expect(await refusal(relay, 'core')).toBe(429);
    await delay(300);
    await attachedTo(await join(relay, 'core'));
  });

  it('closes every leg when it shuts down', async () => {
    const relay = await startRelay();
    const runner = await join(relay, 'runner');
    await relay.close();
    expect(await runner.closed).toBe(PIPELINE_RELAY_CLOSE_CODES.shuttingDown);
  });
});
