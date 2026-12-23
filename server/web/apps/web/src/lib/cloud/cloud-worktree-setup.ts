// Project setup commands preserve the checkout and use Core's command fence.
// A read may settle a completed receipt; it never dispatches setup.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { CoreApiError, type CoreFacade } from '@/lib/agentic-core/core-facade';
import { prisma } from '@/lib/prisma';
import { loggerFor } from '@/lib/logger';
import { lockCloudWorkspace } from './cloud-lifecycle-service';
import {
  admitWorktreeExecutionClaimLocked,
  lockCloudWorktree,
  markWorktreeExecutionClaimDispatched,
  settleWorktreeExecutionClaim,
  readOwnedWorktreeRow,
  type OwnedWorktreeRow,
} from './cloud-worktree-store';
import {
  CloudWorktreeError,
  cloudWorktreeCombining,
} from './cloud-worktree-errors';
import {
  projectRepositorySetup,
  repositorySetupProgress,
  setupFromSandbox,
} from './cloud-worktree-setup-status';
import type { Prisma } from '../../../generated/client';

const attemptSchema = z.object({
  key: z.string().uuid(),
  claimId: z.string().uuid(),
  sandboxId: z.string(),
  providerSessionId: z.string(),
  repoId: z.string(),
  lifecycleRevision: z.number().int(),
  sandboxRevision: z.number().int(),
});
type Attempt = z.infer<typeof attemptSchema>;
const SETUP_READ_TIMEOUT_MS = 5_000;
function attempt(row: OwnedWorktreeRow): Attempt | null {
  const read = z
    .object({ setupAttempt: attemptSchema })
    .safeParse(row.provisioningProgress);
  return read.success ? read.data.setupAttempt : null;
}
function progress(row: OwnedWorktreeRow): Prisma.InputJsonObject {
  const value = row.provisioningProgress;
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
}
function sameCheckout(row: OwnedWorktreeRow, value: Attempt): boolean {
  return (
    row.coreSandboxId === value.sandboxId &&
    row.sandboxRevision === value.sandboxRevision
  );
}
async function writeSetup(
  row: OwnedWorktreeRow,
  value: Attempt | null,
  setup: ReturnType<typeof setupFromSandbox>,
  repositoryId: string,
  providerSessionId?: string,
): Promise<void> {
  const published = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    const current = await readOwnedWorktreeRow(
      row.cloudWorkspace.account.userId,
      row.externalId,
      tx,
    );
    if (
      current === null ||
      current.coreSandboxId !== row.coreSandboxId ||
      current.sandboxRevision !== row.sandboxRevision ||
      current.lifecycleRevision !== row.lifecycleRevision ||
      current.revision !== row.revision ||
      current.archivedAt !== null ||
      current.purgedAt !== null ||
      (attempt(current)?.key ?? null) !== (value?.key ?? null)
    )
      return false;
    const terminal =
      setup?.status === 'succeeded' || setup?.status === 'failed';
    const stored = projectRepositorySetup(current, repositoryId);
    // A live acknowledgement identifies the child but does not prove it has
    // exited. Preserve an unknown-completion barrier until terminal proof.
    if (
      stored?.status === 'blocked' &&
      !terminal &&
      setup?.status !== 'blocked'
    )
      return false;
    if (
      (value === null || !terminal) &&
      isDeepStrictEqual(stored, setup) &&
      (providerSessionId === undefined ||
        current.lastProviderSessionId === providerSessionId)
    )
      return false;
    const nextProgress = repositorySetupProgress(current, repositoryId, setup);
    const updated = await tx.cloudWorktree.updateMany({
      where: { id: row.id },
      data: {
        revision: { increment: 1 },
        ...(providerSessionId === undefined
          ? {}
          : { lastProviderSessionId: providerSessionId }),
        provisioningProgress: {
          ...progress(current),
          ...nextProgress,
          setupAttempt: value !== null && !terminal ? value : null,
        },
        ...(nextProgress.setup?.status === 'blocked' &&
        current.state === 'READY' &&
        current.sandboxRecoveryNeededAt === null
          ? {
              state: 'FAILED',
              stateErrorCode: 'cloud-worktree-provisioning-failed',
            }
          : terminal &&
              current.state === 'FAILED' &&
              stored?.status === 'blocked' &&
              nextProgress.setup?.status !== 'blocked'
            ? { state: 'READY', stateErrorCode: null, stateErrorMessage: null }
            : {}),
      },
    });
    return updated.count === 1;
  });
  if (
    published &&
    value !== null &&
    (setup?.status === 'succeeded' || setup?.status === 'failed')
  )
    await settleWorktreeExecutionClaim(row.id, value.claimId);
}

