import { createHash, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { PIPELINE_ASSET_ID_PATTERN } from '@canopy/pipeline-interop/assets';
import {
  CAPABILITY_FILE_SHA256_PATTERN,
  isSafeCapabilityRelativePath,
} from '@canopy/protocol/capability-files';
import type {
  PipelineAssetInstallMode,
  PipelinePackageResource,
} from '@canopy/protocol/pipelines';

export interface PipelineAssetsManifestV1 {
  version: 1;
  assets: Record<
    string,
    {
      installMode: PipelineAssetInstallMode;
      files: Record<string, string>;
    }
  >;
}

export interface PipelineAssetFileWrite {
  path: string;
  sha256: string;
  executable: boolean;
}

export interface PipelineAssetInstallPlan {
  files: PipelineAssetFileWrite[];
  directories: string[];
  createdDirectories: string[];
  manifest: PipelineAssetsManifestV1;
  manifestText: string;
  stagingName: string;
}

export interface PipelineAssetChanges {
  assetId: string;
  installMode: PipelineAssetInstallMode;
  added: string[];
  updated: string[];
  overwritten: string[];
  kept: string[];
}

export interface PipelineAssetEnvironment {
  readonly assetsDir: (localPipelineId: string) => string;
  readonly manifestPath: (localPipelineId: string) => string;
  readonly assertWritable?: () => void;
  readonly createAssetFolder: (
    localPipelineId: string,
    relativeFolder: string,
  ) => Promise<void>;
  readonly writeAssetFile: (
    localPipelineId: string,
    relativePath: string,
    bytes: Uint8Array,
    mode: number | undefined,
  ) => Promise<void>;
  readonly moveAssetFile: (
    localPipelineId: string,
    fromRelativePath: string,
    toRelativePath: string,
  ) => Promise<void>;
  readonly removeAssetFolder: (
    localPipelineId: string,
    relativeFolder: string,
  ) => Promise<void>;
  readonly writeManifest: (
    localPipelineId: string,
    text: string,
  ) => Promise<void>;
}

export interface PipelineAssetStore {
  readonly readManifest: (
    localPipelineId: string,
  ) => Promise<PipelineAssetsManifestV1>;
  readonly plan: (input: {
    localPipelineId: string;
    resources: readonly PipelinePackageResource[];
  }) => Promise<PipelineAssetInstallPlan>;
  readonly install: (input: {
    localPipelineId: string;
    readBlob: (sha256: string) => Promise<Uint8Array>;
    resources: readonly PipelinePackageResource[];
    beforeWrite?: (plan: PipelineAssetInstallPlan) => Promise<void>;
  }) => Promise<PipelineAssetsManifestV1>;
  readonly preview: (input: {
    localPipelineId: string;
    resources: readonly PipelinePackageResource[];
  }) => Promise<PipelineAssetChanges[]>;
  readonly inspectRequiredLayout: (input: {
    localPipelineId: string;
    resources: readonly PipelinePackageResource[];
    checkModes: boolean;
  }) => Promise<{
    complete: boolean;
    modeChanges: Array<{ relativePath: string; mode: number }>;
  }>;
}

const LINK_MESSAGE =
  "This workflow's supporting files include a link, so they can't be updated safely. Remove the link and install the workflow again.";

const NEWER_MANIFEST_MESSAGE =
  'The supporting files of this workflow were saved by a newer version of the app. Update the app and try again.';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInstallMode(value: unknown): value is PipelineAssetInstallMode {
  return value === 'seed' || value === 'replace';
}

function errorCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

function parseAssetsManifest(value: unknown): PipelineAssetsManifestV1 {
  const empty: PipelineAssetsManifestV1 = { version: 1, assets: {} };
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.assets))
    return empty;
  const assets: PipelineAssetsManifestV1['assets'] = {};
  for (const [assetId, entry] of Object.entries(value.assets)) {
    if (!isRecord(entry) || !isInstallMode(entry.installMode)) continue;
    if (!isRecord(entry.files)) continue;
    const files: Record<string, string> = {};
    for (const [relativePath, sha256] of Object.entries(entry.files)) {
      if (typeof sha256 === 'string') files[relativePath] = sha256;
    }
    assets[assetId] = { installMode: entry.installMode, files };
  }
  return { version: 1, assets };
}

