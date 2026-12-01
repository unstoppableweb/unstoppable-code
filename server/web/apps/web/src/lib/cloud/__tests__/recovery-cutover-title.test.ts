// A rebuild's cutover keeps an unlabeled worktree's title. On staging,
// worktree 44, rebuilt from base, showed canopy/recovery/<id>/r2: the
// checkout stays on its recovery branch, and an unlabeled worktree is titled
// by its root repository's branch. The real cutover runs over an in-memory
// transaction.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));

import { CloudWorktreeError } from '../cloud-worktree-errors';
import { admitWorktreeExecutionLocked } from '../cloud-worktree-routing';
import {
  beginWorktreeRecoveryLocked,
  completeWorktreeRecoveryCutoverLocked,
} from '../cloud-worktree-store';

type Row = Record<string, unknown>;

const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([key, value]) => row[key] === value);
const apply = (row: Row, data: Row) => {
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'object' && value !== null && 'increment' in value)
      continue;
    row[key] = value;
  }
};

function fixture(label: string | null, observedBranch: string | null) {
  const worktree: Row = {
    id: 44,
    cloudWorkspaceId: 1,
    label,
    state: 'READY',
    archivedAt: null,
    purgedAt: null,
    jobLeaseToken: 'lease',
    lifecycleRevision: 3,
    sandboxRevision: 2,
    coreSandboxId: 'sbx-old',
    archiveAttempt: 0,
    gitCoreSessionId: 'ses-old',
    retiredCoreSandboxIds: [],
    retiredCoreSessionIds: [],
    provisioningProgress: null,
    // A base rebuild's progress, verified and ready to cut over.
    recoveryProgress: {
      version: 1,
      attempt: 1,
      source: {
        kind: 'base',
        base: { baseRef: 'main', baseSha: 'b'.repeat(40) },
      },
      origin: {
        lifecycleRevision: 3,
        sandboxRevision: 1,
        sandboxId: 'sbx-old',
      },
      candidate: {
        revision: 2,
        sandboxId: 'sbx-new',
        maintenanceSessionId: 'ses-new',
      },
      verified: { generation: 'gen-1', repositories: {} },
    },
  };
  const repositories: Row[] = [
    { id: 7, cloudWorktreeId: 44, branchName: 'tarpon-9078-check' },
  ];
  const tx = {
    cloudWorkspace: {
      findUnique: async () => ({ archivedAt: null, purgedAt: null }),
    },
    cloudWorktree: {
      findUnique: async ({ where }: { where: Row }) =>
        'coreSandboxId' in where ? null : worktree,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        if (!matches(worktree, where)) return { count: 0 };
        apply(worktree, data);
        return { count: 1 };
      },
    },
    cloudWorktreeRepository: {
      findMany: async () => repositories.map((row) => ({ ...row })),
      findUnique: async ({ where }: { where: { id: number } }) =>
        repositories.find((row) => row.id === where.id) ?? null,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        const row = repositories.find((each) => matches(each, where));
        if (row) apply(row, data);
        return { count: row ? 1 : 0 };
      },
    },
  };
  const guard = {
    worktreeId: 44,
    leaseToken: 'lease',
    lifecycleRevision: 3,
    sandboxRevision: 2,
    coreSandboxId: 'sbx-old',
    attempt: 0,
  };
  const run = () =>
    completeWorktreeRecoveryCutoverLocked(tx as never, guard, {
      candidateSandboxId: 'sbx-new',
      maintenanceSessionId: 'ses-new',
      generation: 'gen-1',
      repositories: [
        {
          worktreeRepositoryId: 7,
          coreRepoId: 'repo-new',
          headSha: 'a'.repeat(40),
          branchName: observedBranch,
          upstreamRef: null,
        },
      ],
    });
  return { worktree, repositories, run };
}

const recovery = 'canopy/recovery/2d7abd2e/r2';

it('a base rebuild of an unlabeled worktree keeps its old title', async () => {
  const { worktree, repositories, run } = fixture(null, recovery);
  await expect(run()).resolves.not.toBeNull();
  // The branch chip stays truthful; the title stays what the user knew.
  expect(repositories[0]?.branchName).toBe(recovery);
  expect(worktree.label).toBe('tarpon-9078-check');
});

it("a labeled worktree's label is untouched", async () => {
  const { worktree, run } = fixture('My worktree', recovery);
  await expect(run()).resolves.not.toBeNull();
  expect(worktree.label).toBe('My worktree');
});

it('a rebuild that restores the branch sets no label, so the title keeps following it', async () => {
  const { worktree, run } = fixture(null, 'tarpon-9078-check');
  await expect(run()).resolves.not.toBeNull();
  expect(worktree.label).toBeNull();
});

it('a detached HEAD keeps the recorded branch and sets no label', async () => {
  const { worktree, repositories, run } = fixture(null, null);
  await expect(run()).resolves.not.toBeNull();
  expect(repositories[0]?.branchName).toBe('tarpon-9078-check');
  expect(worktree.label).toBeNull();
});

// REG-3119: a send admitted on the lost sandbox may still post to the chat's
// old Core session. A rebuild that cut over first would move the chat, and the
// client's resend would run the turn again on the new session. The real start
// of a rebuild runs over an in-memory transaction.
const now = new Date('2026-11-18T12:00:00.000Z');

function claim(kind: string, admittedMsAgo: number) {
  const at = new Date(now.getTime() - admittedMsAgo).toISOString();
  return {
    id: crypto.randomUUID(),
    kind,
    sandboxId: 'sbx-old',
    lifecycleRevision: 3,
    idempotencyKey: `${kind}:chat-1:req-1`,
    dispatchedAt: at,
    admittedAt: at,
  };
}

