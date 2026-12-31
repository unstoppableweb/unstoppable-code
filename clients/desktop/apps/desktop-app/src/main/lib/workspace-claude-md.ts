import { mkdir, readFile } from 'node:fs/promises';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  installWorkspaceClaudeMd,
  replaceWorkspaceClaudeMd,
} from '@canopy/core-platform/workspace-claude-md-install';
import { instructionFileErrorCode } from '@canopy/core-runtime/node/workspace/instruction-files';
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
import { getWorkspaceClaudeMdPath } from './paths';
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
    await replaceWorkspaceClaudeMd(
      filePath,
      content,
      hostPlatformOperatingSystem(),
    );
  }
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
            installWorkspaceClaudeMd(
              filePath,
              text,
              hostPlatformOperatingSystem(),
            )
        : writeProjectInstructionFile,
    });
  });
  recordWorkspaceCrudTelemetry({
    action: 'update',
    workspaceId,
    source: telemetrySource,
  });
}
