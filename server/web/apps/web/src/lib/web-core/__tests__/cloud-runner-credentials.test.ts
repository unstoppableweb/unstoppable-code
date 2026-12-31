import { createHash, randomUUID } from 'node:crypto';
import tokenVectors from '../../../../../../packages/protocol/src/pipeline-relay/fixtures/token-vectors.json';
import {
  PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS,
  PipelineRelayTokenClaimsSchema,
  pipelineRelayTokenFromSubprotocols,
} from '@canopy/protocol/pipeline-relay';
import {
  issueRunnerCredential,
  mintCoreRelayLeg,
  readPipelineRelayConfig,
  signPipelineRelayToken,
  verifyRunnerAttachment,
} from '../cloud-runner-credentials';
import { deriveRunnerSessionKey } from '../cloud-runner-session';
import { grantWebCoreLeaseEpoch, releaseWebCoreLease } from '../run-records';

type Row = Record<string, unknown>;
const mockDelegations: Row[] = [];
const mockLeases: Row[] = [];
const mockCredentials: Row[] = [];
const mockMatching = (rows: Row[], where: Row): Row[] =>
  rows.filter((row) =>
    Object.entries(where).every(([key, value]) => row[key] === value),
  );
const mockLease = (data: Row): Row => ({
  id: mockLeases.length + 1,
  externalId: randomUUID(),
  executionTargetId: 1,
  executionTarget: { targetId: 'cloud_sandbox_worker' },
  acquiredAt: new Date('2026-11-10T00:00:00.000Z'),
  lastRenewedAt: null,
  lastRenewedBy: null,
  releasedAt: null,
  releaseReason: null,
  coreSandboxId: null,
  coreProcessId: null,
  runnerDigest: null,
  ...data,
});

jest.mock('@/lib/prisma', () => {
  const update =
    (rows: () => Row[]) =>
    async ({ where, data }: { where: Row; data: Row }) =>
      Object.assign(mockMatching(rows(), where)[0], data);
  const client = {
    webCoreDelegationLease: {
      findUniqueOrThrow: async (query: {
        where: { delegationId_leaseEpoch: Row };
      }) => mockMatching(mockLeases, query.where.delegationId_leaseEpoch)[0],
      update: update(() => mockLeases),
      create: async ({ data }: { data: Row }) => {
        const lease = mockLease(data);
        mockLeases.push(lease);
        return lease;
      },
    },
    webCoreRunnerCredential: {
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        for (const row of mockMatching(mockCredentials, where))
          Object.assign(row, data);
      },
      create: async ({ data }: { data: Row }) => {
        const held = { leaseId: data.leaseId, revokedAt: null };
        if (mockMatching(mockCredentials, held).length > 0)
          throw new Error('Unique constraint failed on held_key.');
        mockCredentials.push({ ...data, revokedAt: null });
      },
      findUnique: async ({ where }: { where: Row }) => {
        const [row] = mockMatching(mockCredentials, where);
        if (!row) return null;
        const { delegationId } = row;
        const [delegation] = mockMatching(mockDelegations, {
          id: delegationId,
        });
        const leases = mockMatching(mockLeases, {
          delegationId,
          releasedAt: null,
        });
        return { ...row, delegation: { ...delegation, leases } };
      },
    },
    webCoreDelegation: { update: update(() => mockDelegations) },
    $queryRaw: async (query: { values: unknown[] }) =>
      mockMatching(mockDelegations, { externalId: query.values[0] }).map(
        (row) => ({
          id: row.id,
          lease_epoch: row.leaseEpoch,
          parent_operation_id: 1,
          state: 'DISPATCHED',
        }),
      ),
    $transaction: async (write: (tx: unknown) => unknown) => write(client),
  };
  return { prisma: client };
});

