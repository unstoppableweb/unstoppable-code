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
): Promise<PipelinePackageDismissalSetResult> {
  const idempotencyKey = randomUUID();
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

const KEYED_RESEND_DELAYS_MS = [250, 1_000, 2_500] as const;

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

export async function upsertPackageInstallInDaemon(
  record: CapabilityPackageInstallRecordV1,
): Promise<void> {
  const idempotencyKey = randomUUID();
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
        } catch {}
      }
    }
    throw error;
  }
}

export async function removePackageInstallInDaemon(
  owner: CapabilityPackageInstallOwner,
  guard: { readonly ifRecord?: CapabilityPackageInstallRecordV1 } = {},
): Promise<void> {
  const idempotencyKey = randomUUID();
  await sendInstallWrite((session) =>
    session.instruction(
      'core.pipeline.packageInstalls.remove',
      {
        owner,
        ...(guard.ifRecord
          ? { ifRecord: normalizedInstallRecord(guard.ifRecord) }
          : {}),
      },
      { metadata: { idempotencyKey } },
    ),
  );
}

export async function insertPackageInstallIfAbsentInDaemon(
  record: CapabilityPackageInstallRecordV1,
): Promise<boolean> {
  const idempotencyKey = randomUUID();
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

export async function repinPackageInstallLocalContentInDaemon(
  owner: CapabilityPackageInstallOwner,
  expected: string,
  next: string,
): Promise<boolean> {
  const idempotencyKey = randomUUID();
  const result = await sendInstallWrite((session) =>
    session.instruction(
      'core.pipeline.packageInstalls.repinLocalContent',
      { owner, expected, next },
      { metadata: { idempotencyKey } },
    ),
  );
  return result.repinned;
}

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

export async function releasePackageInstallsInDaemon(
  packageDigest: string,
  observed: readonly CapabilityPackageInstallRecordV1[],
): Promise<number> {
  const idempotencyKey = randomUUID();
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
