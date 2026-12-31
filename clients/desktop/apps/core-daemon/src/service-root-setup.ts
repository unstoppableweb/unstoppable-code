import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { basename, join, relative } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  readTrustedRecord,
  type TrustedRecord,
} from '@canopy/core-runtime/node/preferences/migration-ledger';
import {
  captureW5Backup,
  requireVerifiedW5Backup,
  verifyW5Backup,
  withW5BackupPlatform,
  W5BackupRefusedError,
  type W5BackupReadContext,
} from '@canopy/core-runtime/node/w5/backup';
import {
  W5CommitLogError,
  W5CommitRefusedError,
} from '@canopy/core-runtime/node/w5/commit-log/errors';
import { w5ErrorDiagnostics } from '@canopy/core-runtime/node/w5/error-diagnostics';
import {
  isEmptyW5Root,
  isW5FlipBackupMarker,
  publishW5FlipBackupCompletion,
  w5FlipBackupCompletionLocation,
  type W5FlipBackupCompletionLocation,
} from '@canopy/core-runtime/node/w5/flip-backup';
import {
  createReadOnlyW5BackupContext,
  observeW5LogBeforeWriters,
  w5LogMatchesObservation,
} from '@canopy/core-runtime/node/w5/readonly-backup-position';
import {
  readW5RootEvidence,
  readW5ServiceHistory,
  sameW5RootEvidenceScope,
  w5RootEvidenceScope,
  W5ServiceHistoryError,
} from '@canopy/core-runtime/node/w5/service-history';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { BACKGROUND_SERVICE_BACKUP_WARNINGS } from '@canopy/protocol/remote-control/shell/background-service';
import { APP_HOME_MOVES } from '@canopy/core-runtime/node/workspace/app-home-move';
import { finishAppHomeMoves, pendingAppHomeMoves } from './service-home-move';
import {
  AppSetupRequiredError,
  RecordsBackupFailedError,
  type AppSetupStep,
} from './service-root-errors';

const APP_WORKSPACES_KEY = 'app_workspaces';
const PIPELINE_EDITOR_WORKSPACE_KEY = 'pipeline_editor_app_workspace';

const OLD_APP_CHAT_FOLDERS = [
  { id: APP_ADVISOR_PROJECT_ID, movedBy: APP_WORKSPACES_KEY },
  { id: PLAN_EXPLORE_CHAT_PROJECT_ID, movedBy: APP_WORKSPACES_KEY },
  { id: CODE_REVIEW_CHAT_PROJECT_ID, movedBy: APP_WORKSPACES_KEY },
  { id: PIPELINE_EDITOR_PROJECT_ID, movedBy: PIPELINE_EDITOR_WORKSPACE_KEY },
] as const;

type ReportUnreadable = (path: string, error: unknown) => void;

export type AppSetupCheck =
  | { readonly kind: 'complete' }
  | {
      readonly kind: 'pending';
      readonly step: AppSetupStep;
      readonly onlyHomes: boolean;
    }
  | {
      readonly kind: 'record_untrusted';
      readonly reason: 'damaged' | 'newer_version' | 'unreadable';
    };

function log(
  level: 'info' | 'warn',
  message: string,
  details?: Readonly<Record<string, unknown>>,
): void {
  process.stderr.write(
    `${JSON.stringify({ level, message, ...(details && { details }) })}\n`,
  );
}

function errorField(error: unknown, key: 'code' | 'path'): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, key)
    : undefined;
}

function systemErrorCode(error: unknown): string | undefined {
  const code = errorField(error, 'code');
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code)
    ? code
    : w5ErrorDiagnostics(error).errorCode;
}

function isAbsent(error: unknown): boolean {
  const code = errorField(error, 'code');
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function exists(
  path: string,
  unreadable: ReportUnreadable,
): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (!isAbsent(error)) unreadable(path, error);
    return false;
  }
}

