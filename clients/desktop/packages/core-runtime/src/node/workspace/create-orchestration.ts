import type { CoreExternalProjectImportResult } from '@canopy/protocol/canopy-core';
import { basename, dirname, isAbsolute } from 'node:path';
import {
  normalizeRepositoryCloneUrl,
  repositoryNameFromCloneUrl,
} from '@canopy/protocol/remote-control/shell';
import type { WorkspaceCreationRepository } from '../w5/commit-log/reservation-diagnostics';
import type {
  CoreWorkspaceAdditionDecision,
  CoreWorkspaceCreationDecision,
  W5LifecycleDecisionPort,
  W5LifecycleTypes,
} from '../w5/lifecycle-ports';

export type WorkspaceCreationRefusal =
  | 'name-required'
  | 'invalid-path'
  | 'missing-folder'
  | 'not-a-repository'
  | 'not-a-manifest'
  | 'not-importable'
  | 'already-tracked'
  | 'invalid-remote';

export class WorkspaceCreationRefusedError extends Error {
  constructor(
    readonly reason: WorkspaceCreationRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'WorkspaceCreationRefusedError';
  }
}

export function refuseWorkspaceCreation(
  reason: WorkspaceCreationRefusal,
  message: string,
): never {
  throw new WorkspaceCreationRefusedError(reason, message);
}

export interface WorkspaceCreateTypes extends W5LifecycleTypes {
  readonly item: { readonly id: string; order: number };
  readonly singleRepoItem: { readonly id: string; order: number };
  readonly multiRepoItem: { readonly id: string; order: number };
  readonly repos: unknown;
}

export type CoreWorkspaceCreationVariant<Progress> =
  | { kind: 'new-single-repo'; name: string }
  | { kind: 'new-multi-repo'; name: string }
  | { kind: 'local-folder'; folderPath: string }
  | { kind: 'repository-manifest'; repoPath: string }
  | { kind: 'repository-without-manifest'; repoPath: string; name?: string }
  | {
      kind: 'remote-clone';
      remoteUrl: string;
      destinationDir: string;
      progress?: Progress;
    };

export interface SingleRepoItemPlan {
  id: string;
  name: string;
  repoPath: string;
  order: number;
}

export interface MultiRepoItemPlan<T extends WorkspaceCreateTypes> {
  id: string;
  name: string;
  repos: T['repos'];
  sourceRepoPath: string;
  order: number;
}

export interface ManifestMember {
  readonly id: string;
  readonly name: string;
  readonly url: string;
}

export interface ManifestMemberRepository {
  id: string;
  name: string;
  repoPath: string;
  manifestUrl: string;
}

export interface TrackedRepositoryRemote {
  repoName: string;
  repoPath: string;
  remoteUrl: string | null;
}

export interface WorkspaceRootRemote {
  repoPath: string;
  remoteUrl: string | null;
}

export interface WorkspaceCreatePlanPort<T extends WorkspaceCreateTypes> {
  readItems(): Promise<T['item'][]>;
  singleRepoItem(plan: SingleRepoItemPlan): T['singleRepoItem'];
  multiRepoItem(plan: MultiRepoItemPlan<T>): T['multiRepoItem'];
  manifestRepositories(
    members: readonly ManifestMemberRepository[],
  ): T['repos'];
  availableWorkspaceId(
    name: string,
    taken: readonly { readonly id: string }[],
  ): Promise<string>;
  trackingWorkspaceName(
    items: readonly T['item'][],
    repoPath: string,
  ): Promise<string | undefined>;
  attachedWorkspaceName(
    items: readonly T['item'][],
    repoPath: string,
  ): Promise<string | undefined>;
  manifestSourceWorkspaceName(
    items: readonly T['item'][],
    repoPath: string,
  ): Promise<string | undefined>;
  repositoryRemotes(items: T['item'][]): Promise<TrackedRepositoryRemote[]>;
  workspaceRootRemotes(items: T['item'][]): Promise<WorkspaceRootRemote[]>;
}

export interface WorkspaceCreationReservation {
  prepare<R>(work: () => Promise<R>): Promise<R>;
  run<R>(work: () => Promise<R>): Promise<R>;
  releaseRemoved(this: void): Promise<void>;
}