export async function reconcileWorktreeSetup(
  core: Pick<CoreFacade, 'getSandbox'>,
  row: OwnedWorktreeRow,
): Promise<'sandbox-lost' | 'sandbox-failed' | void> {
  const active = attempt(row);
  const repositories =
    active === null
      ? row.repositories
      : row.repositories.filter(
          (repository) => repository.coreRepoId === active.repoId,
        );

  let snapshot: ReturnType<CoreFacade['getSandbox']> | undefined;
  const checkout: Pick<CoreFacade, 'getSandbox'> = {
    getSandbox: (...args) => (snapshot ??= core.getSandbox(...args)),
  };
  let current = row;
  for (const repository of repositories) {
    const observed = projectRepositorySetup(current, repository.externalId);
    if (attempt(current) === null && (observed === null || observed.manual))
      continue;
    if (
      current !== row &&
      !isDeepStrictEqual(
        observed,
        projectRepositorySetup(row, repository.externalId),
      )
    )
      continue;
    const outcome = await reconcileRepositorySetup(
      checkout,
      current,
      repository.externalId,
    );
    if (outcome) return outcome;
    const refreshed = await readOwnedWorktreeRow(
      row.cloudWorkspace.account.userId,
      row.externalId,
    );
    if (
      refreshed === null ||
      refreshed.coreSandboxId !== row.coreSandboxId ||
      refreshed.sandboxRevision !== row.sandboxRevision ||
      refreshed.lastProviderSessionId !== row.lastProviderSessionId ||
      refreshed.lifecycleRevision !== row.lifecycleRevision ||
      refreshed.cloudWorkspace.account.coreContextAccountId !==
        row.cloudWorkspace.account.coreContextAccountId
    )
      return;
    current = refreshed;
    if (attempt(current) !== null) return;
  }
}

