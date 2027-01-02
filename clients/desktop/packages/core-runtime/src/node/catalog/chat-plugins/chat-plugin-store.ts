import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type {
  ChatPluginProjectParams,
  ChatPluginProjectResult,
  ChatPluginRelocateParams,
  ChatPluginRelocateResult,
  ChatPluginRemoveParams,
  ChatPluginRemoveResult,
  ChatPluginSkillDirMaterializeParams,
  ChatPluginSkillDirMaterializeResult,
} from '@canopy/protocol/canopy-core';
import { CHAT_PLUGIN_MAX_WARNINGS } from '@canopy/protocol/canopy-core';
import type { PlatformOperatingSystem } from '../../../platform/platform-services';
import { STORAGE_OWNERSHIP } from '../../../storage/storage-ownership.generated';
import { assertAdmittedWriter } from '../../../storage/writer-authority';
import { isPathInside } from '../../path-safety';

export const CHAT_PLUGIN_STORE_ADMITTED_MODULE =
  'packages/core-runtime/src/node/catalog/chat-plugins/chat-plugin-store.ts';

const NAMESPACE = 'chat_plugins';
const ROOT_NAME = 'chat-plugins';
const PROJECTED_PLUGINS = 'projected-plugins';
const PLUGINS_WITHOUT_LINKS = 'plugins-without-links';
const GENERATED_MANIFEST = { name: 'canopy-chat-skills' };
export const CHAT_PLUGIN_TURN_SKILLS_DIR = 'turn-skills';
const TURN_SKILLS_KEPT_MS = 14 * 24 * 60 * 60_000;
const TURN_SKILL_MAX_FILES = 2_000;
const TURN_SKILL_MAX_DEPTH = 6;
const TURN_SKILLS_MAX_BYTES = 64 * 1024 * 1024;

export type TurnSkillCopyFault =
  | 'unreadable'
  | 'outside_link'
  | 'too_large'
  | 'unsafe_name'
  | 'same_name';

export type TurnSkillsCopy =
  | { readonly ok: true; readonly path: string }
  | {
      readonly ok: false;
      readonly skill: string;
      readonly fault: TurnSkillCopyFault;
    };

interface TurnSkillFile {
  readonly path: string;
  readonly mode: number;
  readonly content: Buffer;
}

class TurnSkillFaultError extends Error {
  constructor(
    readonly fault: TurnSkillCopyFault,
    readonly skill?: string,
  ) {
    super(fault);
  }
}

export type ChatPluginLaunchProjector = (options: {
  readonly sourcePluginPath: string;
  readonly projectionRootDir: string;
  readonly removeModules: boolean;
  readonly removeMcpServers: boolean;
}) => { ok: true; path: string } | { ok: false; error?: unknown };

export interface ChatPluginStoreOptions {
  readonly dataRoot: string;
  readonly platform: PlatformOperatingSystem;
  readonly projectForLaunch?: ChatPluginLaunchProjector;
}

export class ChatPluginRequestRefused extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | null {
  return isRecord(error) && typeof error.code === 'string'
    ? error.code.slice(0, 64)
    : null;
}

function assertSegment(value: string): string {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new ChatPluginRequestRefused('Not a single folder name.');
  }
  return value;
}