export interface WorkspaceCreateReservationPort {
  commit<R>(
    publish: () => Promise<R>,
    workspaceIds: readonly string[],
  ): Promise<R>;
  markEffectsStarted(): void;
  reserveLocal<R>(
    workspaceId: string,
    ownedPaths: string[],
    work: () => Promise<R>,
  ): Promise<R>;
  reserve(
    workspaceId: string,
    ownedPaths: string[],
    options?: { releaseBeforeEffects: true },
  ): Promise<WorkspaceCreationReservation>;
  recordRepository(repository: WorkspaceCreationRepository): Promise<void>;
}

export interface WorkspaceCreateCancellation {
  signal: AbortSignal;
  error: () => Error;
}

export interface WorkspaceCreatePorts<T extends WorkspaceCreateTypes> {
  serialize<R>(
    operation: () => Promise<R>,
    cancellation?: WorkspaceCreateCancellation,
  ): Promise<R>;
  plan: WorkspaceCreatePlanPort<T>;
  reservation: WorkspaceCreateReservationPort;
  decisions: Pick<
    W5LifecycleDecisionPort<T>,
    'applyWorkspaceAdditionDecision' | 'applyWorkspaceCreationDecision'
  >;
}

export interface WorkspaceCloneHooks {
  readonly signal: AbortSignal;
  onDestination(
    path: string,
    releaseRemovedDestination: () => Promise<void>,
  ): void;
  onCloned(): void;
}

export interface WorkspaceCreateGitPort<Progress> {
  clone(url: string, destination: string, progress?: Progress): Promise<void>;
  cancelled(): Error;
  normalizeRemote(url: string): string | null;
  sameRemote(left: string, right: string): boolean;
  redactCredentials(url: string): string;
}

export interface WorkspaceImportFilesPort {
  readManifestMembers(
    repoPath: string,
  ): Promise<readonly ManifestMember[] | undefined>;
  managedReposDirectory(): string;
  uniqueDestination(directory: string, preferredName: string): Promise<string>;
  createDestination(
    parentDirectory: string,
    destination: string,
  ): Promise<void>;
  ensureSingleRepoManifest(repoPath: string): Promise<void>;
}

export interface WorkspaceImportPorts<
  T extends WorkspaceCreateTypes,
  Progress,
> extends WorkspaceCreatePorts<T> {
  ownsSerialization(): boolean;
  git: WorkspaceCreateGitPort<Progress>;
  files: WorkspaceImportFilesPort;
}

export interface WorkspaceCreateFilesPort {
  missingImportFolder(path: string): Promise<string | undefined>;
}

export interface WorkspaceCreateAfterCommitPort<
  T extends WorkspaceCreateTypes,
  Source,
> {
  afterCommit(effect: () => void | Promise<void>): Promise<void>;
  recordCreated(workspaceId: string, source: Source): void;
  scriptActionsRepoIds(item: T['item']): string[] | undefined;
  newOperationId(): string;
  notifyRepositoryAdd(
    workspaceId: string,
    repoIds: string[],
    operationId: string,
  ): void;
}

export interface WorkspaceCreationRoutes<Progress, Outcome> {
  newSingleRepo(name: string): Promise<Outcome>;
  newMultiRepo(name: string): Promise<Outcome>;
  localFolder(folderPath: string): Promise<Outcome>;
  repositoryManifest(repoPath: string): Promise<Outcome>;
  repositoryWithoutManifest(repoPath: string, name?: string): Promise<Outcome>;
  remoteClone(
    remoteUrl: string,
    destinationDir: string,
    progress?: Progress,
  ): Promise<Outcome>;
}

export async function admitImportFolder(
  path: string,
  inspectFolder: boolean,
  files: WorkspaceCreateFilesPort,
): Promise<void> {
  if (!isAbsolute(path)) {
    refuseWorkspaceCreation(
      'invalid-path',
      'repoPath must be an absolute path',
    );
  }
  if (!inspectFolder) return;
  const missing = await files.missingImportFolder(path);
  if (missing !== undefined) refuseWorkspaceCreation('missing-folder', missing);
}

