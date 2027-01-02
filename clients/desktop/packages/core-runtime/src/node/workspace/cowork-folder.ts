import { mkdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  COWORK_FOLDER_MISSING_CODE,
  type CoworkFolderMissing,
  type CoworkFolderStatus,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

export const COWORK_CREATE_FOLDER_LIMIT_MS = 30_000;
export const COWORK_FOLDER_NOT_ANSWERING_REASON = 'cowork_folder_not_answering';
export const COWORK_FOLDER_NOT_ANSWERING_MESSAGE =
  "The project folder isn't answering, so the task wasn't created.";

export function filesystemErrorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? error.code
    : undefined;
}

export class CoworkFolderMissingError
  extends Error
  implements CoworkFolderMissing
{
  readonly code = COWORK_FOLDER_MISSING_CODE;
  readonly folderName: string;
  constructor(
    readonly workspaceId: string,
    root: string,
    resolvedDetails?: { readonly folderName: string; readonly message: string },
  ) {
    const folderName =
      resolvedDetails?.folderName ?? (basename(resolve(root)) || 'root');
    super(
      resolvedDetails?.message ?? `Couldn't find the "${folderName}" folder.`,
    );
    this.name = 'CoworkFolderMissingError';
    this.folderName = folderName;
  }

  static fromPayload(payload: CoworkFolderMissing): CoworkFolderMissingError {
    return new CoworkFolderMissingError(
      payload.workspaceId,
      payload.folderName,
      {
        folderName: payload.folderName,
        message: payload.message,
      },
    );
  }
}

export async function checkExternalCoworkRoot(
  workspaceId: string,
  root: string,
): Promise<CoworkFolderStatus> {
  const missing = new CoworkFolderMissingError(workspaceId, root);
  try {
    if ((await stat(root)).isDirectory())
      return {
        kind: 'external',
        status: 'present',
        folderName: missing.folderName,
      };
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error))))
      throw error;
  }
  return {
    kind: 'external',
    status: 'missing',
    folderName: missing.folderName,
    code: missing.code,
    message: missing.message,
  };
}

export async function assertExternalCoworkRoot(
  workspaceId: string,
  root: string,
): Promise<void> {
  const status = await checkExternalCoworkRoot(workspaceId, root);
  if (status.kind === 'external' && status.status === 'missing')
    throw new CoworkFolderMissingError(workspaceId, root);
}

const runningLooks = new Map<string, Promise<void>>();

async function lookAlone<T>(
  root: string,
  look: () => Promise<T>,
  expired?: Promise<never>,
): Promise<T> {
  const inTime = <V>(work: Promise<V>): Promise<V> =>
    expired ? Promise.race([work, expired]) : work;
  for (
    let ahead = runningLooks.get(root);
    ahead;
    ahead = runningLooks.get(root)
  )
    await inTime(ahead);
  const looking = look();
  const ended = (): void => {
    runningLooks.delete(root);
  };
  runningLooks.set(root, looking.then(ended, ended));
  return inTime(looking);
}

export function checkExternalCoworkRootAlone(
  workspaceId: string,
  root: string,
): Promise<CoworkFolderStatus> {
  return lookAlone(root, () => checkExternalCoworkRoot(workspaceId, root));
}

export async function assertExternalCoworkRootForCreate(
  workspaceId: string,
  root: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new CanopyOperationError({
            kind: 'unavailable',
            code: 'core.workEntry.workspaceUnavailable',
            message: COWORK_FOLDER_NOT_ANSWERING_MESSAGE,
            details: {
              reason: COWORK_FOLDER_NOT_ANSWERING_REASON,
              effects: 'none',
            },
            retry: { kind: 'same_idempotency_key' },
          }),
        ),
      COWORK_CREATE_FOLDER_LIMIT_MS,
    );
  });
  try {
    await lookAlone(
      root,
      () => assertExternalCoworkRoot(workspaceId, root),
      expired,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function prepareExternalCoworkDirectory(
  workspaceId: string,
  root: string,
  directory: string,
  mode?: number,
): Promise<void> {
  const suffix = relative(resolve(root), resolve(directory));
  if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`))
    throw new Error('Invalid project directory');
  await assertExternalCoworkRoot(workspaceId, root);
  let current = resolve(root);
  try {
    for (const part of suffix.split(sep).filter(Boolean)) {
      current = join(current, part);
      try {
        await mkdir(current, { mode });
      } catch (error) {
        if (filesystemErrorCode(error) !== 'EEXIST') throw error;
        if (!(await stat(current)).isDirectory()) throw error;
      }
    }
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes(String(filesystemErrorCode(error))))
      throw error;
    await assertExternalCoworkRoot(workspaceId, root);
    throw error;
  }
}