async function reconcileRepositorySetup(
  core: Pick<CoreFacade, 'getSandbox'>,
  row: OwnedWorktreeRow,
  repositoryId: string,
): Promise<'sandbox-lost' | 'sandbox-failed' | void> {
  const value = attempt(row);
  const selected = row.repositories.find(
    (repository) => repository.externalId === repositoryId,
  );
  if (
    selected === undefined ||
    (value !== null && value.repoId !== selected.coreRepoId)
  )
    return;
  const write = (
    source: OwnedWorktreeRow,
    active: Attempt | null,
    setup: ReturnType<typeof setupFromSandbox>,
    provider?: string,
  ) => writeSetup(source, active, setup, repositoryId, provider);
  if (progress(row).setupAttempt != null && value === null) return;
  if (
    !row.coreSandboxId ||
    (value !== null && !sameCheckout(row, value)) ||
    row.archivedAt !== null ||
    row.purgedAt !== null
  )
    return;
  const repoId = selected.coreRepoId;
  if (!repoId) return;
  const storedSetup = projectRepositorySetup(row, repositoryId);
  const storedStatus = storedSetup?.status;
  if (value === null && storedSetup?.manual) return;
  // Core publishes a pending/running setup with checkout readiness. A null
  // bound setup means this checkout has no setup command to follow.
  if (value === null && storedStatus === undefined) return;
  const unresolved =
    value !== null ||
    storedStatus === 'pending' ||
    storedStatus === 'running' ||
    storedStatus === 'stopping' ||
    storedStatus === 'blocked';
  let detail;
  try {
    detail = await core.getSandbox(
      row.cloudWorkspace.account.coreContextAccountId,
      row.coreSandboxId,
      { signal: AbortSignal.timeout(SETUP_READ_TIMEOUT_MS) },
    );
  } catch (error) {
    if (!(error instanceof CoreApiError) || error.status !== 404) throw error;
    // Completed setup has no child left to fence. Losing its VM belongs to
    // verification/recovery, preserving the terminal diagnostic and state.
    if (unresolved)
      await write(row, value, {
        status: 'blocked',
        exitCode: null,
        output:
          'The recorded sandbox is unavailable. Setup retry will not replace this checkout.',
      });
    return 'sandbox-lost';
  }
  if (detail.status === 'FAILED' || detail.status === 'DELETED') {
    if (unresolved)
      await write(row, value, {
        status: 'blocked',
        exitCode: null,
        output:
          'Setup completion could not be verified. The checkout has been retained; it will not be replaced by retrying setup.',
      });
    return detail.status === 'DELETED' ||
      detail.errorCode === 'SANDBOX_RECOVERY_NEEDED'
      ? 'sandbox-lost'
      : 'sandbox-failed';
  }

  const mount = detail.projectMounts.find((item) => item.externalId === repoId);
  const run = mount?.setupRun;
  if (run !== null && run !== undefined) {
    if (
      run.providerSessionId !== detail.providerSessionId ||
      run.providerSessionId !== row.lastProviderSessionId ||
      (value !== null && run.providerSessionId !== value.providerSessionId)
    ) {
      await write(row, value, {
        status: 'blocked',
        exitCode: null,
        output:
          'The sandbox session changed before setup completion could be verified. The checkout has been retained.',
      });
      return;
    }
    // A prior command, including a prior terminal command, cannot acknowledge
    // the currently admitted attempt or release its execution claim.
    if (value !== null && run.key !== value.key) return;
    if (
      (detail.status !== 'READY' && detail.status !== 'STOPPED') ||
      mount?.status !== 'READY'
    )
      return;
    await write(row, value, setupFromSandbox(detail, repoId));
    return;
  }
  const results = mount?.commandResults;
  if (value === null) {
    if (
      mount?.status === 'READY' &&
      detail.providerSessionId &&
      (detail.status === 'READY' || detail.status === 'STOPPED')
    ) {
      if (mount.setupPending) {
        if (detail.providerSessionId === row.lastProviderSessionId)
          await write(row, null, setupFromSandbox(detail, repoId));
        return;
      }
      const historical = mount.setupLastRun;
      if (historical) {
        // Verified history supplies display metadata after resume, never an
        // acknowledgement of an unknown child or an admitted invocation.
        if (
          storedStatus === 'blocked' ||
          !historical.terminationConfirmed ||
          historical.canCancel ||
          ['QUEUED', 'STARTING', 'RUNNING'].includes(historical.status)
        )
          return;
        await write(
          row,
          null,
          setupFromSandbox(detail, repoId),
          detail.providerSessionId,
        );
        return;
      }
    }
    // Legacy Core reports only the materializer receipt. It cannot prove the
    // newer asynchronous child completed if its setupRun is unavailable.
    if (unresolved || !results?.length || mount?.status !== 'READY') return;
    if (detail.status === 'READY' || detail.status === 'STOPPED')
      await write(row, null, setupFromSandbox(detail, repoId));
    return;
  }
  // Historical display and a pending marker never acknowledge this attempt,
  // including when retained legacy results happen to carry its retry key.
  if (
    mount?.setupLastRun != null ||
    mount?.setupPending != null ||
    (detail.status !== 'READY' && detail.status !== 'STOPPED') ||
    mount?.status !== 'READY' ||
    !detail.providerSessionId ||
    !results?.length ||
    !results.every((item) => item.setupRetryKey === value.key)
  ) {
    if (
      detail.providerSessionId !== value.providerSessionId &&
      (detail.status === 'READY' || detail.status === 'STOPPED')
    ) {
      await write(row, value, {
        status: 'blocked',
        exitCode: null,
        output:
          'The sandbox session changed before setup completion could be verified. The checkout has been retained.',
      });
    }
    return;
  }
  // Core may resume the same persistent sandbox into a new provider session.
  // Only the exact attempt's terminal receipt proves the retained checkout
  // completed setup there; an unrelated session/result never clears the fence.
  await write(
    row,
    value,
    setupFromSandbox(detail, value.repoId),
    detail.providerSessionId,
  );
}