export async function admitWorkspaceCreation(
  variant: CoreWorkspaceCreationVariant<unknown>,
  inspectFolder: boolean,
  files: WorkspaceCreateFilesPort,
): Promise<void> {
  switch (variant.kind) {
    case 'new-single-repo':
    case 'new-multi-repo':
      if (!variant.name.trim()) {
        refuseWorkspaceCreation('name-required', 'Project name is required');
      }
      return;
    case 'local-folder':
      await admitImportFolder(variant.folderPath, inspectFolder, files);
      return;
    case 'repository-manifest':
      await admitImportFolder(variant.repoPath, inspectFolder, files);
      return;
    case 'repository-without-manifest':
      if (!isAbsolute(variant.repoPath)) {
        refuseWorkspaceCreation(
          'invalid-path',
          'repoPath must be an absolute path',
        );
      }
      return;
    case 'remote-clone':
      if (!variant.remoteUrl.trim()) {
        refuseWorkspaceCreation('invalid-remote', 'Remote URL is required');
      }
      if (!isAbsolute(variant.destinationDir.trim())) {
        refuseWorkspaceCreation(
          'invalid-path',
          'Destination directory must be an absolute path',
        );
      }
      return;
  }
}

export function routeWorkspaceCreation<Progress, Outcome>(
  variant: CoreWorkspaceCreationVariant<Progress>,
  routes: WorkspaceCreationRoutes<Progress, Outcome>,
): Promise<Outcome> {
  switch (variant.kind) {
    case 'new-single-repo':
      return routes.newSingleRepo(variant.name);
    case 'new-multi-repo':
      return routes.newMultiRepo(variant.name);
    case 'local-folder':
      return routes.localFolder(variant.folderPath);
    case 'repository-manifest':
      return routes.repositoryManifest(variant.repoPath);
    case 'repository-without-manifest':
      return routes.repositoryWithoutManifest(variant.repoPath, variant.name);
    case 'remote-clone':
      return variant.progress
        ? routes.remoteClone(
            variant.remoteUrl,
            variant.destinationDir,
            variant.progress,
          )
        : routes.remoteClone(variant.remoteUrl, variant.destinationDir);
  }
}

export interface WorkspaceCreationKeyedRequest {
  operation: 'core.workspace.create' | 'core.workspace.import';
  parameters: unknown;
}

export function workspaceCreationKeyedRequest(
  variant: CoreWorkspaceCreationVariant<unknown>,
): WorkspaceCreationKeyedRequest {
  switch (variant.kind) {
    case 'new-single-repo':
    case 'new-multi-repo':
      return {
        operation: 'core.workspace.create',
        parameters: { ...variant, name: variant.name.trim() },
      };
    case 'remote-clone':
      return {
        operation: 'core.workspace.import',
        parameters: {
          kind: variant.kind,
          remoteUrl: variant.remoteUrl,
          destinationDir: variant.destinationDir,
        },
      };
    case 'local-folder':
    case 'repository-manifest':
    case 'repository-without-manifest':
      return { operation: 'core.workspace.import', parameters: variant };
  }
}

export function stageWorkspaceAddition<T extends WorkspaceCreateTypes>(
  decisions: WorkspaceCreatePorts<T>['decisions'],
  addition: {
    item: T['item'];
    previousItems: T['item'][];
    preserveWorkspaceIds: string[];
    scoped: boolean;
  },
): Promise<T['itemsFile']> {
  const decision: CoreWorkspaceAdditionDecision<T> = {
    kind: 'workspace.add',
    item: addition.item,
    scope: addition.scoped
      ? { kind: 'workspace' }
      : {
          kind: 'sidebar',
          previousItems: addition.previousItems,
          preserveWorkspaceIds: addition.preserveWorkspaceIds,
        },
  };
  return decisions.applyWorkspaceAdditionDecision(decision);
}

function creationWorkspaceIds<T extends WorkspaceCreateTypes>(
  decision: CoreWorkspaceCreationDecision<T>,
): string[] {
  return decision.kind === 'workspace.create.publish'
    ? [decision.item.id]
    : [decision.workspace.id, ...decision.childWorkspaces.map(({ id }) => id)];
}

function publishCreationDecision<T extends WorkspaceCreateTypes, R>(
  ports: Pick<WorkspaceCreatePorts<T>, 'decisions' | 'reservation'>,
  decision: CoreWorkspaceCreationDecision<T>,
  result: R,
): Promise<R> {
  return ports.reservation.commit(async () => {
    await ports.decisions.applyWorkspaceCreationDecision(decision, () =>
      ports.reservation.markEffectsStarted(),
    );
    return result;
  }, creationWorkspaceIds(decision));
}

export function publishWorkspaceCreation<
  T extends WorkspaceCreateTypes,
  I extends T['item'],
