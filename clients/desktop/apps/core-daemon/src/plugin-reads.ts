import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreCatalogPluginReadModule,
  PluginOperationProgressHub,
  type DataRootPluginReadHostOptions,
} from '@canopy/core-runtime/node/catalog/plugin-read-handlers';

const VALID_BRAND_ID = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const DEV_WALK_MAX_DEPTH = 4;

function normalizeBrandId(brandId: string | undefined): string | undefined {
  return brandId && VALID_BRAND_ID.test(brandId) ? brandId : undefined;
}

type BundledResourceFolder = 'skills' | 'plugins';

function findDevBundledResourceDir(
  folder: BundledResourceFolder,
  startDir: string,
  brandId: string | undefined,
  pathExists: (candidate: string) => boolean,
): string | undefined {
  let current = resolve(startDir);
  for (let depth = 0; depth <= DEV_WALK_MAX_DEPTH; depth += 1) {
    if (brandId) {
      const branded = join(
        current,
        '.cache',
        'brand',
        brandId,
        'resources',
        folder,
      );
      if (pathExists(branded)) return branded;
    }
    const workspace = join(
      current,
      'packages',
      'desktop-shared',
      'resources',
      folder,
    );
    if (pathExists(workspace)) return workspace;
    const packaged = join(current, 'resources', folder);
    if (pathExists(packaged)) return packaged;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

type BundledResourceOptions = {
  readonly brandId?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly entryScriptPath?: string;
  readonly cwd?: string;
  readonly pathExists?: (candidate: string) => boolean;
};

export function resolveDaemonBundledPluginsDir(
  options: BundledResourceOptions = {},
): string | undefined {
  return resolveDaemonBundledResourceDir('plugins', options);
}

export function resolveDaemonBundledSkillsDir(
  options: BundledResourceOptions = {},
): string | undefined {
  return resolveDaemonBundledResourceDir('skills', options);
}

function resolveDaemonBundledResourceDir(
  folder: BundledResourceFolder,
  options: BundledResourceOptions,
): string | undefined {
  const env = options.env ?? process.env;
  const pathExists = options.pathExists ?? existsSync;
  const envOverride =
    env.CANOPY_BUNDLED_RESOURCES_DIR ??
    env.UNSTOPPABLE_CODE_BUNDLED_RESOURCES_DIR;
  if (envOverride && isAbsolute(envOverride)) {
    return join(envOverride, folder);
  }
  const execDir = dirname(options.execPath ?? process.execPath);
  const parentDir = resolve(execDir, '..');
  const execDirName = basename(execDir).toLowerCase();
  const parentDirName = basename(parentDir).toLowerCase();
  if (
    (execDirName === 'bin' || execDirName === 'cli') &&
    parentDirName === 'resources'
  ) {
    const packaged = join(parentDir, folder);
    return pathExists(packaged) ? packaged : undefined;
  }
  const siblingResources = join(execDir, 'resources', folder);
  if (pathExists(siblingResources)) return siblingResources;

  const brandId =
    normalizeBrandId(options.brandId) ??
    normalizeBrandId(env.CANOPY_BRAND) ??
    'canopy';
  const entryScript = options.entryScriptPath ?? process.argv[1];
  const entryDir = entryScript
    ? dirname(entryScript)
    : (options.cwd ?? process.cwd());
  return (
    findDevBundledResourceDir(folder, execDir, brandId, pathExists) ??
    findDevBundledResourceDir(folder, entryDir, brandId, pathExists)
  );
}

export function createDaemonPluginReads(
  options: DataRootPluginReadHostOptions & {
    readonly brandId?: string;
    readonly progressHub?: PluginOperationProgressHub;
  },
): RuntimeModule {
  const { brandId, ...rest } = options;
  return createCoreCatalogPluginReadModule({
    ...rest,
    resolveBundledSkillsDir:
      rest.resolveBundledSkillsDir ??
      (() => resolveDaemonBundledSkillsDir({ brandId })),
  });
}

export { PluginOperationProgressHub };
