import { getSkillFilePathValidationError } from '../skill-name';
import type { SkillEditableFile } from '../types/skills';

export interface CustomSkillActionFile {
  path: string;
  content: string;
}

export type CustomSkillActionFileSet =
  | { files: SkillEditableFile[] }
  | { error: string };

const MAIN_SKILL_FILE = 'skill.md';

export function customSkillCreateFiles(
  files: readonly CustomSkillActionFile[],
): SkillEditableFile[] {
  return files.map((file) => ({ path: file.path, content: file.content }));
}

export const unlistedSkillFiles = (folder?: string): string =>
  `This skill's folder has files that aren't listed, such as hidden files, links, or files over the limit. They stay as they are. You can change the skill's text, but its files only in the folder itself${folder ? ': ' + folder : '.'}`;

export function mergeCustomSkillActionFiles(input: {
  existingFiles: readonly string[];
  truncated: boolean;
  folder?: string;
  files?: readonly CustomSkillActionFile[];
  removeFiles?: readonly string[];
}): CustomSkillActionFileSet {
  if (input.truncated) return { error: unlistedSkillFiles(input.folder) };
  const existing = new Map<string, string>();
  for (const filePath of input.existingFiles) {
    const key = filePath.toLowerCase();
    if (key === MAIN_SKILL_FILE) continue;
    const pathError = getSkillFilePathValidationError(filePath);
    if (pathError)
      return {
        error: `"${filePath}" can't be kept by a file change: ${pathError} Rename it first.`,
      };
    existing.set(key, filePath);
  }
  const writes = new Map<string, SkillEditableFile>();
  for (const file of input.files ?? []) {
    const filePath = file.path.trim();
    const key = filePath.toLowerCase();
    if (writes.has(key)) return { error: `Duplicate file path "${filePath}".` };
    writes.set(key, { path: filePath, content: file.content });
  }
  const removals = new Set<string>();
  for (const rawPath of input.removeFiles ?? []) {
    const filePath = rawPath.trim();
    const key = filePath.toLowerCase();
    if (key === MAIN_SKILL_FILE)
      return {
        error: 'SKILL.md is the main skill file and cannot be removed.',
      };
    if (writes.has(key))
      return {
        error: `"${filePath}" is in both files and removeFiles. Send it in one of them.`,
      };
    if (!existing.has(key)) return { error: `File "${filePath}" not found.` };
    removals.add(key);
  }
  const files: SkillEditableFile[] = [];
  existing.forEach((filePath, key) => {
    if (!removals.has(key) && !writes.has(key)) files.push({ path: filePath });
  });
  writes.forEach((file) => {
    files.push(file);
  });
  return { files };
}