>(
  ports: Pick<WorkspaceCreatePorts<T>, 'decisions' | 'reservation'>,
  item: I,
): Promise<I> {
  return publishCreationDecision(
    ports,
    { kind: 'workspace.create.publish', item },
    item,
  );
}

export function publishWorkspaceImport<T extends WorkspaceCreateTypes>(
  ports: Pick<WorkspaceCreatePorts<T>, 'decisions' | 'reservation'>,
  workspace: T['multiRepoItem'],
  childWorkspaces: T['singleRepoItem'][],
): Promise<T['multiRepoItem']> {
  return publishCreationDecision(
    ports,
    { kind: 'workspace.import.publish', workspace, childWorkspaces },
    workspace,
  );
}

export interface NewWorkspaceProvisioning<I> {
  effects?: (item: I) => Promise<void>;
  ownedPaths?: (item: I) => string[];
}

export function commitNewWorkspace<
  T extends WorkspaceCreateTypes,
  I extends T['item'],
>(
  ports: WorkspaceCreatePorts<T>,
  prepare: (items: T['item'][]) => Promise<I>,
  provisioning?: NewWorkspaceProvisioning<I>,
): Promise<I> {
  return ports.serialize(async () => {
    const items = await ports.plan.readItems();
    const item = await prepare(items);
    const persisted: I = { ...item, order: items.length };
    const publish = async (): Promise<I> => {
      await provisioning?.effects?.(persisted);
      return publishWorkspaceCreation(ports, persisted);
    };
    return provisioning
      ? ports.reservation.reserveLocal(
          item.id,
          provisioning.ownedPaths?.(item) ?? [],
          publish,
        )
      : publish();
  });
}

export async function acquireKeyedLock(
  locks: Map<string, Promise<void>>,
  key: string,
): Promise<() => void> {
  const previous = locks.get(key);
  let releaseLock: (() => void) | undefined;
  const current = new Promise<void>((resolveLock) => {
    releaseLock = resolveLock;
  });
  locks.set(key, current);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseLock?.();
    if (locks.get(key) === current) locks.delete(key);
  };
}

const manifestMemberLocks = new Map<string, Promise<void>>();

async function withManifestMemberLocks<R>(
  ports: {
    ownsSerialization(): boolean;
    git: Pick<WorkspaceCreateGitPort<unknown>, 'normalizeRemote'>;
  },
  urls: readonly string[],
  operation: () => Promise<R>,
): Promise<R> {
  if (ports.ownsSerialization()) {
    throw new Error(
      'Manifest member locks must be taken outside workspace serialization',
    );
  }
  const keys = [
    ...new Set(urls.map((url) => ports.git.normalizeRemote(url) ?? url.trim())),
  ].sort();
  const releases: (() => void)[] = [];
  try {
    for (const key of keys) {
      releases.push(await acquireKeyedLock(manifestMemberLocks, key));
    }
    return await operation();
  } finally {
    for (const release of releases.reverse()) release();
  }
}

export async function refuseTrackedRepository<T extends WorkspaceCreateTypes>(
  plan: Pick<WorkspaceCreatePlanPort<T>, 'trackingWorkspaceName'>,
  items: readonly T['item'][],
  repoPath: string,
): Promise<void> {
  const tracking = await plan.trackingWorkspaceName(items, repoPath);
  if (tracking !== undefined) {
    refuseWorkspaceCreation(
      'already-tracked',
      `This repository is already tracked as project "${tracking}"`,
    );
  }
}

async function refuseAttachedDestination<T extends WorkspaceCreateTypes>(
  plan: Pick<WorkspaceCreatePlanPort<T>, 'attachedWorkspaceName'>,
  items: readonly T['item'][],
  destination: string,
): Promise<void> {
  const attached = await plan.attachedWorkspaceName(items, destination);
  if (attached !== undefined) {
    refuseWorkspaceCreation(
      'already-tracked',
      `This folder is already attached to project "${attached}"`,
    );
  }
}

async function refuseAttachedManifestSource<T extends WorkspaceCreateTypes>(
  plan: WorkspaceCreatePlanPort<T>,
  items: readonly T['item'][],
  repoPath: string,
): Promise<void> {
  const attached = await plan.manifestSourceWorkspaceName(items, repoPath);
  if (attached !== undefined) {
    refuseWorkspaceCreation(
      'already-tracked',
      `This source repo is already attached to project "${attached}"`,
    );
  }
}

