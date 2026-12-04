import { constants, type Stats } from 'node:fs';
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readFile,
  stat,
} from 'node:fs/promises';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  instructionFileErrorCode,
  UnsupportedInstructionLayoutError,
} from '@canopy/core-runtime/node/workspace/instruction-files';
import {
  readInstructionTarget,
  writeInstructionTarget,
} from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { createWorkspaceItemStoreLocks } from '@canopy/core-runtime/node/workspace/workspace-note-items';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
} from '@canopy/core-runtime/storage';
import { createFileDurably } from '@canopy/desktop-shared/node/lib/create-file-durably';
import { recordWorkspaceCrudTelemetry } from './desktop-telemetry';
import {
  resolveProjectInstructionFile,
  writeProjectInstructionFile,
} from './instruction-files';
import { installItemFile } from './item-file-install';
import { getWorkspaceClaudeMdPath } from './paths';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import { readWorkspaceConfig } from './workspace-persistence';
import { resolveWorkspaceReferenceRepoPath } from './workspace-reference-repo';

interface WorkspaceClaudeMdTarget {
  filePath: string;
  mirrorPath?: string;
  /** The workspace's own copy under the data root (`workspace_claude_md`). */
  local?: true;
}

/** Refuses a workspace CLAUDE.md write once Electron main no longer owns the row (CAN-4735). */
function assertWorkspaceClaudeMdWriteAllowed(): void {
  assertStorageWriteAllowed(
    'workspace_claude_md',
    'electron_main',
    STORAGE_OWNERSHIP,
  );
}

/**
 * Replaces an existing workspace CLAUDE.md (CAN-4735). It is opened
 * write-only first, as the in-place write did, and not checked with
 * `fs.access`, which ignores Windows ACLs; an edit the user may not make is
 * refused with that write's error before anything is written. On Windows
 * the file is written in place through that handle, as develop did, so it
 * keeps its ACL and a hard-linked AGENTS.md sees the new text, but only
 * when the path still names the opened file and isn't a symbolic link;
 * otherwise, and off Windows, a synced sibling is renamed over it and its
 * folder flushed, with the write check repeated just before the rename. A
 * missing file is installed as a new one.
 */
async function replaceWorkspaceClaudeMd(
  filePath: string,
  content: string,
): Promise<void> {
  const handle = await openForWriteOrMissing(filePath);
  if (
    handle !== null &&
    hostPlatformOperatingSystem() === 'win32' &&
    (await isFileAtPath(handle, filePath))
  ) {
    try {
      await handle.writeFile(content, 'utf8');
      await handle.truncate(Buffer.byteLength(content, 'utf8'));
      await handle.sync();
    } finally {
      await handle.close();
    }
    return;
  }
  await handle?.close();
  // Before every rename attempt the file is checked again: it must still be
  // writable and the file the install copied mode and owner from. A change
  // after the last check isn't detectable on POSIX.
  await installItemFile(
    filePath,
    content,
    'default',
    undefined,
    async (replaced): Promise<void> => {
      await (await openForWriteOrMissing(filePath))?.close();
      const now = await stat(filePath).catch((error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return null;
        throw error;
      });
      if (!isSameFile(now, replaced))
        throw Object.assign(
          new Error('CLAUDE.md changed while it was being saved; save again.'),
          { code: 'EAGAIN' },
        );
    },
  );
}

/** The same file with the same mode and owner, or both missing. */
function isSameFile(a: Stats | null, b: Stats | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid
  );
}

/** Opens CLAUDE.md write-only, as the in-place write did; null when it is missing. */
async function openForWriteOrMissing(
  filePath: string,
): Promise<FileHandle | null> {
  return open(filePath, constants.O_WRONLY).catch((error: unknown) => {
    if (isErrnoException(error) && error.code === 'ENOENT') return null;
    throw error;
  });
}

/**
 * Whether the path is the opened file itself, not a symbolic link and not
 * another file put there since the open (CAN-4735). A link swapped in after
 * the check is never written through: writes go to the opened file.
 */
