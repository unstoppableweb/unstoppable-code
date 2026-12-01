// Setup scripts describe project health, separately from checkout readiness.
import { z } from 'zod';
import type { CloudWorktreeSetupStatus } from './cloud-worktree-contracts';
import type { CloudCoreSandboxDetail } from './core-wire';
import {
  sanitizeDiagnostic,
  sanitizeSetupOutput,
} from './cloud-worktree-diagnostic';

export const worktreeSetupStatusSchema = z.object({
  manual: z.boolean().optional(),
  status: z.enum([
    'pending',
    'failed',
    'running',
    'stopping',
    'succeeded',
    'blocked',
  ]),
  exitCode: z.number().int().nullable(),
  output: z.string().max(128_001).nullable(),
  command: z.string().optional(),
  startedAtMs: z.number().finite().nullable().optional(),
  finishedAtMs: z.number().finite().nullable().optional(),
  durationMs: z.number().finite().nonnegative().optional(),
  timedOut: z.boolean().optional(),
  startError: z.string().max(2_001).optional(),
  canCancel: z.boolean().optional(),
  runKey: z.string().optional(),
});
/** Unknown attempts keep their original checkout generation fenced. */
export function hasWorktreeSetupAttempt(row: {
  readonly provisioningProgress: unknown;
}): boolean {
  const value = row.provisioningProgress;
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Reflect.get(value, 'setupAttempt') != null
  );
}

export function parseWorktreeSetupStatus(
  progress: unknown,
): CloudWorktreeSetupStatus | null {
  const parsed = z
    .object({ setup: worktreeSetupStatusSchema })
    .safeParse(progress);
  return parsed.success ? parsed.data.setup : null;
}

export function projectWorktreeSetup(row: {
  readonly provisioningProgress: unknown;
  readonly coreSandboxId: string | null;
  readonly sandboxRevision: number;
}): CloudWorktreeSetupStatus | null {
  const parsed = z
    .object({
      setupBinding: z.object({
        sandboxId: z.string(),
        sandboxRevision: z.number().int(),
      }),
    })
    .safeParse(row.provisioningProgress);
  if (
    !parsed.success ||
    parsed.data.setupBinding.sandboxId !== row.coreSandboxId ||
    parsed.data.setupBinding.sandboxRevision !== row.sandboxRevision
  )
    return null;
  return parseWorktreeSetupStatus(row.provisioningProgress);
}

type SetupRow = {
  readonly provisioningProgress: unknown;
  readonly coreSandboxId: string | null;
  readonly sandboxRevision: number;
  readonly repositories: readonly { readonly externalId: string }[];
};

/** Legacy rows store only the root; new rows keep each mount's own receipt. */
export function projectRepositorySetup(
  row: SetupRow,
  repositoryId: string,
): CloudWorktreeSetupStatus | null {
  if (
    !row.repositories.some(
      (repository) => repository.externalId === repositoryId,
    )
  )
    return null;
  const parsed = z
    .object({
      setupBinding: z.object({
        sandboxId: z.string(),
        sandboxRevision: z.number().int(),
      }),
      repositorySetups: z
        .record(z.string(), worktreeSetupStatusSchema.nullable())
        .nullish(),
    })
    .safeParse(row.provisioningProgress);
  if (
    !parsed.success ||
    parsed.data.setupBinding.sandboxId !== row.coreSandboxId ||
    parsed.data.setupBinding.sandboxRevision !== row.sandboxRevision
  )
    return null;
  if (parsed.data.repositorySetups != null)
    return parsed.data.repositorySetups[repositoryId] ?? null;
  return row.repositories[0]?.externalId === repositoryId
    ? projectWorktreeSetup(row)
    : null;
}

/** The worktree notice follows active/failed commands, ignoring manual idle scripts. */
export function aggregateRepositorySetup(
  setups: readonly (CloudWorktreeSetupStatus | null)[],
): CloudWorktreeSetupStatus | null {
  const visible = setups.filter(
    (setup): setup is CloudWorktreeSetupStatus =>
      setup !== null && !setup.manual,
  );
  for (const status of [
    'blocked',
    'stopping',
    'running',
    'pending',
    'failed',
    'succeeded',
  ]) {
    const found = visible.find((setup) => setup.status === status);
    if (found) return found;
  }
  return null;
}