function workspaceRootTracked(
  git: Pick<WorkspaceCreateGitPort<unknown>, 'sameRemote'>,
  roots: readonly WorkspaceRootRemote[],
  repoPath: string,
  remoteUrl: string,
): boolean {
  return roots.some(
    (root) =>
      root.repoPath === repoPath ||
      (root.remoteUrl !== null && git.sameRemote(root.remoteUrl, remoteUrl)),
  );
}

interface ManifestMemberStep {
  repository: ManifestMemberRepository;
  cloned: boolean;
}

async function admitManifestMember<T extends WorkspaceCreateTypes, Progress>(
  ports: WorkspaceImportPorts<T, Progress>,
  member: ManifestMember,
): Promise<ManifestMemberStep> {
  const items = await ports.plan.readItems();
  const remotes = await ports.plan.repositoryRemotes(items);
  const existing = remotes.find(
    (remote) =>
      remote.remoteUrl !== null &&
      ports.git.sameRemote(remote.remoteUrl, member.url),
  );
  if (existing) {
    await ports.reservation.recordRepository({
      id: member.id,
      role: 'member',
      owned: false,
      action: 'import',
      status: 'completed',
    });
    return {
      repository: {
        id: member.id,
        name: existing.repoName,
        repoPath: existing.repoPath,
        manifestUrl: member.url,
      },
      cloned: false,
    };
  }
  const destination = await ports.files.uniqueDestination(
    ports.files.managedReposDirectory(),
    member.name,
  );
  await ports.reservation.recordRepository({
    id: member.id,
    role: 'member',
    owned: true,
    path: destination,
    action: 'clone',
    status: 'started',
  });
  ports.reservation.markEffectsStarted();
  await ports.files.createDestination(dirname(destination), destination);
  return {
    repository: {
      id: member.id,
      name: member.name,
      repoPath: destination,
      manifestUrl: member.url,
    },
    cloned: true,
  };
}

async function publishManifestImport<T extends WorkspaceCreateTypes, Progress>(
  ports: WorkspaceImportPorts<T, Progress>,
  workspacePlan: {
    id: string;
    name: string;
    sourceRepoPath: string;
    repositories: readonly ManifestMemberRepository[];
  },
): Promise<T['multiRepoItem']> {
  const items = await ports.plan.readItems();
  await refuseAttachedManifestSource(
    ports.plan,
    items,
    workspacePlan.sourceRepoPath,
  );
  const workspace = ports.plan.multiRepoItem({
    id: workspacePlan.id,
    name: workspacePlan.name,
    repos: ports.plan.manifestRepositories(workspacePlan.repositories),
    sourceRepoPath: workspacePlan.sourceRepoPath,
    order: items.length,
  });
  const roots = await ports.plan.workspaceRootRemotes(items);
  const childWorkspaces: T['singleRepoItem'][] = [];
  for (const repository of workspacePlan.repositories) {
    if (
      !repository.manifestUrl ||
      workspaceRootTracked(
        ports.git,
        roots,
        repository.repoPath,
        repository.manifestUrl,
      )
    )
      continue;
    const additions = [workspace, ...childWorkspaces];
    childWorkspaces.push(
      ports.plan.singleRepoItem({
        id: await ports.plan.availableWorkspaceId(repository.name, [
          ...items,
          ...additions,
        ]),
        name: repository.name,
        repoPath: repository.repoPath,
        order: items.length + additions.length,
      }),
    );
    roots.push({
      repoPath: repository.repoPath,
      remoteUrl: repository.manifestUrl,
    });
  }
  return publishWorkspaceImport(ports, workspace, childWorkspaces);
}

export interface ManifestImportOutcome<T extends WorkspaceCreateTypes> {
  workspace: T['multiRepoItem'];
  clonedRepoIds: string[];
}

export async function importManifestWorkspace<
  T extends WorkspaceCreateTypes,
  Progress,
