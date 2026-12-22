import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import {
  findStoredUserPipelineIdByFilename,
  getStoredPipelinePathWithSource,
} from '@canopy/execution-engine/pipelines/store-read';
import type { PipelinePreferenceLocator } from '@canopy/execution-engine/types/pipeline';
import { isPathInside } from '../lib/path-safety';
import { getUserPipelinesDir } from './config-paths';

/**
 * CAN-9910: the saved user workflow a child names, by ID or by its file in
 * the saved workflows folder (whose resolved `pipelineId` is only the file's
 * basename); `undefined` for any other child.
 */
export async function savedUserChildWorkflowId(
  pipelineId: string,
  preferenceLocator?: PipelinePreferenceLocator,
): Promise<string | undefined> {
  if (preferenceLocator?.type === 'stored')
    return preferenceLocator.source === 'user'
      ? preferenceLocator.value
      : undefined;
  if (preferenceLocator?.type === 'file') {
    let userRoot: string;
    let resolvedPath: string;
    try {
      userRoot = await realpath(getUserPipelinesDir());
      resolvedPath = await realpath(preferenceLocator.value);
    } catch {
      return undefined;
    }
    if (!isPathInside(userRoot, resolvedPath)) return undefined;
    return findStoredUserPipelineIdByFilename(
      path.relative(userRoot, resolvedPath),
    );
  }
  return getStoredPipelinePathWithSource(pipelineId).data?.source === 'user'
    ? pipelineId
    : undefined;
}
