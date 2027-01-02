import { BRAND } from '@canopy/brand/current';
import {
  PROJECT_ACTIONS_FOLDER,
  PROJECT_PIPELINES_FOLDER,
} from '@canopy/execution-engine/lib/project-config-folders';
import { CONDUCTOR_JSON_FILE_NAME } from '@canopy/protocol/canopy-json';

export const PROJECT_REPOSITORIES_FOLDER = 'repos';

export const PROJECT_RUN_FILES: readonly string[] = [
  ...BRAND.storage.configFileNames,
  CONDUCTOR_JSON_FILE_NAME,
];

export const PROJECT_RUN_FOLDERS: readonly string[] = [
  PROJECT_ACTIONS_FOLDER,
  PROJECT_PIPELINES_FOLDER,
];

const CLAUDE_FOLDER = '.claude';
const CLAUDE_WORKTREES_FOLDER = 'worktrees';
const CLAUDE_MEMORY_FOLDERS = ['agent-memory', 'agent-memory-local'];

export const AGENT_SERVERS_FILE = '.mcp.json';

export const AGENT_SETTINGS_FOLDERS: readonly string[] = [
  CLAUDE_FOLDER,
  '.codex',
];

export const NOT_AGENT_SETTINGS_WHEN_LINKED: readonly string[] = [
  CLAUDE_WORKTREES_FOLDER,
  ...CLAUDE_MEMORY_FOLDERS,
  'CLAUDE.md',
  'AGENTS.md',
];

const WINDOWS_SHORT_AGENT_NAME =
  /^(?:claude|codex|mcp|(?:cl|co|mc)[0-9a-f]{4})~\d/i;

export interface PathSegments {
  readonly root: string;
  readonly segments: readonly string[];
  readonly caseInsensitive: boolean;
}

const LOOSEST_DISK_NAMES = new Intl.Collator('en', { sensitivity: 'base' });

export function isSameName(
  first: string,
  second: string,
  caseInsensitive: boolean,
): boolean {
  return (
    first === second ||
    (caseInsensitive && LOOSEST_DISK_NAMES.compare(first, second) === 0)
  );
}

function startsWith(
  segments: readonly string[],
  start: readonly string[],
): boolean {
  return start.every((segment, index) => segments[index] === segment);
}

function insideOf(
  path: PathSegments,
  workspace: PathSegments,
): readonly string[] | undefined {
  return path.root === workspace.root &&
    startsWith(path.segments, workspace.segments)
    ? path.segments.slice(workspace.segments.length)
    : undefined;
}

function namesInside(
  path: PathSegments,
  workspace: PathSegments,
): readonly string[] | undefined {
  return path.root === '/'
    ? insideOf(path, workspace)
    : insideOf(path, workspace)?.map((name) =>
        name.replace(/:.*$/, '').replace(/[. ]+$/, ''),
      );
}

function isOneOf(
  known: readonly string[],
  { root, caseInsensitive }: PathSegments,
  name = '',
): boolean {
  return (
    (root !== '/' && /~\d/.test(name)) ||
    known.some((one) => isSameName(one, name, caseInsensitive))
  );
}

function isAgentSettings(
  { root, caseInsensitive }: PathSegments,
  name: string,
): boolean {
  return (
    (root !== '/' && WINDOWS_SHORT_AGENT_NAME.test(name)) ||
    [AGENT_SERVERS_FILE, ...AGENT_SETTINGS_FOLDERS].some((one) =>
      isSameName(one, name, caseInsensitive),
    )
  );
}

export function isKeptByClaude(
  folder: string,
  [kind = '', owner, file]: readonly string[],
  caseInsensitive: boolean,
): boolean {
  const isSame = (known: string, name: string): boolean =>
    isSameName(known, name, caseInsensitive);
  return (
    isSame(CLAUDE_FOLDER, folder) &&
    owner !== undefined &&
    (isSame(CLAUDE_WORKTREES_FOLDER, kind) ||
      (file !== undefined &&
        CLAUDE_MEMORY_FOLDERS.some((one) => isSame(one, kind))))
  );
}

function holdsAgentSettings(
  names: readonly string[],
  path: PathSegments,
): boolean {
  return names.some(
    (name, index) =>
      isAgentSettings(path, name) &&
      !isKeptByClaude(name, names.slice(index + 1), path.caseInsensitive),
  );
}

export function isProjectRunPath(
  path: PathSegments,
  workspace: PathSegments,
): boolean {
  const names = namesInside(path, workspace);
  if (!names) return false;
  if (names.length === 0 || holdsAgentSettings(names, path)) return true;
  const { projectConfigDirNames } = BRAND.storage;
  const isRunPath = ([first, second]: readonly string[]): boolean =>
    second === undefined
      ? isOneOf([...PROJECT_RUN_FILES, ...projectConfigDirNames], path, first)
      : isOneOf(projectConfigDirNames, path, first) &&
        isOneOf(PROJECT_RUN_FOLDERS, path, second);
  return (
    isRunPath(names) ||
    (isOneOf([PROJECT_REPOSITORIES_FOLDER], path, names[0]) &&
      names.length > 2 &&
      isRunPath(names.slice(2)))
  );
}

export function holdsProjectRunFiles(
  folder: PathSegments,
  workspace: PathSegments,
): boolean {
  const names = namesInside(folder, workspace);
  return (
    isProjectRunPath(folder, workspace) ||
    (names !== undefined &&
      isOneOf([PROJECT_REPOSITORIES_FOLDER], folder, names[0]) &&
      names.length <= 2)
  );
}

export function grantedFolder(path: string): string {
  return path.replace(/[^\\/]*[*?[{].*$/s, '');
}

export function projectRunFileMessage(path: string): string {
  return `${path} was not changed. The app or an agent loads or runs what is in it by itself, so in Auto a person has to approve the change, and nobody can be asked here. Leave it as it is and say what should change.`;
}