>(
  ports: WorkspaceImportPorts<T, Progress>,
  repoPath: string,
  reservedWorkspaceId?: string,
): Promise<ManifestImportOutcome<T>> {
  const admission = await ports.serialize(async () => {
    const members = await ports.files.readManifestMembers(repoPath);
    if (members === undefined) {
      refuseWorkspaceCreation(
        'not-a-manifest',
        'Selected repo does not contain a multi-repo canopy.json',
      );
    }
    const items = await ports.plan.readItems();
    await refuseAttachedManifestSource(ports.plan, items, repoPath);
    const workspaceName = basename(repoPath);
    const workspaceId =
      reservedWorkspaceId ??
      (await ports.plan.availableWorkspaceId(workspaceName, items));
    const reservation = reservedWorkspaceId
      ? undefined
      : await ports.reservation.reserve(workspaceId, []);
    if (reservation)
      await reservation.prepare(() =>
        ports.reservation.recordRepository({
          id: 'source',
          role: 'source',
          owned: false,
          action: 'import',
          status: 'completed',
        }),
      );
    return { members, workspaceId, workspaceName, reservation };
  });
  const provision = async (): Promise<ManifestImportOutcome<T>> => {
    const repositories: ManifestMemberRepository[] = [];
    const clonedRepoIds: string[] = [];
    for (const member of admission.members) {
      const step = await ports.serialize(() =>
        admitManifestMember(ports, member),
      );
      if (step.cloned) {
        await ports.git.clone(member.url, step.repository.repoPath);
        await ports.serialize(() =>
          ports.reservation.recordRepository({
            id: member.id,
            role: 'member',
            owned: true,
            path: step.repository.repoPath,
            action: 'clone',
            status: 'completed',
          }),
        );
        clonedRepoIds.push(member.id);
      }
      repositories.push(step.repository);
    }
    const workspace = await ports.serialize(() =>
      publishManifestImport(ports, {
        id: admission.workspaceId,
        name: admission.workspaceName,
        sourceRepoPath: repoPath,
        repositories,
      }),
    );
    return { workspace, clonedRepoIds };
  };
  const provisionLocked = (): Promise<ManifestImportOutcome<T>> =>
    withManifestMemberLocks(
      ports,
      admission.members.map((member) => member.url),
      provision,
    );
  return admission.reservation
    ? admission.reservation.run(provisionLocked)
    : provisionLocked();
}

export async function cloneRemoteWorkspace<
  T extends WorkspaceCreateTypes,
  Progress extends WorkspaceCloneHooks,
>(
  ports: WorkspaceImportPorts<T, Progress>,
  remoteUrl: string,
  destinationDir: string,
  progress?: Progress,
): Promise<T['multiRepoItem'] | T['singleRepoItem']> {
  const url = normalizeRepositoryCloneUrl(remoteUrl);
  if (!url) {
    refuseWorkspaceCreation('invalid-remote', 'Remote URL is required');
  }
  const directory = destinationDir.trim();
  if (!directory || !isAbsolute(directory)) {
    refuseWorkspaceCreation(
      'invalid-path',
      'Destination directory must be an absolute path',
    );
  }
  const preferredName = repositoryNameFromCloneUrl(
    progress ? ports.git.redactCredentials(url) : url,
  );
  if (!preferredName) {
    refuseWorkspaceCreation(
      'invalid-remote',
      'Unable to determine repository name from URL',
    );
  }

  if (progress?.signal.aborted) throw ports.git.cancelled();
  const admission = await ports.serialize(
    async () => {
      const items = await ports.plan.readItems();
      const workspaceId = await ports.plan.availableWorkspaceId(
        preferredName,
        items,
      );
      const destination = await ports.files.uniqueDestination(
        directory,
        preferredName,
      );
      await refuseAttachedDestination(ports.plan, items, destination);
      const reservation = await ports.reservation.reserve(
        workspaceId,
        [destination],
        { releaseBeforeEffects: true },
      );
      await reservation.prepare(async () => {
        if (progress?.signal.aborted) throw ports.git.cancelled();
        await ports.reservation.recordRepository({
          id: 'source',
          role: 'source',
          owned: true,
          path: destination,
          action: 'clone',
          status: 'started',
        });
        await ports.files.createDestination(directory, destination);
        ports.reservation.markEffectsStarted();
        progress?.onDestination(destination, reservation.releaseRemoved);
      });
      return { workspaceId, destination, reservation };
    },
    progress
      ? { signal: progress.signal, error: (): Error => ports.git.cancelled() }
      : undefined,
  );
  return admission.reservation.run(async () => {
    const { destination, workspaceId } = admission;
    if (progress) {
      await ports.git.clone(url, destination, progress);
      if (progress.signal.aborted) throw ports.git.cancelled();
      progress.onCloned();
    } else {
      await ports.git.clone(url, destination);
    }
    await ports.serialize(() =>
      ports.reservation.recordRepository({
        id: 'source',
        role: 'source',
        owned: true,
        path: destination,
        action: 'clone',
        status: 'completed',
      }),
    );
    if ((await ports.files.readManifestMembers(destination)) !== undefined) {
      const imported = await importManifestWorkspace(
        ports,
        destination,
        workspaceId,
      );
      return imported.workspace;
    }
    await ports.files.ensureSingleRepoManifest(destination);
    return ports.serialize(async () => {
      const items = await ports.plan.readItems();
      await refuseTrackedRepository(ports.plan, items, destination);
      return publishWorkspaceCreation(
        ports,
        ports.plan.singleRepoItem({
          id: workspaceId,
          name: basename(destination),
          repoPath: destination,
          order: items.length,
        }),
      );
    });
  });
}