async function isFileAtPath(
  handle: FileHandle,
  filePath: string,
): Promise<boolean> {
  const [atPath, opened] = await Promise.all([
    lstat(filePath, { bigint: true }).catch(() => null),
    handle.stat({ bigint: true }),
  ]);
  return (
    atPath !== null &&
    !atPath.isSymbolicLink() &&
    atPath.dev === opened.dev &&
    atPath.ino === opened.ino
  );
}

/**
 * Writes a new workspace's default CLAUDE.md: an exclusive create, a sync,
 * then a flush of its folder (CAN-4735). A file already there, as in an
 * orphan folder a bound or cloud-project create adopts, is replaced as a
 * save replaces it, as the plain write it replaces overwrote it.
 */
export async function createWorkspaceClaudeMd(
  workspaceId: string,
  content: string,
): Promise<void> {
  assertWorkspaceClaudeMdWriteAllowed();
  const filePath = getWorkspaceClaudeMdPath(workspaceId);
  try {
    await createFileDurably(filePath, content);
  } catch (error) {
    if (instructionFileErrorCode(error) !== 'EEXIST') throw error;
    await replaceWorkspaceClaudeMd(filePath, content);
  }
}

/** Saves a workspace CLAUDE.md over the old one; a folder there is refused. */
async function installWorkspaceClaudeMd(
  filePath: string,
  content: string,
): Promise<void> {
  // A rename can't replace a folder; refuse it as a repository's is refused.
  if ((await lstat(filePath).catch(() => null))?.isDirectory())
    throw new UnsupportedInstructionLayoutError(
      'CLAUDE.md must be a regular file.',
    );
  await replaceWorkspaceClaudeMd(filePath, content);
}

/** Saves of one workspace run one at a time (CAN-4735). */
const withWorkspaceSaveLock = createWorkspaceItemStoreLocks();

/**
 * Resolve where a workspace's editable instructions live. For a source-backed
 * workspace this preserves the attached source repo's instruction file; otherwise it is
 * the local per-workspace copy. This is the trusted host port behind
 * `core.workspace.instructions.*`; interfaces reach it through the dispatcher.
 */
async function resolveWorkspaceClaudeMdTarget(
  workspaceId: string,
): Promise<WorkspaceClaudeMdTarget> {
  validateId(workspaceId, 'workspaceId');
  const config = await readWorkspaceConfig(workspaceId);
  const referenceRepoPath = config.sourceRepoPath
    ? await resolveWorkspaceReferenceRepoPath(config.sourceRepoPath)
    : undefined;
  return config.sourceRepoPath
    ? resolveProjectInstructionFile(referenceRepoPath ?? config.sourceRepoPath)
    : { filePath: getWorkspaceClaudeMdPath(workspaceId), local: true };
}

/**
 * Read a workspace's instructions. Returns an empty string when the file does
 * not exist yet (never throws for a missing file).
 */
export async function loadWorkspaceClaudeMd(
  workspaceId: string,
): Promise<string> {
  return readInstructionTarget(
    await resolveWorkspaceClaudeMdTarget(workspaceId),
    { readText: (path) => readFile(path, 'utf8') },
  );
}

/**
 * Write a workspace's instructions (creating the directory as needed), keeping
 * existing aliases and synchronized copies for source-backed workspaces, and recording
 * update telemetry. `telemetrySource` distinguishes the caller (`claude_md` for
 * the renderer, `portal` for the browser Remote Control).
 */
export async function saveWorkspaceClaudeMd(
  workspaceId: string,
  content: string,
  telemetrySource: string,
): Promise<void> {
  await withWorkspaceSaveLock(workspaceId, async () => {
    const target = await resolveWorkspaceClaudeMdTarget(workspaceId);
    // Only the local copy is this row's; a repository's file is never refused.
    if (target.local) assertWorkspaceClaudeMdWriteAllowed();
    await writeInstructionTarget(target, content, {
      ensureDirectory: async (path) => {
        await mkdir(path, { recursive: true });
      },
      writeTarget: target.local
        ? ({ filePath }, text): Promise<void> =>
            installWorkspaceClaudeMd(filePath, text)
        : writeProjectInstructionFile,
    });
  });
  recordWorkspaceCrudTelemetry({
    action: 'update',
    workspaceId,
    source: telemetrySource,
  });
}
