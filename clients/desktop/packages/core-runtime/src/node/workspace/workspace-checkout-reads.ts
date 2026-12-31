import type {
  CanopyJsonScriptsView,
  CanopyJsonSourcePort,
} from '../script/canopy-json-port';
import { conductorReader } from '../script/conductor-json';
import {
  resolveProjectScriptMap,
  resolveWorkspaceRepoScriptMap,
  resolveWorkspaceRootScriptMap,
  type ScriptSourceMap,
} from '../script/definitions';
import {
  confinedShadowBaselineReadPath,
  referenceRepoRoot,
  type ReferenceRepoRoot,
} from './repo-shadow-baseline';
import { overlaySourceRepos } from './source-overlay';

/*
 * CAN-8809: the checkout reads Electron main makes when it lists a workspace
 * or reads its repositories, made read-only for the daemon's
 * `core.workspace.list` and `core.workspace.get`: the source overlay, and
 * whether the configs the sidebar's script and hook resolution reads can be
 * read. Values are resolved only as far as deciding which files main reads;
 * nothing runs, and no script or hook value is expanded.
 */

export interface WorkspaceCheckoutReads {
  /** The data root whose `repo-shadows` folder Electron main keeps. */
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
  /** The reference checkout of a configured source path. */
  readonly repoRoot?: ReferenceRepoRoot;
}

export interface CheckoutRepo {
  readonly id: string;
  readonly name: string;
  readonly repoPath: string;
  readonly manifestUrl?: string;
  readonly scripts?: ScriptSourceMap;
  readonly hooks?: unknown;
}

/** The fields of a normalized workspace config the checkout reads use. */
export interface CheckoutWorkspaceConfig {
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly repoPath?: string;
  readonly sourceRepoPath?: string;
  readonly repos: readonly CheckoutRepo[];
  readonly scripts?: ScriptSourceMap;
  readonly suppressedRepoIds?: readonly string[];
}

/** Electron main's `InvalidCanopyJsonError`, for a checkout config the daemon read. */
export class CheckoutConfigInvalidError extends Error {
  readonly filePath: string;
  readonly reason: string;

  constructor(filePath: string, message: string) {
    super(message);
    this.name = 'InvalidCanopyJsonError';
    this.filePath = filePath;
    this.reason = message.startsWith(`${filePath}: `)
      ? message.slice(filePath.length + 2)
      : message;
  }
}

/** A `repo_shadows` checkout whose real path is outside the shadows folder. */
export class ShadowCheckoutOutsideRootError extends Error {
  constructor() {
    super('A repository shadow checkout resolves outside its data root.');
    this.name = 'ShadowCheckoutOutsideRootError';
  }
}

async function readConfig(
  port: CanopyJsonSourcePort,
  dirPath: string,
): Promise<CanopyJsonScriptsView | null> {
  const verdict = await port.read(dirPath);
  if (verdict.kind === 'invalid')
    throw new CheckoutConfigInvalidError(verdict.path, verdict.message);
  return verdict.kind === 'valid' ? verdict.file : null;
}

function overlaySource(config: CheckoutWorkspaceConfig): string | undefined {
  return config.type === 'single-repo' || !config.sourceRepoPath
    ? undefined
    : config.sourceRepoPath;
}

/** A multi-repo's repositories after its source checkout's overlay. */
export async function readOverlaidRepos(
  config: CheckoutWorkspaceConfig,
  checkout: WorkspaceCheckoutReads,
): Promise<readonly CheckoutRepo[]> {
  const source = overlaySource(config);
  if (source === undefined) return config.repos;
  const manifest = await readConfig(
    checkout.canopyJson,
    await referenceRepoRoot(source, checkout.repoRoot),
  );
  if (
    manifest === null ||
    !Object.prototype.hasOwnProperty.call(manifest, 'repos')
  )
    return config.repos;
  return overlaySourceRepos(config, { repos: manifest.repos }).repos;
}

/**
 * Reads what the sidebar's script and hook resolution reads for a listed
 * workspace, and throws where that resolution would: an invalid or unreadable
 * config, an unreadable `conductor.json` it falls back to, or a shadow
 * checkout outside the data root. The sidebar picks its reader by the index
 * entry's type.
 */
export async function assertCheckoutResolves(
  entryType: CheckoutWorkspaceConfig['type'],
  config: CheckoutWorkspaceConfig,
  repos: readonly CheckoutRepo[],
  checkout: WorkspaceCheckoutReads,
): Promise<void> {
  const { canopyJson } = checkout;
  if (entryType === 'cowork') return;
  if (entryType === 'single-repo') {
    if (!config.repoPath) return;
    const repoManifest = await readConfig(canopyJson, config.repoPath);
    await resolveProjectScriptMap({
      repoScripts: repoManifest?.scripts,
      localScripts: config.scripts,
      readConductor: conductorReader(config.repoPath),
    });
    return;
  }
  let rootPath: string | undefined;
  if (config.sourceRepoPath) {
    const baseline = await confinedShadowBaselineReadPath(
      checkout.dataRoot,
      await referenceRepoRoot(config.sourceRepoPath, checkout.repoRoot),
    );
    if (baseline === null) throw new ShadowCheckoutOutsideRootError();
    rootPath = baseline;
  }
  const workspaceManifest =
    rootPath === undefined ? null : await readConfig(canopyJson, rootPath);
  await resolveWorkspaceRootScriptMap({
    workspaceManifestScripts: workspaceManifest?.scripts,
    localScripts: config.scripts,
    readConductor:
      rootPath === undefined ? undefined : conductorReader(rootPath),
  });
  await Promise.all(
    repos.map(async (repo) => {
      const repoManifest = await readConfig(canopyJson, repo.repoPath);
      await resolveWorkspaceRepoScriptMap({
        repoScripts: repoManifest?.scripts,
        workspaceManifestScripts: workspaceManifest
          ? canopyJson.repoEntry(workspaceManifest, repo.id)?.scripts
          : undefined,
        localScripts: repo.scripts,
        readConductor: conductorReader(repo.repoPath),
      });
    }),
  );
}