export type ExternalProjectDestinationType =
  | 'single-repo'
  | 'multi-repo'
  | 'cowork';

export interface ExternalProjectItem {
  readonly id: string;
  readonly type: ExternalProjectDestinationType;
}

export interface ExternalProjectDestination<Item extends ExternalProjectItem> {
  id: string;
  type: ExternalProjectDestinationType;
  item: Item;
  missingWorkspaceId?: string;
}

export interface ExternalProjectRegistrationCandidate {
  readonly rootPath: string;
  readonly displayName: string;
}

export interface ExternalProjectRegistrationPorts<
  Item extends ExternalProjectItem,
> {
  canonicalPath(path: string): Promise<string>;
  resolvesTo(path: string, canonicalPath: string): Promise<boolean>;
  readItems(): Promise<Item[]>;
  rootPath(item: Item): string | undefined;
  registerRepository(repoPath: string, name: string): Promise<Item>;
  admitFolder(folderPath: string, items: Item[]): Promise<void>;
  publish(folderPath: string, name: string): Promise<Item>;
}

function externalProjectDestination<Item extends ExternalProjectItem>(
  item: Item,
  missingWorkspaceId?: string,
): ExternalProjectDestination<Item> {
  return {
    id: item.id,
    type: item.type,
    item,
    ...(missingWorkspaceId && { missingWorkspaceId }),
  };
}

async function registeredExternalProject<Item extends ExternalProjectItem>(
  ports: ExternalProjectRegistrationPorts<Item>,
  selection: Extract<CoreExternalProjectImportResult, { kind: 'register' }>,
  canonicalRootPath: string,
): Promise<ExternalProjectDestination<Item> | null> {
  const items = await ports.readItems();
  const byId = (id: string | undefined): Item | undefined =>
    id ? items.find((item) => item.id === id) : undefined;
  const tracked = byId(selection.trackedWorkspaceId);
  const recorded = byId(selection.reuseWorkspaceId);
  const missingWorkspaceId = recorded ? undefined : selection.reuseWorkspaceId;
  if (tracked) return externalProjectDestination(tracked, missingWorkspaceId);
  if (recorded) return externalProjectDestination(recorded);
  for (const item of items) {
    const rootPath = ports.rootPath(item);
    if (!rootPath) continue;
    if (
      rootPath === canonicalRootPath ||
      (await ports.resolvesTo(rootPath, canonicalRootPath))
    ) {
      return externalProjectDestination(item, missingWorkspaceId);
    }
  }
  return null;
}

export async function registerExternalProject<Item extends ExternalProjectItem>(
  ports: ExternalProjectRegistrationPorts<Item>,
  candidate: ExternalProjectRegistrationCandidate,
  selection: Extract<CoreExternalProjectImportResult, { kind: 'register' }>,
): Promise<ExternalProjectDestination<Item>> {
  const rootPath = await ports.canonicalPath(candidate.rootPath);
  const existing = await registeredExternalProject(ports, selection, rootPath);
  if (existing) return existing;
  if (selection.registration === 'repository-without-manifest') {
    const workspace = await ports.registerRepository(
      rootPath,
      candidate.displayName,
    );
    if (workspace.type !== 'single-repo') {
      throw new Error('Imported project was persisted with an unexpected type');
    }
    return externalProjectDestination(workspace);
  }
  await ports.admitFolder(rootPath, await ports.readItems());
  const workspace = await ports.publish(rootPath, candidate.displayName);
  return { id: workspace.id, type: 'cowork', item: workspace };
}

