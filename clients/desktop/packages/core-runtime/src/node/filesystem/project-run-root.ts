import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import type { FilesystemScopeResolver } from './scope-resolver';
import { readProjectSourceRoots } from './scope-reader';
import { isUnreadablePathError } from './unreadable-path-error';

export function isInsidePipelineRoot(
  root: string,
  canonical: string,
  paths: path.PlatformPath = path,
): boolean {
  const relative = paths.relative(root, canonical);
  return (
    relative !== '..' &&
    !relative.startsWith('..' + paths.sep) &&
    !paths.isAbsolute(relative) &&
    paths.resolve(root, relative) === canonical
  );
}

export function networkShareOf(
  value: string,
  paths: path.PlatformPath = path,
): string | null {
  if (paths.sep !== '\\') return null;
  const [, server, share]: (string | undefined)[] =
    /^[\\/]{2}([^\\/?.][^\\/]*)[\\/]([^\\/]+)/.exec(value) ?? [];
  return server === undefined || share === undefined
    ? null
    : `${server}\\${share}`.toLowerCase();
}

export interface PipelineProjectOwners {
  readonly organizationProjectsAvailable: () => boolean;
  readonly isLinked: (
    projectId: string,
    organizationId: string,
  ) => Promise<boolean>;
}

export interface PipelineFolderPlace {
  readonly root: string;
  readonly folder: string;
  readonly extended: boolean;
}

export type PipelineProjectRunRoot =
  | { readonly kind: 'cowork' }
  | { readonly kind: 'refused' }
  | (PipelineFolderPlace & { readonly kind: 'project' });

interface ProjectFolder {
  readonly recorded: string;
  readonly root: string;
}

type ResolvePath = (value: string) => Promise<string>;

async function realPathOf(
  value: string,
  paths: path.PlatformPath,
  resolve: ResolvePath,
): Promise<string | null> {
  if (!paths.isAbsolute(value)) return null;
  try {
    return await resolve(value);
  } catch (error) {
    if (isUnreadablePathError(error)) throw error;
    return null;
  }
}

function longestRoot(
  folders: readonly ProjectFolder[],
): ProjectFolder | undefined {
  return [...folders].sort(
    (left, right) => right.root.length - left.root.length,
  )[0];
}

async function findProjectFolder(
  recorded: readonly string[],
  named: readonly string[],
  dataRoot: string,
  paths: path.PlatformPath,
  resolve: ResolvePath,
): Promise<ProjectFolder | null> {
  const holds = (root: string): boolean =>
    named.every((value) => isInsidePipelineRoot(root, value, paths));
  const plain = longestRoot(
    recorded
      .filter(holds)
      .map((folder) => ({ recorded: folder, root: folder })),
  );
  if (plain)
    return (await realPathOf(plain.root, paths, resolve)) === plain.root
      ? plain
      : null;
  const linked: ProjectFolder[] = [];
  let unreadable: Error | undefined;
  for (const folder of recorded) {
    try {
      const root = await realPathOf(folder, paths, resolve);
      if (root !== null && holds(root)) linked.push({ recorded: folder, root });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      unreadable ??= error;
    }
  }
  const found = longestRoot(linked);
  if (!found) {
    if (unreadable) throw unreadable;
    return null;
  }
  return isInsidePipelineRoot(dataRoot, found.root, paths) ? null : found;
}

function placeFolder(
  { recorded, root }: ProjectFolder,
  paths: path.PlatformPath,
): PipelineFolderPlace | null {
  const network = networkShareOf(root, paths) !== null;
  if (paths.sep === '\\' && !network && !/^[a-z]:\\/i.test(root)) return null;
  return {
    root,
    folder:
      network && networkShareOf(recorded, paths) === null ? recorded : root,
    extended: network || recorded !== root,
  };
}

export async function pipelineCoworkRunRoot(
  recorded: string,
  dataRoot: string,
): Promise<PipelineFolderPlace | null> {
  const root = await realPathOf(recorded, path, (value) => realpath(value));
  if (
    root === null ||
    (root !== recorded && isInsidePipelineRoot(dataRoot, root))
  )
    return null;
  return placeFolder({ recorded, root }, path);
}

export async function pipelineProjectOwnerAccess(
  workspaceId: string,
  owner: string,
  recordedOrganizationId: string | undefined,
  owners: PipelineProjectOwners,
): Promise<'same' | 'other' | null> {
  const context = parseWorkspaceContext(owner);
  if (context === null) return null;
  if (context.kind === 'personal') {
    if (recordedOrganizationId === undefined) return 'same';
    return owners.organizationProjectsAvailable() ? null : 'other';
  }
  const organizationId = normalizeUuid(context.organizationId);
  if (organizationId === null) return null;
  if (organizationId === recordedOrganizationId) return 'same';
  return recordedOrganizationId === undefined &&
    (await owners.isLinked(workspaceId, organizationId))
    ? 'other'
    : null;
}

export async function pipelineOwnerHoldsProject(request: {
  readonly workspaceId: string;
  readonly owner: string;
  readonly resolveScope: FilesystemScopeResolver;
  readonly owners: PipelineProjectOwners;
}): Promise<boolean> {
  const { workspaceId, owner, owners } = request;
  const scope = { workspaceId };
  const dependencies = await request.resolveScope(scope, 'roots');
  return (
    (await readProjectSourceRoots(scope, dependencies, 'roots')) !== null &&
    (await pipelineProjectOwnerAccess(
      workspaceId,
      owner,
      dependencies.organizationId,
      owners,
    )) !== null
  );
}

export async function pipelineProjectRunRoot(request: {
  readonly workspaceId: string;
  readonly owner: string;
  readonly paths: readonly string[];
  readonly dataRoot: string;
  readonly resolveScope: FilesystemScopeResolver;
  readonly owners: PipelineProjectOwners;
  readonly platformPath?: path.PlatformPath;
  readonly resolvePath?: ResolvePath;
}): Promise<PipelineProjectRunRoot> {
  const {
    workspaceId,
    dataRoot,
    platformPath: paths = path,
    resolvePath = (value): Promise<string> => realpath(value),
  } = request;
  const scope = { workspaceId };
  const dependencies = await request.resolveScope(scope, 'roots');
  const recorded = await readProjectSourceRoots(scope, dependencies, 'roots');
  if (recorded === null) return { kind: 'cowork' };
  const refused: PipelineProjectRunRoot = { kind: 'refused' };
  if (request.paths.length === 0) return refused;
  const access = await pipelineProjectOwnerAccess(
    workspaceId,
    request.owner,
    dependencies.organizationId,
    request.owners,
  );
  if (access === null) return refused;
  const shares = recorded.map((folder) => networkShareOf(folder, paths));
  const named: string[] = [];
  for (const value of request.paths) {
    if (paths.sep === '\\' && !/^[a-z]:[\\/]/i.test(value)) {
      const share = networkShareOf(value, paths);
      if (share === null || !shares.includes(share)) return refused;
    }
    const real = await realPathOf(value, paths, resolvePath);
    if (real === null) return refused;
    named.push(real);
  }
  const found = await findProjectFolder(
    recorded,
    named,
    dataRoot,
    paths,
    resolvePath,
  );
  if (found === null) return refused;
  const place = placeFolder(found, paths);
  if (place === null) return refused;
  const holdsDataRoot = isInsidePipelineRoot(found.root, dataRoot, paths);
  if (
    holdsDataRoot &&
    named.some((value) => isInsidePipelineRoot(dataRoot, value, paths))
  )
    return refused;
  return {
    kind: 'project',
    ...place,
    extended: place.extended || access === 'other' || holdsDataRoot,
  };
}