async function indexedWorkspaceTypes(
  dataRoot: string,
  unreadable: ReportUnreadable,
): Promise<ReadonlyMap<string, unknown>> {
  const types = new Map<string, unknown>();
  const path = join(dataRoot, 'workspaces', 'index.json');
  try {
    const index: unknown = JSON.parse(await readFile(path, 'utf8'));
    const rows: unknown =
      typeof index === 'object' && index !== null
        ? Reflect.get(index, 'workspaces')
        : undefined;
    if (!Array.isArray(rows)) return types;
    const entries: readonly unknown[] = rows;
    for (const row of entries) {
      if (typeof row !== 'object' || row === null) continue;
      const id: unknown = Reflect.get(row, 'id');
      if (typeof id === 'string') types.set(id, Reflect.get(row, 'type'));
    }
    return types;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !isAbsent(error))
      unreadable(path, error);
    return types;
  }
}

export async function checkAppSetup(
  dataRoot: string,
  unreadable: ReportUnreadable,
): Promise<AppSetupCheck> {
  let record: TrustedRecord;
  try {
    record = await readTrustedRecord(dataRoot);
  } catch (error) {
    unreadable(join(dataRoot, 'migrations.json'), error);
    return { kind: 'record_untrusted', reason: 'unreadable' };
  }
  if (record.kind === 'untrusted')
    return { kind: 'record_untrusted', reason: record.reason };
  const { state } = record;
  const ran = (key: string): boolean => state[key] === true;
  const found = (...path: string[]): Promise<boolean> =>
    exists(join(dataRoot, ...path), unreadable);
  const holdsChats = async (
    folder: string,
    id: string,
    scopeId: string,
  ): Promise<boolean> =>
    (await found(folder, id, 'chats', `${scopeId}.json`)) ||
    (await found(folder, id, 'chat-storage-v2', scopeId));
  const pending = (step: AppSetupStep): AppSetupCheck => ({
    kind: 'pending',
    step,
    onlyHomes: false,
  });

  if (!ran('cowork_workspaces') && (await found('standalone-chat')))
    return pending('chat_projects');
  const indexed = await indexedWorkspaceTypes(dataRoot, unreadable);
  for (const { id, movedBy } of OLD_APP_CHAT_FOLDERS)
    if (!ran(movedBy) && !indexed.has(id) && (await found('workspaces', id)))
      return pending('app_chat_folders');
  const holdsUnsplitChats = async (): Promise<boolean> => {
    if (
      !ran('app_advisor_work_entries') &&
      (await holdsChats(
        'app-workspaces',
        APP_ADVISOR_PROJECT_ID,
        APP_ADVISOR_WORKTREE_ID,
      ))
    )
      return true;
    if (!ran('cowork_work_entries'))
      for (const [id, type] of indexed)
        if (
          type === 'cowork' &&
          (await holdsChats('workspaces', id, COWORK_HOME_WORKTREE_ID))
        )
          return true;
    return false;
  };
  for (const { projectId, after, movedBy, stateEntry } of APP_HOME_MOVES)
    if (
      !ran(movedBy) &&
      ((await found(stateEntry)) ||
        (ran(after) && (await found('app-workspaces', projectId))))
    )
      return {
        kind: 'pending',
        step: 'app_home_folders',
        onlyHomes: !(await holdsUnsplitChats()),
      };
  return (await holdsUnsplitChats())
    ? pending('unsplit_chats')
    : { kind: 'complete' };
}

function unreadableRecordsFolder(error: unknown): RecordsBackupFailedError {
  return new RecordsBackupFailedError('unavailable', {
    file: 'w5',
    code: systemErrorCode(error),
    cause: error,
  });
}

