import {
  chmod,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
} from 'node:fs/promises';
import type { Stats } from 'node:fs';
import {
  directoryFlushOpenFlags,
  flushDirectory,
} from '@canopy/core-platform/directory-flush';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import * as path from 'node:path';
import type { PipelinePackageResource } from '@canopy/protocol/pipelines';
import { PIPELINE_ASSET_ID_PATTERN } from '@canopy/pipeline-interop/assets';
import {
  createPipelineAssetStore,
  type PipelineAssetEnvironment,
  type PipelineAssetInstallPlan,
  type PipelineAssetsManifestV1,
} from '@canopy/core-runtime/node/pipeline/store';
import type { AutomationPipelineAssetChanges } from '@canopy/desktop-shared/types';
import {
  getPipelineAssetsDir,
  getPipelineAssetsManifestPath,
  getPipelineDataRoot,
} from '../lib/paths';
import { renameWithRetry } from '../lib/atomic-file';
import { writeStoreFileDurably } from '../lib/durable-store-write';
import { logMainProcessWarn } from '../lib/main-process-logging';

export const pipelineAssetEnvironment: PipelineAssetEnvironment = {
  assetsDir: getPipelineAssetsDir,
  manifestPath: getPipelineAssetsManifestPath,
  createAssetFolder: async (localPipelineId, relativeFolder) => {
    const assetsDir = getPipelineAssetsDir(localPipelineId);
    await mkdir(
      path.resolve(assetsDir, ...relativeFolder.split('/')),
      relativeFolder === '.' ? { recursive: true } : {},
    );
  },
  writeAssetFile: async (localPipelineId, relativePath, bytes, mode) => {
    const destination = path.resolve(
      getPipelineAssetsDir(localPipelineId),
      ...relativePath.split('/'),
    );
    await writeStoreFileDurably(
      destination,
      bytes,
      mode === undefined ? {} : { mode },
    );
  },
  moveAssetFile: async (localPipelineId, fromRelativePath, toRelativePath) => {
    const assetsDir = getPipelineAssetsDir(localPipelineId);
    const destination = path.resolve(assetsDir, ...toRelativePath.split('/'));
    await renameWithRetry(
      path.resolve(assetsDir, ...fromRelativePath.split('/')),
      destination,
    );
    try {
      await flushDirectory(path.dirname(destination));
    } catch (error) {
      logMainProcessWarn(
        '[storage] Pipeline asset installed, but its folder flush failed',
        error,
      );
    }
  },
  removeAssetFolder: async (localPipelineId, relativeFolder) => {
    await rm(
      path.resolve(
        getPipelineAssetsDir(localPipelineId),
        ...relativeFolder.split('/'),
      ),
      { recursive: true, force: true },
    );
  },
  writeManifest: async (localPipelineId, text) => {
    const manifestPath = getPipelineAssetsManifestPath(localPipelineId);
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeStoreFileDurably(manifestPath, text);
  },
};

const store = createPipelineAssetStore(pipelineAssetEnvironment);

export function packageCacheBlobReader(
  packagePath: string,
): (sha256: string) => Promise<Uint8Array> {
  return (sha256) => readFile(path.join(packagePath, 'blobs', sha256));
}

async function assetFileStats(filename: string): Promise<Stats | undefined> {
  try {
    const stats = await lstat(filename);
    if (stats.isDirectory() || stats.isFile()) return stats;
    throw new Error('Workflow files must be regular files or folders.');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw error;
  }
}

function hostKeepsExecuteBits(): boolean {
  return hostOperatingSystem() !== 'win32';
}

export async function discardPipelineInstallAssets(
  pipelineId: string,
): Promise<void> {
  const assets = getPipelineAssetsDir(pipelineId);
  const folder = path.dirname(assets);
  if (!(await assetFileStats(getPipelineDataRoot()))?.isDirectory()) return;
  if (!(await assetFileStats(folder))?.isDirectory()) return;
  await rm(assets, { recursive: true, force: true });
  await rm(getPipelineAssetsManifestPath(pipelineId), { force: true });
  await flushDirectory(folder);
}