const config = {
  relayUrl: 'wss://pipeline-relay.example.test',
  secret: 'pipeline-relay-web-test-secret-0123456789',
  sessionSecret: 'pipeline-runner-session-test-secret-0123456789',
};
const TERMS = {
  binding: 'http',
  signal: 'renewal',
  renewAfterMs: 60_000,
  ttlMs: 300_000,
} as const;
const now = new Date('2026-11-10T00:00:00.000Z');

const claimsOf = (token: string | null): unknown =>
  JSON.parse(
    Buffer.from((token ?? '').split('.')[0], 'base64url').toString('utf8'),
  );

function startRun(): { delegationId: string; leaseEpoch: number } {
  const delegationId = randomUUID();
  const id = mockDelegations.length + 1;
  mockDelegations.push({ id, externalId: delegationId, leaseEpoch: 1 });
  mockLeases.push(
    mockLease({
      ...TERMS,
      delegationId: id,
      leaseEpoch: 1,
      runEpoch: 'run',
      expiresAt: new Date(now.getTime() + TERMS.ttlMs),
    }),
  );
  return { delegationId, leaseEpoch: 1 };
}

const attach = (
  fence: { delegationId: string; leaseEpoch: number },
  credentialId: string,
  leaseEpoch = fence.leaseEpoch,
  at = now,
) =>
  verifyRunnerAttachment({
    fence,
    attached: { credentialId, leaseEpoch },
    now: at,
  });

beforeEach(() => {
  mockDelegations.length = 0;
  mockLeases.length = 0;
  mockCredentials.length = 0;
});

it('signs the shared vectors byte for byte with the relay', () => {
  for (const vector of tokenVectors)
    expect(
      signPipelineRelayToken(
        PipelineRelayTokenClaimsSchema.parse(vector.claims),
        vector.secret,
      ),
    ).toBe(vector.token);
});

const RELAY_ENV = {
  PIPELINE_RELAY_URL: 'wss://relay.example.test/',
  PIPELINE_RELAY_TOKEN_SECRET: ` ${config.secret}\n`,
  PIPELINE_RUNNER_SESSION_SECRET: config.sessionSecret,
};

it.each([
  ['a secure address', {}, 'wss://relay.example.test'],
  [
    'a plain address on this machine',
    { PIPELINE_RELAY_URL: 'ws://127.0.0.1:8080' },
    'ws://127.0.0.1:8080',
  ],
])('uses the relay at %s', (_case, change, relayUrl) => {
  expect(readPipelineRelayConfig({ ...RELAY_ENV, ...change })).toEqual({
    ...config,
    relayUrl,
  });
});

it.each([
  ['no address', { PIPELINE_RELAY_URL: undefined }],
  ['a plain remote address', { PIPELINE_RELAY_URL: 'ws://relay.example.test' }],
  ['a password in the address', { PIPELINE_RELAY_URL: 'wss://u:p@relay.test' }],
  ['a short token secret', { PIPELINE_RELAY_TOKEN_SECRET: 'short' }],
  ['no session secret', { PIPELINE_RUNNER_SESSION_SECRET: undefined }],
  ['a short session secret', { PIPELINE_RUNNER_SESSION_SECRET: 'short' }],
  [
    'the device token secret reused',
    { DEVICE_RELAY_TOKEN_SECRET: config.secret },
  ],
  [
    'the device session secret reused',
    { DEVICE_RELAY_TOKEN_SECRET: config.sessionSecret },
  ],
  [
    'one secret for both uses',
    { PIPELINE_RUNNER_SESSION_SECRET: config.secret },
  ],
])('refuses a relay set up with %s', (_case, change) => {
  expect(readPipelineRelayConfig({ ...RELAY_ENV, ...change })).toBeNull();
});

it('connects the web side to one run and attempt, for a minute', () => {
  const fence = { delegationId: randomUUID(), leaseEpoch: 4 };
  const leg = mintCoreRelayLeg({ fence, config, now });
  expect(leg.url).toBe(`${config.relayUrl}/v1/core`);
  expect(claimsOf(pipelineRelayTokenFromSubprotocols(leg.protocols))).toEqual({
    v: 1,
    role: 'core',
    ...fence,
    expiresAt: now.getTime() + 60_000,
  });
});