async function readServiceHistory(
  dataRoot: string,
  os: PlatformOperatingSystem,
): Promise<'none' | 'served' | 'refused'> {
  try {
    return (await readW5ServiceHistory(dataRoot, os)) === undefined
      ? 'none'
      : 'served';
  } catch (error) {
    if (!(error instanceof W5ServiceHistoryError))
      throw unreadableRecordsFolder(error);
    await lstat(join(dataRoot, 'w5', 'daemon-service-history.json')).catch(
      (cause: unknown) => {
        if (errorField(cause, 'code') !== 'ENOENT')
          throw unreadableRecordsFolder(cause);
      },
    );
    return 'refused';
  }
}

async function backupsWithoutLog(
  dataRoot: string,
  completionPath?: string,
): Promise<string[]> {
  const w5 = join(dataRoot, 'w5');
  const completion =
    completionPath === undefined ? undefined : basename(completionPath);
  try {
    if (
      (await readdir(w5)).some(
        (name) => name !== 'backups' && name !== completion,
      )
    )
      return [];
    const found: string[] = [];
    for (const name of await readdir(join(w5, 'backups')))
      if ((await readdir(join(w5, 'backups', name))).length > 0)
        found.push(`w5/backups/${name}`);
    return found;
  } catch {
    return [];
  }
}

async function completedBackupHolds(
  context: W5BackupReadContext,
): Promise<boolean> {
  let location: W5FlipBackupCompletionLocation;
  try {
    location = await w5FlipBackupCompletionLocation(context.dataRoot);
  } catch (error) {
    if (errorField(error, 'code') === 'ENOENT') return false;
    throw error;
  }
  const completion = relative(location.scope.canonicalDataRoot, location.path);
  const invalid = async (
    file: string,
    cause?: unknown,
  ): Promise<RecordsBackupFailedError> => {
    const blocking = [
      completion,
      ...(await backupsWithoutLog(context.dataRoot, location.path)),
    ];
    return new RecordsBackupFailedError('completion-invalid', {
      file,
      code: systemErrorCode(cause),
      advice: `An earlier backup is on record but can't be used. Move ${blocking.join(' and ')} out of w5, then start the service again.`,
      cause,
    });
  };
  let value: unknown;
  try {
    value = await readW5RootEvidence(location.path);
  } catch (error) {
    throw await invalid(completion, error);
  }
  if (value === undefined) return false;
  const marker: unknown =
    typeof value === 'object' && value !== null
      ? Reflect.get(value, 'marker')
      : undefined;
  if (
    typeof value !== 'object' ||
    value === null ||
    !sameW5RootEvidenceScope(Reflect.get(value, 'scope'), location.scope) ||
    !isW5FlipBackupMarker(marker) ||
    marker.state !== 'captured'
  )
    throw await invalid(completion);
  const { backup, commitId } = marker;
  if (backup === 'empty-root') return true;
  const unusableBackup = async (
    cause?: unknown,
  ): Promise<RecordsBackupFailedError> => {
    const code = systemErrorCode(cause);
    if (
      cause !== undefined &&
      (code !== undefined || !(cause instanceof W5BackupRefusedError))
    )
      return new RecordsBackupFailedError('unavailable', {
        file: backup,
        code,
        advice:
          "The service couldn't check the earlier backup. Leave that backup where it is, fix the error, then start the service again.",
        cause,
      });
    return invalid(backup, cause);
  };
  const record = await verifyW5Backup(context, backup).catch(
    async (error: unknown) => {
      throw await unusableBackup(error);
    },
  );
  if (record.position.commitId !== commitId) throw await unusableBackup();
  return true;
}

async function discardUnrecordedBackups(
  dataRoot: string,
  directories: readonly string[],
): Promise<void> {
  if (directories.length === 0) return;
  const { path } = await w5FlipBackupCompletionLocation(dataRoot);
  if ((await readW5RootEvidence(path)) !== undefined) return;
  for (const directory of directories)
    await rm(directory, { recursive: true, force: true });
}

