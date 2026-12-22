import { randomUUID } from 'node:crypto';
import { posix, win32 } from 'node:path';
import type {
  CoreWorkspaceBoundCreateParams,
  CoreWorkspaceBoundCreateResult,
  CoreWorkspaceBoundRepository,
} from '@canopy/protocol/canopy-core';
import { PROJECT_COLORS } from '@canopy/protocol/project-colors';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { CanopyOperationError } from '../../../runtime/errors';
import { IdentifierValidationError, validateId } from '../../identifiers';
import { normalizeWorkspaceType } from '../../workspace/workspace-config-normalizer';
import { initialWorktreeCheckoutRootIn } from '../../workspace/worktree-checkout-location';
import { isW5CaptureWorkspaceId } from '../commit-log/worker-contract';
import { fingerprintW5File } from '../commit-log/fingerprint';
import type { W5CommitOptions } from '../commit-scope';
import type {
  W5CaptureRequest,
  W5CaptureResult,
} from '../commit-log/capture-contract';
import type { W5RepositoryLock } from '../repository-locks';
import type { W5StorageTarget } from '../storage-target';
import type { StoredWorkspaceIndexRepository } from '../workspace-index-repository';
import type {
  WorkspaceManifestRead,
  WorkspaceManifestRepository,
} from '../workspace-manifest-repository';
import type {
  W5WorktreeListRow,
  WorktreeListRepository,
} from '../worktree-list-repository';
import { WORKSPACE_MANIFEST_KEYS } from './manifest-keys';

/*
 * The organization project setup's bound workspace creates (CAN-9907 L0 D1),
 * decided by core-daemon. Electron main decided these in
 * `findOrCreateSingleRepoWorkspaceForRepo` (an adopted or cloned single
 * repository, CAN-2954) and `registerBoundMultiRepoWorkspace` (a cloned
 * multi-repo root, CAN-3532) and published them through its sidebar writer.
 * Here one daemon queue serializes them, the explicit id is reserved in the
 * shared commit log (so main's own allocation skips it), and the index entry,
 * manifest and empty worktree list commit in one W5 decision. The checkout is
 * the setup's own: nothing is cloned and no `canopy.json` is written. A
 * re-claim of the same organization, project and instance finds the
 * workspace it created and only moves the fence forward.
 */

type BoundOwner = CoreWorkspaceBoundCreateResult['owner'];

/** The refusal a bound create raises before anything is written. */
export class W5BoundCreateRefusedError extends Error {
  constructor(
    readonly reason: 'identity-in-use' | 'invalid-request',
    message: string,
  ) {
    super(message);
    this.name = 'W5BoundCreateRefusedError';
  }
}

const IN_USE_MESSAGE = 'Workspace identity is already in use';
const BINDING_MISMATCH_MESSAGE =
  'Existing workspace has a different organization binding';

function inUse(message = IN_USE_MESSAGE): never {
  throw new W5BoundCreateRefusedError('identity-in-use', message);
}

function invalid(message: string): never {
  throw new W5BoundCreateRefusedError('invalid-request', message);
}

/**
 * A clone's `repos/<id>` segment, in the protocol schema's charset. Setup
 * names keep `_` (multiRepoSetupRelativePath), which `validateId` refuses;
 * the leading alphanumeric still rules out an empty, `.` or `..` segment.
 */
