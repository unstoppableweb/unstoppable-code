// CAN-6170 (cloud pipelines CP-20): a cloud runner's credential is issued
// per incarnation, for one lease epoch, and revoked when that epoch ends.
// Drives the real run records (grant, release, issue, read) over an
// in-memory stand-in for the three tables they touch.
import { createHash, randomUUID } from 'node:crypto';
import tokenVectors from '../../../../../../packages/protocol/src/pipeline-relay/fixtures/token-vectors.json';
import {
  PIPELINE_RELAY_CORE_PATH,
  PIPELINE_RELAY_RUNNER_PATH,
  PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS,
  PipelineRelayTokenClaimsSchema,
  pipelineRelayTokenFromSubprotocols,
} from '@canopy/protocol/pipeline-relay';

interface DelegationRow {
  id: number;
  externalId: string;
  leaseEpoch: number;
  parentOperationId: number;
  state: string;
}
interface LeaseRow {
  id: number;
  externalId: string;
  delegationId: number;
  executionTargetId: number;
  binding: string;
  signal: string;
  runEpoch: string;
  leaseEpoch: number;
  acquiredAt: Date;
  renewAfterMs: number | null;
  ttlMs: number | null;
  expiresAt: Date | null;
  lastRenewedAt: Date | null;
  lastRenewedBy: string | null;
  releasedAt: Date | null;
  releaseReason: string | null;
  coreSandboxId: string | null;
  coreProcessId: string | null;
  runnerDigest: string | null;
  createdAt: Date;
  updatedAt: Date;
}
interface CredentialRow {
  id: number;
  externalId: string;
  delegationId: number;
  leaseId: number;
  leaseEpoch: number;
  tokenSha256: string;
  issuedAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  revokeReason: string | null;
}

const mockTables = {
  delegations: [] as DelegationRow[],
  leases: [] as LeaseRow[],
  credentials: [] as CredentialRow[],
};
let mockNextId = 1;

function mockLeaseView(row: LeaseRow): LeaseRow & {
  executionTarget: { targetId: string };
} {
  return { ...row, executionTarget: { targetId: 'cloud_sandbox_worker' } };
}

