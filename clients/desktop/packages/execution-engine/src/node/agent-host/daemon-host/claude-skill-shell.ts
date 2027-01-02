import { lstatSync } from 'node:fs';
import { opendir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseClaudeJsonFile } from '../../plugins/claude-mod-admission';

export const CLAUDE_SHELL_LINE = /```!|(?:^|\s)!`/;

const MAX_ENTRIES = 4096;
const MAX_DEPTH = 8;
const MAX_FILE_BYTES = 256 * 1024;
const FOLDERS_AT_ONCE = 32;

const SKILL_FILE = /^skill\.md$/i;
const MARKDOWN = /\.md$/i;
const NEVER_SKILLS: ReadonlySet<string> = new Set(['node_modules', '.git']);

export interface ClaudeLoadedPlugin {
  readonly installPath: string;
  readonly entry?: Readonly<Record<string, unknown>>;
}

export interface ClaudeNamedSkillPlaces {
  readonly skills: readonly string[];
  readonly commands: readonly string[];
  readonly plugins: readonly ClaudeLoadedPlugin[];
}

export interface ClaudeSkillPlaces extends ClaudeNamedSkillPlaces {
  readonly foundBelow?: string;
}

const isPresent = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function holdsShellLine(value: unknown): boolean {
  if (typeof value === 'string') return CLAUDE_SHELL_LINE.test(value);
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.values(value).some(holdsShellLine)
  );
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Reflect.get(value, key)
    : undefined;

const UNREACHABLE = ['ENOENT', 'ENOTDIR', 'ELOOP'];

async function ifReachable<T>(read: Promise<T>): Promise<T | undefined> {
  try {
    return await read;
  } catch (error) {
    if (UNREACHABLE.includes(String(Reflect.get(Object(error), 'code'))))
      return undefined;
    throw error;
  }
}

const isNamePart = (part: string): boolean =>
  part !== '' && part !== '.' && part !== '..' && !/[/\\\0]/.test(part);

async function pluginNameOf(installPath: string): Promise<unknown> {
  const manifest = await ifReachable(
    readFile(join(installPath, '.claude-plugin', 'plugin.json')),
  );
  return manifest && field(parseClaudeJsonFile(manifest), 'name');
}