function safeSegment(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (normalized.length === 0 || normalized === '.' || normalized === '..') {
    return 'plugin';
  }
  return normalized;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function removePath(target: string): Promise<void> {
  await fs.rm(target, { recursive: true, force: true });
}

function capWarnings(warnings: string[]): string[] {
  return warnings
    .slice(0, CHAT_PLUGIN_MAX_WARNINGS)
    .map((warning) => warning.slice(0, 2048));
}

export class ChatPluginStore {
  private readonly root: string;
  private readonly tails = new Map<string, Promise<unknown>>();

  constructor(private readonly options: ChatPluginStoreOptions) {
    this.root = path.resolve(options.dataRoot, ROOT_NAME);
  }

  private worktreeDir(projectId: string, worktreeKey: string): string {
    const dir = path.join(
      this.root,
      assertSegment(projectId),
      assertSegment(worktreeKey),
    );
    if (dir === this.root || !isPathInside(this.root, dir)) {
      throw new ChatPluginRequestRefused(
        'Folder is outside the chat plugins root.',
      );
    }
    return dir;
  }

  private chatDir(scope: {
    readonly projectId: string;
    readonly worktreeKey: string;
    readonly chatId: string;
  }): string {
    const parent = this.worktreeDir(scope.projectId, scope.worktreeKey);
    const dir = path.join(parent, assertSegment(scope.chatId));
    if (dir === parent || !isPathInside(parent, dir)) {
      throw new ChatPluginRequestRefused(
        'Folder is outside the worktree folder.',
      );
    }
    return dir;
  }

  private relativeDir(segments: readonly string[]): string {
    const dir = path.join(this.root, ...segments.map(assertSegment));
    if (dir === this.root || !isPathInside(this.root, dir)) {
      throw new ChatPluginRequestRefused(
        'Folder is outside the chat plugins root.',
      );
    }
    return dir;
  }

  private admit(): void {
    assertAdmittedWriter(
      NAMESPACE,
      'daemon',
      CHAT_PLUGIN_STORE_ADMITTED_MODULE,
      STORAGE_OWNERSHIP,
      this.options.platform,
    );
  }

  private async serialize<T>(
    keys: readonly string[],
    work: () => Promise<T>,
  ): Promise<T> {
    const unique = Array.from(new Set(keys)).sort();
    const previous = unique.map((key) => this.tails.get(key));
    const run = Promise.all(
      previous.map((entry) =>
        entry ? entry.catch(() => undefined) : Promise.resolve(undefined),
      ),
    ).then(work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    for (const key of unique) this.tails.set(key, settled);
    try {
      return await run;
    } finally {
      for (const key of unique)
        if (this.tails.get(key) === settled) this.tails.delete(key);
    }
  }

  async materializeSkillDir(
    params: ChatPluginSkillDirMaterializeParams,
  ): Promise<ChatPluginSkillDirMaterializeResult> {
    const worktree = this.worktreeDir(params.projectId, params.worktreeKey);
    const pluginDir = this.chatDir(params);
    return this.serialize([worktree], async () => {
      this.admit();
      const warnings: string[] = [];
      await removePath(pluginDir);
      let linkedCount = 0;
      const skillsDir = path.join(pluginDir, 'skills');
      for (const skill of params.skills) {
        const targetDir = path.join(skillsDir, skill.name);
        if (
          targetDir === skillsDir ||
          !isPathInside(skillsDir, targetDir) ||
          path.dirname(targetDir) !== skillsDir
        ) {
          warnings.push(
            `Skill name "${skill.name}" produces unsafe path, skipping.`,
          );
          continue;
        }
        if (!path.isAbsolute(skill.sourceDir)) {
          warnings.push(
            `Skill "${skill.name}" has no absolute folder, skipping.`,
          );
          continue;
        }
        await fs.mkdir(skillsDir, { recursive: true });
        await fs.symlink(
          skill.sourceDir,
          targetDir,
          this.options.platform === 'win32' ? 'junction' : 'dir',
        );
        linkedCount += 1;
      }
      if (linkedCount === 0) {
        return { pluginDir: null, warnings: capWarnings(warnings) };
      }
      const manifestDir = path.join(pluginDir, '.claude-plugin');
      await fs.mkdir(manifestDir, { recursive: true });
      await fs.writeFile(
        path.join(manifestDir, 'plugin.json'),
        JSON.stringify(GENERATED_MANIFEST, null, 2),
        'utf8',
      );
      return { pluginDir, warnings: capWarnings(warnings) };
    });
  }

  async copyTurnSkills(
    skills: readonly { readonly name: string; readonly sourceDir: string }[],
  ): Promise<TurnSkillsCopy> {
    const files: TurnSkillFile[] = [];
    const budget = { bytes: TURN_SKILLS_MAX_BYTES };
    for (const { name, sourceDir } of skills) {
      try {
        if (name.startsWith('.') || safeSkillName(name) !== name)
          throw new TurnSkillFaultError('unsafe_name');
        for (const file of await readSkillTree(sourceDir, budget))
          files.push({ ...file, path: `skills/${name}/${file.path}` });
      } catch (error) {
        const fault =
          error instanceof TurnSkillFaultError ? error.fault : 'unreadable';
        return { ok: false, skill: name, fault };
      }
    }
    const digest = turnSkillsDigest(files);
    const parent = path.join(this.root, CHAT_PLUGIN_TURN_SKILLS_DIR);
    const target = path.join(parent, digest);
    return this.serialize([parent], async () => {
      this.admit();
      const kept = await readTurnSkillsCopy(target);
      if (kept === null || turnSkillsDigest(kept) !== digest) {
        await removePath(target);
        const building = path.join(parent, `.${digest}-${randomUUID()}`);
        try {
          await writeTurnSkills(building, files);
          await fs.rename(building, target);
        } catch (error) {
          await removePath(building);
          if (error instanceof TurnSkillFaultError && error.skill !== undefined)
            return { ok: false, skill: error.skill, fault: error.fault };
          throw error;
        }
      }
      const now = new Date();
      await fs.utimes(target, now, now);
      await removeOldTurnSkills(parent, target, now.getTime());
      return { ok: true, path: target };
    });
  }

  async project(
    params: ChatPluginProjectParams,
    { followLinks = false }: { readonly followLinks?: boolean } = {},
  ): Promise<ChatPluginProjectResult> {
    const worktree = this.worktreeDir(params.projectId, params.worktreeKey);
    const projectionRootDir = path.join(
      this.chatDir(params),
      PROJECTED_PLUGINS,
    );
    if (!path.isAbsolute(params.sourcePluginPath)) {
      throw new ChatPluginRequestRefused('Plugin folder is not absolute.');
    }
    return this.serialize([worktree], async () => {
      this.admit();
      const warnings: string[] = [];
      if (params.kind === 'withoutMcpServers') {
        const projected = await projectWithoutMcpServers({
          sourcePluginPath: params.sourcePluginPath,
          marketplaceId: params.marketplaceId,
          pluginName: params.pluginName,
          projectionRootDir,
          warnings,
        });
        return projected === null
          ? { ok: false, errorCode: null, warnings: capWarnings(warnings) }
          : { ok: true, path: projected, warnings: capWarnings(warnings) };
      }
      const projector = this.options.projectForLaunch;
      if (!projector) {
        return { ok: false, errorCode: null, warnings: capWarnings(warnings) };
      }
      let sourcePluginPath = params.sourcePluginPath;
      try {
        if (followLinks)
          sourcePluginPath = await copyWithoutLinks(
            sourcePluginPath,
            path.join(this.chatDir(params), PLUGINS_WITHOUT_LINKS),
          );
      } catch (error) {
        return {
          ok: false,
          errorCode: errorCode(error),
          warnings: capWarnings(warnings),
        };
      }
      const result = projector({
        sourcePluginPath,
        projectionRootDir,
        removeModules: params.removeModules,
        removeMcpServers: params.removeMcpServers,
      });
      if (!result.ok) {
        return {
          ok: false,
          errorCode: errorCode(result.error),
          warnings: capWarnings(warnings),
        };
      }
      if (!isPathInside(projectionRootDir, result.path)) {
        return { ok: false, errorCode: null, warnings: capWarnings(warnings) };
      }
      return { ok: true, path: result.path, warnings: capWarnings(warnings) };
    });
  }

  async remove(
    params: ChatPluginRemoveParams,
  ): Promise<ChatPluginRemoveResult> {
    const worktree = this.worktreeDir(params.projectId, params.worktreeKey);
    const target =
      params.chatId === undefined
        ? worktree
        : this.chatDir({
            projectId: params.projectId,
            worktreeKey: params.worktreeKey,
            chatId: params.chatId,
          });
    return this.serialize([worktree], async () => {
      this.admit();
      try {
        await removePath(target);
        return { removed: true, errorCode: null };
      } catch (error) {
        return { removed: false, errorCode: errorCode(error) };
      }
    });
  }

  async relocate(
    params: ChatPluginRelocateParams,
  ): Promise<ChatPluginRelocateResult> {
    const source = this.relativeDir(params.source);
    const destination = this.relativeDir(params.destination);
    if (
      source === destination ||
      isPathInside(source, destination) ||
      isPathInside(destination, source)
    ) {
      throw new ChatPluginRequestRefused('Folders overlap.');
    }
    const keys = [
      this.relativeDir(params.source.slice(0, 2)),
      this.relativeDir(params.destination.slice(0, 2)),
    ];
    return this.serialize(keys, async () => {
      this.admit();
      try {
        if (!(await exists(source))) return { outcome: 'absent' };
        if (await exists(destination)) {
          if (params.mode === 'renameIfAbsent') return { outcome: 'skipped' };
          await mergeMissingEntries(source, destination);
          return { outcome: 'merged' };
        }
        await movePath(source, destination);
        return { outcome: 'moved' };
      } catch {
        return { outcome: 'failed' };
      }
    });
  }
}

function safeSkillName(name: string): string {
  try {
    return assertSegment(name);
  } catch {
    throw new TurnSkillFaultError('unsafe_name');
  }
}

async function readSkillTree(
  sourceDir: string,
  budget: { bytes: number },
  ownCopy = false,
): Promise<TurnSkillFile[]> {
  if (!path.isAbsolute(sourceDir)) throw new TurnSkillFaultError('unreadable');
  const refuseLink = async (target: string): Promise<void> => {
    if (ownCopy && (await fs.lstat(target)).isSymbolicLink())
      throw new TurnSkillFaultError('unreadable');
  };
  await refuseLink(sourceDir);
  const root = await fs.realpath(sourceDir);
  const files: TurnSkillFile[] = [];
  const visit = async (
    dir: string,
    under: string,
    depth: number,
  ): Promise<void> => {
    if (depth > TURN_SKILL_MAX_DEPTH)
      throw new TurnSkillFaultError('too_large');
    const names = (await fs.readdir(dir)).sort();
    for (const name of names) {
      if (name === '.git') continue;
      const entry = path.join(dir, name);
      await refuseLink(entry);
      const real = await fs.realpath(entry);
      if (!isPathInside(root, real))
        throw new TurnSkillFaultError('outside_link');
      const relative = under === '' ? name : `${under}/${name}`;
      const info = await fs.stat(real);
      if (info.isDirectory()) {
        await visit(real, relative, depth + 1);
        continue;
      }
      if (!info.isFile()) throw new TurnSkillFaultError('unreadable');
      budget.bytes -= info.size;
      if (budget.bytes < 0 || files.length >= TURN_SKILL_MAX_FILES)
        throw new TurnSkillFaultError('too_large');
      files.push({
        path: relative,
        mode: (info.mode & 0o111) === 0 ? 0o600 : 0o700,
        content: await fs.readFile(real),
      });
    }
  };
  await visit(root, '', 1);
  return files;
}

function turnSkillsDigest(files: readonly TurnSkillFile[]): string {
  const digest = createHash('sha256');
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const { path: name, mode, content } of sorted)
    digest.update(
      `${JSON.stringify([name, mode, createHash('sha256').update(content).digest('hex')])}\n`,
    );
  return digest.digest('hex');
}

async function writeTurnSkills(
  dir: string,
  files: readonly TurnSkillFile[],
): Promise<void> {
  const manifestDir = path.join(dir, '.claude-plugin');
  await fs.mkdir(manifestDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(manifestDir, 'plugin.json'),
    JSON.stringify(GENERATED_MANIFEST, null, 2),
    { mode: 0o600 },
  );
  await writeSkillFiles(dir, files);
}

async function copyWithoutLinks(
  source: string,
  parent: string,
): Promise<string> {
  const entries = await fs.readdir(source, {
    recursive: true,
    withFileTypes: true,
  });
  if (!entries.some((entry) => entry.isSymbolicLink())) return source;
  const read = (dir: string, isOwnCopy: boolean): Promise<TurnSkillFile[]> =>
    readSkillTree(dir, { bytes: TURN_SKILLS_MAX_BYTES }, isOwnCopy);
  const files = await read(source, false);
  const digest = turnSkillsDigest(files);
  const name = assertSegment(path.basename(source));
  const folder = path.join(parent, name, digest);
  const target = path.join(folder, name);
  const kept = await read(target, true).catch(() => null);
  if (kept !== null && turnSkillsDigest(kept) === digest) return target;
  await removePath(folder);
  const building = path.join(parent, name, `.${digest}-${randomUUID()}`);
  try {
    await writeSkillFiles(path.join(building, name), files);
    await fs.rename(building, folder);
  } catch (error) {
    await removePath(building);
    throw error;
  }
  return target;
}

async function writeSkillFiles(
  dir: string,
  files: readonly TurnSkillFile[],
): Promise<void> {
  for (const file of files) {
    const target = path.join(dir, ...file.path.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs
      .writeFile(target, file.content, { flag: 'wx', mode: file.mode })
      .catch((error: unknown) => {
        throw Reflect.get(Object(error), 'code') === 'EEXIST'
          ? new TurnSkillFaultError('same_name', file.path.split('/')[1])
          : error;
      });
  }
}

async function readTurnSkillsCopy(
  dir: string,
): Promise<TurnSkillFile[] | null> {
  try {
    const top = (await fs.readdir(dir)).sort();
    const manifest = await fs.readFile(
      path.join(dir, '.claude-plugin', 'plugin.json'),
      'utf8',
    );
    if (
      top.join('/') !== '.claude-plugin/skills' ||
      (await fs.readdir(path.join(dir, '.claude-plugin'))).length !== 1 ||
      manifest !== JSON.stringify(GENERATED_MANIFEST, null, 2)
    )
      return null;
    const files: TurnSkillFile[] = [];
    for (const name of await fs.readdir(path.join(dir, 'skills')))
      for (const file of await readSkillTree(
        path.join(dir, 'skills', name),
        { bytes: TURN_SKILLS_MAX_BYTES },
        true,
      ))
        files.push({ ...file, path: `skills/${name}/${file.path}` });
    return files;
  } catch {
    return null;
  }
}

async function removeOldTurnSkills(
  parent: string,
  current: string,
  now: number,
): Promise<void> {
  const names = await fs.readdir(parent).catch((): string[] => []);
  for (const name of names) {
    const dir = path.join(parent, name);
    if (dir === current) continue;
    const info = await fs.lstat(dir).catch((): undefined => undefined);
    if (info && now - info.mtimeMs > TURN_SKILLS_KEPT_MS)
      await removePath(dir).catch(() => undefined);
  }
}

async function movePath(source: string, destination: string): Promise<void> {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  try {
    await fs.rename(source, destination);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') throw error;
    await fs.cp(source, destination, {
      recursive: true,
      force: false,
      verbatimSymlinks: true,
    });
    await removePath(source);
  }
}

async function removeIfEmpty(dir: string): Promise<void> {
  try {
    await fs.rmdir(dir);
  } catch {}
}

async function mergeMissingEntries(
  sourceDir: string,
  destinationDir: string,
): Promise<void> {
  await fs.mkdir(destinationDir, { recursive: true });
  const entries = await fs.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const source = path.join(sourceDir, entry.name);
    const destination = path.join(destinationDir, entry.name);
    if (!(await exists(destination))) {
      await movePath(source, destination);
      continue;
    }
    if (entry.isDirectory()) {
      const destinationStat = await fs.lstat(destination);
      if (destinationStat.isDirectory()) {
        await mergeMissingEntries(source, destination);
        await removeIfEmpty(source);
      }
    }
  }
  await removeIfEmpty(sourceDir);
}

async function removeInsideCopy(
  copyRoot: string,
  targetPath: string,
): Promise<void> {
  let parent: string;
  try {
    parent = await fs.realpath(path.dirname(targetPath));
  } catch {
    return;
  }
  if (parent !== copyRoot && !isPathInside(copyRoot, parent)) return;
  await removePath(targetPath);
}

async function readManifest(
  manifestPath: string,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function removeReferencedMcpFiles(
  sourcePluginPath: string,
  projectedPluginPath: string,
  copyRoot: string,
  rawManifest: Record<string, unknown>,
): Promise<void> {
  const manifestValue = rawManifest.mcpServers;
  const relativePaths =
    typeof manifestValue === 'string'
      ? [manifestValue]
      : Array.isArray(manifestValue)
        ? manifestValue.filter(
            (entry): entry is string => typeof entry === 'string',
          )
        : [];
  for (const relativePath of relativePaths) {
    const sourcePath = path.resolve(sourcePluginPath, relativePath);
    if (!isPathInside(sourcePluginPath, sourcePath)) continue;
    const projectedPath = path.resolve(projectedPluginPath, relativePath);
    if (isPathInside(projectedPluginPath, projectedPath)) {
      await removeInsideCopy(copyRoot, projectedPath);
    }
  }
  await removeInsideCopy(copyRoot, path.join(projectedPluginPath, '.mcp.json'));
}

async function writeProjectedManifest(
  projectedPluginPath: string,
  rawManifest: Record<string, unknown>,
): Promise<void> {
  const withoutMcpServers: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawManifest)) {
    if (key !== 'mcpServers') withoutMcpServers[key] = value;
  }
  const manifestDir = path.join(projectedPluginPath, '.claude-plugin');
  const existing = await fs
    .lstat(manifestDir)
    .catch((): undefined => undefined);
  if (existing?.isSymbolicLink() === true) await removePath(manifestDir);
  await fs.mkdir(manifestDir, { recursive: true });
  await fs.writeFile(
    path.join(manifestDir, 'plugin.json'),
    JSON.stringify(withoutMcpServers, null, 2),
    'utf8',
  );
}

