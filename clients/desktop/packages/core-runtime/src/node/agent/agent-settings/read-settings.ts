import { createHash } from 'node:crypto';
import { createReadStream, type Stats } from 'node:fs';
import {
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
} from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
import { gitCommonDirKey } from '../../git/git-common-dir-key';
import { isErrnoException, isRecord } from '../../type-guards';

const CLAUDE_FOLDER = '.claude';
const CODEX_FOLDER = '.codex';
const SERVERS_FILE = '.mcp.json';
const SETTINGS_NAMES: readonly string[] = [
  CLAUDE_FOLDER,
  CODEX_FOLDER,
  SERVERS_FILE,
];
const CLAUDE_WORKTREES = 'worktrees';
const KEPT_BY_CLAUDE: readonly string[] = [
  CLAUDE_WORKTREES,
  'agent-memory',
  'agent-memory-local',
];
const NOT_SEARCHED: ReadonlySet<string> = new Set(['.git', 'node_modules']);
export const LOCAL_SETTINGS = 'settings.local.json';
const RULE_FILES: readonly string[] = ['settings.json', LOCAL_SETTINGS];
const HOOKS_FOLDER = 'hooks';
const REPOSITORIES_FOLDER = 'repos';

const MAX_SEARCHED = 200_000;
const MAX_DIGESTED = 100_000;
const MAX_DIGESTED_BYTES = 512 * 1024 * 1024;
const MAX_RULES_FILE_BYTES = 8 * 1024 * 1024;

export const MISSING = 'missing';
export const UNREAD = 'unread';

export interface AgentSettingsRules {
  readonly deny: readonly string[];
  readonly ask: readonly string[];
}

export interface AgentSettingsPlace {
  readonly repository: string;
  readonly name: string;
  readonly entries: Readonly<Record<string, string>>;
  readonly rules: Readonly<Record<string, AgentSettingsRules>>;
  readonly only?: string;
}

export type AgentSettingsPlaces = ReadonlyMap<string, AgentSettingsPlace>;

export interface FoundAgentSettings {
  readonly places: AgentSettingsPlaces;
  readonly complete: boolean;
  readonly unread: readonly string[];
}

const isClaudeFolder = (path: string): boolean =>
  basename(path).toLowerCase() === CLAUDE_FOLDER;

export function mayHoldBack(path: string, entry: string): boolean {
  const [first = ''] = entry.toLowerCase().split('/');
  return (
    isClaudeFolder(path) &&
    (entry === '' || first === HOOKS_FOLDER || RULE_FILES.includes(first))
  );
}

const isAbsent = (error: unknown): boolean =>
  isErrnoException(error) &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

async function statsOf(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isAbsent(error)) return undefined;
    throw error;
  }
}

const sha256 = (text: string): string =>
  createHash('sha256').update(text).digest('hex');

const portable = (path: string): string => path.split(sep).join('/');

interface DigestBudget {
  entries: number;
  bytes: number;
}

async function digestFile(
  path: string,
  { size, mode }: Stats,
  budget: DigestBudget,
): Promise<string> {
  budget.bytes -= size;
  if (budget.bytes < 0) return UNREAD;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path))
    hash.update(chunk as Buffer);
  return `${(mode & 0o111) === 0 ? 'file' : 'program'}:${hash.digest('hex')}`;
}

async function digest(
  path: string,
  budget: DigestBudget,
  openFolders: readonly string[] = [],
): Promise<string> {
  budget.entries -= 1;
  if (budget.entries < 0) return UNREAD;
  try {
    const info = await lstat(path);
    if (info.isFile()) return await digestFile(path, info, budget);
    if (info.isSymbolicLink()) {
      const target = await readlink(path);
      const real = await realpath(path).catch((error: unknown) => {
        if (isAbsent(error)) return undefined;
        throw error;
      });
      const content =
        real === undefined
          ? MISSING
          : openFolders.includes(real)
            ? 'itself'
            : await digest(real, budget, openFolders);
      return content === UNREAD ? UNREAD : `link:${sha256(target)}:${content}`;
    }
    if (!info.isDirectory()) return 'special';
    const real = await realpath(path);
    const lines: string[] = [];
    for (const name of (await readdir(path)).sort()) {
      const content = await digest(join(path, name), budget, [
        ...openFolders,
        real,
      ]);
      if (content === UNREAD) return UNREAD;
      lines.push(JSON.stringify([name, content]));
    }
    return `folder:${sha256(lines.join('\n'))}`;
  } catch {
    return UNREAD;
  }
}