async function captureBackup(
  readOnly: W5BackupReadContext,
  buildVersion: string,
): Promise<void> {
  const { dataRoot } = readOnly;
  const created: string[] = [];
  const context: W5BackupReadContext = {
    ...readOnly,
    captureCreated: async (directory) => {
      created.push(directory);
      await readOnly.captureCreated?.(directory);
    },
  };
  try {
    const capturedScope = await w5RootEvidenceScope(dataRoot);
    const backup = await captureW5Backup(context);
    const { position } = await requireVerifiedW5Backup(context, backup, 0);
    await publishW5FlipBackupCompletion({
      dataRoot,
      capturedScope,
      marker: {
        version: 1,
        state: 'captured',
        backup,
        commitId: position.commitId,
        capturedAt: new Date().toISOString(),
        buildVersion,
        capture: 'before-flip',
      },
      syncDirectory: flushDirectory,
      refusal: () =>
        new RecordsBackupFailedError('completion-invalid', {
          file: 'w5/flip-backup-completion.*.json',
        }),
    });
  } catch (error) {
    await discardUnrecordedBackups(dataRoot, created).catch(() => undefined);
    if (
      error instanceof W5BackupRefusedError &&
      error.reason === 'missing-source' &&
      error.resource === 'index.json' &&
      (await isEmptyW5Root(context))
    )
      return;
    throw error;
  }
}

async function backupFailure(
  dataRoot: string,
  error: unknown,
): Promise<RecordsBackupFailedError> {
  if (error instanceof RecordsBackupFailedError) return error;
  const code = systemErrorCode(error);
  if (error instanceof W5BackupRefusedError)
    return new RecordsBackupFailedError(error.reason, {
      file: error.resource,
      code,
      cause: error,
    });
  if (error instanceof W5CommitLogError) {
    if (error.code === 'WRITER_UNAVAILABLE')
      return new RecordsBackupFailedError('in-use', {
        file: 'w5/commit-log.sqlite',
        code,
        advice:
          'Another app has this data folder open. Quit it, then start the service again.',
        cause: error,
      });
    const [leftover] = await backupsWithoutLog(dataRoot);
    const reason =
      error.code === 'UNSUPPORTED_SCHEMA' ? 'newer-version' : 'unavailable';
    return new RecordsBackupFailedError(reason, {
      file: leftover ?? 'w5/commit-log.sqlite',
      code,
      advice:
        leftover === undefined
          ? undefined
          : `An earlier backup stopped part-way and left ${leftover}. Move that folder out of w5/backups, then start the service again.`,
      cause: error,
    });
  }
  if (
    error instanceof W5CommitRefusedError &&
    error.reason === 'recovery-required'
  )
    return new RecordsBackupFailedError('unfinished-change', {
      file: 'w5/commit-log.sqlite',
      code,
      advice:
        error.details.state === 'committed'
          ? "That file holds a change the app didn't finish saving. Open the desktop app with this folder once to finish it, quit the app, then start the service again."
          : "That file holds a change the app tried to finish but couldn't, usually because a file in this folder changed in the meantime. Opening the app again may not clear it. Keep this folder as it is and contact support.",
      cause: error,
    });
  const path = errorField(error, 'path');
  return new RecordsBackupFailedError('unavailable', {
    file: typeof path === 'string' ? relative(dataRoot, path) : undefined,
    code,
    cause: error,
  });
}

function isBackupWarning(error: unknown): error is W5BackupRefusedError {
  return (
    error instanceof W5BackupRefusedError &&
    BACKGROUND_SERVICE_BACKUP_WARNINGS.some((reason) => reason === error.reason)
  );
}

