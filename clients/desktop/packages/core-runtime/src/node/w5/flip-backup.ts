import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { W5BackupReadContext } from './backup';
import { isErrnoException, isRecord } from './maintenance-guards';
import { createW5RecordImagePaths } from './record-image-repositories';
import {
  publishW5RootEvidence,
  sameW5RootEvidenceScope,
  w5RootEvidenceId,
  w5RootEvidenceScope,
  type W5RootEvidenceScope,
} from './service-history';

export type W5FlipBackupMarker =
  | {
      readonly version: 1;
      readonly state: 'captured';
      readonly backup: string;
      readonly commitId: number;
      readonly capturedAt: string;
      readonly buildVersion: string;
      readonly capture: 'before-flip' | 'captured-after-flip';
    }
  | {
      readonly version: 1;
      readonly state: 'deferred';
      readonly deferredAt: string;
      readonly buildVersion: string;
    };

export type W5FlipBackupCapturedMarker = Extract<
  W5FlipBackupMarker,
  { state: 'captured' }
>;

const BACKUP_PATH = /^w5\/backups\/[a-z0-9-]+$/;

export function isW5FlipBackupMarker(
  value: unknown,
): value is W5FlipBackupMarker {
  if (!isRecord(value) || value.version !== 1) return false;
  if (typeof value.buildVersion !== 'string') return false;
  if (value.state === 'deferred') return typeof value.deferredAt === 'string';
  return (
    value.state === 'captured' &&
    typeof value.backup === 'string' &&
    (value.backup === 'empty-root' || BACKUP_PATH.test(value.backup)) &&
    typeof value.commitId === 'number' &&
    Number.isSafeInteger(value.commitId) &&
    value.commitId >= 0 &&
    (value.backup !== 'empty-root' || value.commitId === 0) &&
    typeof value.capturedAt === 'string' &&
    (value.capture === 'before-flip' || value.capture === 'captured-after-flip')
  );
}

export interface W5FlipBackupCompletionLocation {
  readonly scope: W5RootEvidenceScope;
  readonly directoryScope: W5RootEvidenceScope;
  readonly path: string;
}

export async function w5FlipBackupCompletionLocation(
  dataRoot: string,
): Promise<W5FlipBackupCompletionLocation> {
  const scope = await w5RootEvidenceScope(dataRoot);
  const directory = join(scope.canonicalDataRoot, 'w5');
  const directoryScope = await w5RootEvidenceScope(directory);
  if (directoryScope.canonicalDataRoot !== directory)
    throw new Error('Redirected W5 evidence directory.');
  return {
    scope,
    directoryScope,
    path: join(
      directory,
      `flip-backup-completion.${w5RootEvidenceId(scope)}.json`,
    ),
  };
}

export async function publishW5FlipBackupCompletion(options: {
  readonly dataRoot: string;
  readonly marker: W5FlipBackupCapturedMarker;
  readonly capturedScope: W5RootEvidenceScope;
  readonly expectedDirectoryScope?: W5RootEvidenceScope | undefined;
  readonly syncDirectory: (path: string) => Promise<unknown>;
  readonly refusal: () => Error;
}): Promise<void> {
  const { dataRoot, marker, capturedScope, expectedDirectoryScope, refusal } =
    options;
  const { scope, directoryScope, path } =
    await w5FlipBackupCompletionLocation(dataRoot);
  if (!sameW5RootEvidenceScope(scope, capturedScope)) throw refusal();
  if (
    expectedDirectoryScope &&
    !sameW5RootEvidenceScope(directoryScope, expectedDirectoryScope)
  )
    throw refusal();
  await publishW5RootEvidence(
    path,
    { version: 1, scope, marker },
    (value) => {
      if (
        !isRecord(value) ||
        value.version !== 1 ||
        !sameW5RootEvidenceScope(value.scope, scope) ||
        !isW5FlipBackupMarker(value.marker) ||
        value.marker.state !== 'captured' ||
        JSON.stringify(value.marker) !== JSON.stringify(marker)
      )
        throw refusal();
    },
    options.syncDirectory,
  );
  const current = await w5FlipBackupCompletionLocation(dataRoot);
  if (
    !sameW5RootEvidenceScope(current.scope, capturedScope) ||
    !sameW5RootEvidenceScope(current.directoryScope, directoryScope)
  )
    throw refusal();
}

export async function isEmptyW5Root(
  context: W5BackupReadContext,
): Promise<boolean> {
  const workspacesRoot = join(context.dataRoot, 'workspaces');
  let entries: Dirent[] = [];
  try {
    entries = await readdir(workspacesRoot, { withFileTypes: true });
  } catch (error) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') return false;
  }
  if (
    entries.some(
      (entry) => entry.isSymbolicLink() || entry.name === 'index.json.bak',
    )
  )
    return false;
  for (const entry of entries) {
    if (
      entry.isDirectory() &&
      !(await holdsNoW5Records(workspacesRoot, entry.name))
    )
      return false;
  }
  return (await context.host.snapshot()).commitId === 0;
}

async function holdsNoW5Records(
  workspacesRoot: string,
  workspaceId: string,
): Promise<boolean> {
  let recordNames: readonly string[];
  try {
    const paths = createW5RecordImagePaths(() => workspacesRoot);
    recordNames = [
      basename(paths.manifest(workspaceId)),
      basename(paths.worktrees(workspaceId)),
    ];
  } catch {
    return false;
  }
  let children: Dirent[];
  try {
    children = await readdir(join(workspacesRoot, workspaceId), {
      withFileTypes: true,
    });
  } catch {
    return false;
  }
  return !children.some(
    (child) =>
      child.isSymbolicLink() ||
      recordNames.some((record) => child.name.includes(record)),
  );
}