async function readEntries(
  path: string,
  budget: DigestBudget,
): Promise<Record<string, string>> {
  try {
    const info = await statsOf(path);
    if (!info) return {};
    if (!info.isDirectory()) return { '': await digest(path, budget) };
    const entries: Record<string, string> = {};
    for (const child of await readdir(path, { withFileTypes: true })) {
      const { name } = child;
      if (!child.isDirectory()) {
        entries[name] = await digest(join(path, name), budget);
        continue;
      }
      if (isClaudeFolder(path) && KEPT_BY_CLAUDE.includes(name)) continue;
      const inside = await readdir(join(path, name)).catch(() => undefined);
      if (!inside) entries[name] = UNREAD;
      for (const each of inside ?? [])
        entries[`${name}/${each}`] = await digest(
          join(path, name, each),
          budget,
        );
    }
    return entries;
  } catch {
    return { '': UNREAD };
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((each): each is string => typeof each === 'string')
    : [];

async function readRules(
  file: string,
): Promise<AgentSettingsRules | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > MAX_RULES_FILE_BYTES) return undefined;
    const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
    const settings: unknown = JSON.parse(text);
    const permissions = isRecord(settings) ? settings.permissions : undefined;
    if (!isRecord(permissions)) return undefined;
    const rules = {
      deny: strings(permissions.deny),
      ask: strings(permissions.ask),
    };
    return rules.deny.length + rules.ask.length > 0 ? rules : undefined;
  } catch {
    return undefined;
  }
}

async function readAllRules(
  path: string,
): Promise<Record<string, AgentSettingsRules>> {
  if (!isClaudeFolder(path)) return {};
  const rules: Record<string, AgentSettingsRules> = {};
  for (const name of RULE_FILES) {
    const found = await readRules(join(path, name));
    if (found) rules[name] = found;
  }
  return rules;
}

const GIT_FILES = {
  stat: (path: string): Promise<Stats> => stat(path),
  readText: (path: string): Promise<string> => readFile(path, 'utf8'),
  realpath: (path: string): Promise<string> => realpath(path),
};

export function foldersFrom(folder: string, last?: string): string[] {
  const folders: string[] = [];
  for (let current = folder; ; current = dirname(current)) {
    folders.push(current);
    if (current === last || dirname(current) === current) return folders;
  }
}

export const isReadByClaude = (path: string): boolean =>
  !foldersFrom(path).some(
    (each) => basename(each).toLowerCase() === CODEX_FOLDER,
  );

export const foldersOfSettings = (path: string): string[] =>
  foldersFrom(path)
    .filter((each) => SETTINGS_NAMES.includes(basename(each).toLowerCase()))
    .map((each) => dirname(each));

export async function gitTopOf(folder: string): Promise<string | undefined> {
  for (const current of foldersFrom(folder))
    if (await statsOf(join(current, '.git'))) return current;
  return undefined;
}

async function identify(
  folder: string,
): Promise<{ readonly repository: string; readonly top: string }> {
  const top = await gitTopOf(folder);
  if (top !== undefined)
    try {
      return { repository: await gitCommonDirKey(top, GIT_FILES), top };
    } catch {
      return { repository: `folder:${top}`, top };
    }
  return { repository: `folder:${folder}`, top: folder };
}

export async function mainCheckoutOf(
  folder: string,
): Promise<string | undefined> {
  const { repository } = await identify(folder);
  return basename(repository) === '.git' ? dirname(repository) : undefined;
}

async function search(
  folder: string,
  limit: number,
): Promise<{
  readonly folders: string[];
  readonly complete: boolean;
  readonly unread: string[];
}> {
  const holding = new Set<string>();
  const unread: string[] = [];
  const waiting = [folder];
  let left = limit;
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const current = next;
    const entries = await readdir(current, { withFileTypes: true }).catch(
      (error: unknown) => {
        if (!isAbsent(error)) unread.push(current);
        return [];
      },
    );
    left -= entries.length;
    if (left < 0) return { folders: [...holding], complete: false, unread };
    for (const entry of entries) {
      const { name } = entry;
      const lower = name.toLowerCase();
      if (SETTINGS_NAMES.includes(lower)) {
        holding.add(current);
        if (lower === CLAUDE_FOLDER)
          waiting.push(join(current, name, CLAUDE_WORKTREES));
      } else if (entry.isDirectory() && !NOT_SEARCHED.has(name))
        waiting.push(join(current, name));
    }
  }
  return { folders: [...holding], complete: true, unread };
}

export async function readPlacesIn(
  folders: readonly string[],
): Promise<Map<string, AgentSettingsPlace>> {
  const budget = { entries: MAX_DIGESTED, bytes: MAX_DIGESTED_BYTES };
  const places = new Map<string, AgentSettingsPlace>();
  for (const folder of new Set(folders)) {
    const { repository, top } = await identify(folder);
    for (const name of SETTINGS_NAMES) {
      const path = join(folder, name);
      places.set(path, {
        repository,
        name: portable(relative(top, path)),
        entries: await readEntries(path, budget),
        rules: await readAllRules(path),
      });
    }
  }
  return places;
}

export async function readPlacesBelow(
  folder: string,
  searchLimit = MAX_SEARCHED,
): Promise<FoundAgentSettings> {
  const repositories = await readdir(join(folder, REPOSITORIES_FOLDER)).catch(
    () => [],
  );
  const { folders, complete, unread } = await search(folder, searchLimit);
  const linked = repositories.map((name) =>
    join(folder, REPOSITORIES_FOLDER, name),
  );
  const repositoryFolders: string[] = [];
  for (const path of linked)
    if ((await stat(path).catch(() => undefined))?.isDirectory())
      repositoryFolders.push(path);
  return {
    places: await readPlacesIn([folder, ...repositoryFolders, ...folders]),
    complete,
    unread,
  };
}