async function syncFile(file: string): Promise<void> {
  const handle = await open(
    file,
    directoryFlushOpenFlags(hostOperatingSystem()),
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function flushCopiedFile(file: string): Promise<void> {
  try {
    await syncFile(file);
    return;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code !== 'EPERM' && code !== 'EACCES') throw error;
  }
  const { mode } = await lstat(file);
  await chmod(file, mode | 0o200);
  try {
    await syncFile(file);
  } finally {
    await chmod(file, mode);
  }
}

async function flushCopiedTree(root: string, stopAt: string): Promise<void> {
  const items = await readdir(root, { recursive: true, withFileTypes: true });
  for (const item of items) {
    const full = path.join(item.parentPath, item.name);
    if (item.isDirectory()) {
      await flushDirectory(full);
      continue;
    }
    await flushCopiedFile(full);
  }
  for (
    let folder = root;
    folder.startsWith(stopAt);
    folder = path.dirname(folder)
  ) {
    await flushDirectory(folder);
    if (folder === stopAt) break;
  }
}

export async function carryForwardAssets(
  previousPipelineId: string,
  localPipelineId: string,
  assetIds: ReadonlySet<string>,
): Promise<void> {
  const source = getPipelineAssetsDir(previousPipelineId);
  if (!(await assetFileStats(getPipelineDataRoot()))?.isDirectory()) return;
  if (!(await assetFileStats(path.dirname(source)))?.isDirectory()) return;
  if (!(await assetFileStats(source))?.isDirectory()) return;
  const dest = getPipelineAssetsDir(localPipelineId);
  const previous = await store.readManifest(previousPipelineId);
  const carried: PipelineAssetsManifestV1 = { version: 1, assets: {} };
  for (const assetId of assetIds) {
    if (!assetId || !PIPELINE_ASSET_ID_PATTERN.test(assetId))
      throw new Error('The automation package has an invalid file resource.');
    const from = path.join(source, assetId);
    const stats = await assetFileStats(from);
    if (!stats) continue;
    if (!stats.isDirectory())
      throw new Error('The workflow asset must be a folder.');
    const to = path.join(dest, assetId);
    await cp(from, to, {
      recursive: true,
      dereference: false,
      force: false,
      errorOnExist: true,
      filter: async (filename) => {
        if (!(await assetFileStats(filename)))
          throw new Error(
            'Workflow files changed during the update. Try again.',
          );
        return true;
      },
    });
    const copied = await readdir(to, { recursive: true, withFileTypes: true });
    if (copied.some((item) => !item.isFile() && !item.isDirectory()))
      throw new Error('Workflow files must be regular files or folders.');
    await flushCopiedTree(to, path.dirname(dest));
    const record = previous.assets[assetId];
    if (record) carried.assets[assetId] = record;
  }
  if (Object.keys(carried.assets).length > 0) {
    await pipelineAssetEnvironment.writeManifest(
      localPipelineId,
      `${JSON.stringify(carried, null, 2)}\n`,
    );
  }
}

export async function installPipelineAssets(input: {
  localPipelineId: string;
  packagePath: string;
  resources: readonly PipelinePackageResource[];
  previousPipelineId?: string;
  declaredAssetIds?: readonly string[];
  beforeWrite?: (plan: PipelineAssetInstallPlan) => Promise<void>;
}): Promise<PipelineAssetsManifestV1> {
  const { packagePath, previousPipelineId, declaredAssetIds, ...rest } = input;
  if (previousPipelineId !== undefined) {
    await carryForwardAssets(
      previousPipelineId,
      input.localPipelineId,
      new Set([
        ...(declaredAssetIds ?? []),
        ...input.resources.flatMap(({ assetId }) =>
          assetId === undefined ? [] : [assetId],
        ),
      ]),
    );
  }
  const installed = await store.install({
    ...rest,
    readBlob: packageCacheBlobReader(packagePath),
  });
  if (previousPipelineId !== undefined) {
    const layout = await store.inspectRequiredLayout({
      ...rest,
      checkModes: hostKeepsExecuteBits(),
    });
    if (!layout.complete)
      throw new Error('Workflow files changed during the update. Try again.');
    for (const { relativePath, mode } of layout.modeChanges) {
      await chmod(
        path.resolve(getPipelineAssetsDir(rest.localPipelineId), relativePath),
        mode,
      );
    }
  }
  return installed;
}

export async function hasCurrentRequiredPipelineAssets(input: {
  localPipelineId: string;
  resources: readonly PipelinePackageResource[];
}): Promise<boolean> {
  const { complete, modeChanges } = await store.inspectRequiredLayout({
    ...input,
    checkModes: hostKeepsExecuteBits(),
  });
  return complete && modeChanges.length === 0;
}

export function previewPipelineAssetChanges(input: {
  localPipelineId: string;
  resources: readonly PipelinePackageResource[];
}): Promise<AutomationPipelineAssetChanges[]> {
  return store.preview(input);
}