const REPOSITORY_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export interface W5BoundCreateDeps {
  /** `<data>/workspaces`. */
  readonly root: string;
  readonly pathFlavor: 'posix' | 'win32';
  /** The host OS, for a first manifest's worktree checkout root. */
  readonly platform: string | null;
  readonly withCommit: <T>(
    options: W5CommitOptions,
    work: () => Promise<T>,
  ) => Promise<T>;
  readonly admit: <T>(
    targets: readonly W5StorageTarget[],
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly storage: {
    readonly project: readonly W5StorageTarget[];
    readonly workspaceManifest: W5StorageTarget;
  };
  readonly reservations: {
    reserve(input: {
      readonly reservationId: string;
      readonly operation: string;
      readonly workspaceIdentity?: string;
      readonly expectedWorkspaceRecords?: {
        readonly manifest: string | null;
        readonly worktrees: string | null;
      };
      readonly diagnostics: unknown;
    }): Promise<void>;
    releaseReservation(reservationId: string): Promise<void>;
  };
  /** One capture of a workspace's records, or undefined where the host has none. */
  readonly capture?: (
    request: W5CaptureRequest,
  ) => Promise<{ capture: W5CaptureResult } | undefined>;
  readonly index: Pick<StoredWorkspaceIndexRepository, 'read' | 'update'>;
  readonly manifests: Pick<
    WorkspaceManifestRepository,
    'read' | 'serialize' | 'replaceDocument'
  >;
  readonly lists: Pick<
    WorktreeListRepository<W5WorktreeListRow>,
    'read' | 'replace'
  >;
  readonly locks: (input: {
    readonly index?: boolean;
    readonly manifests?: readonly string[];
    readonly lists?: readonly string[];
  }) => W5RepositoryLock[];
  /** The checkout's real common Git directory: its repository identity. */
  readonly commonDir: (
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string>;
  /** Whether anything is at `path` (an unprovable absence counts as present). */
  readonly entryPresent: (path: string) => Promise<boolean>;
}

/** An indexed workspace whose manifest could be read. */
interface IndexedWorkspace {
  readonly id: string;
  readonly type: 'single-repo' | 'multi-repo' | 'cowork';
  readonly repoPath?: string;
  readonly sourceRepoPath?: string;
  readonly owner?: BoundOwner;
  readonly ownerMalformed: boolean;
}

function viewOf(
  id: string,
  read: WorkspaceManifestRead,
): IndexedWorkspace | undefined {
  if (read.authority !== 'ok') return undefined;
  const document = read.document;
  const classified = classifyPersistedWorkspaceOwner(document.owner);
  return {
    id,
    type: normalizeWorkspaceType(document),
    ...(typeof document.repoPath === 'string' && {
      repoPath: document.repoPath,
    }),
    ...(typeof document.sourceRepoPath === 'string' && {
      sourceRepoPath: document.sourceRepoPath,
    }),
    ...(classified.kind === 'organization' && {
      owner: { ...classified.owner },
    }),
    ownerMalformed: classified.kind === 'malformed',
  };
}

function sameClaim(left: BoundOwner | undefined, right: BoundOwner): boolean {
  return (
    left?.organizationId === right.organizationId &&
    left.projectId === right.projectId &&
    left.instanceId === right.instanceId
  );
}

/** The manifest URL a setup records for a cloned repository. */
function manifestUrlFor(
  repository: CoreWorkspaceBoundRepository['repository'],
): string {
  return `https://${repository.host}/${repository.owner}/${repository.name}.git`;
}

/** The known keys in the order the desktop writes them, then every other key. */
function orderManifestKeys(
  raw: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const ordered: Record<string, unknown> = {};
  for (const key of WORKSPACE_MANIFEST_KEYS)
    if (
      Object.prototype.hasOwnProperty.call(raw, key) &&
      raw[key] !== undefined
    )
      ordered[key] = raw[key];
  for (const [key, value] of Object.entries(raw))
    if (
      !Object.prototype.hasOwnProperty.call(ordered, key) &&
      value !== undefined
    )
      ordered[key] = value;
  return ordered;
}

export interface W5BoundCreateCommands {
  create(
    params: CoreWorkspaceBoundCreateParams,
    signal: AbortSignal,
  ): Promise<CoreWorkspaceBoundCreateResult>;
}

export function createW5BoundCreateCommands(
  deps: W5BoundCreateDeps,
): W5BoundCreateCommands {
  const path = deps.pathFlavor === 'win32' ? win32 : posix;
  const workspaceDir = (id: string): string => path.join(deps.root, id);
  // One create at a time on this daemon, as main's creation lock did.
  let queue: Promise<unknown> = Promise.resolve();
  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work, work);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function readIndexed(): Promise<{
    ids: Set<string>;
    workspaces: IndexedWorkspace[];
  }> {
    const read = await deps.index.read();
    if (read.authority !== 'ok' && read.authority !== 'absent')
      throw new Error('The workspace index could not be read');
    const workspaces: IndexedWorkspace[] = [];
    for (const entry of read.entries) {
      const view = viewOf(entry.id, await deps.manifests.read(entry.id));
      if (view) workspaces.push(view);
    }
    return { ids: new Set(read.entries.map(({ id }) => id)), workspaces };
  }

  /**
   * A re-claim of the same instance: the fence only moves forward, decided
   * on the read in the manifest write queue. Resolves the binding held.
   */
  async function refreshFence(
    workspaceId: string,
    owner: BoundOwner,
  ): Promise<BoundOwner> {
    return deps.admit([deps.storage.workspaceManifest], () =>
      deps.withCommit(
        {
          operation: 'core.workspace.bound.create',
          locks: deps.locks({ manifests: [workspaceId] }),
        },
        () =>
          deps.manifests.serialize(workspaceId, async () => {
            const read = await deps.manifests.read(workspaceId);
            const view = viewOf(workspaceId, read);
            if (
              !view ||
              read.authority !== 'ok' ||
              !sameClaim(view.owner, owner)
            )
              inUse(BINDING_MISMATCH_MESSAGE);
            const persisted = view.owner;
            if (!persisted) return inUse(BINDING_MISMATCH_MESSAGE);
            if (persisted.bindingGeneration >= owner.bindingGeneration)
              return persisted;
            await deps.manifests.replaceDocument(
              workspaceId,
              orderManifestKeys({ ...read.document, owner: { ...owner } }),
              read,
            );
            return { ...owner };
          }),
      ),
    );
  }

  /**
   * A directory with no index entry may only be reused by the setup that
   * owns it, written down in its manifest: same claim, and a fence that is
   * not ahead of the caller's.
   */
  async function admitOrphan(
    id: string,
    owner: BoundOwner,
    matches: (view: IndexedWorkspace) => boolean,
  ): Promise<
    { manifest: string | null; worktrees: string | null } | undefined
  > {
    if (!(await deps.entryPresent(workspaceDir(id)))) return undefined;
    let expected:
      | { manifest: string | null; worktrees: string | null }
      | undefined;
    if (deps.capture && isW5CaptureWorkspaceId(id)) {
      const captured = await deps.capture({
        files: [
          { kind: 'manifest', workspaceId: id },
          { kind: 'worktrees', workspaceId: id },
        ],
        discoverWorkspaces: false,
      });
      if (!captured) inUse();
      const fingerprint = (kind: 'manifest' | 'worktrees'): string | null => {
        const image = captured.capture.files.find((file) => file.kind === kind);
        if (!image || image.state === 'unreadable') return inUse();
        return fingerprintW5File(
          image.state === 'present'
            ? Buffer.from(image.base64, 'base64').toString('utf8')
            : null,
        );
      };
      expected = {
        manifest: fingerprint('manifest'),
        worktrees: fingerprint('worktrees'),
      };
    }
    const orphan = viewOf(id, await deps.manifests.read(id));
    if (
      !orphan ||
      !sameClaim(orphan.owner, owner) ||
      (orphan.owner?.bindingGeneration ?? Infinity) > owner.bindingGeneration ||
      !matches(orphan)
    )
      inUse();
    return expected;
  }

  /** The index entry, manifest and empty worktree list, in one decision. */
  async function publish(
    id: string,
    name: string,
    manifest: Record<string, unknown>,
    expectedWorkspaceRecords:
      | { manifest: string | null; worktrees: string | null }
      | undefined,
  ): Promise<void> {
    const reservationId = randomUUID();
    const operation = 'core.workspace.bound.create';
    await deps.reservations.reserve({
      reservationId,
      operation,
      ...(isW5CaptureWorkspaceId(id) && {
        workspaceIdentity: id,
        ...(expectedWorkspaceRecords && { expectedWorkspaceRecords }),
      }),
      diagnostics: {
        kind: 'local-workspace-create',
        workspaceId: id,
        ownedPaths: [workspaceDir(id)],
        phase: 'before-canonical-commit',
      },
    });
    const checkoutRoot = await initialWorktreeCheckoutRootIn(
      workspaceDir(id),
      deps.platform,
    );
    let decided = false;
    try {
      await deps.withCommit(
        {
          operation,
          locks: deps.locks({ index: true, manifests: [id], lists: [id] }),
          reservationId,
          beforeDecision: (): void => {
            decided = true;
          },
        },
        async () => {
          await deps.index.update(({ authority, entries }) => {
            if (authority !== 'ok' && authority !== 'absent')
              throw new Error('The workspace index could not be read');
            if (entries.some((entry) => entry.id === id)) inUse();
            const order = entries.length;
            const entry = {
              id,
              name,
              type:
                manifest.type === 'single-repo' ? 'single-repo' : 'multi-repo',
              collapsed: false,
              color: PROJECT_COLORS[order % PROJECT_COLORS.length],
              order,
            } as const;
            return { result: undefined, entries: [...entries, entry] };
          });
          await deps.manifests.serialize(id, async () => {
            const previous = await deps.manifests.read(id);
            if (previous.authority === 'unreadable') inUse();
            // An adopted orphan keeps its unknown fields; binding sets the
            // whole ownership, transfer included.
            const base: Record<string, unknown> =
              previous.authority === 'ok' ? { ...previous.document } : {};
            delete base.ownershipTransfer;
            const document: Record<string, unknown> = {
              ...base,
              ...manifest,
              ...(previous.authority === 'absent' &&
                checkoutRoot !== undefined && {
                  worktreeCheckoutRoot: checkoutRoot,
                }),
            };
            await deps.manifests.replaceDocument(
              id,
              orderManifestKeys(document),
              previous,
            );
          });
          const list = await deps.lists.read(id);
          if (list.authority === 'unreadable') inUse();
          await deps.lists.replace(id, [], list);
        },
      );
    } catch (error) {
      // Nothing was decided: the identity is free again. A decision whose
      // outcome is unknown keeps its reservation for launch recovery.
      if (!decided)
        await deps.reservations
          .releaseReservation(reservationId)
          .catch((): void => undefined);
      throw error;
    }
  }

  async function createSingleRepo(
    params: CoreWorkspaceBoundCreateParams,
    variant: Extract<
      CoreWorkspaceBoundCreateParams['variant'],
      { kind: 'single_repo' }
    >,
    owner: BoundOwner,
    signal: AbortSignal,
  ): Promise<CoreWorkspaceBoundCreateResult> {
    if (!path.isAbsolute(variant.repoPath))
      invalid('repoPath must be an absolute path');
    const identity = await deps.commonDir(variant.repoPath, signal);
    const { ids, workspaces } = await readIndexed();
    for (const workspace of workspaces) {
      if (workspace.type !== 'single-repo' || !workspace.repoPath) continue;
      const other = await deps
        .commonDir(workspace.repoPath, signal)
        .catch((): null => null);
      if (other !== identity) continue;
      // Same organization, project and instance under the claimed id: only
      // the fence moved, which is what a re-claim after a lapsed lease does.
      if (
        !sameClaim(workspace.owner, owner) ||
        workspace.id !== params.localWorkspaceId
      )
        inUse(BINDING_MISMATCH_MESSAGE);
      return {
        workspaceId: workspace.id,
        created: false,
        owner: await refreshFence(workspace.id, owner),
      };
    }
    const id = params.localWorkspaceId;
    if (ids.has(id)) inUse();
    const expected = await admitOrphan(id, owner, () => true);
    const name =
      variant.preferredName?.trim() || path.basename(variant.repoPath);
    await publish(
      id,
      name,
      {
        version: 1,
        type: 'single-repo',
        repoPath: variant.repoPath,
        repos: [],
        owner: { ...owner },
      },
      expected,
    );
    return { workspaceId: id, created: true, owner };
  }

  async function createMultiRepo(
    params: CoreWorkspaceBoundCreateParams,
    variant: Extract<
      CoreWorkspaceBoundCreateParams['variant'],
      { kind: 'multi_repo' }
    >,
    owner: BoundOwner,
  ): Promise<CoreWorkspaceBoundCreateResult> {
    if (!path.isAbsolute(variant.path))
      invalid('Invalid bound multi-repo setup');
    const repos = variant.repositories.map((entry) => {
      const id = entry.relativePath.startsWith('repos/')
        ? entry.relativePath.slice('repos/'.length)
        : '';
      if (!REPOSITORY_ID_PATTERN.test(id))
        invalid('Invalid bound multi-repo setup');
      return {
        id,
        name: entry.repository.name,
        repoPath: path.join(variant.path, entry.relativePath),
        source: 'manifest',
        manifestUrl: manifestUrlFor(entry.repository),
      };
    });
    const id = params.localWorkspaceId;
    const { ids, workspaces } = await readIndexed();
    const current = workspaces.find((workspace) => workspace.id === id);
    if (current) {
      if (
        current.type !== 'multi-repo' ||
        current.sourceRepoPath !== variant.path ||
        !sameClaim(current.owner, owner)
      )
        inUse();
      return {
        workspaceId: id,
        created: false,
        owner: await refreshFence(id, owner),
      };
    }
    if (ids.has(id)) inUse();
    const expected = await admitOrphan(
      id,
      owner,
      (orphan) =>
        orphan.type === 'multi-repo' && orphan.sourceRepoPath === variant.path,
    );
    await publish(
      id,
      variant.name,
      {
        version: 1,
        type: 'multi-repo',
        repos,
        sourceRepoPath: variant.path,
        owner: { ...owner },
      },
      expected,
    );
    return { workspaceId: id, created: true, owner };
  }

  return {
    create: (params, signal) => {
      validateId(params.localWorkspaceId, 'workspace id');
      const classified = classifyPersistedWorkspaceOwner(params.owner);
      if (classified.kind !== 'organization')
        invalid('Invalid organization workspace binding');
      const owner: BoundOwner = { ...classified.owner };
      return deps.admit(deps.storage.project, () =>
        serialize(() =>
          params.variant.kind === 'single_repo'
            ? createSingleRepo(params, params.variant, owner, signal)
            : createMultiRepo(params, params.variant, owner),
        ),
      );
    },
  };
}

/** A refusal as its wire error; anything else is a typed storage failure. */
export function toBoundCreateWireError(error: unknown): CanopyOperationError {
  if (error instanceof CanopyOperationError) return error;
  if (error instanceof W5BoundCreateRefusedError)
    return new CanopyOperationError({
      kind:
        error.reason === 'identity-in-use'
          ? 'already_exists'
          : 'invalid_argument',
      code:
        error.reason === 'identity-in-use'
          ? 'core.workspace.boundCreate.identityInUse'
          : 'core.workspace.boundCreate.invalidRequest',
      message: error.message,
      retry: { kind: 'never' },
    });
  if (error instanceof IdentifierValidationError)
    return new CanopyOperationError({
      kind: 'invalid_argument',
      code: 'core.workspace.boundCreate.invalidRequest',
      message: error.message,
      retry: { kind: 'never' },
    });
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      code: 'core.workspace.boundCreate.storageUnavailable',
      message: "The project couldn't be added. Try again.",
      retry: { kind: 'same_request' },
    },
    error,
  );
}
