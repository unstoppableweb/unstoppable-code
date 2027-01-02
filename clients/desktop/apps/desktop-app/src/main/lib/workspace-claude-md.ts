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
  local?: true;
}

function assertWorkspaceClaudeMdWriteAllowed(): void {
  assertStorageWriteAllowed(
    'workspace_claude_md',
    'electron_main',
    STORAGE_OWNERSHIP,
  );
}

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

const withWorkspaceSaveLock = createWorkspaceItemStoreLocks();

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

export async function loadWorkspaceClaudeMd(
  workspaceId: string,
): Promise<string> {
  return readInstructionTarget(
    await resolveWorkspaceClaudeMdTarget(workspaceId),
    { readText: (path) => readFile(path, 'utf8') },
  );
}

export async function saveWorkspaceClaudeMd(
  workspaceId: string,
  content: string,
  telemetrySource: string,
): Promise<void> {
  await withWorkspaceSaveLock(workspaceId, async () => {
    const target = await resolveWorkspaceClaudeMdTarget(workspaceId);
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