jest.mock('@/lib/prisma', () => {
  const lease = {
    findUniqueOrThrow: async ({
      where,
    }: {
      where: {
        delegationId_leaseEpoch: { delegationId: number; leaseEpoch: number };
      };
    }) => {
      const { delegationId, leaseEpoch } = where.delegationId_leaseEpoch;
      const row = mockTables.leases.find(
        (entry) =>
          entry.delegationId === delegationId &&
          entry.leaseEpoch === leaseEpoch,
      );
      if (!row) throw new Error('No such lease.');
      return { ...row };
    },
    update: async ({
      where,
      data,
    }: {
      where: { id: number };
      data: Partial<LeaseRow>;
    }) => {
      const row = mockTables.leases.find((entry) => entry.id === where.id);
      if (!row) throw new Error('No such lease.');
      Object.assign(row, data);
      return mockLeaseView(row);
    },
    create: async ({ data }: { data: Partial<LeaseRow> }) => {
      const row: LeaseRow = {
        id: mockNextId++,
        externalId: randomUUID(),
        delegationId: 0,
        executionTargetId: 1,
        binding: 'http',
        signal: 'renewal',
        runEpoch: 'run',
        leaseEpoch: 1,
        acquiredAt: new Date(),
        renewAfterMs: null,
        ttlMs: null,
        expiresAt: null,
        lastRenewedAt: null,
        lastRenewedBy: null,
        releasedAt: null,
        releaseReason: null,
        coreSandboxId: null,
        coreProcessId: null,
        runnerDigest: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      };
      mockTables.leases.push(row);
      return mockLeaseView(row);
    },
  };
  const credential = {
    updateMany: async ({
      where,
      data,
    }: {
      where: { leaseId: number; revokedAt: null };
      data: Partial<CredentialRow>;
    }) => {
      const rows = mockTables.credentials.filter(
        (entry) => entry.leaseId === where.leaseId && entry.revokedAt === null,
      );
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
    create: async ({ data }: { data: Omit<CredentialRow, 'id'> }) => {
      // web_core_runner_credentials_held_key
      if (
        mockTables.credentials.some(
          (entry) => entry.leaseId === data.leaseId && entry.revokedAt === null,
        )
      )
        throw new Error('Unique constraint failed on held_key.');
      mockTables.credentials.push({
        id: mockNextId++,
        ...data,
        revokedAt: null,
        revokeReason: null,
      });
      return {};
    },
    findUnique: async ({ where }: { where: { externalId: string } }) => {
      const row = mockTables.credentials.find(
        (entry) => entry.externalId === where.externalId,
      );
      if (!row) return null;
      const delegation = mockTables.delegations.find(
        (entry) => entry.id === row.delegationId,
      );
      if (!delegation) throw new Error('No such delegation.');
      return {
        ...row,
        delegation: {
          externalId: delegation.externalId,
          leaseEpoch: delegation.leaseEpoch,
          leases: mockTables.leases
            .filter(
              (entry) =>
                entry.delegationId === delegation.id &&
                entry.releasedAt === null,
            )
            .map((entry) => ({ leaseEpoch: entry.leaseEpoch })),
        },
      };
    },
  };
  const client = {
    webCoreDelegationLease: lease,
    webCoreRunnerCredential: credential,
    webCoreDelegation: {
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Partial<DelegationRow>;
      }) => {
        const row = mockTables.delegations.find(
          (entry) => entry.id === where.id,
        );
        if (!row) throw new Error('No such delegation.');
        Object.assign(row, data);
        return row;
      },
    },
    // lockDelegation's SELECT ... FOR UPDATE, by external id.
    $queryRaw: async (query: { values: unknown[] }) => {
      const row = mockTables.delegations.find(
        (entry) => entry.externalId === query.values[0],
      );
      return row
        ? [
            {
              id: row.id,
              lease_epoch: row.leaseEpoch,
              parent_operation_id: row.parentOperationId,
              state: row.state,
            },
          ]
        : [];
    },
    $transaction: async <T>(write: (tx: unknown) => Promise<T>): Promise<T> =>
      write(client),
  };
  return { prisma: client };
});

import {
  WebCoreStaleLeaseEpochError,
  grantWebCoreLeaseEpoch,
  releaseWebCoreLease,
} from '../run-records';
import {
  issueRunnerCredential,
  mintCoreRelayLeg,
  readPipelineRelayConfig,
  signPipelineRelayToken,
  verifyRunnerAttachment,
  type PipelineRelayConfig,
} from '../cloud-runner-credentials';
import { deriveRunnerSessionKey } from '../cloud-runner-session';

const CONFIG: PipelineRelayConfig = {
  relayUrl: 'wss://pipeline-relay.example.test',
  secret: 'pipeline-relay-web-test-secret-0123456789',
  sessionSecret: 'pipeline-runner-session-test-secret-0123456789',
};
const TERMS = {
  binding: 'http' as const,
  signal: 'renewal' as const,
  renewAfterMs: 60_000,
  ttlMs: 300_000,
};

function decodeClaims(token: string): unknown {
  const [payload] = token.split('.');
  return JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'));
}

function seedDelegation(): string {
  const externalId = randomUUID();
  const delegation: DelegationRow = {
    id: mockNextId++,
    externalId,
    leaseEpoch: 1,
    parentOperationId: 1,
    state: 'DISPATCHED',
  };
  mockTables.delegations.push(delegation);
  const now = new Date();
  mockTables.leases.push({
    id: mockNextId++,
    externalId: randomUUID(),
    delegationId: delegation.id,
    executionTargetId: 1,
    binding: 'http',
    signal: 'renewal',
    runEpoch: 'run',
    leaseEpoch: 1,
    acquiredAt: now,
    renewAfterMs: 60_000,
    ttlMs: 300_000,
    expiresAt: new Date(now.getTime() + 300_000),
    lastRenewedAt: null,
    lastRenewedBy: null,
    releasedAt: null,
    releaseReason: null,
    coreSandboxId: null,
    coreProcessId: null,
    runnerDigest: null,
    createdAt: now,
    updatedAt: now,
  });
  return externalId;
}

beforeEach(() => {
  mockTables.delegations.length = 0;
  mockTables.leases.length = 0;
  mockTables.credentials.length = 0;
});

