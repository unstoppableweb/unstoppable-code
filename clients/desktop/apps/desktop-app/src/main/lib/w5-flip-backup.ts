import {
  withW5BackupBootstrap,
  createW5BackupBootstrapContext,
  retireW5BackupBootstrap,
  type W5BackupBootstrapProtection,
} from './w5-backup-bootstrap';
import { randomUUID } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  isEmptyW5Root,
  isW5FlipBackupMarker,
  publishW5FlipBackupCompletion,
  w5FlipBackupCompletionLocation,
  type W5FlipBackupCapturedMarker,
  type W5FlipBackupCompletionLocation,
  type W5FlipBackupMarker,
} from '@canopy/core-runtime/node/w5/flip-backup';
import {
  readW5RootEvidence,
  sameW5RootEvidenceScope,
  w5RootEvidenceScope,
  type W5RootEvidenceScope,
} from '@canopy/core-runtime/node/w5/service-history';
import {
  createReadOnlyW5BackupContext,
  observeW5LogBeforeWriters,
  w5LogMatchesObservation,
  type W5PreWriterLog,
} from '@canopy/core-runtime/node/w5/readonly-backup-position';
import { CanopyClientError, toCanopyClientError } from '@canopy/core-client';
import {
  canopyDaemonRefusal,
  canopyDaemonRefusalError,
} from '@canopy/core-client/node';
import { W5CommitLogError } from '@canopy/desktop-shared/node/w5-commit-log/errors';
import {
  isW5CommitLogHostShutDown,
  runningW5CommitLogWorkers,
  shutdownW5CommitLogHost,
} from '../w5-commit-log/commit-log-host';
import { syncDirectory, writeFileAtomically } from './atomic-file';
import {
  getDataDir,
  getW5FlipBackupMarkerPath,
  getWorkspacesRootDir,
} from './paths';
import { isErrnoException, isRecord } from './type-guards';
import {
  captureW5Backup,
  requireVerifiedW5Backup,
  verifyW5Backup,
  withW5BackupPlatform,
  W5BackupRefusedError,
  type W5BackupContext,
  type W5BackupPlatform,
  type W5BackupReadContext,
} from '@canopy/core-runtime/node/w5/backup';
import { withStorageAdmission } from './w5-storage';
import type { W5HandoffFailure } from './w5-handoff-store';

const DESKTOP_W5_BACKUP_PLATFORM: W5BackupPlatform = {
  syncDirectory,
  admit: withStorageAdmission,
};

async function desktopW5BackupRootScope(): Promise<W5RootEvidenceScope> {
  const dataDir = getDataDir();
  if (resolve(getWorkspacesRootDir()) !== join(resolve(dataDir), 'workspaces'))
    throw new W5BackupRefusedError('source-unreadable', 'W5 root projection');
  try {
    return await w5RootEvidenceScope(dataDir);
  } catch (error) {
    throw new W5BackupRefusedError('source-unreadable', 'data root', error);
  }
}

async function desktopW5BackupContext(): Promise<W5BackupReadContext> {
  const { canonicalDataRoot } = await desktopW5BackupRootScope();
  return createReadOnlyW5BackupContext(canonicalDataRoot);
}
import {
  BACKGROUND_SERVICE_BACKUP_WARNINGS,
  type BackgroundServiceBackupWarning,
} from '@canopy/desktop-shared/lib/background-service-status';

async function readCompatibilityMarker(): Promise<W5FlipBackupMarker | null> {
  let raw: string;
  try {
    raw = await readFile(getW5FlipBackupMarkerPath(), 'utf8');
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    return unknownHistory();
  }
  try {
    const value: unknown = JSON.parse(raw);
    return isW5FlipBackupMarker(value) ? value : unknownHistory();
  } catch {
    return unknownHistory();
  }
}

function completionFailure(): CanopyClientError {
  return stepError(
    'backup_refused',
    'The workspace records backup failed.',
    'completion-invalid',
  );
}

