import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type { NormalizedPipelineAssetDeclaration } from '@canopy/execution-engine/types/pipeline';

export function pipelineDataKey(input: {
  localPipelineId?: string;
  sourcePath: string;
}): string {
  const localPipelineId = input.localPipelineId?.trim();
  if (localPipelineId) return localPipelineId;
  const source = path.isAbsolute(input.sourcePath)
    ? path.resolve(input.sourcePath)
    : input.sourcePath;
  return createHash('sha256').update(source).digest('hex');
}

export function pipelineDataDir(dataRoot: string, key: string): string {
  return path.join(dataRoot, key, 'state');
}

export function pipelineAssetsDir(dataRoot: string, key: string): string {
  return path.join(dataRoot, key, 'assets');
}

export function pipelineAssetsManifestPath(
  dataRoot: string,
  key: string,
): string {
  return path.join(dataRoot, key, 'assets.json');
}

export function expandPipelineAssetPath(
  declaredPath: string,
  homedir: string,
): string | undefined {
  const trimmed = declaredPath.trim();
  if (trimmed === '~') return path.resolve(homedir);
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(homedir, trimmed.slice(2));
  }
  return path.isAbsolute(trimmed) ? path.resolve(trimmed) : undefined;
}

export type ResolvePipelineAssetsResult =
  | {
      ok: true;
      assetPaths: Record<string, string>;
      assetsDir?: string;
    }
  | { ok: false; assetId: string; message: string };

export async function resolvePipelineAssets(input: {
  assets: readonly NormalizedPipelineAssetDeclaration[];
  dataRoot: string;
  dataKey?: string;
  homedir: string;
  directoryExists: (directoryPath: string) => Promise<boolean>;
}): Promise<ResolvePipelineAssetsResult> {
  const assetsDir =
    input.dataKey === undefined
      ? undefined
      : pipelineAssetsDir(input.dataRoot, input.dataKey);
  const assetPaths: Record<string, string> = {};
  for (const asset of input.assets) {
    if (assetsDir !== undefined) {
      const installed = path.join(assetsDir, asset.id);
      if (await input.directoryExists(installed)) {
        assetPaths[asset.id] = installed;
        continue;
      }
    }
    const declared = expandPipelineAssetPath(asset.path, input.homedir);
    if (declared !== undefined && (await input.directoryExists(declared))) {
      assetPaths[asset.id] = declared;
      continue;
    }
    if (asset.required) {
      return {
        ok: false,
        assetId: asset.id,
        message:
          declared === undefined
            ? `Pipeline asset "${asset.id}" has path "${asset.path}", which must be absolute or start with ~`
            : `Pipeline asset "${asset.id}" is missing: no folder at ${declared}. Install the share that provides it or create the folder.`,
      };
    }
    assetPaths[asset.id] = '';
  }
  return {
    ok: true,
    assetPaths,
    ...(assetsDir === undefined ? {} : { assetsDir }),
  };
}
