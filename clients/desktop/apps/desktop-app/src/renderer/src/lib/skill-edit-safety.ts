import type { IPCResult } from '@canopy/execution-engine/types/pipeline';
import { unlistedSkillFiles } from '@canopy/desktop-shared/lib/custom-skill-action-files';
import type { SkillFilesResponse } from '@canopy/desktop-shared/types/skills';

type SupportingFilePathsResult =
  | { success: true; paths: string[]; unlisted: string }
  | { success: false; error: string };

export function resolveSupportingFilePaths(
  result: IPCResult<SkillFilesResponse>,
): SupportingFilePathsResult {
  if (!result.success || !result.data) {
    return {
      success: false,
      error:
        result.error ||
        'Failed to load supporting files. Saving is disabled to protect existing files.',
    };
  }
  const { files, truncated, folder } = result.data;
  return {
    success: true,
    paths: truncated ? [] : files.filter((path) => path !== 'SKILL.md'),
    unlisted: truncated ? unlistedSkillFiles(folder) : '',
  };
}

export function isSkillEditorSaveEnabled(input: {
  saving: boolean;
  loading: boolean;
  supportingFilesReady: boolean;
  hasContent: boolean;
}): boolean {
  return (
    !input.saving &&
    !input.loading &&
    input.supportingFilesReady &&
    input.hasContent
  );
}

export interface SkillEditorSnapshotInput {
  name: string;
  description: string;
  body: string;
  metadata: ReadonlyArray<{ key: string; value: string }>;
  files: ReadonlyArray<{ path: string; content: string; editable: boolean }>;
}

export function skillEditorSnapshot(input: SkillEditorSnapshotInput): string {
  return JSON.stringify([
    input.name,
    input.description,
    input.body,
    input.metadata.map(({ key, value }) => [key, value]),
    input.files.map(({ path, content, editable }) => [path, content, editable]),
  ]);
}