export interface ExternalProjectChatDestinationPort<
  Item extends ExternalProjectItem,
> {
  createWorkEntry(workspaceId: string): Promise<string>;
  workEntryIds(workspaceId: string): Promise<string[]>;
  removeWorkEntry(workspaceId: string, worktreeId: string): Promise<boolean>;
  createWorktree(
    workspaceId: string,
    existingWorktreeNames: string[],
  ): Promise<string>;
  worktreeNames(item: Item): string[];
  savedWorktreeId(
    destination: ExternalProjectDestination<Item>,
    savedWorktreeId: string,
  ): string | null;
  removeWorktree(workspaceId: string, worktreeId: string): Promise<void>;
}

export async function createExternalChatDestination<
  Item extends ExternalProjectItem,
>(
  port: ExternalProjectChatDestinationPort<Item>,
  destination: ExternalProjectDestination<Item>,
): Promise<string> {
  if (destination.type === 'cowork') {
    return port.createWorkEntry(destination.id);
  }
  if (destination.item.type !== 'single-repo') {
    throw new Error('Chats can only be imported into Code or Cowork projects');
  }
  return port.createWorktree(
    destination.id,
    port.worktreeNames(destination.item),
  );
}

async function existingExternalChatDestination<
  Item extends ExternalProjectItem,
>(
  port: ExternalProjectChatDestinationPort<Item>,
  destination: ExternalProjectDestination<Item>,
  savedWorktreeId: string,
): Promise<string | null> {
  if (destination.type === 'cowork') {
    const entries = await port
      .workEntryIds(destination.id)
      .catch((): string[] => []);
    return entries.includes(savedWorktreeId) ? savedWorktreeId : null;
  }
  if (destination.item.type !== 'single-repo') return null;
  return port.savedWorktreeId(destination, savedWorktreeId);
}

export interface ExternalProjectChatRecord {
  chatWorktreeId?: string;
  sessions: Record<string, { worktreeId: string; importedAt?: string }>;
}

export async function reusableExternalChatDestination<
  Item extends ExternalProjectItem,
>(
  port: ExternalProjectChatDestinationPort<Item>,
  destination: ExternalProjectDestination<Item>,
  recorded: ExternalProjectChatRecord | undefined,
): Promise<string | null> {
  if (!recorded) return null;
  const candidates: string[] = [];
  if (recorded.chatWorktreeId) candidates.push(recorded.chatWorktreeId);
  let newest: { worktreeId: string; importedAt: string } | null = null;
  for (const record of Object.values(recorded.sessions)) {
    const importedAt = record.importedAt ?? '';
    if (!newest || importedAt > newest.importedAt) {
      newest = { worktreeId: record.worktreeId, importedAt };
    }
  }
  if (newest && !candidates.includes(newest.worktreeId)) {
    candidates.push(newest.worktreeId);
  }
  for (const worktreeId of candidates) {
    const existing = await existingExternalChatDestination(
      port,
      destination,
      worktreeId,
    );
    if (existing !== null) return existing;
  }
  return null;
}

export async function rollbackExternalChatDestination<
  Item extends ExternalProjectItem,
>(
  port: ExternalProjectChatDestinationPort<Item>,
  destination: ExternalProjectDestination<Item>,
  worktreeId: string,
): Promise<boolean> {
  if (destination.type === 'cowork') {
    try {
      return await port.removeWorkEntry(destination.id, worktreeId);
    } catch {
      return false;
    }
  }
  try {
    await port.removeWorktree(destination.id, worktreeId);
    return true;
  } catch {
    return false;
  }
}

export async function afterWorkspaceCreationCommit<
  T extends WorkspaceCreateTypes,
  Source,
>(
  port: WorkspaceCreateAfterCommitPort<T, Source>,
  created: { workspace: T['item']; source: Source; addsScriptActions: boolean },
): Promise<string | undefined> {
  const workspaceId = created.workspace.id;
  await port.afterCommit(() => port.recordCreated(workspaceId, created.source));
  if (!created.addsScriptActions) return undefined;
  const repoIds = port.scriptActionsRepoIds(created.workspace);
  if (repoIds === undefined) return undefined;
  const operationId = port.newOperationId();
  await port.afterCommit(() => {
    port.notifyRepositoryAdd(workspaceId, repoIds, operationId);
  });
  return operationId;
}