export async function retryWorktreeSetup(
  core: Pick<CoreFacade, 'getSandbox' | 'retrySandboxProjectSetup'>,
  row: OwnedWorktreeRow,
  now: Date,
  repositoryId?: string,
  /**
   * The caller's key for the run, so a retry of its request names the same
   * run: Core runs one command per key, whatever retries reach it.
   */
  attemptKey?: string,
): Promise<void> {
  const userId = row.cloudWorkspace.account.userId;
  const selected = row.repositories.find(
    (repository) =>
      repository.externalId ===
      (repositoryId ?? row.repositories[0]?.externalId),
  );
  if (!selected?.coreRepoId)
    throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
  const requested = attempt(row);
  if (requested !== null && requested.repoId !== selected.coreRepoId)
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
  const value = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    const current = await readOwnedWorktreeRow(userId, row.externalId, tx);
    if (
      current === null ||
      current.state !== 'READY' ||
      current.archivedAt !== null ||
      current.purgedAt !== null ||
      !current.coreSandboxId ||
      !current.lastProviderSessionId
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    const existing = attempt(current);
    if (
      existing === null &&
      current.jobLeaseToken !== null &&
      current.jobLeaseExpiresAt !== null &&
      current.jobLeaseExpiresAt > now
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    const stored = progress(current).setupAttempt;
    if (stored != null && existing === null)
      throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
    if (existing !== null && existing.repoId !== selected.coreRepoId)
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    if (existing !== null && !sameCheckout(current, existing))
      throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
    // Another run is in flight: this caller's run is not it.
    if (
      attemptKey !== undefined &&
      existing !== null &&
      existing.key !== attemptKey
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    // A replay may discover its terminal receipt during the pre-action read.
    // Finishing that attempt must not turn this request into a second run.
    if (requested !== null && existing?.key !== requested.key) return null;
    if (
      existing === null &&
      !projectRepositorySetup(current, selected.externalId)?.manual &&
      !['failed', 'succeeded'].includes(
        projectRepositorySetup(current, selected.externalId)?.status ?? '',
      )
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
    // Resolve the selected repository again under the worktree lock.
    const repoId =
      existing?.repoId ??
      current.repositories.find(
        (repository) => repository.externalId === selected.externalId,
      )?.coreRepoId;
    if (!repoId)
      throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
    // A lifecycle fence may have advanced while this admitted operation was
    // unresolved. Reuse its original key, even if archive reaped its claim;
    // re-admission still applies all current lifecycle and checkout fences.
    const key = existing?.key ?? attemptKey ?? randomUUID();
    const claim = await admitWorktreeExecutionClaimLocked(tx, {
      userId,
      worktreeId: row.id,
      kind: 'setup',
      sandboxId: current.coreSandboxId,
      lifecycleRevision: current.lifecycleRevision,
      idempotencyKey: key,
      now,
    });
    if (claim.kind === 'refused')
      throw claim.reason === 'combining'
        ? cloudWorktreeCombining(claim.operationId)
        : new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    if (existing !== null && claim.kind === 'replayed') return existing;
    const next: Attempt = {
      key,
      claimId: claim.claim.id,
      sandboxId: current.coreSandboxId,
      providerSessionId:
        existing?.providerSessionId ?? current.lastProviderSessionId,
      repoId,
      sandboxRevision: current.sandboxRevision,
      lifecycleRevision: current.lifecycleRevision,
    };
    await tx.cloudWorktree.updateMany({
      where: { id: current.id },
      data: {
        revision: { increment: 1 },
        provisioningProgress: {
          ...progress(current),
          ...repositorySetupProgress(current, selected.externalId, {
            status: 'pending',
            runKey: key,
            command: projectRepositorySetup(current, selected.externalId)
              ?.command,
            exitCode: null,
            output: null,
            canCancel: false,
          }),
          setupAttempt: next,
        },
      },
    });
    return next;
  });
  if (value === null) return;
  if (!(await markWorktreeExecutionClaimDispatched(row.id, value.claimId, now)))
    return;
  let receipt: Awaited<
    ReturnType<CoreFacade['retrySandboxProjectSetup']>
  > | null = null;
  try {
    receipt = await core.retrySandboxProjectSetup(
      row.cloudWorkspace.account.coreContextAccountId,
      value.sandboxId,
      value.repoId,
      value.key,
      value.providerSessionId,
    );
  } catch (error) {
    if (!(error instanceof CoreApiError)) throw error;
    loggerFor('cloud-worktree-setup').warn('setup retry response unresolved', {
      worktreeId: row.id,
      status: error.status,
      code: error.code,
    });
    // Another request may still own this same attempt. Keep its key and
    // execution claim even after a 409; a read settles only its exact receipt.
  }
  const current = await readOwnedWorktreeRow(userId, row.externalId);
  if (current !== null) {
    // A successful POST already carries Core's command acknowledgement. Reuse
    // the same receipt validation without making that proof depend on another
    // network read succeeding.
    if (receipt !== null) {
      const acknowledged = receipt;
      await reconcileAfterAction(
        { getSandbox: async () => acknowledged },
        current,
        value,
      );
    } else await reconcileAfterAction(core, current);
  }
  const reconciled = await readOwnedWorktreeRow(userId, row.externalId);
  if (
    reconciled !== null &&
    projectRepositorySetup(reconciled, selected.externalId)?.status ===
      'pending'
  )
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
}

async function reconcileAfterAction(
  core: Pick<CoreFacade, 'getSandbox'>,
  row: OwnedWorktreeRow,
  acknowledgedAttempt?: Attempt,
): Promise<void> {
  try {
    if (acknowledgedAttempt !== undefined) {
      if (attempt(row)?.key !== acknowledgedAttempt.key) return;
      const repository = row.repositories.find(
        (item) => item.coreRepoId === acknowledgedAttempt.repoId,
      );
      if (repository !== undefined)
        await reconcileRepositorySetup(core, row, repository.externalId);
    } else await reconcileWorktreeSetup(core, row);
  } catch (error) {
    loggerFor('cloud-worktree-setup').warn(
      'setup command reconciliation deferred',
      {
        worktreeId: row.id,
        status: error instanceof CoreApiError ? error.status : null,
      },
    );
  }
}

/** The run a cancellation named is no longer the repository's current run. */
export class CloudSetupRunChangedError extends Error {
  constructor() {
    super('The setup run changed.');
    this.name = 'CloudSetupRunChangedError';
  }
}

/** Cancel only the observed command, including an initial Core-owned setup. */
export async function cancelWorktreeSetup(
  core: Pick<CoreFacade, 'getSandbox' | 'cancelSandboxProjectSetup'>,
  row: OwnedWorktreeRow,
  now: Date,
  repositoryId?: string,
  /** Cancel only the run Core keys so. */
  expectedRunKey?: string,
): Promise<void> {
  if (
    row.state !== 'READY' ||
    row.archivedAt !== null ||
    row.purgedAt !== null ||
    !row.coreSandboxId
  )
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
  const sandboxId = row.coreSandboxId;
  // Omitted selectors retain the legacy first-repository target.
  const selected = row.repositories.find(
    (repository) =>
      repository.externalId ===
      (repositoryId ?? row.repositories[0]?.externalId),
  );
  if (!selected?.coreRepoId)
    throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
  const repoId = selected.coreRepoId;
  let detail;
  try {
    detail = await core.getSandbox(
      row.cloudWorkspace.account.coreContextAccountId,
      sandboxId,
      {
        signal: AbortSignal.timeout(SETUP_READ_TIMEOUT_MS),
      },
    );
  } catch (error) {
    if (!(error instanceof CoreApiError)) throw error;
    await reconcileAfterAction(core, row);
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
  }
  const run = detail.projectMounts.find(
    (mount) => mount.externalId === repoId,
  )?.setupRun;
  if (
    !run ||
    run.providerSessionId !== detail.providerSessionId ||
    run.providerSessionId !== row.lastProviderSessionId
  )
    throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
  // Checked on the very read whose run key the cancellation names.
  if (expectedRunKey !== undefined && run.key !== expectedRunKey)
    throw new CloudSetupRunChangedError();
  if (!['QUEUED', 'STARTING', 'RUNNING'].includes(run.status)) {
    await reconcileRepositorySetup(
      { getSandbox: async () => detail },
      row,
      selected.externalId,
    );
    const recorded = attempt(row);
    if (
      !run.terminationConfirmed ||
      (recorded !== null && recorded.key !== run.key)
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    return;
  }
  if (!run.canCancel && !run.cancelRequested)
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
  const setup = setupFromSandbox(detail, repoId);
  if (setup === null)
    throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
  const userId = row.cloudWorkspace.account.userId;
  const value = await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, row.cloudWorkspaceId);
    await lockCloudWorktree(tx, row.id, row.cloudWorkspaceId);
    const current = await readOwnedWorktreeRow(userId, row.externalId, tx);
    if (
      current === null ||
      current.state !== 'READY' ||
      current.archivedAt !== null ||
      current.purgedAt !== null ||
      current.coreSandboxId !== row.coreSandboxId ||
      current.sandboxRevision !== row.sandboxRevision ||
      current.lifecycleRevision !== row.lifecycleRevision ||
      current.lastProviderSessionId !== run.providerSessionId
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    const existing = attempt(current);
    if (
      (progress(current).setupAttempt != null && existing === null) ||
      (existing !== null &&
        (!sameCheckout(current, existing) ||
          existing.repoId !== repoId ||
          existing.key !== run.key ||
          existing.providerSessionId !== run.providerSessionId))
    )
      throw new CloudWorktreeError('cloud-worktree-provisioning-failed');
    const claim = await admitWorktreeExecutionClaimLocked(tx, {
      userId,
      worktreeId: current.id,
      kind: 'setup',
      sandboxId,
      lifecycleRevision: current.lifecycleRevision,
      idempotencyKey: run.key,
      now,
    });
    if (claim.kind === 'refused')
      throw claim.reason === 'combining'
        ? cloudWorktreeCombining(claim.operationId)
        : new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
    if (existing !== null && claim.kind === 'replayed') return existing;
    const next: Attempt = {
      key: run.key,
      claimId: claim.claim.id,
      sandboxId,
      providerSessionId: run.providerSessionId,
      repoId,
      lifecycleRevision: current.lifecycleRevision,
      sandboxRevision: current.sandboxRevision,
    };
    await tx.cloudWorktree.updateMany({
      where: { id: current.id },
      data: {
        revision: { increment: 1 },
        provisioningProgress: {
          ...progress(current),
          ...repositorySetupProgress(current, selected.externalId, setup),
          setupAttempt: next,
        },
      },
    });
    return next;
  });
  if (!(await markWorktreeExecutionClaimDispatched(row.id, value.claimId, now)))
    return;
  let receipt: Awaited<
    ReturnType<CoreFacade['cancelSandboxProjectSetup']>
  > | null = run.cancelRequested ? detail : null;
  if (!run.cancelRequested) {
    try {
      receipt = await core.cancelSandboxProjectSetup(
        row.cloudWorkspace.account.coreContextAccountId,
        value.sandboxId,
        value.repoId,
        value.key,
        value.providerSessionId,
      );
    } catch (error) {
      if (!(error instanceof CoreApiError)) throw error;
      loggerFor('cloud-worktree-setup').warn(
        'setup cancellation response unresolved',
        {
          worktreeId: row.id,
          status: error.status,
          code: error.code,
        },
      );
    }
  }
  const current = await readOwnedWorktreeRow(userId, row.externalId);
  if (current !== null) {
    if (receipt !== null) {
      const acknowledged = receipt;
      await reconcileAfterAction(
        { getSandbox: async () => acknowledged },
        current,
        value,
      );
    } else await reconcileAfterAction(core, current);
  }
  if (receipt !== null && cancellationAcknowledged(value, receipt)) return;
  const reconciled = await readOwnedWorktreeRow(userId, row.externalId);
  if (
    !['stopping', 'succeeded', 'failed'].includes(
      reconciled === null
        ? ''
        : (projectRepositorySetup(reconciled, selected.externalId)?.status ??
            ''),
    )
  )
    throw new CloudWorktreeError('cloud-worktree-provisioning-in-progress');
}

function cancellationAcknowledged(
  value: Attempt,
  detail: Awaited<ReturnType<CoreFacade['getSandbox']>>,
): boolean {
  const run = detail.projectMounts.find(
    (mount) => mount.externalId === value.repoId,
  )?.setupRun;
  return (
    detail.externalId === value.sandboxId &&
    detail.providerSessionId === value.providerSessionId &&
    run?.key === value.key &&
    run.providerSessionId === value.providerSessionId &&
    (run.cancelRequested ||
      (run.terminationConfirmed &&
        !['QUEUED', 'STARTING', 'RUNNING'].includes(run.status)))
  );
}
