import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { isMissingFileError } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import { getWorkspaceClaudeMdPath } from './paths';

export const ROOT_INSTRUCTION_NAMES = ['CLAUDE.md', 'AGENTS.md'] as const;

type RootInstruction =
  | { kind: 'file'; content: Buffer }
  | { kind: 'link'; target: string }
  | undefined;

export interface RootProject {
  workspaceId?: string;
  workspaceName?: string;
}

async function defaultTexts(project: RootProject): Promise<Buffer[]> {
  const { workspaceId, workspaceName } = project;
  const texts: string[] = [];
  if (workspaceName !== undefined)
    texts.push(getDefaultWorkspaceClaudeMd(workspaceName));
  if (workspaceId !== undefined) {
    const own = await readFile(
      getWorkspaceClaudeMdPath(workspaceId),
      'utf8',
    ).catch(() => '');
    const name = /^# (.*) - Multi-Repository Project\n/.exec(own)?.[1];
    if (name !== undefined && own === getDefaultWorkspaceClaudeMd(name))
      texts.push(own);
  }
  return texts.map((text) => Buffer.from(text));
}

async function readEntry(path: string): Promise<RootInstruction | null> {
  try {
    const stats = await lstat(path);
    if (stats.isSymbolicLink())
      return { kind: 'link', target: await readlink(path) };
    if (!stats.isFile()) return undefined;
    return { kind: 'file', content: await readFile(path) };
  } catch (error) {
    if (isMissingFileError(error)) return null;
    logMainProcessWarn("[combine] Couldn't read an instruction file", {
      reason: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export async function listEditedInstructions(
  root: string,
  project: RootProject,
): Promise<string[]> {
  const texts = await defaultTexts(project);
  const edited: string[] = [];
  for (const name of ROOT_INSTRUCTION_NAMES) {
    const is = await readEntry(join(root, name));
    if (is === null) continue;
    const ours =
      is?.kind === 'link'
        ? name === 'AGENTS.md' && is.target === 'CLAUDE.md'
        : is !== undefined && texts.some((text) => is.content.equals(text));
    if (!ours) edited.push(name);
  }
  return edited;
}