describe('pipeline relay tokens on the web core', () => {
  it('signs the shared vectors byte for byte with the relay', () => {
    for (const vector of tokenVectors)
      expect(
        signPipelineRelayToken(
          PipelineRelayTokenClaimsSchema.parse(vector.claims),
          vector.secret,
        ),
      ).toBe(vector.token);
  });

  it('reads the relay configuration, and refuses an unsafe one', () => {
    const { secret, sessionSecret } = CONFIG;
    const valid = {
      PIPELINE_RELAY_URL: 'wss://relay.example.test/',
      PIPELINE_RELAY_TOKEN_SECRET: ` ${secret}\n`,
      PIPELINE_RUNNER_SESSION_SECRET: sessionSecret,
    };
    expect(readPipelineRelayConfig(valid)).toEqual({
      relayUrl: 'wss://relay.example.test',
      secret,
      sessionSecret,
    });
    for (const env of [
      { ...valid, PIPELINE_RELAY_URL: undefined },
      { ...valid, PIPELINE_RELAY_URL: 'ws://relay.example.test' },
      { ...valid, PIPELINE_RELAY_TOKEN_SECRET: 'short' },
      { ...valid, PIPELINE_RUNNER_SESSION_SECRET: undefined },
      // Never the device relay's secret: the relays share no tokens.
      { ...valid, DEVICE_RELAY_TOKEN_SECRET: secret },
      { ...valid, DEVICE_RELAY_TOKEN_SECRET: sessionSecret },
      // The relay holds the token secret, so it can never derive session keys.
      { ...valid, PIPELINE_RUNNER_SESSION_SECRET: secret },
    ])
      expect(readPipelineRelayConfig(env)).toBeNull();
    expect(
      readPipelineRelayConfig({
        ...valid,
        PIPELINE_RELAY_URL: 'ws://127.0.0.1:8080',
      }),
    ).not.toBeNull();
  });

  it('mints a core leg for one delegation and epoch, short-lived', () => {
    const delegationId = randomUUID();
    const now = new Date('2026-11-10T00:00:00.000Z');
    const leg = mintCoreRelayLeg({
      fence: { delegationId, leaseEpoch: 4 },
      config: CONFIG,
      now,
    });
    expect(leg.url).toBe(`${CONFIG.relayUrl}${PIPELINE_RELAY_CORE_PATH}`);
    const token = pipelineRelayTokenFromSubprotocols(leg.protocols);
    expect(token).not.toBeNull();
    expect(decodeClaims(token ?? '')).toEqual({
      v: 1,
      role: 'core',
      delegationId,
      leaseEpoch: 4,
      expiresAt: now.getTime() + 60_000,
    });
  });
});

