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

/**
 * CAN-9911: the only writer of `<data>/chat-plugins` (storage row
 * `chat_plugins`). Core-daemon composes it on macOS, Linux and Windows;
 * Electron main asks for each write over `core.catalog.chatPlugin.*` and
 * never touches the folder itself.
 */
export const CHAT_PLUGIN_STORE_ADMITTED_MODULE =
  'packages/core-runtime/src/node/catalog/chat-plugins/chat-plugin-store.ts';

const NAMESPACE = 'chat_plugins';
const ROOT_NAME = 'chat-plugins';
const PROJECTED_PLUGINS = 'projected-plugins';
const GENERATED_MANIFEST = { name: 'canopy-chat-skills' };

/**
 * The Claude Mod admission projection, which lives in the execution engine
 * (it shares the admission digest with the pipeline resolver). Core-daemon
 * injects it; the store only calls it under its own queue, admission and
 * containment checks.
 */
export type ChatPluginLaunchProjector = (options: {
  readonly sourcePluginPath: string;
  readonly projectionRootDir: string;
  readonly removeModules: boolean;
  readonly removeMcpServers: boolean;
}) => { ok: true; path: string } | { ok: false; error?: unknown };

export interface ChatPluginStoreOptions {
  /** The daemon's canonical data root; the store owns `<dataRoot>/chat-plugins`. */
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

  /** `<root>/<projectId>/<worktreeKey>`, one queue per worktree folder. */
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

  /**
   * Runs `work` after every earlier request on any of `keys` settles, so a
   * removal main sent before a launch lands before that launch's build.
   */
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

  async project(
    params: ChatPluginProjectParams,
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
      const result = projector({
        sourcePluginPath: params.sourcePluginPath,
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
        // Generated cache/state: a failure, an unresolvable Windows reparse
        // point included, never blocks session teardown or worktree archival.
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
        // Best-effort: chat capability assets re-resolve on next use.
        return { outcome: 'failed' };
      }
    });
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
  } catch {
    // Not empty or already gone.
  }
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

/**
 * Remove `targetPath` from the projected copy rooted at `copyRoot` (a real
 * path) only when the folder holding it really is inside that copy. A link
 * the copy kept to a folder of the installed plugin would otherwise let the
 * removal reach the installed files. `rm` removes a link itself, never what
 * it points to, so the target may be a link.
 */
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
    // A missing or unreadable manifest projects like a plugin without one.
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
  // A `.claude-plugin` link the copy kept would send the write to the
  // installed plugin's manifest; the copy gets a folder of its own instead.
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

/**
 * Copy a plugin without its MCP server declarations into the chat's
 * `projected-plugins` folder (moved from Electron main's
 * claude-plugin-projection.ts). Null means "launch the installed plugin
 * path", with the reason in `warnings`, as main did before.
 */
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
  // Copy from the real folder: an install path that is itself a link would
  // otherwise be copied as that link, and every change below would land in
  // the installed plugin.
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
    // Never change anything that isn't a folder of the copy's own.
    await removePath(projectedPluginPath);
    options.warnings.push(
      `Plugin "${options.marketplaceId}/${options.pluginName}" couldn't be copied for this launch; using original plugin path.`,
    );
    return null;
  }
  const copyRoot = await fs.realpath(projectedPluginPath);
  // With no manifest, Claude still reads the root `.mcp.json`, so the copy
  // drops it: the resolver owns these servers.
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
