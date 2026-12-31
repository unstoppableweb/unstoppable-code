import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  parsePipelinePackageInstallRow,
  readCapabilityPackageInstalls,
  wireInstalledAt,
} from '@canopy/core-runtime/node/pipeline/package-installs/read';
import type {
  CapabilityPackageInstallOwner,
  CapabilityPackageInstallRecordV1,
} from '@canopy/execution-engine/types/pipeline';
import {
  PIPELINE_PACKAGE_GRANTS,
  type CanopyCallerDescriptor,
  type PipelinePackageDismissalListResult,
  type PipelinePackageDismissalScope,
  type PipelinePackageDismissalSetParams,
  type PipelinePackageDismissalSetResult,
  type PipelinePackageInstallRecord,
  PipelinePackageReviewParamsSchema,
  type PipelinePackageProbeFact,
  type PipelinePackageReviewParams,
  type PipelinePackageReviewResult,
  type PipelinePackageReadinessGetResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/*
 * Electron main's pipeline package operations on the daemon (CAN-9910 S6):
 * - `core.pipeline.package.installs.list`
 * - `core.pipeline.package.readiness.get`
 * - `core.pipeline.package.dismissal.list`
 * - `core.pipeline.package.dismissal.set`
 * - `core.pipeline.packageInstalls.{upsert,remove,insertIfAbsent,
 *   repinLocalContent,restore,releasePackage}` run on core-daemon, the only
 *   writer of the install ledger and its lock.
 */

export const DAEMON_PIPELINE_PACKAGE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonPipelinePackages(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_PIPELINE_PACKAGE_PLATFORMS[platform] === true
  );
}

const owner = new AbortController();