function publishCompletion(
  marker: W5FlipBackupCapturedMarker,
  capturedScope: W5RootEvidenceScope,
  expectedDirectoryScope?: W5RootEvidenceScope,
): Promise<void> {
  return publishW5FlipBackupCompletion({
    dataRoot: getDataDir(),
    marker,
    capturedScope,
    expectedDirectoryScope,
    syncDirectory,
    refusal: completionFailure,
  });
}

async function historicalCaptureVerifies(
  marker: W5FlipBackupCapturedMarker,
  scope: W5RootEvidenceScope,
): Promise<boolean> {
  if (marker.backup === 'empty-root') return true;
  let context: W5BackupReadContext;
  try {
    context = await desktopW5BackupContext();
  } catch {
    throw completionFailure();
  }
  const requireScope = async (): Promise<void> => {
    let current: W5RootEvidenceScope;
    try {
      current = await w5RootEvidenceScope(context.dataRoot);
    } catch {
      throw completionFailure();
    }
    if (!sameW5RootEvidenceScope(current, scope)) throw completionFailure();
  };
  await requireScope();
  let verified: boolean;
  try {
    const record = await verifyW5Backup(context, marker.backup);
    verified = record.position.commitId === marker.commitId;
  } catch {
    verified = false;
  }
  await requireScope();
  return verified;
}

type CompletionMetadata =
  | { readonly kind: 'missing' }
  | { readonly kind: 'unverified'; readonly path: string }
  | {
      readonly kind: 'found';
      readonly marker: W5FlipBackupCapturedMarker;
      readonly scope: W5RootEvidenceScope;
      readonly directoryScope: W5RootEvidenceScope;
      readonly path: string;
    };

async function readCompletionMetadata(): Promise<CompletionMetadata> {
  let location: W5FlipBackupCompletionLocation;
  try {
    location = await w5FlipBackupCompletionLocation(getDataDir());
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT')
      return { kind: 'missing' };
    throw completionFailure();
  }
  const { scope, directoryScope, path } = location;
  let value: unknown;
  try {
    value = await readW5RootEvidence(path);
  } catch {
    return { kind: 'unverified', path };
  }
  if (value === undefined) return { kind: 'missing' };
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !sameW5RootEvidenceScope(value.scope, scope) ||
    !isW5FlipBackupMarker(value.marker) ||
    value.marker.state !== 'captured'
  )
    return { kind: 'unverified', path };
  return { kind: 'found', marker: value.marker, scope, directoryScope, path };
}

type Completion =
  | { readonly kind: 'verified'; readonly marker: W5FlipBackupCapturedMarker }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unverified'; readonly path: string };

async function readCompletion(): Promise<Completion> {
  const completed = await readCompletionMetadata();
  if (completed.kind !== 'found') return completed;
  const { marker, scope, directoryScope, path } = completed;
  if (!(await historicalCaptureVerifies(marker, scope)))
    return { kind: 'unverified', path };
  try {
    await publishCompletion(marker, scope, directoryScope);
  } catch {
    throw completionFailure();
  }
  return { kind: 'verified', marker };
}

async function setAsideUnverifiedEvidence(
  paths: readonly string[],
  scope: W5RootEvidenceScope,
): Promise<void> {
  if (paths.length === 0) return;
  if (!sameW5RootEvidenceScope(await w5RootEvidenceScope(getDataDir()), scope))
    throw completionFailure();
  for (const path of paths) {
    try {
      await rename(path, `${path}.unverified-${randomUUID()}`);
    } catch (error) {
      if (!isErrnoException(error) || error.code !== 'ENOENT') throw error;
    }
    await syncDirectory(dirname(path));
  }
}

function unknownHistory(): W5FlipBackupMarker {
  return {
    version: 1,
    state: 'deferred',
    deferredAt: new Date(0).toISOString(),
    buildVersion: 'unknown',
  };
}