export function repositorySetupProgress(
  row: SetupRow,
  repositoryId: string,
  setup: CloudWorktreeSetupStatus | null,
) {
  const repositorySetups = Object.fromEntries(
    row.repositories.map((repository) => {
      const value =
        repository.externalId === repositoryId
          ? setup
          : projectRepositorySetup(row, repository.externalId);
      return [repository.externalId, value === null ? null : { ...value }];
    }),
  );
  const aggregate = aggregateRepositorySetup(Object.values(repositorySetups));
  return {
    repositorySetups,
    setup: aggregate === null ? null : { ...aggregate },
    setupBinding: {
      sandboxId: row.coreSandboxId,
      sandboxRevision: row.sandboxRevision,
    },
  };
}

export function setupFromSandbox(
  detail: CloudCoreSandboxDetail,
  repoId: string,
): CloudWorktreeSetupStatus | null {
  const mount = detail.projectMounts.find(
    (mount) => mount.externalId === repoId,
  );
  // History supplies display metadata after a verified resume. A scheduled
  // current command takes priority, and callers must not use history as the
  // acknowledgement of an admitted invocation.
  const run =
    mount?.setupRun ?? (mount?.setupPending ? null : mount?.setupLastRun);
  const historical = mount?.setupRun == null;
  if (run) {
    if (!historical && run.providerSessionId !== detail.providerSessionId)
      return null;
    const active = ['QUEUED', 'STARTING', 'RUNNING'].includes(run.status);
    if (historical && (active || !run.terminationConfirmed)) return null;
    if (!active && !run.terminationConfirmed) {
      return {
        status: 'blocked',
        runKey: run.key,
        command: sanitizeSetupOutput(run.command) ?? '',
        output:
          sanitizeSetupOutput(run.output) ??
          'Setup stopped responding before its child process could be confirmed stopped. The checkout has been retained.',
        exitCode: null,
        canCancel: false,
      };
    }
    const startedAtMs =
      run.startedAt === null ? null : Date.parse(run.startedAt);
    const finishedAtMs =
      run.completedAt === null ? null : Date.parse(run.completedAt);
    return {
      status: active
        ? run.cancelRequested
          ? 'stopping'
          : 'running'
        : run.status === 'SUCCEEDED'
          ? 'succeeded'
          : 'failed',
      runKey: run.key,
      command: sanitizeSetupOutput(run.command) ?? '',
      output: sanitizeSetupOutput(run.output),
      // Desktop treats an explicitly cancelled run as Stopped, independent of
      // the shell/provider's signal exit encoding (for example 130).
      exitCode: run.status === 'CANCELLED' ? null : run.exitCode,
      startedAtMs,
      finishedAtMs,
      durationMs:
        startedAtMs !== null && finishedAtMs !== null
          ? Math.max(0, finishedAtMs - startedAtMs)
          : 0,
      timedOut: run.timedOut,
      canCancel: active && run.canCancel && !run.cancelRequested,
      ...(!active && run.startError
        ? {
            startError:
              sanitizeDiagnostic(run.startError.message) ??
              'Setup could not start.',
          }
        : {}),
    };
  }
  if (mount?.setupPending) {
    return {
      status: 'running',
      command: sanitizeSetupOutput(mount.setupPending.command) ?? '',
      output: null,
      exitCode: null,
      canCancel: false,
    };
  }
  const results = mount?.commandResults;
  if (!results) return null;
  const failed = results.find((result) => !result.success);
  return failed
    ? {
        status: 'failed',
        exitCode: failed.exitCode,
        output:
          sanitizeDiagnostic(
            [failed.stdout, failed.stderr].filter(Boolean).join('\n'),
          ) ?? `Setup command exited with code ${failed.exitCode}.`,
      }
    : { status: 'succeeded', exitCode: null, output: null };
}