describe('cloud runner credentials (CAN-6170)', () => {
  it('issues one for the current epoch and stores only its hash', async () => {
    const delegationId = seedDelegation();
    const fence = { delegationId, leaseEpoch: 1 };
    const now = new Date();
    const issued = await issueRunnerCredential({ fence, config: CONFIG, now });

    expect(issued.relayUrl).toBe(
      `${CONFIG.relayUrl}${PIPELINE_RELAY_RUNNER_PATH}`,
    );
    expect(decodeClaims(issued.token)).toEqual({
      v: 1,
      role: 'runner',
      delegationId,
      leaseEpoch: 1,
      credentialId: issued.credentialId,
      // Capped at the longest an incarnation lives.
      expiresAt: now.getTime() + PIPELINE_RELAY_RUNNER_TOKEN_MAX_TTL_MS,
    });
    const [row] = mockTables.credentials;
    expect(row).toMatchObject({
      externalId: issued.credentialId,
      leaseEpoch: 1,
      tokenSha256: `sha256:${createHash('sha256').update(issued.token).digest('hex')}`,
    });
    expect(JSON.stringify(mockTables.credentials)).not.toContain(issued.token);
    // The session key is derived again, never stored, and is not the token.
    expect(issued.sessionKey).toBe(
      deriveRunnerSessionKey(
        CONFIG.sessionSecret,
        issued.credentialId,
      ).toString('base64url'),
    );
    expect(JSON.stringify(mockTables.credentials)).not.toContain(
      issued.sessionKey,
    );
    expect(issued.token).not.toContain(issued.sessionKey);

    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: issued.credentialId, leaseEpoch: 1 },
      }),
    ).resolves.toEqual({ ok: true, fence });
  });

  it('revokes it when its epoch is released, as the incarnation exits', async () => {
    const delegationId = seedDelegation();
    const fence = { delegationId, leaseEpoch: 1 };
    const issued = await issueRunnerCredential({ fence, config: CONFIG });
    await releaseWebCoreLease(fence, 'process-ended');

    expect(mockTables.credentials[0]).toMatchObject({
      revokeReason: 'PROCESS_ENDED',
      revokedAt: expect.any(Date),
    });
    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: issued.credentialId, leaseEpoch: 1 },
      }),
    ).resolves.toEqual({ ok: false, reason: 'revoked' });
    // A released epoch is never issued again.
    await expect(
      issueRunnerCredential({ fence, config: CONFIG }),
    ).rejects.toBeInstanceOf(WebCoreStaleLeaseEpochError);
  });

  it('revokes it when a new incarnation is granted the next epoch', async () => {
    const delegationId = seedDelegation();
    const first = await issueRunnerCredential({
      fence: { delegationId, leaseEpoch: 1 },
      config: CONFIG,
    });
    await grantWebCoreLeaseEpoch({
      delegationId,
      expectedEpoch: 1,
      terms: TERMS,
      runEpoch: 'run',
    });
    expect(mockTables.credentials[0]).toMatchObject({
      revokeReason: 'SUPERSEDED',
    });
    const fence = { delegationId, leaseEpoch: 2 };
    const second = await issueRunnerCredential({ fence, config: CONFIG });

    // The old incarnation is refused for the new epoch and its own.
    for (const leaseEpoch of [1, 2])
      await expect(
        verifyRunnerAttachment({
          fence: { delegationId, leaseEpoch },
          attached: { credentialId: first.credentialId, leaseEpoch: 1 },
        }),
      ).resolves.toEqual({ ok: false, reason: 'stale_epoch' });
    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: second.credentialId, leaseEpoch: 2 },
      }),
    ).resolves.toEqual({ ok: true, fence });
    // An epoch older than the current one is never issued.
    await expect(
      issueRunnerCredential({
        fence: { delegationId, leaseEpoch: 1 },
        config: CONFIG,
      }),
    ).rejects.toMatchObject({ reason: 'superseded' });
  });

  it('a credential issued again for the same epoch revokes the earlier one', async () => {
    const delegationId = seedDelegation();
    const fence = { delegationId, leaseEpoch: 1 };
    const first = await issueRunnerCredential({ fence, config: CONFIG });
    const again = await issueRunnerCredential({ fence, config: CONFIG });
    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: first.credentialId, leaseEpoch: 1 },
      }),
    ).resolves.toEqual({ ok: false, reason: 'revoked' });
    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: again.credentialId, leaseEpoch: 1 },
      }),
    ).resolves.toEqual({ ok: true, fence });
  });

  it('refuses an unknown credential, another delegation’s, and an expired one', async () => {
    const delegationId = seedDelegation();
    const otherDelegationId = seedDelegation();
    const fence = { delegationId, leaseEpoch: 1 };
    const now = new Date();
    const issued = await issueRunnerCredential({
      fence,
      config: CONFIG,
      expiresAt: new Date(now.getTime() + 1_000),
      now,
    });
    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: randomUUID(), leaseEpoch: 1 },
      }),
    ).resolves.toEqual({ ok: false, reason: 'unknown' });
    await expect(
      verifyRunnerAttachment({
        fence: { delegationId: otherDelegationId, leaseEpoch: 1 },
        attached: { credentialId: issued.credentialId, leaseEpoch: 1 },
      }),
    ).resolves.toEqual({ ok: false, reason: 'other_delegation' });
    await expect(
      verifyRunnerAttachment({
        fence,
        attached: { credentialId: issued.credentialId, leaseEpoch: 1 },
        now: new Date(now.getTime() + 2_000),
      }),
    ).resolves.toEqual({ ok: false, reason: 'expired' });
  });
});
