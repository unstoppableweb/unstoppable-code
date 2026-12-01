// CAN-6170 (cloud pipelines CP-20): the pipeline relay between a cloud
// runner and the web core, with real `ws` clients against a server on an
// ephemeral port.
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
const legs: TestLeg[] = [];

afterEach(async () => {
  for (const leg of legs.splice(0)) leg.socket.terminate();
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

function runnerToken(
  epoch: number,
  delegationId = DELEGATION,
  secret = SECRET,
): string {
  return signPipelineRelayToken(
    {
      v: 1,
      role: 'runner',
      delegationId,
      leaseEpoch: epoch,
      credentialId: CREDENTIAL(epoch),
      expiresAt: Date.now() + 60_000,
    },
    secret,
  );
}

function coreToken(epoch: number, delegationId = DELEGATION): string {
  return signPipelineRelayToken(
    {
      v: 1,
      role: 'core',
      delegationId,
      leaseEpoch: epoch,
      expiresAt: Date.now() + 60_000,
    },
    SECRET,
  );
}

class UpgradeRefused extends Error {
  constructor(readonly status: number) {
    super(`Upgrade refused with ${String(status)}`);
  }
}

/** One relay leg as a test drives it: its text messages, in order. */
class TestLeg {
  private readonly queue: string[] = [];
  private readonly waiters: Array<(message: string) => void> = [];
  readonly closed: Promise<{ code: number; reason: string }>;

  private constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');
      const waiter = this.waiters.shift();
      if (waiter) waiter(text);
      else this.queue.push(text);
    });
    this.closed = new Promise((resolve) => {
      socket.on('close', (code, reason) =>
        resolve({ code, reason: reason.toString('utf8') }),
      );
    });
  }

  static open(
    port: number,
    path: string,
    protocols: string[],
  ): Promise<TestLeg> {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols);
    socket.on('error', () => undefined);
    return new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) =>
        reject(new UpgradeRefused(response.statusCode ?? 0)),
      );
      socket.once('open', () => {
        const leg = new TestLeg(socket);
        legs.push(leg);
        resolve(leg);
      });
    });
  }

  static runner(port: number, token: string): Promise<TestLeg> {
    return TestLeg.open(
      port,
      PIPELINE_RELAY_RUNNER_PATH,
      pipelineRelaySubprotocols(token),
    );
  }

  static core(port: number, token: string): Promise<TestLeg> {
    return TestLeg.open(
      port,
      PIPELINE_RELAY_CORE_PATH,
      pipelineRelaySubprotocols(token),
    );
  }

  send(message: unknown): void {
    this.socket.send(
      typeof message === 'string' ? message : JSON.stringify(message),
    );
  }

  next(): Promise<string> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('No message in time.')),
        WAIT_MS,
      );
      this.waiters.push((message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  async nextJson(): Promise<unknown> {
    return JSON.parse(await this.next());
  }

  pending(): number {
    return this.queue.length;
  }
}

async function statusOf(promise: Promise<TestLeg>): Promise<number> {
  try {
    await promise;
    return 101;
  } catch (error) {
    if (error instanceof UpgradeRefused) return error.status;
    throw error;
  }
}

/**
 * A session frame tagged for a test: the relay forwards nothing else, and
 * never reads its ciphertext.
 */
const frame = (tag: string): Record<string, unknown> => ({
  v: 1,
  t: 'data',
  seq: 0,
  ct: Buffer.from(tag.padEnd(16, '.'), 'utf8').toString('base64url'),
});

/** Any attachment id: the relay mints one per runner leg. */
const ANY_ATTACHMENT: unknown = expect.any(String);

const attached = (epoch: number): unknown => ({
  jsonrpc: '2.0',
  method: PIPELINE_RELAY_ATTACHED_METHOD,
  params: {
    credentialId: CREDENTIAL(epoch),
    leaseEpoch: epoch,
    attachmentId: ANY_ATTACHMENT,
  },
});

const attachmentOf = (notice: unknown): string => {
  const parsed = PipelineRelayAttachedSchema.safeParse(notice);
  if (!parsed.success) throw new Error('Not an attached notice.');
  return parsed.data.params.attachmentId;
};

/** Reads the core's attached notice and accepts the runner, as the web core does. */
async function acceptNext(core: TestLeg, epoch: number): Promise<string> {
  const notice = await core.nextJson();
  expect(notice).toEqual(attached(epoch));
  const attachmentId = attachmentOf(notice);
  core.send({
    jsonrpc: '2.0',
    method: PIPELINE_RELAY_ACCEPT_METHOD,
    params: { attachmentId },
  });
  return attachmentId;
}

describe('pipeline relay tokens', () => {
  it('signs and verifies the shared vectors byte for byte', () => {
    for (const vector of tokenVectors) {
      const claims = PipelineRelayTokenClaimsSchema.parse(vector.claims);
      expect(signPipelineRelayToken(claims, vector.secret)).toBe(vector.token);
      expect(verifyPipelineRelayToken(vector.token, vector.secret, 0)).toEqual({
        ok: true,
        claims,
      });
    }
  });

  it('refuses a forged, expired or malformed token', () => {
    const [vector] = tokenVectors;
    expect(verifyPipelineRelayToken(vector.token, 'another-secret', 0)).toEqual(
      { ok: false, reason: 'bad_signature' },
    );
    expect(
      verifyPipelineRelayToken(vector.token, vector.secret, 1_800_000_000_000),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(verifyPipelineRelayToken('one.two.three', vector.secret, 0)).toEqual(
      { ok: false, reason: 'malformed' },
    );
  });
});

describe('the pipeline relay', () => {
  it('authenticates every leg before the upgrade, for its path’s role', async () => {
    const { port } = await startRelay();
    await expect(
      statusOf(TestLeg.open(port, PIPELINE_RELAY_RUNNER_PATH, [])),
    ).resolves.toBe(400);
    await expect(
      statusOf(
        TestLeg.runner(port, runnerToken(1, DELEGATION, 'x'.repeat(40))),
      ),
    ).resolves.toBe(401);
    // A core token on the runner path, and a runner token on the core path.
    await expect(statusOf(TestLeg.runner(port, coreToken(1)))).resolves.toBe(
      401,
    );
    await expect(statusOf(TestLeg.core(port, runnerToken(1)))).resolves.toBe(
      401,
    );
    await expect(
      statusOf(
        TestLeg.open(
          port,
          '/v1/connect',
          pipelineRelaySubprotocols(coreToken(1)),
        ),
      ),
    ).resolves.toBe(404);
  });

  it('pairs a runner and a core of one epoch and forwards each message unchanged', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    // The core learns which credential attached; the runner hears nothing.
    await acceptNext(core, 1);

    const request = JSON.stringify(frame('request-1'));
    core.send(request);
    await expect(runner.next()).resolves.toBe(request);
    const reply = JSON.stringify(frame('reply-1'));
    runner.send(reply);
    await expect(core.next()).resolves.toBe(reply);
    expect(runner.pending()).toBe(0);
  });

  it('keeps delegations apart', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const otherRunner = await TestLeg.runner(
      port,
      runnerToken(1, OTHER_DELEGATION),
    );
    const core = await TestLeg.core(port, coreToken(1));
    await acceptNext(core, 1);
    core.send(frame('a'));
    await runner.next();
    await delay(50);
    expect(otherRunner.pending()).toBe(0);
  });

  it('refuses a plaintext envelope from either leg, and never forwards it', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    await acceptNext(core, 1);
    core.send({
      jsonrpc: '2.0',
      id: 'x',
      method: 'worker.pipeline.execution.start',
      params: { executionId: 'run', _execution: { childEnvironment: {} } },
    });
    await expect(core.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
    });
    await delay(50);
    expect(runner.pending()).toBe(0);
    runner.send({ jsonrpc: '2.0', id: 'x', result: {} });
    await expect(runner.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
    });
  });

  it('refuses a runner message posing as the relay, and anything not one JSON object', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    await core.next();
    runner.send({
      jsonrpc: '2.0',
      method: PIPELINE_RELAY_ATTACHED_METHOD,
      params: { credentialId: CREDENTIAL(9), leaseEpoch: 1 },
    });
    await expect(runner.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
    });
    // The runner left: the core is told, and keeps its leg.
    await expect(core.nextJson()).resolves.toMatchObject({
      method: PIPELINE_RELAY_DETACHED_METHOD,
    });

    const batch = await TestLeg.core(port, coreToken(1, OTHER_DELEGATION));
    batch.send('[{"jsonrpc":"2.0","method":"m"}]');
    await expect(batch.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
    });
    const binary = await TestLeg.runner(port, runnerToken(1, OTHER_DELEGATION));
    binary.socket.send(Buffer.from('{}'), { binary: true });
    await expect(binary.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.invalidMessage,
    });
  });

  it('tells the core when its runner leaves and comes back, and keeps the core leg', async () => {
    const { port } = await startRelay();
    const first = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    const attachmentId = await acceptNext(core, 1);
    first.socket.close();
    await expect(core.nextJson()).resolves.toEqual({
      jsonrpc: '2.0',
      method: PIPELINE_RELAY_DETACHED_METHOD,
      params: { credentialId: CREDENTIAL(1), leaseEpoch: 1, attachmentId },
    });

    // A message while no runner is attached goes nowhere, later or now.
    core.send(frame('lost'));
    await delay(50);
    const again = await TestLeg.runner(port, runnerToken(1));
    // A reconnect is a new attachment, accepted again.
    expect(await acceptNext(core, 1)).not.toBe(attachmentId);
    core.send(frame('kept'));
    await expect(again.nextJson()).resolves.toEqual(frame('kept'));
  });

  it('closes legs of an older epoch when a newer one connects, and refuses older ones', async () => {
    const { port } = await startRelay();
    const oldRunner = await TestLeg.runner(port, runnerToken(1));
    const oldCore = await TestLeg.core(port, coreToken(1));
    await oldCore.next();

    const newRunner = await TestLeg.runner(port, runnerToken(2));
    await expect(oldRunner.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.superseded,
    });
    await expect(oldCore.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.superseded,
    });
    // The older epoch cannot come back.
    await expect(statusOf(TestLeg.runner(port, runnerToken(1)))).resolves.toBe(
      409,
    );
    await expect(statusOf(TestLeg.core(port, coreToken(1)))).resolves.toBe(409);

    const newCore = await TestLeg.core(port, coreToken(2));
    await acceptNext(newCore, 2);
    newCore.send(frame('e2'));
    await expect(newRunner.nextJson()).resolves.toEqual(frame('e2'));
  });

  it('replaces a leg of the same role and epoch', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const firstCore = await TestLeg.core(port, coreToken(1));
    await firstCore.next();
    const secondCore = await TestLeg.core(port, coreToken(1));
    await expect(firstCore.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.replaced,
    });
    // The new core leg checks the runner again.
    await acceptNext(secondCore, 1);
    runner.send(frame('r'));
    await expect(secondCore.nextJson()).resolves.toEqual(frame('r'));
  });

  it('forwards nothing either way until the core accepts the runner', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    const notice = await core.nextJson();
    core.send(frame('early'));
    runner.send(frame('unasked'));
    await delay(50);
    expect(runner.pending()).toBe(0);
    expect(core.pending()).toBe(0);

    core.send({
      jsonrpc: '2.0',
      method: PIPELINE_RELAY_ACCEPT_METHOD,
      params: { attachmentId: attachmentOf(notice) },
    });
    core.send(frame('late'));
    await expect(runner.nextJson()).resolves.toEqual(frame('late'));
  });

  it('closes a runner the core refuses, and keeps the core leg for the next one', async () => {
    const { port } = await startRelay();
    const refused = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    const attachmentId = attachmentOf(await core.nextJson());
    core.send({
      jsonrpc: '2.0',
      method: PIPELINE_RELAY_REFUSE_METHOD,
      params: { attachmentId },
    });
    await expect(refused.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.unauthorized,
    });
    await expect(core.nextJson()).resolves.toMatchObject({
      method: PIPELINE_RELAY_DETACHED_METHOD,
      params: { attachmentId },
    });
    const next = await TestLeg.runner(port, runnerToken(1));
    await acceptNext(core, 1);
    core.send(frame('n'));
    await expect(next.nextJson()).resolves.toEqual(frame('n'));
  });

  it('keeps a runner the core accepted when another of its epoch connects', async () => {
    const { port } = await startRelay();
    const first = await TestLeg.runner(port, runnerToken(1));
    const core = await TestLeg.core(port, coreToken(1));
    await acceptNext(core, 1);
    // A revoked but unexpired credential of the same epoch cannot evict it.
    await expect(statusOf(TestLeg.runner(port, runnerToken(1)))).resolves.toBe(
      409,
    );
    core.send(frame('still-first'));
    await expect(first.nextJson()).resolves.toEqual(frame('still-first'));
    // Once it is gone, the next runner attaches and must be accepted again.
    first.socket.close();
    await expect(core.nextJson()).resolves.toMatchObject({
      method: PIPELINE_RELAY_DETACHED_METHOD,
    });
    const second = await TestLeg.runner(port, runnerToken(1));
    await acceptNext(core, 1);
    core.send(frame('second'));
    await expect(second.nextJson()).resolves.toEqual(frame('second'));
  });

  it('ends a burst of runner replacements with the core told of the last one', async () => {
    const { port } = await startRelay({ socketHighWaterBytes: 1 });
    const core = await TestLeg.core(port, coreToken(1));
    const runners = await Promise.all(
      Array.from({ length: 10 }, () => TestLeg.runner(port, runnerToken(1))),
    );
    await delay(200);
    const open = runners.filter(
      (runner) => runner.socket.readyState === WebSocket.OPEN,
    );
    expect(open).toHaveLength(1);
    const notices: unknown[] = [];
    while (core.pending() > 0) notices.push(await core.nextJson());
    expect(notices.length).toBeLessThanOrEqual(20);
    const last = notices.at(-1);
    expect(last).toEqual(attached(1));
    core.send({
      jsonrpc: '2.0',
      method: PIPELINE_RELAY_ACCEPT_METHOD,
      params: { attachmentId: attachmentOf(last) },
    });
    core.send(frame('last'));
    await expect(open[0]?.nextJson()).resolves.toEqual(frame('last'));
  });

  it('stops reading senders once every leg together holds its queue budget, and resumes them', async () => {
    const megabyte = 1024 * 1024;
    const server = await startRelay({
      socketHighWaterBytes: 64 * megabyte,
      maxQueuedBytes: 2 * megabyte,
    });
    const pairs = await Promise.all(
      [DELEGATION, OTHER_DELEGATION].map(async (delegationId) => {
        const runner = await TestLeg.runner(
          server.port,
          runnerToken(1, delegationId),
        );
        const core = await TestLeg.core(
          server.port,
          coreToken(1, delegationId),
        );
        await acceptNext(core, 1);
        // The runner stops reading, so what is sent to it queues at the relay.
        runner.socket.pause();
        return { runner, core };
      }),
    );
    const big = {
      v: 1,
      t: 'data',
      seq: 0,
      ct: 'A'.repeat(megabyte),
    };
    for (let index = 0; index < 24; index += 1)
      for (const { core } of pairs) core.send(big);
    await delay(500);
    // Without the total each pair could queue up to its own 64 MiB mark.
    expect(server.queuedBytes()).toBeLessThanOrEqual(
      2 * megabyte + 2 * (megabyte + 1024),
    );
    // Once the runners read again, everything arrives.
    for (const { runner } of pairs) runner.socket.resume();
    const counts = await Promise.all(
      pairs.map(async ({ runner }) => {
        for (let index = 0; index < 24; index += 1) await runner.next();
        return 24;
      }),
    );
    expect(counts).toEqual([24, 24]);
  });

  it('answers a ping with a pong', async () => {
    const { port } = await startRelay();
    const runner = await TestLeg.runner(port, runnerToken(1));
    const pong = new Promise<string>((resolve) => {
      runner.socket.once('pong', (data) => resolve(data.toString('utf8')));
    });
    runner.socket.ping(Buffer.from('are-you-there'));
    await expect(pong).resolves.toBe('are-you-there');
  });

  it('ends a replaced leg that never finishes its close, and bounds such legs per delegation', async () => {
    const { port } = await startRelay({
      closeGraceMs: 150,
      maxLegsPerDelegation: 2,
    });
    const stuck = await TestLeg.runner(port, runnerToken(1));
    // It stops reading, so it never answers the relay's close.
    stuck.socket.pause();
    await TestLeg.runner(port, runnerToken(1));
    // The replaced leg still counts until it is gone.
    await expect(statusOf(TestLeg.core(port, coreToken(1)))).resolves.toBe(429);
    await delay(300);
    stuck.socket.resume();
    await stuck.closed;
    const core = await TestLeg.core(port, coreToken(1));
    await expect(core.nextJson()).resolves.toEqual(attached(1));
  });

  it('closes every leg when it shuts down', async () => {
    const server = await startRelay();
    const runner = await TestLeg.runner(server.port, runnerToken(1));
    await server.close();
    servers.splice(servers.indexOf(server), 1);
    await expect(runner.closed).resolves.toMatchObject({
      code: PIPELINE_RELAY_CLOSE_CODES.shuttingDown,
    });
  });
});
