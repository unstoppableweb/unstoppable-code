import { mkdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { normalizePipelineAssets } from '@canopy/pipeline-interop/assets';
import {
  pipelineDataDir,
  pipelineDataKey,
  resolvePipelineAssets,
} from '@canopy/desktop-shared/node/pipelines/pipeline-assets';
import type { ExecutionOptions } from '@canopy/execution-engine/node/pipelines/executor';
import type { Pipeline } from '@canopy/execution-engine/types/pipeline';
import { getPipelineDataRoot } from '../lib/paths';
import { readPipelineLocalMetadata } from './pipeline-local-metadata-store';

export type PipelineAssetExecutionOptions = Pick<
  ExecutionOptions,
  'assetPaths' | 'pipelineDataDir' | 'assetsDir'
>;

export type PipelineAssetResolution =
  | { ok: true; options: PipelineAssetExecutionOptions }
  | { ok: false; message: string };

export interface PipelineAssetIdentity {
  localPipelineId?: string;
  sourcePath?: string;
  statePipelineId?: string;
}

async function directoryExists(directoryPath: string): Promise<boolean> {
  try {
    return (await stat(directoryPath)).isDirectory();
  } catch {
    return false;
  }
}

export async function resolvePipelineAssetExecutionOptions(input: {
  pipeline: Pipeline;
  identity: PipelineAssetIdentity;
}): Promise<PipelineAssetResolution> {
  let assets: ReturnType<typeof normalizePipelineAssets>;
  try {
    assets = normalizePipelineAssets(input.pipeline.assets);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  const { localPipelineId, sourcePath } = input.identity;
  const dataKey =
    localPipelineId || sourcePath
      ? pipelineDataKey({
          ...(localPipelineId ? { localPipelineId } : {}),
          sourcePath: sourcePath ?? '',
        })
      : undefined;
  const dataRoot = getPipelineDataRoot();
  const resolved = await resolvePipelineAssets({
    assets: assets ?? [],
    dataRoot,
    ...(dataKey === undefined ? {} : { dataKey }),
    homedir: homedir(),
    directoryExists,
  });
  if (!resolved.ok) return { ok: false, message: resolved.message };
  const options: PipelineAssetExecutionOptions = {
    ...(assets ? { assetPaths: resolved.assetPaths } : {}),
  };
  if (dataKey !== undefined) {
    const stateKey = localPipelineId
      ? (input.identity.statePipelineId ??
        readPipelineLocalMetadata({
          type: 'stored',
          source: 'user',
          value: localPipelineId,
        }).statePipelineId ??
        dataKey)
      : dataKey;
    const dataDir = pipelineDataDir(dataRoot, stateKey);
    await mkdir(dataDir, { recursive: true });
    options.pipelineDataDir = dataDir;
    if (
      assets &&
      resolved.assetsDir !== undefined &&
      (await directoryExists(resolved.assetsDir))
    ) {
      options.assetsDir = resolved.assetsDir;
    }
  }
  return { ok: true, options };
}
