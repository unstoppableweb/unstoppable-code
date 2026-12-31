import { lstat, mkdir, realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import {
  filesystemSnapshotFailure,
  isFilesystemSnapshotUnavailable,
  isInsidePipelineRoot,
  isUnreadablePathError,
  networkShareOf,
  type FilesystemRootCatalog,
} from '@canopy/core-runtime/node';
import { isSafeSegment } from '@canopy/core-runtime/node/automation/supported-kind';
import { isWindowsDeviceName } from '@canopy/core-runtime/node/identifiers';
import { pipelineLaunchRefusedError } from '@canopy/core-runtime/node/pipeline';
import { realPathOrMissing } from '@canopy/core-runtime/node/path-safety';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import type { WorkerPipelineHostLaunch } from '@canopy/protocol/canopy-core';
import { COWORK_WORKSPACE_FILE_ROOT_ID } from '@canopy/protocol/ui-labels';

function localPath(value: string, paths: path.PlatformPath): boolean {
  if (!paths.isAbsolute(value) || value.includes('\0')) return false;
  if (paths.sep === '/') return !value.startsWith('//');
  return (
    /^[a-z]:[\\/]/i.test(value) &&
    !value.slice(2).includes(':') &&
    !value
      .split(/[\\/]/)
      .some((part) => /[. ]$/.test(part) || isWindowsDeviceName(part))
  );
}

function sharePath(
  value: string,
  roots: readonly string[],
  paths: path.PlatformPath,
): boolean {
  const share = networkShareOf(value, paths);
  return (
    share !== null &&
    roots.some((root) => networkShareOf(root, paths) === share) &&
    !value.includes(':') &&
    !value.includes('\0') &&
    !value
      .split(/[\\/]/)
      .some((part) => /[. ]$/.test(part) || isWindowsDeviceName(part))
  );
}

async function resolvedOrRefuse(resolved: Promise<string>): Promise<string> {
  try {
    return await resolved;
  } catch (error) {
    if (isUnreadablePathError(error)) throw error;
    throw pipelineLaunchRefusedError();
  }
}

export function realOrRefuse(value: string): Promise<string> {
  return resolvedOrRefuse(realpath(value));
}

export function realOrMissing(value: string): Promise<string> {
  return resolvedOrRefuse(realPathOrMissing(value));
}

export async function pipelineWorktreeRoot(
  catalog: FilesystemRootCatalog,
): Promise<string> {
  const workspace = catalog.byId.get(COWORK_WORKSPACE_FILE_ROOT_ID);
  const repos = catalog.roots.filter((root) => root.kind === 'git-repo');
  const root =
    catalog.roots.find((entry) => entry.kind === 'workspace-root') ??
    (workspace?.kind === 'standalone' ? workspace : undefined) ??
    (repos.length === 1 ? repos[0] : undefined);
  if (!root) throw pipelineLaunchRefusedError();
  return verifiedPipelineRoot(root.absolutePath);
}

export async function verifiedPipelineRoot(value: string): Promise<string> {
  if (!localPath(value, path) || (await realOrRefuse(value)) !== value)
    throw pipelineLaunchRefusedError();
  return value;
}

export function managedCoworkHome(
  dataRoot: string,
  workspaceId: string,
): string {
  return path.join(dataRoot, 'workspaces', workspaceId, 'home');
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

export async function confinedDirectory(
  dataRoot: string,
  segments: readonly string[],
): Promise<string | null> {
  if (!segments.every(isSafeSegment)) return null;
  let current = await verifiedPipelineRoot(dataRoot);
  for (const segment of segments) {
    current = path.join(current, segment);
    let found = await lstat(current).catch((error: unknown) => {
      if (errorCode(error) !== 'ENOENT') throw error;
      return null;
    });
    if (!found) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      found = await lstat(current);
    }
    if (found.isSymbolicLink() || !found.isDirectory()) return null;
  }
  return admitPipelinePath(current, [dataRoot]);
}

export async function admitPipelinePath(
  value: string,
  roots: readonly string[],
  paths: path.PlatformPath = path,
  resolve: (value: string) => Promise<string> = realOrRefuse,
): Promise<string> {
  const allowed = (named: string): boolean =>
    localPath(named, paths) || sharePath(named, roots, paths);
  if (!allowed(value)) throw pipelineLaunchRefusedError();
  const canonical = await resolve(value);
  if (!allowed(canonical)) throw pipelineLaunchRefusedError();
  if (roots.some((root) => isInsidePipelineRoot(root, canonical, paths)))
    return canonical;
  throw pipelineLaunchRefusedError();
}

export interface PipelineRunRoot {
  readonly root: string;
  readonly folder?: string;
}

export async function admitRunPath(
  value: string,
  { root, folder = root }: PipelineRunRoot,
  others: readonly string[] = [],
  paths: path.PlatformPath = path,
  resolve: (value: string) => Promise<string> = realOrRefuse,
): Promise<string> {
  const real = await admitPipelinePath(
    value,
    [root, ...others],
    paths,
    resolve,
  );
  return folder !== root && isInsidePipelineRoot(root, real, paths)
    ? paths.join(folder, paths.relative(root, real))
    : real;
}

export async function trustedRoots<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isFilesystemSnapshotUnavailable(error))
      throw filesystemSnapshotFailure(error);
    if (isUnreadablePathError(error)) throw error;
    throw pipelineLaunchRefusedError();
  }
}

export function bringsEventFile({
  event,
  eventFiles,
}: Pick<WorkerPipelineHostLaunch, 'event' | 'eventFiles'>): boolean {
  if (eventFiles !== undefined) return true;
  if (event === undefined || event.name === 'dispatch') return false;
  return (
    event.planName !== undefined ||
    event.planCopy === 'sent' ||
    (event.name === 'task_ready' &&
      (event.taskName !== undefined || event.taskCopy === 'sent'))
  );
}

export function refuseForeignPlanFile(
  operation: string,
  { caller, execution }: Pick<CanopyHandlerContext, 'caller' | 'execution'>,
): void {
  const launch = execution?.pipelineLaunch;
  if (
    operation === 'worker.pipeline.execution.start' &&
    launch !== undefined &&
    (launch.planPath !== undefined || bringsEventFile(launch)) &&
    !isDesktopPeerCaller(caller)
  )
    throw pipelineLaunchRefusedError();
}
