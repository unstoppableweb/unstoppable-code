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

export interface WorkspaceCheckoutReads {
  readonly dataRoot: string;
  readonly canopyJson: CanopyJsonSourcePort;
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

export interface CheckoutWorkspaceConfig {
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly repoPath?: string;
  readonly sourceRepoPath?: string;
  readonly repos: readonly CheckoutRepo[];
  readonly scripts?: ScriptSourceMap;
  readonly suppressedRepoIds?: readonly string[];
}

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