async function projectWithoutMcpServers(options: {
  sourcePluginPath: string;
  marketplaceId: string;
  pluginName: string;
  projectionRootDir: string;
  warnings: string[];
}): Promise<string | null> {
  const projectedPluginPath = path.join(
    options.projectionRootDir,
    safeSegment(options.marketplaceId),
    safeSegment(options.pluginName),
  );
  if (!isPathInside(options.projectionRootDir, projectedPluginPath)) {
    options.warnings.push(
      'Projected path escaped the projection folder; using original plugin path.',
    );
    return null;
  }
  const rawManifest = await readManifest(
    path.join(options.sourcePluginPath, '.claude-plugin', 'plugin.json'),
  );
  let sourceRoot: string;
  try {
    sourceRoot = await fs.realpath(options.sourcePluginPath);
  } catch {
    options.warnings.push(
      `Plugin "${options.marketplaceId}/${options.pluginName}" folder can't be read; using original plugin path.`,
    );
    return null;
  }
  await removePath(projectedPluginPath);
  await fs.mkdir(path.dirname(projectedPluginPath), { recursive: true });
  await fs.cp(sourceRoot, projectedPluginPath, {
    recursive: true,
    force: true,
    dereference: false,
  });
  const copied = await fs
    .lstat(projectedPluginPath)
    .catch((): undefined => undefined);
  if (copied === undefined || !copied.isDirectory()) {
    await removePath(projectedPluginPath);
    options.warnings.push(
      `Plugin "${options.marketplaceId}/${options.pluginName}" couldn't be copied for this launch; using original plugin path.`,
    );
    return null;
  }
  const copyRoot = await fs.realpath(projectedPluginPath);
  if (!rawManifest) {
    await removeInsideCopy(
      copyRoot,
      path.join(projectedPluginPath, '.mcp.json'),
    );
    return projectedPluginPath;
  }
  await removeReferencedMcpFiles(
    options.sourcePluginPath,
    projectedPluginPath,
    copyRoot,
    rawManifest,
  );
  await writeProjectedManifest(projectedPluginPath, rawManifest);
  return projectedPluginPath;
}