function lostWorktree(executionClaims: unknown) {
  const worktree: Row = {
    id: 44,
    state: 'READY',
    archivedAt: null,
    purgedAt: null,
    activeCombineId: null,
    recoveryProgress: null,
    lifecycleRevision: 3,
    sandboxRevision: 1,
    coreSandboxId: 'sbx-old',
    archiveAttempt: 0,
    jobLeaseToken: null,
    jobLeaseExpiresAt: null,
    // The loss is confirmed, so admission takes no new claim.
    sandboxRecoveryNeededAt: new Date(now.getTime() - 60_000),
    executionClaims,
    cloudWorkspace: {
      archivedAt: null,
      purgedAt: null,
      account: { userId: 9 },
    },
  };
  const tx = {
    cloudWorktree: {
      findUnique: async () => worktree,
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        if (!matches(worktree, where)) return { count: 0 };
        apply(worktree, data);
        return { count: 1 };
      },
    },
  };
  const begin = () =>
    beginWorktreeRecoveryLocked(tx as never, 44, {
      userId: 9,
      expectedLifecycleRevision: 3,
      source: {
        kind: 'base',
        base: { baseRef: 'main', baseSha: 'b'.repeat(40) },
      },
      now,
      ttlMs: 60_000,
    });
  return { worktree, tx, begin };
}

const claims = (...each: unknown[]) => ({ version: 1, claims: each });

it('a rebuild waits for a send still in flight on the lost sandbox, then starts', async () => {
  const { worktree, tx, begin } = lostWorktree(claims(claim('turn', 30_000)));
  await expect(begin()).resolves.toEqual({
    kind: 'refused',
    reason: 'sends-in-flight',
  });
  // The Rebuild button says why and holds for the Retry-After.
  expect(
    new CloudWorktreeError('cloud-worktree-recovery-sends-in-flight'),
  ).toMatchObject({
    message:
      'Something is still running in this worktree. Try Rebuild again in a moment.',
    status: 503,
    retryable: true,
    retryAfterSeconds: 2,
  });
  // Nothing moved: no rebuild, no new sandbox revision, so no cutover.
  expect(worktree.recoveryProgress).toBeNull();
  expect(worktree.sandboxRevision).toBe(1);
  // The send's Core post returned and its claim settled.
  worktree.executionClaims = claims();
  await expect(begin()).resolves.toMatchObject({ kind: 'started' });
  expect(worktree.sandboxRevision).toBe(2);
  // A send made during the rebuild is asked to wait and come back under its
  // key, never to rebuild: its client keeps it queued and resends it once
  // the cutover moved the chat to its new session.
  await expect(
    admitWorktreeExecutionLocked(
      tx as never,
      { cloudWorkspaceId: 1 },
      {
        userId: 9,
        worktreeId: 44,
        kind: 'turn',
        sandboxId: 'sbx-old',
        lifecycleRevision: 3,
        idempotencyKey: 'turn:chat-1:req-2',
      },
    ),
  ).rejects.toMatchObject({
    code: 'cloud-worktree-recovery-in-progress',
    status: 503,
    retryable: true,
    retryAfterSeconds: 2,
  });
});

// A blocked rebuild waits for the user's Retry or Cancel, and a cancelled one
// never cuts over: a send that waited would only spin, so it is told to
// rebuild, as before REG-3119.
it('a blocked or cancelled rebuild refuses a send as needing a rebuild', async () => {
  const { worktree, tx, begin } = lostWorktree(null);
  await expect(begin()).resolves.toMatchObject({ kind: 'started' });
  const running = worktree.recoveryProgress as Row;
  const admit = () =>
    admitWorktreeExecutionLocked(
      tx as never,
      { cloudWorkspaceId: 1 },
      {
        userId: 9,
        worktreeId: 44,
        kind: 'turn',
        sandboxId: 'sbx-old',
        lifecycleRevision: 3,
        idempotencyKey: 'turn:chat-1:req-3',
      },
    );
  const needed = {
    code: 'cloud-worktree-recovery-needed',
    status: 409,
    retryable: false,
  };
  worktree.recoveryProgress = {
    ...running,
    block: {
      code: 'cloud-worktree-recovery-failed',
      repositoryId: null,
      message:
        "Couldn't finish rebuilding this worktree. Choose how to continue.",
      retryable: false,
      details: { reason: 'checkpoint-missing' },
      choices: ['cancel'],
    },
  };
  await expect(admit()).rejects.toMatchObject(needed);
  worktree.recoveryProgress = { ...running, cancelRequested: true };
  await expect(admit()).rejects.toMatchObject(needed);
});

it('a rebuild with no send in flight starts as before', async () => {
  await expect(lostWorktree(null).begin()).resolves.toMatchObject({
    kind: 'started',
  });
});

it('a leaked claim and a setup claim do not hold a rebuild', async () => {
  const { begin } = lostWorktree(
    claims(claim('turn', 11 * 60_000), claim('setup', 30_000)),
  );
  await expect(begin()).resolves.toMatchObject({ kind: 'started' });
});

it('unreadable claims hold a rebuild', async () => {
  const { worktree, begin } = lostWorktree({ version: 2 });
  await expect(begin()).resolves.toEqual({ kind: 'refused', reason: 'busy' });
  expect(worktree.recoveryProgress).toBeNull();
});