async function writeMarker(marker: W5FlipBackupMarker): Promise<void> {
  await writeFileAtomically(
    getW5FlipBackupMarkerPath(),
    `${JSON.stringify(marker, null, 2)}\n`,
    { durable: true, mode: 0o600 },
  );
}

const STEP_FAILURES = [
  'backup_refused',
  'in_process_host_running',
] as const satisfies readonly W5HandoffFailure[];
type StepFailure = (typeof STEP_FAILURES)[number];

function stepError(
  failure: StepFailure,
  message: string,
  detail?: string,
  underlying?: unknown,
): CanopyClientError {
  const error = new CanopyClientError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
    details: { w5Handoff: failure, ...(detail !== undefined && { detail }) },
  });
  if (underlying !== undefined)
    Object.defineProperty(error, 'cause', {
      value: underlying,
      configurable: true,
      writable: true,
    });
  return error;
}

export function w5FlipStepFailure(
  error: unknown,
): { readonly failure: StepFailure; readonly detail?: string } | null {
  const { details } = toCanopyClientError(error).payload;
  if (!isRecord(details)) return null;
  const failure = STEP_FAILURES.find((f) => f === details.w5Handoff);
  if (!failure) return null;
  return typeof details.detail === 'string'
    ? { failure, detail: details.detail }
    : { failure };
}

const writerHeld = (error: unknown): boolean =>
  error instanceof W5CommitLogError && error.code === 'WRITER_UNAVAILABLE';

let daemonServedScope: W5RootEvidenceScope | undefined;

export async function noteW5DaemonServed(
  scope: W5RootEvidenceScope,
): Promise<void> {
  if (!sameW5RootEvidenceScope(await w5RootEvidenceScope(getDataDir()), scope))
    throw completionFailure();
  daemonServedScope = scope;
}

function daemonServedHere(scope: W5RootEvidenceScope): boolean {
  if (!sameW5RootEvidenceScope(daemonServedScope, scope)) {
    daemonServedScope = undefined;
    return false;
  }
  return true;
}

interface CaptureRefusal {
  readonly warning: BackgroundServiceBackupWarning;
  readonly failure: CanopyClientError;
}