it('gives a runner a credential for its own attempt and stores only a hash of it', async () => {
  const fence = startRun();
  const issued = await issueRunnerCredential({ fence, config, now });
  const { credentialId, token, sessionKey } = issued;

  expect(issued.relayUrl).toBe(`${config.relayUrl}/v1/runner`);
  expect(claimsOf(token)).toEqual({
    v: 1,
    role: 'runner',
    ...fence,
    credentialId,
    expiresAt: now.getTime() + PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS,
  });
  expect(sessionKey).toBe(
    deriveRunnerSessionKey(config.sessionSecret, credentialId).toString(
      'base64url',
    ),
  );
  expect(mockCredentials[0].tokenSha256).toBe(
    `sha256:${createHash('sha256').update(token).digest('hex')}`,
  );
  const stored = JSON.stringify(mockCredentials);
  expect(stored).not.toContain(token);
  expect(stored).not.toContain(sessionKey);
  expect(token).not.toContain(sessionKey);
  expect(await attach(fence, credentialId)).toEqual({ ok: true, fence });
});

it('cuts the runner off when its attempt ends', async () => {
  const fence = startRun();
  const { credentialId } = await issueRunnerCredential({ fence, config, now });
  await releaseWebCoreLease(fence, 'process-ended', now);
  expect(mockCredentials[0].revokedAt).toEqual(now);
  expect(await attach(fence, credentialId)).toEqual({
    ok: false,
    reason: 'revoked',
  });
  await expect(
    issueRunnerCredential({ fence, config, now }),
  ).rejects.toMatchObject({ reason: 'released' });
});

it('cuts off the earlier runner when a new attempt takes over', async () => {
  const old = startRun();
  const first = await issueRunnerCredential({ fence: old, config, now });
  await grantWebCoreLeaseEpoch({
    delegationId: old.delegationId,
    expectedEpoch: 1,
    terms: TERMS,
    runEpoch: 'run',
    now,
  });
  expect(mockCredentials[0].revokedAt).toEqual(now);
  const fence = { ...old, leaseEpoch: 2 };
  const second = await issueRunnerCredential({ fence, config, now });

  for (const current of [old, fence])
    expect(await attach(current, first.credentialId, 1)).toEqual({
      ok: false,
      reason: 'stale_epoch',
    });
  expect(await attach(fence, second.credentialId)).toEqual({ ok: true, fence });
  await expect(
    issueRunnerCredential({ fence: old, config, now }),
  ).rejects.toMatchObject({ reason: 'superseded' });
});

it('keeps only the newest credential of an attempt working', async () => {
  const fence = startRun();
  const first = await issueRunnerCredential({ fence, config, now });
  const again = await issueRunnerCredential({ fence, config, now });
  expect(await attach(fence, first.credentialId)).toEqual({
    ok: false,
    reason: 'revoked',
  });
  expect(await attach(fence, again.credentialId)).toEqual({ ok: true, fence });
});

it("refuses an unknown credential, another run's, a wrong attempt number and an expired one", async () => {
  const fence = startRun();
  const { credentialId } = await issueRunnerCredential({
    fence,
    config,
    expiresAt: new Date(now.getTime() + 1_000),
    now,
  });
  const verdicts = [
    await attach(fence, randomUUID()),
    await attach(startRun(), credentialId),
    await attach(fence, credentialId, 2),
    await attach(fence, credentialId, 1, new Date(now.getTime() + 1_000)),
  ];
  expect(verdicts).toEqual(
    ['unknown', 'other_delegation', 'stale_epoch', 'expired'].map((reason) => ({
      ok: false,
      reason,
    })),
  );
});