async function onSession<T>(
  run: (session: ElectronDaemonClient, canonicalDataRoot: string) => Promise<T>,
  grants: readonly CanopyCallerDescriptor['grants'][number][],
): Promise<T> {
  if (!selectDaemonPipelinePackages()) {
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'Pipeline package daemon route is not selected on this host.',
      retry: { kind: 'never' },
    });
  }
  getElectronDaemonHealth().setConsumerEnabled('pipelines', true);
  let authorityId: string;
  let canonicalDataRoot: string;
  try {
    ({ authorityId, canonicalDataRoot } =
      await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:pipeline-packages',
    authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await run(session, canonicalDataRoot);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function rethrowDaemonError(error: unknown): never {
  const reason = daemonUnreachableReason(error);
  if (reason !== null) {
    // A lost connection is already tracked by the lease's restart attempt.
    if (reason !== 'connection_lost') {
      getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
    }
    throw new CanopyOperationError({
      kind: 'unavailable',
      message: 'The background service is unavailable for pipeline packages.',
      retry: { kind: 'same_request', delayMs: 250 },
    });
  }
  if (
    (error instanceof CanopyClientError ||
      error instanceof CanopyOperationError) &&
    error.payload.kind === 'permission_denied'
  ) {
    // An attached desktop may lack the spawning desktop's proven-peer grants.
    // Keep the refusal closed and expose an unavailable host capability.
    throw new CanopyOperationError(
      {
        kind: 'capability_unavailable',
        message:
          'Pipeline package operations are unavailable to this desktop session.',
        retry: { kind: 'never' },
      },
      error,
    );
  }
  if (error instanceof CanopyClientError) {
    throw new CanopyOperationError(error.payload, error);
  }
  throw error;
}

export async function listPipelinePackageInstallsInDaemon(): Promise<
  PipelinePackageInstallRecord[]
> {
  try {
    const result = await onSession(
      (session) => session.query('core.pipeline.package.installs.list', {}),
      [PIPELINE_PACKAGE_GRANTS.read],
    );
    return result.installs;
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function getPipelinePackageReadinessInDaemon(
  pipelineId: string,
): Promise<PipelinePackageReadinessGetResult> {
  try {
    return await onSession(
      (session) =>
        session.query('core.pipeline.package.readiness.get', { pipelineId }),
      [PIPELINE_PACKAGE_GRANTS.read],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

// Keep both passes on the same proven-peer session. The renderer can only
// supply packages, never probe observations or an operation envelope.
export async function reviewTemplatePackagesInDaemon(
  packages: PipelinePackageReviewParams['packages'],
  observe: (
    probes: Extract<PipelinePackageReviewResult, { probes: unknown }>['probes'],
  ) => Promise<PipelinePackageProbeFact[]>,
): Promise<Exclude<PipelinePackageReviewResult, { probes: unknown }>> {
  const request = PipelinePackageReviewParamsSchema.parse({
    packages: packages.map(({ environmentRequirements }) => ({
      environmentRequirements,
    })),
  });
  try {
    return await onSession(
      async (session) => {
        const plan = await session.query(
          'core.pipeline.package.readiness.review',
          request,
        );
        if (!('probes' in plan)) return plan;
        const facts = await observe(plan.probes);
        const review = await session.query(
          'core.pipeline.package.readiness.review',
          { ...request, facts },
        );
        if ('probes' in review)
          throw new CanopyOperationError({
            kind: 'internal',
            message: 'The package review did not complete.',
            retry: { kind: 'never' },
          });
        return review;
      },
      [PIPELINE_PACKAGE_GRANTS.read],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function listPipelinePackageDismissalsInDaemon(
  scope: PipelinePackageDismissalScope,
): Promise<PipelinePackageDismissalListResult> {
  try {
    return await onSession(
      (session) =>
        session.query('core.pipeline.package.dismissal.list', { scope }),
      [PIPELINE_PACKAGE_GRANTS.read],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

export async function setPipelinePackageDismissalsInDaemon(
  scope: PipelinePackageDismissalScope,
  dismissals: PipelinePackageDismissalSetParams['dismissals'],
  idempotencyKey = randomUUID(),
): Promise<PipelinePackageDismissalSetResult> {
  try {
    return await onSession(
      (session) =>
        session.instruction(
          'core.pipeline.package.dismissal.set',
          {
            scope,
            dismissals: Array.from(
              new Map(
                dismissals.map((dismissal) => [
                  `${dismissal.provider}\0${dismissal.token}`,
                  dismissal,
                ]),
              ).values(),
            ),
          },
          { metadata: { idempotencyKey } },
        ),
      [PIPELINE_PACKAGE_GRANTS.read, PIPELINE_PACKAGE_GRANTS.write],
    );
  } catch (error) {
    rethrowDaemonError(error);
  }
}

const INSTALL_WRITE_GRANTS = [
  PIPELINE_PACKAGE_GRANTS.read,
  PIPELINE_PACKAGE_GRANTS.write,
] as const;

/**
 * The row the daemon stores, never the caller's object, so fields the ledger
 * does not keep are dropped here as the daemon writer drops them. A
 * parseable but oversized legacy `installedAt` is sent as its ISO form; the
 * writer matches a stored row in that same form (restore, release).
 */
function normalizedInstallRecord(
  record: CapabilityPackageInstallRecordV1,
): CapabilityPackageInstallRecordV1 {
  const normalized = parsePipelinePackageInstallRow(record);
  if (!normalized) throw new Error('Invalid pipeline package install record');
  return {
    ...normalized,
    installedAt: wireInstalledAt(normalized.installedAt),
  };
}

/** Waits before each resend of a write whose reply was lost. */
const KEYED_RESEND_DELAYS_MS = [250, 1_000, 2_500] as const;

/**
 * Sends one install ledger write, resending it under the SAME idempotency
 * key while the daemon is unreachable or asks for that key again. The daemon
 * answers a resent key with the first send's result, so a write that
 * committed before its reply was lost is never applied twice, and a later
 * write for the same owner is never undone by the resend.
 */
async function sendInstallWrite<T>(
  send: (
    session: ElectronDaemonClient,
    canonicalDataRoot: string,
  ) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await onSession(send, [...INSTALL_WRITE_GRANTS]);
    } catch (error) {
      const wait = KEYED_RESEND_DELAYS_MS[attempt];
      const resend =
        daemonUnreachableReason(error) !== null ||
        ((error instanceof CanopyClientError ||
          error instanceof CanopyOperationError) &&
          error.payload.retry.kind === 'same_idempotency_key');
      if (wait === undefined || !resend) rethrowDaemonError(error);
      await delay(wait);
    }
  }
}

/** Records (or replaces) the owner's row in the daemon's install ledger. */
export async function upsertPackageInstallInDaemon(
  record: CapabilityPackageInstallRecordV1,
  idempotencyKey = randomUUID(),
): Promise<void> {
  const params = { record: normalizedInstallRecord(record) };
  let dispatchedRoot: string | undefined;
  try {
    await sendInstallWrite((session, root) => {
      dispatchedRoot ??= root;
      return session.instruction(
        'core.pipeline.packageInstalls.upsert',
        params,
        {
          metadata: { idempotencyKey },
        },
      );
    });
  } catch (error) {
    // A subject install rolls back its files on failure. After a lost reply,
    // first check the daemon's row, including the installation time, and
    // confirm parent-directory durability before treating it as committed.
    // A rename is visible before a directory flush; an unconfirmed flush
    // cannot be resolved by inspecting the visible row alone.
    if (
      dispatchedRoot !== undefined &&
      error instanceof CanopyOperationError &&
      error.payload.code === undefined &&
      (error.payload.kind === 'unavailable' ||
        error.payload.kind === 'deadline_exceeded')
    ) {
      const rows = await readCapabilityPackageInstalls(dispatchedRoot).catch(
        () => [],
      );
      if (rows.some((row) => isDeepStrictEqual(row, params.record))) {
        try {
          await flushDirectory(dispatchedRoot);
          return;
        } catch {
          // Directory durability could not be confirmed; surface the failure.
        }
      }
    }
    throw error;
  }
}

/**
 * Drops the owner's row from the daemon's install ledger; with
 * `ifPackageDigest`, only while the row still pins that package.
 */
export async function removePackageInstallInDaemon(
  owner: CapabilityPackageInstallOwner,
  guard: {
    readonly ifRecord?: CapabilityPackageInstallRecordV1;
    ifPackageDigest?: string;
  } = {},
  idempotencyKey = randomUUID(),
): Promise<void> {
  await sendInstallWrite((session) =>
    session.instruction(
      'core.pipeline.packageInstalls.remove',
      {
        owner,
        ...(guard.ifRecord
          ? { ifRecord: normalizedInstallRecord(guard.ifRecord) }
          : {}),
        ...(guard.ifPackageDigest !== undefined
          ? { ifPackageDigest: guard.ifPackageDigest }
          : {}),
      },
      { metadata: { idempotencyKey } },
    ),
  );
}

/** Records the row only when the owner has none; true when it was recorded. */
export async function insertPackageInstallIfAbsentInDaemon(
  record: CapabilityPackageInstallRecordV1,
  idempotencyKey = randomUUID(),
): Promise<boolean> {
  const params = { record: normalizedInstallRecord(record) };
  const result = await sendInstallWrite((session) =>
    session.instruction(
      'core.pipeline.packageInstalls.insertIfAbsent',
      params,
      {
        metadata: { idempotencyKey },
      },
    ),
  );
  return result.inserted;
}

/**
 * Moves the owner's local content pin from `expected` to `next` while it
 * still pins `expected`; true when the pin moved.
 */
export async function repinPackageInstallLocalContentInDaemon(
  owner: CapabilityPackageInstallOwner,
  expected: string,
  next: string,
  idempotencyKey = randomUUID(),
): Promise<boolean> {
  const result = await sendInstallWrite((session) =>
    session.instruction(
      'core.pipeline.packageInstalls.repinLocalContent',
      { owner, expected, next },
      { metadata: { idempotencyKey } },
    ),
  );
  return result.repinned;
}

/**
 * Compare-and-swap of the owner's row: while it is exactly `expected` (null:
 * none) it becomes `replacement` (null: removed). False when the row is
 * anything else; nothing is written then.
 */
export async function restorePackageInstallInDaemon(
  owner: CapabilityPackageInstallOwner,
  expected: CapabilityPackageInstallRecordV1 | null,
  replacement: CapabilityPackageInstallRecordV1 | null,
  idempotencyKey: string = randomUUID(),
): Promise<boolean> {
  const params = {
    owner,
    expected: expected === null ? null : normalizedInstallRecord(expected),
    replacement:
      replacement === null ? null : normalizedInstallRecord(replacement),
  };
  const result = await sendInstallWrite((session) =>
    session.instruction('core.pipeline.packageInstalls.restore', params, {
      metadata: { idempotencyKey },
    }),
  );
  return result.restored;
}

/**
 * Releases a package's pipeline rows in one daemon write: while no other
 * owner installs the package, the rows still exactly as `observed` go, all
 * or none. Answers how many went.
 */
export async function releasePackageInstallsInDaemon(
  packageDigest: string,
  observed: readonly CapabilityPackageInstallRecordV1[],
  idempotencyKey = randomUUID(),
): Promise<number> {
  const params = {
    packageDigest,
    observed: observed.map(normalizedInstallRecord),
  };
  const result = await sendInstallWrite((session) =>
    session.instruction(
      'core.pipeline.packageInstalls.releasePackage',
      params,
      {
        metadata: { idempotencyKey },
      },
    ),
  );
  return result.released;
}