async function captureOnce(
  previous: W5FlipBackupMarker | null,
  buildVersion: string,
  unverified: readonly string[],
  protection?: W5BackupBootstrapProtection,
  bootstrapContext?: W5BackupContext,
): Promise<CaptureRefusal | undefined> {
  let backup: string;
  let commitId: number;
  let scope: W5RootEvidenceScope;
  try {
    if (protection) {
      const rootScope = await desktopW5BackupRootScope();
      if (runningW5CommitLogWorkers() !== 0)
        throw new Error('The ordinary W5 host is running.');
      const context = createW5BackupBootstrapContext(
        rootScope.canonicalDataRoot,
      );
      return await withW5BackupBootstrap(
        context,
        {
          claimHandle: protection.claimHandle,
          assertHeld: async (): Promise<void> => {
            await protection.assertHeld();
            if (
              !sameW5RootEvidenceScope(
                await desktopW5BackupRootScope(),
                rootScope,
              )
            )
              throw new W5BackupRefusedError('source-changed', 'data root');
          },
          retainClaim: (): void => protection.retainClaim(),
        },
        () =>
          captureOnce(previous, buildVersion, unverified, undefined, context),
      );
    }
    const context = bootstrapContext ?? (await desktopW5BackupContext());
    scope = await w5RootEvidenceScope(context.dataRoot);
    try {
      const captured = await withW5BackupPlatform(
        DESKTOP_W5_BACKUP_PLATFORM,
        async () => {
          const path = await captureW5Backup(context);
          return {
            path,
            commitId: (await requireVerifiedW5Backup(context, path, 0)).position
              .commitId,
          };
        },
      );
      backup = captured.path;
      commitId = captured.commitId;
    } catch (error) {
      if (!(error instanceof W5BackupRefusedError)) throw error;
      if (
        error.reason !== 'missing-source' ||
        error.resource !== 'index.json' ||
        !(await isEmptyW5Root(context))
      ) {
        const warning = BACKGROUND_SERVICE_BACKUP_WARNINGS.find(
          (reason) => reason === error.reason,
        );
        if (warning === undefined) throw error;
        return {
          warning,
          failure: stepError(
            'backup_refused',
            'The workspace records backup failed.',
            error.reason,
            error,
          ),
        };
      }
      backup = 'empty-root';
      commitId = 0;
    }
  } catch (error) {
    if (canopyDaemonRefusal(error) || w5FlipStepFailure(error)) throw error;
    if (writerHeld(error)) {
      if (previous === null) await deferMarker(buildVersion).catch(() => {});
      throw canopyDaemonRefusalError(
        'writer_held',
        'Another app holds the workspace records.',
      );
    }
    throw stepError(
      'backup_refused',
      'The workspace records backup failed.',
      error instanceof W5BackupRefusedError ? error.reason : 'host-unavailable',
      error,
    );
  }
  try {
    const marker: W5FlipBackupCapturedMarker = {
      version: 1,
      state: 'captured',
      backup,
      commitId,
      capturedAt: new Date().toISOString(),
      buildVersion,
      capture: 'captured-after-flip',
    };
    await setAsideUnverifiedEvidence(unverified, scope);
    await publishCompletion(marker, scope);
    await writeMarker(marker);
  } catch (error) {
    throw stepError(
      'backup_refused',
      'The workspace records backup failed.',
      'marker-unwritable',
      error,
    );
  }
  return undefined;
}

const logsBeforeWriters: {
  readonly scope: W5RootEvidenceScope;
  readonly log: Promise<W5PreWriterLog>;
}[] = [];

function observeLogBeforeWriters(
  scope: W5RootEvidenceScope,
  protection?: W5BackupBootstrapProtection,
): Promise<W5PreWriterLog> {
  const known = logsBeforeWriters.find((entry) =>
    sameW5RootEvidenceScope(entry.scope, scope),
  );
  if (known) return known.log;
  const log = observeW5LogBeforeWriters(
    scope.canonicalDataRoot,
    syncDirectory,
    () => admitLogSetAside(scope, protection),
  );
  logsBeforeWriters.push({ scope, log });
  return log;
}

async function admitLogSetAside(
  scope: W5RootEvidenceScope,
  protection?: W5BackupBootstrapProtection,
): Promise<boolean> {
  if (isW5CommitLogHostShutDown() || runningW5CommitLogWorkers() !== 0)
    return false;
  try {
    await protection?.assertHeld();
    return sameW5RootEvidenceScope(
      await w5RootEvidenceScope(getDataDir()),
      scope,
    );
  } catch {
    return false;
  }
}

function advisoryLogHolds(
  scope: W5RootEvidenceScope,
  log: W5PreWriterLog,
): Promise<boolean> {
  return w5LogMatchesObservation(scope.canonicalDataRoot, log);
}

let advisoryLaunch:
  | {
      readonly scope: W5RootEvidenceScope;
      readonly warning: BackgroundServiceBackupWarning;
      readonly log: W5PreWriterLog;
    }
  | undefined;

export type W5FlipPreparation =
  | { readonly kind: 'prepared' }
  | {
      readonly kind: 'advisory';
      readonly reason: BackgroundServiceBackupWarning;
    };

