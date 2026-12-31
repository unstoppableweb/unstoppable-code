import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreCatalogPluginReadModule,
  PluginOperationProgressHub,
  type DataRootPluginReadHostOptions,
} from '@canopy/core-runtime/node/catalog/plugin-read-handlers';

/*
 * CAN-3166 S8: the daemon's read-only plugin and marketplace read module and
 * operation-progress stream (`core.catalog.plugin.*`). Reads exclusively from
 * the daemon's own `dataRoot` (and read-only bundled resources) without
 * writing, publishing reader leases, or making outbound network requests.
 */

const VALID_BRAND_ID = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/;
const DEV_WALK_MAX_DEPTH = 4;

function normalizeBrandId(brandId: string | undefined): string | undefined {
  return brandId && VALID_BRAND_ID.test(brandId) ? brandId : undefined;
}

type BundledResourceFolder = 'skills' | 'plugins';

/**
 * Mirrors desktop's `findDevResourcesDir` lookup order (bounded to 4 ancestor
 * levels):
 * 1. `<root>/.cache/brand/<brandId>/resources/<folder>` (where
 *    `scripts/brand/render-branded-resources.mjs` renders bundled resources in dev)
 * 2. `<root>/packages/desktop-shared/resources/<folder>`
 * 3. `<root>/resources/<folder>`
 */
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

/**
 * The bundled plugins folder, looked up on its own (CAN-10544): the dev daemon
 * stages only its skills beside the binary, so a sibling of the skills folder
 * would name a folder main never uses, and the catalog fence would refuse it.
 */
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
  // Packaged Electron launches the core daemon from `Resources/bin` (macOS) or
  // `resources/bin` (Linux/Windows); packaged CLI layouts may also use `cli`.
  // Skip the dev walk whenever a packaged layout is detected.
  if (
    (execDirName === 'bin' || execDirName === 'cli') &&
    parentDirName === 'resources'
  ) {
    const packaged = join(parentDir, folder);
    return pathExists(packaged) ? packaged : undefined;
  }
  const siblingResources = join(execDir, 'resources', folder);
  if (pathExists(siblingResources)) return siblingResources;

  // Unpackaged desktop development launches the compiled daemon from
  // `dist/core-daemon/<name>` (2 levels below checkout root), while source runs
  // execute from `apps/core-daemon/src/*` (3 levels below checkout root). Walk
  // upward up to 4 levels from `execDir` and `entryDir`, mirroring desktop's
  // dev resource lookup order (`.cache/brand/<id>/resources/<folder>` first).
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