async function statIfPresent(target: string): Promise<Stats | undefined> {
  try {
    return await lstat(target);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function pathExists(target: string): Promise<boolean> {
  return (await statIfPresent(target)) !== undefined;
}

async function fileSha256(target: string): Promise<string | undefined> {
  try {
    const stats = await lstat(target);
    if (!stats.isFile()) return undefined;
    return createHash('sha256')
      .update(await readFile(target))
      .digest('hex');
  } catch {
    return undefined;
  }
}

async function refuseLinks(
  assetsRoot: string,
  relativePaths: readonly string[],
): Promise<void> {
  const targets = [
    path.dirname(assetsRoot),
    ...relativePaths.map((relativePath) =>
      relativePath === '.'
        ? assetsRoot
        : path.resolve(assetsRoot, ...relativePath.split('/')),
    ),
  ];
  for (const target of targets) {
    let isLink: boolean;
    try {
      isLink = (await lstat(target)).isSymbolicLink();
    } catch (error) {
      if (errorCode(error) === 'ENOENT') continue;
      throw error;
    }
    if (isLink) throw new Error(LINK_MESSAGE);
  }
}

function filesystemKey(relativePath: string): string {
  return relativePath.normalize('NFC').toLowerCase().normalize('NFC');
}

function refuseCollisions(
  filePaths: readonly string[],
  folderPaths: readonly string[],
): void {
  const seen = new Map<string, string>();
  for (const name of filePaths) {
    const key = filesystemKey(name);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      throw new Error(
        `The workflow package has two files with the same name (${earlier} and ${name}).`,
      );
    }
    seen.set(key, name);
  }
  const folders = new Map<string, string>();
  for (const folder of folderPaths) {
    const key = filesystemKey(folder);
    const earlier = seen.get(key);
    if (earlier !== undefined) {
      throw new Error(
        `The workflow package has a file and a folder with the same name (${earlier}).`,
      );
    }
    const spelled = folders.get(key);
    if (spelled !== undefined && spelled !== folder) {
      throw new Error(
        `The workflow package has two folders with the same name (${spelled} and ${folder}).`,
      );
    }
    folders.set(key, folder);
  }
}

async function assertRealFolder(target: string): Promise<void> {
  const stats = await lstat(target);
  if (stats.isSymbolicLink() || !stats.isDirectory())
    throw new Error(LINK_MESSAGE);
}

async function createFolderIfMissing(
  environment: PipelineAssetEnvironment,
  localPipelineId: string,
  relativeFolder: string,
  target: string,
): Promise<void> {
  try {
    await environment.createAssetFolder(localPipelineId, relativeFolder);
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
  }
  await assertRealFolder(target);
}

function fileAssetId(resource: PipelinePackageResource): string {
  const assetId = resource.assetId;
  if (
    resource.kind !== 'file_asset' ||
    assetId === undefined ||
    !PIPELINE_ASSET_ID_PATTERN.test(assetId)
  ) {
    throw new Error('The workflow package has an invalid file resource.');
  }
  return assetId;
}

function assetFileDestination(assetRoot: string, entryPath: string): string {
  if (!isSafeCapabilityRelativePath(entryPath)) {
    throw new Error('The workflow package has an unsafe file path.');
  }
  const destination = path.resolve(assetRoot, ...entryPath.split('/'));
  const relative = path.relative(assetRoot, destination);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(
      `The workflow package has an unsafe file path (${entryPath}).`,
    );
  }
  return destination;
}

function folderChain(relativeDir: string): string[] {
  const chain = ['.'];
  if (relativeDir === '.') return chain;
  const segments = relativeDir.split('/');
  for (let index = 1; index <= segments.length; index += 1) {
    chain.push(segments.slice(0, index).join('/'));
  }
  return chain;
}