export async function prepareW5FlipSpawn(
  buildVersion: string,
  protection?: W5BackupBootstrapProtection,
): Promise<W5FlipPreparation> {
  let scope: W5RootEvidenceScope;
  try {
    scope = await w5RootEvidenceScope(getDataDir());
  } catch (error) {
    throw stepError(
      'backup_refused',
      'The workspace records backup failed.',
      'source-unreadable',
      error,
    );
  }
  let advisory: (CaptureRefusal & { readonly log: W5PreWriterLog }) | undefined;
  const respawnAdvisory = (failure: CanopyClientError): void => {
    const cached =
      advisoryLaunch && sameW5RootEvidenceScope(advisoryLaunch.scope, scope)
        ? advisoryLaunch
        : undefined;
    if (!cached) throw failure;
    advisory = { warning: cached.warning, failure, log: cached.log };
  };
  const unverified: string[] = [];
  const capture = async (
    previous: W5FlipBackupMarker | null,
  ): Promise<void> => {
    const log = await observeLogBeforeWriters(scope, protection);
    const refused = await captureOnce(
      previous,
      buildVersion,
      unverified,
      protection,
    );
    if (!refused) return;
    if (!(await advisoryLogHolds(scope, log))) throw refused.failure;
    advisory = { ...refused, log };
  };
  const completed = await readCompletion();
  if (completed.kind === 'unverified') unverified.push(completed.path);
  const legacy =
    completed.kind === 'verified' ? null : await readCompatibilityMarker();
  let captured = completed.kind === 'verified';
  if (
    !captured &&
    legacy?.state === 'captured' &&
    legacy.backup !== 'empty-root'
  ) {
    if (await historicalCaptureVerifies(legacy, scope)) {
      try {
        await setAsideUnverifiedEvidence(unverified, scope);
        await publishCompletion(legacy, scope);
      } catch {
        throw completionFailure();
      }
      captured = true;
    } else unverified.push(getW5FlipBackupMarkerPath());
  }
  if (!captured) {
    if (!isW5CommitLogHostShutDown()) await capture(legacy);
    else if (!daemonServedHere(scope))
      respawnAdvisory(
        legacy?.state === 'captured' || unverified.length > 0
          ? completionFailure()
          : stepError(
              'backup_refused',
              'The workspace records backup failed.',
              'host-stopped',
            ),
      );
  }
  await stopInProcessW5Host();
  if (!sameW5RootEvidenceScope(await w5RootEvidenceScope(getDataDir()), scope))
    throw completionFailure();
  if (!advisory) return { kind: 'prepared' };
  if (!(await advisoryLogHolds(scope, advisory.log))) throw advisory.failure;
  try {
    await protection?.assertHeld();
  } catch (error) {
    throw stepError(
      'backup_refused',
      'The workspace records backup failed.',
      'host-unavailable',
      error,
    );
  }
  advisoryLaunch = { scope, warning: advisory.warning, log: advisory.log };
  return { kind: 'advisory', reason: advisory.warning };
}

export async function stopInProcessW5Host(): Promise<void> {
  let bootstrapFailed = false;
  try {
    await retireW5BackupBootstrap();
  } catch {
    bootstrapFailed = true;
  }
  await shutdownW5CommitLogHost();
  if (bootstrapFailed || runningW5CommitLogWorkers() !== 0)
    throw stepError(
      'in_process_host_running',
      'The in-app workspace records host did not stop.',
    );
}

async function deferMarker(buildVersion: string): Promise<void> {
  const marker: W5FlipBackupMarker = {
    version: 1,
    state: 'deferred',
    deferredAt: new Date().toISOString(),
    buildVersion,
  };
  try {
    await writeFileAtomically(
      getW5FlipBackupMarkerPath(),
      `${JSON.stringify(marker, null, 2)}\n`,
      {
        durable: true,
        mode: 0o600,
        overwrite: false,
      },
    );
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'EEXIST') throw error;
  }
}

export async function deferW5FlipBackup(buildVersion: string): Promise<void> {
  if ((await readCompletionMetadata()).kind !== 'missing') return;
  if ((await readCompatibilityMarker()) !== null) return;
  await deferMarker(buildVersion);
}
