// The web core sweep resumes rebuilds that are due. A rebuild's Core create
// can outlive its request (Core answered in about 22 s on staging, the
// request waits 15 s); the job then waits 5 s for its replay, and before this
// only the usage-sync cron (every 20 minutes) came back. The sweep selects
// with the cron's jobs-step SQL (selectDueCloudWorktreeRecoveries; web jest
// runs no SQL, so the selection is stubbed here). The cron's resume and the
// sweep's are the same entry point, which takes the worktree's one job lease
// first, so neither advances a job the other holds.

interface WorktreeRow {
  id: number;
  recoveryProgress: Record<string, unknown> | null;
  purgedAt: Date | null;
  archivedAt: Date | null;
  updatedAt: Date;
  jobLeaseToken: string | null;
  jobLeaseExpiresAt: Date | null;
  lifecycleRevision: number;
  sandboxRevision: number;
  coreSandboxId: string | null;
  archiveAttempt: number;
  activeCombineId: number | null;
}

const mockRows: WorktreeRow[] = [];
const mockWorktrees = {
  findUnique: async ({ where }: { where: { id: number } }) =>
    mockRows.find((row) => row.id === where.id) ?? null,
  updateMany: async ({
    where,
    data,
  }: {
    where: { id: number; jobLeaseToken?: string };
    data: Partial<WorktreeRow>;
  }) => {
    const row = mockRows.find(
      (each) =>
        each.id === where.id &&
        (where.jobLeaseToken === undefined ||
          each.jobLeaseToken === where.jobLeaseToken),
    );
    if (row) Object.assign(row, data);
    return { count: row ? 1 : 0 };
  },
};
// Read at call time: jest hoists this factory above the store.
jest.mock('@/lib/prisma', () => ({
  prisma: {
    get cloudWorktree() {
      return mockWorktrees;
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) =>
      run({ $queryRaw: async () => [], cloudWorktree: mockWorktrees }),
  },
}));
const mockSelect = jest.fn<Promise<number[]>, [Date, number]>();
jest.mock('@/lib/cloud/cloud-worktree-reconcile', () => ({
  selectDueCloudWorktreeRecoveries: (now: Date, take: number) =>
    mockSelect(now, take),
}));
const mockCore = { createSandbox: jest.fn() };
/** The production resume: the job's own entry point, as the cron calls it. */
async function mockActualResume(
  worktreeId: number,
  options: { deadlineMs: number },
): Promise<unknown> {
  const { resumeCloudWorktreeRecoveryJob } = jest.requireActual<
    typeof import('@/lib/cloud/cloud-worktree-recovery')
  >('@/lib/cloud/cloud-worktree-recovery');
  return resumeCloudWorktreeRecoveryJob(
    { now: () => new Date(), core: mockCore } as never,
    worktreeId,
    options,
  );
}
const mockResume = jest.fn(mockActualResume);
jest.mock('@/lib/cloud/cloud-worktrees', () => ({
  resumeCloudWorktreeRecovery: (
    worktreeId: number,
    options: { deadlineMs: number },
  ) => mockResume(worktreeId, options),
}));

// The sweep's other steps reach the auth stack; none runs here.
jest.mock('@/lib/account/auth-gate-service', () => ({
  loadCurrentAccountUser: jest.fn(),
}));
jest.mock('@/lib/canopy-api-auth', () => ({
  getCurrentCanopyApiUser: jest.fn(),
}));
jest.mock('@/lib/session-user', () => ({
  getCurrentSessionUser: jest.fn(),
  getCurrentBrowserSessionRowId: jest.fn(),
  jsonError: jest.fn(),
}));

import { acquireWorktreeJobLease } from '@/lib/cloud/cloud-worktree-store';
import { resumeDueRebuilds } from '../sweep';

const at = (offsetMs: number): string =>
  new Date(Date.now() + offsetMs).toISOString();

function worktree(
  id: number,
  recoveryProgress: Record<string, unknown> | null,
): WorktreeRow {
  const row: WorktreeRow = {
    id,
    recoveryProgress,
    purgedAt: null,
    archivedAt: null,
    updatedAt: new Date(Date.now() - 60_000 + id),
    jobLeaseToken: null,
    jobLeaseExpiresAt: null,
    lifecycleRevision: 1,
    sandboxRevision: 2,
    coreSandboxId: 'sbx-lost',
    archiveAttempt: 0,
    activeCombineId: null,
  };
  mockRows.push(row);
  return row;
}

beforeEach(() => {
  mockRows.length = 0;
  mockResume.mockReset().mockImplementation(mockActualResume);
  mockCore.createSandbox.mockClear();
  mockSelect.mockReset();
});

describe('the web core sweep resumes due rebuilds', () => {
  it('resumes the rebuilds due now on the next tick, not the usage-sync cron', async () => {
    // Staging, worktree 44: the create timed out and the job asked to be
    // replayed in 5 s; a cancel on a block is also the job's to finish.
    mockSelect.mockResolvedValue([1, 3]);
    mockResume.mockResolvedValue({ kind: 'pending' });
    const deadlineMs = Date.now() + 20_000;
    await expect(resumeDueRebuilds(deadlineMs)).resolves.toBe(2);
    expect(mockResume.mock.calls).toEqual([
      [1, { deadlineMs }],
      [3, { deadlineMs }],
    ]);
    // At most three a run.
    expect(mockSelect).toHaveBeenCalledWith(expect.any(Date), 3);
  });

  it('keeps going past a rebuild whose resume fails', async () => {
    mockSelect.mockResolvedValue([1, 2]);
    mockResume
      .mockRejectedValueOnce(new Error('core unavailable'))
      .mockResolvedValueOnce({ kind: 'pending' });
    await expect(resumeDueRebuilds(Date.now() + 20_000)).resolves.toBe(1);
    expect(mockResume.mock.calls.map(([id]) => id)).toEqual([1, 2]);
  });

  it('answers by its deadline while a resume is still in flight', async () => {
    mockSelect.mockResolvedValue([1]);
    // A Core call that outlives the run finishes in the background.
    mockResume.mockReturnValue(new Promise(() => undefined));
    await expect(resumeDueRebuilds(Date.now() + 50)).resolves.toBe(0);
  });

  it('answers by its deadline while its selection is still in flight', async () => {
    mockSelect.mockReturnValue(new Promise(() => undefined));
    await expect(resumeDueRebuilds(Date.now() + 50)).resolves.toBe(0);
  });

  it('never advances a rebuild the usage-sync cron took after the sweep selected it', async () => {
    const row = worktree(1, {
      pendingIntent: { kind: 'create', idempotencyKey: 'worktree:w:r2' },
      nextAttemptAt: at(-1_000),
    });
    mockSelect.mockResolvedValue([1]);
    // The cron's resume takes the same lease between the select and the resume.
    const cron = await acquireWorktreeJobLease(1, new Date(), 120_000);
    expect('token' in cron).toBe(true);
    await expect(resumeDueRebuilds(Date.now() + 20_000)).resolves.toBe(1);
    await expect(mockResume.mock.results[0]?.value).resolves.toEqual({
      kind: 'pending',
    });
    expect(mockCore.createSandbox).not.toHaveBeenCalled();
    expect(row.jobLeaseToken).toBe('token' in cron ? cron.token : null);
  });
});