export function createPipelineAssetStore(
  environment: PipelineAssetEnvironment,
): PipelineAssetStore {
  const readManifest = async (
    localPipelineId: string,
  ): Promise<PipelineAssetsManifestV1> => {
    try {
      const raw = await readFile(
        environment.manifestPath(localPipelineId),
        'utf8',
      );
      const value: unknown = JSON.parse(raw);
      return parseAssetsManifest(value);
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || error instanceof SyntaxError)
        return { version: 1, assets: {} };
      throw error;
    }
  };

  const plan: PipelineAssetStore['plan'] = async (input) => {
    const assetsRoot = environment.assetsDir(input.localPipelineId);
    const previous = await readManifest(input.localPipelineId);
    const manifest: PipelineAssetsManifestV1 = {
      version: 1,
      assets: { ...previous.assets },
    };
    const files: PipelineAssetFileWrite[] = [];
    const folders = new Set<string>();
    const packageFiles: string[] = [];
    const packageFolders = new Set<string>();
    for (const resource of input.resources) {
      const assetId = fileAssetId(resource);
      const installMode = resource.installMode ?? 'seed';
      const assetRoot = path.join(assetsRoot, assetId);
      const previousFiles = previous.assets[assetId]?.files ?? {};
      const assetFiles: Record<string, string> = {};
      folderChain(assetId).forEach((folder) => folders.add(folder));
      for (const tree of resource.trees) {
        for (const entry of tree.entries) {
          const destination = assetFileDestination(assetRoot, entry.path);
          packageFiles.push(`${assetId}/${entry.path}`);
          folderChain(path.posix.dirname(`${assetId}/${entry.path}`)).forEach(
            (folder) => packageFolders.add(folder),
          );
          if (installMode === 'seed' && (await pathExists(destination))) {
            const kept =
              previousFiles[entry.path] ??
              ((await fileSha256(destination)) === entry.sha256
                ? entry.sha256
                : undefined);
            if (kept !== undefined) assetFiles[entry.path] = kept;
            continue;
          }
          const relativePath = `${assetId}/${entry.path}`;
          folderChain(path.posix.dirname(relativePath)).forEach((folder) =>
            folders.add(folder),
          );
          files.push({
            path: relativePath,
            sha256: entry.sha256,
            executable: entry.mode === 'execute',
          });
          assetFiles[entry.path] = entry.sha256;
        }
      }
      manifest.assets[assetId] = { installMode, files: assetFiles };
    }
    refuseCollisions(packageFiles, Array.from(packageFolders));
    const directories = Array.from(folders);
    await refuseLinks(assetsRoot, [
      ...directories,
      ...files.map((file) => file.path),
    ]);
    const createdDirectories: string[] = [];
    for (const folder of directories) {
      if (!(await pathExists(path.resolve(assetsRoot, folder))))
        createdDirectories.push(folder);
    }
    return {
      files,
      directories,
      createdDirectories,
      manifest,
      manifestText: `${JSON.stringify(manifest, null, 2)}\n`,
      stagingName: `.install-${randomUUID()}`,
    };
  };

  const install: PipelineAssetStore['install'] = async (input) => {
    environment.assertWritable?.();
    const installPlan = await plan(input);
    try {
      const raw: unknown = JSON.parse(
        await readFile(environment.manifestPath(input.localPipelineId), 'utf8'),
      );
      if (
        isRecord(raw) &&
        typeof raw.version === 'number' &&
        Number.isFinite(raw.version) &&
        raw.version > 1
      ) {
        throw new Error(NEWER_MANIFEST_MESSAGE);
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT' && !(error instanceof SyntaxError))
        throw error;
    }
    const verified: { file: PipelineAssetFileWrite; bytes: Uint8Array }[] = [];
    for (const file of installPlan.files) {
      const bytes = CAPABILITY_FILE_SHA256_PATTERN.test(file.sha256)
        ? await input.readBlob(file.sha256)
        : undefined;
      if (
        bytes === undefined ||
        createHash('sha256').update(bytes).digest('hex') !== file.sha256
      ) {
        throw new Error(
          `The cached package file ${file.path} failed verification. Install the workflow again.`,
        );
      }
      verified.push({ file, bytes });
    }
    await input.beforeWrite?.(installPlan);
    const id = input.localPipelineId;
    const assetsRoot = environment.assetsDir(id);
    const at = (relative: string): string =>
      relative === '.'
        ? assetsRoot
        : path.resolve(assetsRoot, ...relative.split('/'));
    const pipelineFolder = path.dirname(assetsRoot);
    if (await pathExists(pipelineFolder))
      await assertRealFolder(pipelineFolder);
    await createFolderIfMissing(environment, id, '.', at('.'));
    await assertRealFolder(pipelineFolder);
    for (const folder of installPlan.directories) {
      if (folder === '.') continue;
      await createFolderIfMissing(environment, id, folder, at(folder));
    }
    const token = installPlan.stagingName;
    const stagingOf = (folder: string): string =>
      folder === '.' ? token : `${folder}/${token}`;
    const stagedPathOf = (relativePath: string): string =>
      `${stagingOf(path.posix.dirname(relativePath))}/${path.posix.basename(relativePath)}`;
    const fileFolders = Array.from(
      new Set(verified.map(({ file }) => path.posix.dirname(file.path))),
    );
    const staged: string[] = [];
    try {
      for (const folder of fileFolders) {
        await environment.createAssetFolder(id, stagingOf(folder));
        staged.push(stagingOf(folder));
        await assertRealFolder(at(folder));
        await assertRealFolder(at(stagingOf(folder)));
      }
      for (const { file, bytes } of verified) {
        await environment.writeAssetFile(
          id,
          stagedPathOf(file.path),
          bytes,
          file.executable ? 0o755 : undefined,
        );
      }
      for (const folder of installPlan.directories)
        await assertRealFolder(at(folder));
      for (const { file } of verified) {
        let stats;
        try {
          stats = await lstat(at(file.path));
        } catch (error) {
          if (errorCode(error) === 'ENOENT') continue;
          throw error;
        }
        if (!stats.isFile()) throw new Error(LINK_MESSAGE);
      }
      for (const { file } of verified) {
        await environment.moveAssetFile(id, stagedPathOf(file.path), file.path);
      }
    } finally {
      for (const folder of staged)
        await environment.removeAssetFolder(id, folder);
    }
    await environment.writeManifest(
      input.localPipelineId,
      installPlan.manifestText,
    );
    return installPlan.manifest;
  };

  const preview: PipelineAssetStore['preview'] = async (input) => {
    const assetsRoot = environment.assetsDir(input.localPipelineId);
    const previous = await readManifest(input.localPipelineId);
    const changes: PipelineAssetChanges[] = [];
    for (const resource of input.resources) {
      const assetId = fileAssetId(resource);
      const installMode = resource.installMode ?? 'seed';
      const assetRoot = path.join(assetsRoot, assetId);
      const recordedFiles = previous.assets[assetId]?.files ?? {};
      const change: PipelineAssetChanges = {
        assetId,
        installMode,
        added: [],
        updated: [],
        overwritten: [],
        kept: [],
      };
      for (const tree of resource.trees) {
        for (const entry of tree.entries) {
          const current = await fileSha256(
            assetFileDestination(assetRoot, entry.path),
          );
          if (current === undefined) {
            change.added.push(entry.path);
          } else if (current === entry.sha256) {
            continue;
          } else if (installMode === 'seed') {
            change.kept.push(entry.path);
          } else if (current === recordedFiles[entry.path]) {
            change.updated.push(entry.path);
          } else {
            change.overwritten.push(entry.path);
          }
        }
      }
      changes.push(change);
    }
    return changes;
  };

  const inspectRequiredLayout: PipelineAssetStore['inspectRequiredLayout'] =
    async ({ localPipelineId, resources, checkModes }) => {
      const root = environment.assetsDir(localPipelineId);
      const modeChanges: Array<{ relativePath: string; mode: number }> = [];
      if (resources.length === 0) return { complete: true, modeChanges };
      const directories = new Set(['.']);
      const files = new Map<string, boolean>();
      for (const resource of resources) {
        const assetId = fileAssetId(resource);
        const assetRoot = path.join(root, assetId);
        directories.add(assetId);
        if (!resource.required) continue;
        for (const { entries } of resource.trees) {
          for (const entry of entries) {
            assetFileDestination(assetRoot, entry.path);
            const relativePath = `${assetId}/${entry.path}`;
            for (const folder of folderChain(path.posix.dirname(relativePath)))
              directories.add(folder);
            files.set(relativePath, entry.mode === 'execute');
          }
        }
      }
      if (!(await statIfPresent(path.dirname(root)))?.isDirectory())
        return { complete: false, modeChanges };
      for (const folder of directories) {
        if (!(await statIfPresent(path.resolve(root, folder)))?.isDirectory())
          return { complete: false, modeChanges };
      }
      for (const [relativePath, executable] of files) {
        const stats = await statIfPresent(path.resolve(root, relativePath));
        if (!stats?.isFile()) return { complete: false, modeChanges };
        if (
          checkModes &&
          (executable ? (stats.mode & 0o100) === 0 : (stats.mode & 0o111) !== 0)
        ) {
          modeChanges.push({
            relativePath,
            mode: (stats.mode & 0o666) | (executable ? 0o111 : 0),
          });
        }
      }
      return { complete: true, modeChanges };
    };

  return { readManifest, plan, install, preview, inspectRequiredLayout };
}