export async function findClaudeSkillFiles(
  name: string,
  { skills, commands, plugins }: ClaudeNamedSkillPlaces,
): Promise<string[]> {
  const parts = name.replace(/^\//, '').split(':');
  if (!parts.every(isNamePart)) return [];
  const filesIn = (
    skillFolders: readonly string[],
    commandFolders: readonly string[],
    names: readonly string[],
  ): string[] => [
    ...(names.length === 1
      ? skillFolders.map((folder) => join(folder, ...names, 'SKILL.md'))
      : []),
    ...commandFolders.flatMap((folder) => [
      `${join(folder, ...names)}.md`,
      join(folder, ...names, 'SKILL.md'),
    ]),
  ];
  const [plugin, ...rest] = parts;
  const candidates = filesIn(skills, commands, parts);
  for (const { installPath } of rest.length > 0 ? plugins : [])
    if ((await pluginNameOf(installPath)) === plugin)
      candidates.push(
        ...filesIn(
          [join(installPath, 'skills')],
          [join(installPath, 'commands')],
          rest,
        ),
      );
  const found = new Set<string>();
  for (const candidate of candidates)
    if ((await ifReachable(stat(candidate)))?.isFile())
      found.add(await realpath(candidate));
  return [...found];
}

export async function isClaudeSkillInPlaces(
  name: string,
  source: string | undefined,
  places: ClaudeNamedSkillPlaces,
): Promise<boolean> {
  if (source !== 'plugin')
    return (
      (source === 'userSettings' || source === 'projectSettings') &&
      (await findClaudeSkillFiles(name, { ...places, plugins: [] })).length > 0
    );
  const [plugin] = name.split(':');
  const names = await Promise.all(
    places.plugins.map(({ installPath }) => pluginNameOf(installPath)),
  );
  return names.includes(plugin);
}

export async function readClaudeSkillFile(
  file: string,
): Promise<{ readonly text: string; readonly ownAgent: boolean } | undefined> {
  if ((await stat(file)).size > MAX_FILE_BYTES) return undefined;
  const text = await readFile(file, 'utf8');
  const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  return {
    text,
    ownAgent: /^context:\s*["']?fork["']?\s*(?:#.*)?$/m.test(header),
  };
}

export function claudeShellCommandsOf(
  text: string,
): readonly string[] | undefined {
  if (!CLAUDE_SHELL_LINE.test(text)) return undefined;
  const blocks = Array.from(
    text.matchAll(/```!\s*\n?([\s\S]*?)\n?```/g),
    ([, command = '']) => command,
  );
  const lines = Array.from(
    text.matchAll(/(?<=^|\s)!`([^`]+)`/gm),
    ([, command = '']) => command,
  );
  return [...blocks, ...lines]
    .map((command) => command.trim())
    .filter((command) => command !== '');
}

interface FoundBelow {
  readonly folders: readonly string[];
  readonly skills: readonly string[];
}

async function foldersIn(
  folder: string,
  linkedTo: Set<string>,
): Promise<FoundBelow> {
  const folders: string[] = [];
  const skills: string[] = [];
  const entries = await ifReachable(readdir(folder, { withFileTypes: true }));
  for (const entry of entries ?? []) {
    const linked = entry.isSymbolicLink();
    if (!entry.isDirectory() && !linked) continue;
    const child = join(folder, entry.name);
    if (linked && !(await ifReachable(stat(child)))?.isDirectory()) continue;
    if (entry.name.toLowerCase() === '.claude')
      skills.push(join(child, 'skills'));
    const target = linked ? await realpath(child) : undefined;
    if (target !== undefined && linkedTo.has(target)) continue;
    if (target !== undefined) linkedTo.add(target);
    folders.push(child);
  }
  return { folders, skills };
}

async function skillFoldersBelow(
  cwd: string,
  signal: AbortSignal,
): Promise<string[]> {
  const skills: string[] = [];
  const linkedTo = new Set([await realpath(cwd)]);
  let level: readonly string[] = [cwd];
  while (level.length > 0) {
    const next: string[] = [];
    for (let at = 0; at < level.length; at += FOLDERS_AT_ONCE) {
      signal.throwIfAborted();
      const read = await Promise.all(
        level
          .slice(at, at + FOLDERS_AT_ONCE)
          .map((folder) => foldersIn(folder, linkedTo)),
      );
      for (const found of read) {
        for (const folder of found.folders) next.push(folder);
        for (const folder of found.skills) skills.push(folder);
      }
    }
    level = next;
  }
  return skills;
}

async function declaredBy({
  installPath,
  entry,
}: ClaudeLoadedPlugin): Promise<readonly unknown[]> {
  const file = join(installPath, '.claude-plugin', 'plugin.json');
  const manifest: unknown = isPresent(file)
    ? parseClaudeJsonFile(await readFile(file))
    : undefined;
  return [manifest, entry].flatMap((each) => [
    field(each, 'commands'),
    field(each, 'skills'),
  ]);
}

export async function mayRunClaudeSkillShell(
  { skills, commands, plugins, foundBelow }: ClaudeSkillPlaces,
  signal: AbortSignal,
): Promise<boolean> {
  let left = MAX_ENTRIES;
  const fileMay = async (path: string): Promise<boolean> => {
    const info = await stat(path);
    return (
      !info.isFile() ||
      info.size > MAX_FILE_BYTES ||
      CLAUDE_SHELL_LINE.test(await readFile(path, { encoding: 'utf8', signal }))
    );
  };
  const scan = async (
    folder: string,
    loads: RegExp,
    seen: Set<string>,
    depth = 0,
  ): Promise<boolean> => {
    if (depth > MAX_DEPTH) return true;
    const root = await realpath(folder);
    if (seen.has(root)) return false;
    seen.add(root);
    for await (const entry of await opendir(root)) {
      signal.throwIfAborted();
      if (--left < 0) return true;
      if (loads === SKILL_FILE && NEVER_SKILLS.has(entry.name)) continue;
      const child = join(root, entry.name);
      if ((await stat(child)).isDirectory()) {
        if (await scan(child, loads, seen, depth + 1)) return true;
      } else if (loads.test(entry.name) && (await fileMay(child))) return true;
    }
    return false;
  };
  const anyMay = async (
    folders: readonly string[],
    loads: RegExp,
  ): Promise<boolean> => {
    const seen = new Set<string>();
    for (const folder of folders) {
      signal.throwIfAborted();
      if (isPresent(folder) && (await scan(folder, loads, seen))) return true;
    }
    return false;
  };

  const skillFolders = [...skills];
  const commandFolders = [...commands];
  for (const plugin of plugins) {
    signal.throwIfAborted();
    const { installPath } = plugin;
    const declared = await declaredBy(plugin);
    if (declared.some(holdsShellLine)) return true;
    if (declared.some((each) => each !== undefined)) {
      commandFolders.push(installPath);
      continue;
    }
    const own = join(installPath, 'SKILL.md');
    if (isPresent(own) && (await fileMay(own))) return true;
    skillFolders.push(join(installPath, 'skills'));
    commandFolders.push(join(installPath, 'commands'));
  }
  if (await anyMay(commandFolders, MARKDOWN)) return true;
  if (await anyMay(skillFolders, SKILL_FILE)) return true;
  return (
    foundBelow !== undefined &&
    anyMay(await skillFoldersBelow(foundBelow, signal), SKILL_FILE)
  );
}