async function backUpRecordsBeforeFirstService(
  dataRoot: string,
  buildVersion: string,
  startsWithoutCopy: boolean,
): Promise<'checked' | 'skipped'> {
  const context = createReadOnlyW5BackupContext(dataRoot);
  try {
    return await withW5BackupPlatform(
      {
        syncDirectory: async (path) => {
          await flushDirectory(path);
        },
        admit: (_targets, run) => run(),
      },
      async () => {
        if (await completedBackupHolds(context)) return 'checked';
        const before = await observeW5LogBeforeWriters(
          dataRoot,
          flushDirectory,
        );
        try {
          await captureBackup(context, buildVersion);
          return 'checked';
        } catch (error) {
          if (!isBackupWarning(error)) throw error;
          if (!(await w5LogMatchesObservation(dataRoot, before))) throw error;
          log(
            'warn',
            startsWithoutCopy
              ? "Couldn't copy the workspace records before first use. The service starts without that copy."
              : "Couldn't copy the workspace records before first use, so the service moves no files.",
            {
              reason: error.reason,
              file: error.resource,
              code: systemErrorCode(error),
            },
          );
          return 'skipped';
        }
      },
    );
  } catch (error) {
    throw await backupFailure(dataRoot, error);
  }
}

async function noteMissingBackup(dataRoot: string): Promise<void> {
  const names = await readdir(join(dataRoot, 'w5')).catch(() => undefined);
  if (
    names === undefined ||
    names.some((name) => /^flip-backup-completion\..+\.json$/.test(name))
  )
    return;
  log(
    'info',
    'This data folder has no copy of its workspace records from before a daemon first opened it. The service makes that copy only on a first start.',
  );
}

function unfinishedHomeMove(
  dataRoot: string,
  error: unknown,
): AppSetupRequiredError {
  if (error instanceof AppSetupRequiredError) return error;
  const path = errorField(error, 'path');
  return new AppSetupRequiredError('app_home_folders', {
    file: typeof path === 'string' ? relative(dataRoot, path) : undefined,
    code: systemErrorCode(error),
    cause: error,
  });
}

export async function prepareServiceDataRoot(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly buildVersion: string;
}): Promise<void> {
  const { canonicalDataRoot, os, buildVersion } = options;
  const history = await readServiceHistory(canonicalDataRoot, os);
  if (history === 'refused') return;
  let unchecked = false;
  const check = (): Promise<AppSetupCheck> =>
    checkAppSetup(canonicalDataRoot, (path, error) => {
      unchecked = true;
      log('warn', "Couldn't check part of this data folder for older chats.", {
        file: relative(canonicalDataRoot, path),
        code: systemErrorCode(error),
      });
    });
  const setup = await check();
  if (setup.kind === 'record_untrusted')
    log(
      'warn',
      "The desktop app's record of finished moves can't be used, so the service can't tell whether older chats still wait for one.",
      { file: 'migrations.json', reason: setup.reason },
    );
  const movesHomes =
    setup.kind === 'pending' &&
    history === 'none' &&
    setup.onlyHomes &&
    !unchecked;
  if (setup.kind === 'pending' && !movesHomes) {
    if (history === 'none') throw new AppSetupRequiredError(setup.step);
    log(
      'warn',
      'This data folder still needs a step only the desktop app can do, so some older chats are missing. Open the desktop app with this folder once to finish it.',
      { step: setup.step },
    );
  }
  if (history === 'served') return noteMissingBackup(canonicalDataRoot);
  if (movesHomes)
    await pendingAppHomeMoves(canonicalDataRoot).catch((error: unknown) => {
      throw unfinishedHomeMove(canonicalDataRoot, error);
    });
  const backup = await backUpRecordsBeforeFirstService(
    canonicalDataRoot,
    buildVersion,
    !movesHomes,
  );
  if (!movesHomes) return;
  if (backup === 'skipped') throw new AppSetupRequiredError('app_home_folders');
  await finishAppHomeMoves({ canonicalDataRoot, os }).catch(
    (error: unknown) => {
      throw unfinishedHomeMove(canonicalDataRoot, error);
    },
  );
  const after = await check();
  if (after.kind === 'pending')
    throw unfinishedHomeMove(
      canonicalDataRoot,
      new Error(`Another setup step is pending: ${after.step}`),
    );
  log('info', "Moved the assistants' files into their home folders.");
}
