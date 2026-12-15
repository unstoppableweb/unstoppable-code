// ---------------------------------------------------------------------------
// Combined (COMPOSITION) cloud projects for Add repository. Server-only.
//
// A worktree that gains repositories moves (Task 5) into a destination
// project whose repositories are the source project's plus every selected
// project's. This module owns that destination: the frozen plan it is cut
// from, choosing or reserving it, and provisioning its Core template. Nothing
// user-reachable calls it yet; the combine route and its rollout gate do.
//
// - The plan is pure: repositories flattened in request order (the source
//   project first, each project in its own order), deduped by host and
//   GitHub's stable id (same-name repositories stay distinct), each mounted
//   rootless at `workspace/repos/<id>` with Desktop-style unique ids. No root
//   manifest is ever fabricated.
// - Commands are frozen per repository and run in that repository's own
//   mount (no cwd), under the manifest's limits. A manifest root keeps its
//   own commands; a child's commands, composed onto the root with `cwd:
//   repos/<id>`, move to that child. A root command of a project with
//   children is refused (its child paths would not resolve rootless). The
//   worktree setup status follows the first mount, so at most one repository
//   may carry setup and it is placed first; an order a rootless layout cannot keep is refused, never reordered.
//   No environment or secret of any project is copied.
// - Reuse needs the same account, owner and compatibility key: the layout
//   with its commands plus the configuration chats read live from the
//   project. A repository set alone never matches. Preference: a READY
//   permanent combination, then an active temporary one, then a fresh
//   temporary reservation; one account lock serializes equivalent requests,
//   and a retried reservation key answers its own row.
// - Authorization is fresh: the user's token and the current GitHub
//   connection generation for every repository, never another project's
//   stored grant.
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isCanopyJsonId } from '@canopy/protocol/canopy-json';
import { stableStringify } from '@canopy/protocol/plans';
import type { GitHubCloudAccess } from '@/lib/github/cloud-connection';
import { prisma } from '@/lib/prisma';
import type { Prisma } from '../../../generated/client';
import { CloudNotFoundError } from './cloud-errors';
import {
  CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH,
  CLOUD_MANIFEST_MAX_CHILD_REPOS,
  CLOUD_MANIFEST_MAX_TIMEOUT_SECONDS,
  CORE_TEARDOWN_MAX_TOTAL_MS,
  CORE_TEARDOWN_OVERHEAD_MS,
  parseCloudManifestSnapshot,
  type CloudManifestCommand,
} from './cloud-manifest';
import {
  cloudChildRepositorySubdirectory,
  readCloudChildRepositoryId,
  type CloudWorkspaceRepositorySourceKind,
  type RepositoryProvisioningState,
} from './cloud-repository-contracts';
import {
  convergeCoreResources,
  type CoreConvergenceRun,
} from './cloud-repository-convergence';
import {
  reverifyStoredRepositories,
  type CloudRepositoryGitHubRun,
  type CloudStoredRepositoryAccess,
} from './cloud-repository-resolution';
import {
  GitHubCredentialRejected,
  isCloudRepositoryTypedFailure,
  repositoryFailure,
  translateGitHubError,
  type CloudRepositoryConnectionPort,
  type CloudRepositoryCoreAccount,
  type CloudRepositoryCorePort,
  type CloudRepositoryGitHubPort,
  type GitHubCallContext,
} from './cloud-repository-run';
import type { CloudRepositoryCoreResources } from './cloud-repository-store';
import { liveOrganizationMembershipId } from './cloud-service';
import { lockCloudWorkspace } from './cloud-workspace-lock';

// ---------------------------------------------------------------------------
// Snapshot
// ---------------------------------------------------------------------------

/** Core caps checkout overrides at 16: the root's limit plus its children. */
const MAX_COMPOSITION_REPOSITORIES = CLOUD_MANIFEST_MAX_CHILD_REPOS + 1;
/** Projects one combine may select (the hosted request's bound). */
const MAX_SELECTED_PROJECTS = 8;
const GITHUB_HOST = 'github.com';
const CHILD_CWD_PREFIX = 'repos/';
/** Room for a `-<n>` suffix inside the child id bound. */
const PREFERRED_ID_MAX_LENGTH = CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH - 4;
const NAME_MAX_LENGTH = 100;

const uuidSchema = z.uuid().refine((value) => value === value.toLowerCase());

/** A frozen command: always in its own repository's mount, so no cwd. */
const commandSchema = z.strictObject({
  command: z.string().refine((value) => value.trim().length > 0),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(CLOUD_MANIFEST_MAX_TIMEOUT_SECONDS * 1000),
  continueOnError: z.literal(false),
});

const repositorySchema = z.strictObject({
  /** Mounted at `workspace/repos/<id>`. */
  id: z
    .string()
    .max(CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH)
    .refine((value) => isCanopyJsonId(value)),
  provider: z.literal('GITHUB'),
  host: z.literal(GITHUB_HOST),
  providerRepoId: z.string().regex(/^[1-9][0-9]{0,18}$/),
  ownerLogin: z.string().min(1).max(255),
  repoName: z.string().min(1).max(255),
  defaultBranch: z.string().min(1).max(255),
  /** Where it was selected from: the project and its repository row. */
  sourceWorkspaceExternalId: uuidSchema,
  sourceRepositoryExternalId: uuidSchema,
  setupCommands: z.array(commandSchema),
  teardownCommands: z.array(commandSchema),
});

const snapshotSchema = z
  .strictObject({
    version: z.literal(1),
    repositories: z
      .array(repositorySchema)
      .min(2)
      .max(MAX_COMPOSITION_REPOSITORIES),
    lineage: z.strictObject({
      reservationKey: uuidSchema,
      sourceWorkspaceExternalId: uuidSchema,
      selectedWorkspaceExternalIds: z
        .array(uuidSchema)
        .min(1)
        .max(MAX_SELECTED_PROJECTS),
    }),
  })
  .refine(
    ({ repositories }) =>
      new Set(repositories.map((repository) => repository.id)).size ===
        repositories.length &&
      new Set(repositories.map(identityKey)).size === repositories.length &&
      teardownFitsCore(repositories),
    { message: 'repositories must be unique and runnable' },
  );

export type CloudWorkspaceCompositionRepositoryV1 = z.infer<
  typeof repositorySchema
>;
export type CloudWorkspaceCompositionSnapshotV1 = z.infer<
  typeof snapshotSchema
>;
type FrozenCommand = z.infer<typeof commandSchema>;

function identityKey(repository: {
  readonly host: string;
  readonly providerRepoId: string;
}): string {
  return `${repository.host.toLowerCase()}:${repository.providerRepoId}`;
}

function teardownFitsCore(
  repositories: readonly {
    readonly teardownCommands: readonly FrozenCommand[];
  }[],
): boolean {
  const total = repositories
    .flatMap((repository) => repository.teardownCommands)
    .reduce(
      (sum, command) => sum + command.timeoutMs,
      CORE_TEARDOWN_OVERHEAD_MS,
    );
  return total <= CORE_TEARDOWN_MAX_TOTAL_MS;
}

/** Reads a stored snapshot; null for anything this version does not write. */
export function parseCloudWorkspaceCompositionSnapshot(
  value: unknown,
): CloudWorkspaceCompositionSnapshotV1 | null {
  const parsed = snapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** SHA-256 hex of the snapshot's canonical JSON (keys sorted). */
export function hashCloudWorkspaceComposition(
  snapshot: CloudWorkspaceCompositionSnapshotV1,
): string {
  return createHash('sha256')
    .update(stableStringify(snapshot), 'utf8')
    .digest('hex');
}

// ---------------------------------------------------------------------------
// Compatibility
// ---------------------------------------------------------------------------

/** What every chat turn reads live from its project (Web audit §2). */
export interface CloudWorkspaceCompositionConfiguration {
  readonly defaultAgentInstructions: string | null;
  /** The stored `RemoteControlChatTabPluginSelections` JSON, compared by content. */
  readonly defaultPluginSelections: unknown;
  readonly defaultModelDefinitionId: string | null;
  readonly egressAllowedHosts: readonly string[];
  readonly hostModeEnabled: boolean;
  readonly hostPorts: readonly number[];
}

/**
 * The destination-reuse key: SHA-256 over the account, the owner, the
 * ordered layout (identity, mount id, default branch, both command lists)
 * and the effective
 * configuration. Lineage and list order of hosts/ports do not count.
 */
export function cloudWorkspaceCompatibilityKey(input: {
  readonly accountId: number;
  readonly ownerOrganizationId: number | null;
  readonly repositories: readonly CloudWorkspaceCompositionRepositoryV1[];
  readonly configuration: CloudWorkspaceCompositionConfiguration;
}): string {
  const { configuration } = input;
  return createHash('sha256')
    .update(
      stableStringify({
        version: 1,
        accountId: input.accountId,
        ownerOrganizationId: input.ownerOrganizationId,
        repositories: input.repositories.map((repository) => ({
          host: repository.host,
          providerRepoId: repository.providerRepoId,
          id: repository.id,
          // A changed default is another checkout base: never reuse it.
          defaultBranch: repository.defaultBranch,
          setupCommands: repository.setupCommands,
          teardownCommands: repository.teardownCommands,
        })),
        configuration: {
          defaultAgentInstructions: configuration.defaultAgentInstructions,
          defaultPluginSelections: configuration.defaultPluginSelections,
          defaultModelDefinitionId: configuration.defaultModelDefinitionId,
          egressAllowedHosts: [...configuration.egressAllowedHosts].sort(),
          hostModeEnabled: configuration.hostModeEnabled,
          hostPorts: [...configuration.hostPorts].sort(
            (left, right) => left - right,
          ),
        },
      }),
      'utf8',
    )
    .digest('hex');
}

// ---------------------------------------------------------------------------
// The plan (pure)
// ---------------------------------------------------------------------------

/** One stored repository row of a project a combination reads. */
export interface CloudWorkspaceCompositionSourceRepository {
  readonly externalId: string;
  readonly ordinal: number;
  readonly host: string;
  readonly providerRepoId: string;
  readonly ownerLogin: string;
  readonly repoName: string;
  readonly defaultBranch: string;
  readonly subdirectoryName: string;
}

/** A READY project a combination reads, as stored. */
export interface CloudWorkspaceCompositionSource {
  readonly externalId: string;
  readonly repositorySourceKind: CloudWorkspaceRepositorySourceKind;
  readonly repositoryManifestSnapshot: unknown;
  readonly compositionSnapshot: unknown;
  readonly repositories: readonly CloudWorkspaceCompositionSourceRepository[];
}

/**
 * Every typed refusal: fixed tokens with no details, safe for a route to
 * surface as its own sanitized failure code.
 * - source-invalid: the worktree's project is not a READY repository
 *   project of the caller.
 * - selection-invalid: a selected project is unknown, not READY, another
 *   owner's, or repeated.
 * - owner-unavailable: the caller is no longer a member of the live owner
 *   organization.
 * - setup-unsupported: commands a rootless, first-mount-setup layout cannot
 *   run as frozen.
 * - idempotency-conflict: the reservation key was used for another
 *   combination.
 */
export const CLOUD_WORKSPACE_COMPOSITION_REFUSALS = [
  'source-invalid',
  'selection-invalid',
  'owner-unavailable',
  'no-new-repository',
  'too-many-repositories',
  'setup-unsupported',
  'idempotency-conflict',
] as const;
export type CloudWorkspaceCompositionRefusal =
  (typeof CLOUD_WORKSPACE_COMPOSITION_REFUSALS)[number];

export type CloudWorkspaceCompositionPlan =
  | {
      readonly ok: true;
      readonly snapshot: CloudWorkspaceCompositionSnapshotV1;
    }
  | {
      readonly ok: false;
      readonly reason: CloudWorkspaceCompositionRefusal;
    };

interface SourceRepositoryCommands {
  readonly row: CloudWorkspaceCompositionSourceRepository;
  readonly preferredId: string;
  readonly setupCommands: readonly FrozenCommand[];
  readonly teardownCommands: readonly FrozenCommand[];
}

/** A project's repositories with their frozen commands and command order. */
interface SourceReading {
  readonly repositories: readonly SourceRepositoryCommands[];
  /** Per list, the identity key of each command's repository, in order. */
  readonly commandOrders: readonly (readonly string[])[];
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

function preferredIdOf(repoName: string): string {
  return slugify(repoName).slice(0, PREFERRED_ID_MAX_LENGTH) || 'repo';
}

/**
 * Desktop's `uniqueId`: the id, else `<id>-2`, `<id>-3`, ..., with `<id>`
 * cut so a preserved id of up to the limit still fits with its suffix.
 */
function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const id = `${base.slice(0, CLOUD_MANIFEST_MAX_CHILD_REPO_ID_LENGTH - tail.length)}${tail}`;
    if (!taken.has(id)) return id;
  }
}

function frozen(command: CloudManifestCommand): FrozenCommand {
  return {
    command: command.command,
    timeoutMs: command.timeoutMs,
    continueOnError: command.continueOnError,
  };
}

/** A manifest's child rows by canopy.json id; null when one is off-layout or missing. */
function childRowsById(
  childIds: readonly { readonly id: string }[],
  children: readonly CloudWorkspaceCompositionSourceRepository[],
): ReadonlyMap<string, CloudWorkspaceCompositionSourceRepository> | null {
  const byChildId = new Map<
    string,
    CloudWorkspaceCompositionSourceRepository
  >();
  for (const child of children) {
    const id = readCloudChildRepositoryId(child.subdirectoryName);
    if (id === null) return null;
    byChildId.set(id, child);
  }
  const complete =
    childIds.length === children.length &&
    childIds.every((child) => byChildId.has(child.id));
  return complete ? byChildId : null;
}

/** The repository a composed manifest command runs in: its cwd's child, else the root. */
function commandRepository(
  command: CloudManifestCommand,
  root: CloudWorkspaceCompositionSourceRepository,
  byChildId: ReadonlyMap<string, CloudWorkspaceCompositionSourceRepository>,
): CloudWorkspaceCompositionSourceRepository | undefined {
  if (command.cwd === undefined) return root;
  return command.cwd.startsWith(CHILD_CWD_PREFIX)
    ? byChildId.get(command.cwd.slice(CHILD_CWD_PREFIX.length))
    : undefined;
}

/**
 * One composed command list split per repository (by external id), with the
 * repository each command runs in, in order. Null for an unknown cwd.
 */
function homeCommands(
  commands: readonly CloudManifestCommand[],
  root: CloudWorkspaceCompositionSourceRepository,
  byChildId: ReadonlyMap<string, CloudWorkspaceCompositionSourceRepository>,
): {
  readonly byRepository: ReadonlyMap<string, readonly FrozenCommand[]>;
  readonly order: readonly string[];
} | null {
  const byRepository = new Map<string, FrozenCommand[]>();
  const order: string[] = [];
  for (const command of commands) {
    const target = commandRepository(command, root, byChildId);
    if (target === undefined) return null;
    const list = byRepository.get(target.externalId) ?? [];
    list.push(frozen(command));
    byRepository.set(target.externalId, list);
    order.push(identityKey(target));
  }
  return { byRepository, order };
}

/**
 * A manifest project: the root (ordinal 0) keeps its own commands, each
 * `repos/<id>` command moves to that child without its cwd. A root command
 * of a project with children is refused: the combined layout mounts the
 * root beside them, so its paths to them (`repos/<id>/...`) would not resolve.
 */
function readManifestSource(
  source: CloudWorkspaceCompositionSource,
  rows: readonly CloudWorkspaceCompositionSourceRepository[],
): SourceReading | 'setup-unsupported' | null {
  const snapshot = parseCloudManifestSnapshot(
    source.repositoryManifestSnapshot,
  );
  const [root, ...children] = rows;
  if (snapshot === null || root?.ordinal !== 0) return null;
  const byChildId = childRowsById(
    snapshot.schemaVersion === 2 ? snapshot.repos : [],
    children,
  );
  if (byChildId === null) return null;
  const setup = homeCommands(snapshot.setupCommands, root, byChildId);
  const teardown = homeCommands(snapshot.teardownCommands, root, byChildId);
  if (setup === null || teardown === null) return null;
  if (
    children.length > 0 &&
    (setup.byRepository.has(root.externalId) ||
      teardown.byRepository.has(root.externalId))
  )
    return 'setup-unsupported';
  const childIdOf = new Map(
    [...byChildId].map(([id, row]) => [row.externalId, id]),
  );
  return {
    repositories: rows.map((row) => ({
      row,
      preferredId: childIdOf.get(row.externalId) ?? preferredIdOf(row.repoName),
      setupCommands: setup.byRepository.get(row.externalId) ?? [],
      teardownCommands: teardown.byRepository.get(row.externalId) ?? [],
    })),
    commandOrders: [setup.order, teardown.order],
  };
}

/** A combination: its frozen snapshot, row for row. */
function readCompositionSource(
  source: CloudWorkspaceCompositionSource,
  rows: readonly CloudWorkspaceCompositionSourceRepository[],
): SourceReading | null {
  const snapshot = parseCloudWorkspaceCompositionSnapshot(
    source.compositionSnapshot,
  );
  if (
    snapshot === null ||
    snapshot.repositories.length !== rows.length ||
    snapshot.repositories.some(
      (repository, index) =>
        rows[index].providerRepoId !== repository.providerRepoId ||
        rows[index].subdirectoryName !==
          cloudChildRepositorySubdirectory(repository.id),
    )
  ) {
    return null;
  }
  const repositories = snapshot.repositories.map((repository, index) => ({
    row: rows[index],
    preferredId: repository.id,
    setupCommands: repository.setupCommands,
    teardownCommands: repository.teardownCommands,
  }));
  return {
    repositories,
    commandOrders: (['setupCommands', 'teardownCommands'] as const).map(
      (list) =>
        repositories.flatMap((repository) =>
          repository[list].map(() => identityKey(repository.row)),
        ),
    ),
  };
}

function readSource(
  source: CloudWorkspaceCompositionSource,
): SourceReading | 'setup-unsupported' | null {
  const rows = [...source.repositories].sort(
    (left, right) => left.ordinal - right.ordinal,
  );
  if (rows.some((row) => row.host.toLowerCase() !== GITHUB_HOST)) return null;
  return source.repositorySourceKind === 'COMPOSITION'
    ? readCompositionSource(source, rows)
    : readManifestSource(source, rows);
}

function sameCommands(
  left: readonly FrozenCommand[],
  right: readonly FrozenCommand[],
): boolean {
  return stableStringify(left) === stableStringify(right);
}

interface PlannedRepository {
  readonly key: string;
  readonly sourceWorkspaceExternalId: string;
  readonly item: SourceRepositoryCommands;
  setupCommands: readonly FrozenCommand[];
  teardownCommands: readonly FrozenCommand[];
}

function refused(
  reason: CloudWorkspaceCompositionRefusal,
): CloudWorkspaceCompositionPlan {
  return { ok: false, reason };
}

function hasCommands(repository: {
  readonly setupCommands: readonly FrozenCommand[];
  readonly teardownCommands: readonly FrozenCommand[];
}): boolean {
  return (
    repository.setupCommands.length > 0 ||
    repository.teardownCommands.length > 0
  );
}

/**
 * One repository selected again from another project: one frozen command
 * set, never two. False when both carry different commands.
 */
function mergeCommands(
  existing: PlannedRepository,
  item: SourceRepositoryCommands,
): boolean {
  if (!hasCommands(item)) return true;
  if (!hasCommands(existing)) {
    existing.setupCommands = item.setupCommands;
    existing.teardownCommands = item.teardownCommands;
    return true;
  }
  return (
    sameCommands(existing.setupCommands, item.setupCommands) &&
    sameCommands(existing.teardownCommands, item.teardownCommands)
  );
}

/** Adds one project's new repositories; false on conflicting commands. */
function addRepositories(
  sourceWorkspaceExternalId: string,
  reading: SourceReading,
  planned: PlannedRepository[],
  byKey: Map<string, PlannedRepository>,
): boolean {
  for (const item of reading.repositories) {
    const key = identityKey(item.row);
    const existing = byKey.get(key);
    if (existing !== undefined) {
      if (!mergeCommands(existing, item)) return false;
      continue;
    }
    const entry: PlannedRepository = {
      key,
      sourceWorkspaceExternalId,
      item,
      setupCommands: item.setupCommands,
      teardownCommands: item.teardownCommands,
    };
    byKey.set(key, entry);
    planned.push(entry);
  }
  return true;
}

/** Each project's repositories in request order, deduped by identity. */
function collectRepositories(
  projects: readonly CloudWorkspaceCompositionSource[],
):
  | {
      readonly ok: true;
      readonly planned: readonly PlannedRepository[];
      readonly sourceCount: number;
      readonly commandOrders: readonly (readonly string[])[];
    }
  | { readonly ok: false; readonly reason: CloudWorkspaceCompositionRefusal } {
  const planned: PlannedRepository[] = [];
  const byKey = new Map<string, PlannedRepository>();
  const commandOrders: (readonly string[])[] = [];
  let sourceCount = 0;
  for (const [index, project] of projects.entries()) {
    const reading = readSource(project);
    if (reading === null) {
      return {
        ok: false,
        reason: index === 0 ? 'source-invalid' : 'selection-invalid',
      };
    }
    if (reading === 'setup-unsupported') return { ok: false, reason: reading };
    if (!addRepositories(project.externalId, reading, planned, byKey)) {
      return { ok: false, reason: 'setup-unsupported' };
    }
    commandOrders.push(...reading.commandOrders);
    if (index === 0) sourceCount = planned.length;
  }
  return { ok: true, planned, sourceCount, commandOrders };
}

/**
 * Setup repositories retain their relative order, followed by the rest as
 * collected. Null when command order cannot be kept as frozen.
 */
function orderRepositories(
  planned: readonly PlannedRepository[],
  commandOrders: readonly (readonly string[])[],
): readonly PlannedRepository[] | null {
  const withSetup = planned.filter((entry) => entry.setupCommands.length > 0);
  const ordered = [
    ...withSetup,
    ...planned.filter((entry) => entry.setupCommands.length === 0),
  ];
  // Core runs mounts in order: each project's commands must keep theirs.
  const position = new Map(ordered.map((entry, index) => [entry.key, index]));
  const at = (key: string): number => position.get(key) ?? 0;
  const keepsOrder = commandOrders.every((order) =>
    order.every((key, index) => index === 0 || at(order[index - 1]) <= at(key)),
  );
  return keepsOrder && teardownFitsCore(ordered) ? ordered : null;
}

/**
 * The frozen snapshot a destination for `source` plus `selected` is cut
 * from, or why there is none. Deterministic: equal inputs give equal
 * layouts, and equal layouts equal compatibility keys.
 */
export function planCloudWorkspaceComposition(input: {
  readonly reservationKey: string;
  readonly source: CloudWorkspaceCompositionSource;
  readonly selected: readonly CloudWorkspaceCompositionSource[];
}): CloudWorkspaceCompositionPlan {
  const collected = collectRepositories([input.source, ...input.selected]);
  if (!collected.ok) return refused(collected.reason);
  const { planned } = collected;
  if (planned.length === collected.sourceCount) {
    return refused('no-new-repository');
  }
  if (planned.length > MAX_COMPOSITION_REPOSITORIES) {
    return refused('too-many-repositories');
  }
  const ordered = orderRepositories(planned, collected.commandOrders);
  if (ordered === null) return refused('setup-unsupported');
  const taken = new Set<string>();
  const candidate: unknown = {
    version: 1,
    repositories: ordered.map((entry) => {
      const id = uniqueId(entry.item.preferredId, taken);
      taken.add(id);
      const { row } = entry.item;
      return {
        id,
        provider: 'GITHUB',
        host: GITHUB_HOST,
        providerRepoId: row.providerRepoId,
        ownerLogin: row.ownerLogin,
        repoName: row.repoName,
        defaultBranch: row.defaultBranch,
        sourceWorkspaceExternalId: entry.sourceWorkspaceExternalId,
        sourceRepositoryExternalId: row.externalId,
        setupCommands: entry.setupCommands,
        teardownCommands: entry.teardownCommands,
      };
    }),
    lineage: {
      reservationKey: input.reservationKey,
      sourceWorkspaceExternalId: input.source.externalId,
      selectedWorkspaceExternalIds: input.selected.map(
        (project) => project.externalId,
      ),
    },
  };
  const snapshot = parseCloudWorkspaceCompositionSnapshot(candidate);
  // Every stored row is already a valid identity: anything else is a bug.
  if (snapshot === null) throw new Error('Composition snapshot is invalid');
  return { ok: true, snapshot };
}

// ---------------------------------------------------------------------------
// Fresh authorization
// ---------------------------------------------------------------------------

/** The user's own GitHub token and REG-3020's current generation. */
class CompositionAuthority implements CloudRepositoryGitHubRun {
  constructor(
    private readonly deps: CloudWorkspaceCompositionDependencies,
    private readonly userId: number,
    readonly access: GitHubCloudAccess,
  ) {}

  async github<T>(
    call: (port: CloudRepositoryGitHubPort, token: string) => Promise<T>,
    context: GitHubCallContext = 'repository',
  ): Promise<T> {
    try {
      return await call(this.deps.github, this.access.accessToken);
    } catch (error) {
      throw translateGitHubError(error, context);
    }
  }

  async target(installationId: string): Promise<string> {
    const target = await this.deps.connection.requireGitHubCloudTarget(
      this.userId,
      installationId,
      this.access.generation,
    );
    return target.coreProjectSourceId;
  }
}

/**
 * Fresh authorization of repositories projects already store, with the
 * user's own token: each is still the same repository, writable, and
 * covered by a current, adopted installation target. Answers the GitHub
 * connection generation it was proven at; throws the typed failure.
 */
export async function reauthorizeStoredRepositories(
  deps: CloudWorkspaceCompositionDependencies,
  userId: number,
  repositories: readonly CloudStoredRepositoryAccess[],
): Promise<number> {
  const authority = new CompositionAuthority(
    deps,
    userId,
    await deps.connection.requireGitHubCloudAccess(userId),
  );
  try {
    await reverifyStoredRepositories(authority, repositories);
  } catch (error) {
    // As the create path does: a 401 is reported with the token's generation.
    if (error instanceof GitHubCredentialRejected) {
      await deps.connection.markGitHubCloudNeedsReauth(
        userId,
        authority.access.generation,
        'github-401',
      );
    }
    throw error;
  }
  return authority.access.generation;
}

// ---------------------------------------------------------------------------
// Destination resolution
// ---------------------------------------------------------------------------

export interface CloudWorkspaceCompositionDependencies {
  readonly github: CloudRepositoryGitHubPort;
  readonly connection: Pick<
    CloudRepositoryConnectionPort,
    | 'requireGitHubCloudAccess'
    | 'requireGitHubCloudTarget'
    | 'markGitHubCloudNeedsReauth'
  >;
  readonly core: CloudRepositoryCorePort;
  readonly now: () => Date;
}

export interface CloudWorkspaceCompositionRequest {
  readonly userId: number;
  /** The combine's operation id: one reservation per key, ever. */
  readonly reservationKey: string;
  /** The project of the worktree being combined. */
  readonly sourceWorkspaceExternalId: string;
  /** In request order; 1 to 8, distinct, never the source. */
  readonly selectedWorkspaceExternalIds: readonly string[];
}

export type CloudWorkspaceCompositionDisposition =
  | 'reused-permanent'
  | 'reused-temporary'
  | 'reserved'
  /** The reservation key's own earlier destination; nothing was read. */
  | 'replayed';

export type CloudWorkspaceCompositionResolution =
  | {
      readonly kind: 'refused';
      readonly reason: CloudWorkspaceCompositionRefusal;
    }
  | {
      readonly kind: 'destination';
      readonly disposition: CloudWorkspaceCompositionDisposition;
      readonly workspaceExternalId: string;
      readonly temporary: boolean;
      /** PENDING until `provisionCompositionDestination` publishes READY. */
      readonly provisioningState: RepositoryProvisioningState;
      readonly compatibilityKey: string;
      /**
       * The GitHub connection generation every repository was authorized
       * at; null for a replay, which reads nothing.
       */
      readonly authorizationGeneration: number | null;
    };

const REPOSITORY_SELECT = {
  externalId: true,
  ordinal: true,
  provider: true,
  host: true,
  ownerLogin: true,
  repoName: true,
  providerRepoId: true,
  defaultBranch: true,
  subdirectoryName: true,
  installationId: true,
  coreProjectSourceId: true,
  coreProjectId: true,
  description: true,
  visibility: true,
  providerUpdatedAt: true,
} as const satisfies Prisma.CloudWorkspaceRepositorySelect;

const PROJECT_SELECT = {
  id: true,
  externalId: true,
  accountId: true,
  ownerOrganizationId: true,
  name: true,
  executionKind: true,
  repositorySourceKind: true,
  repositoryProvisioningState: true,
  archivedAt: true,
  purgedAt: true,
  temporary: true,
  repositoryManifestSnapshot: true,
  compositionSnapshot: true,
  compositionCompatibilityKey: true,
  defaultAgentInstructions: true,
  defaultPluginSelections: true,
  defaultPluginSelectionsRevision: true,
  mcpScopeFills: true,
  defaultModelDefinitionId: true,
  egressAllowedHosts: true,
  hostModeEnabled: true,
  hostPorts: true,
  starterPrompts: true,
  startPage: true,
  repositories: { select: REPOSITORY_SELECT, orderBy: { ordinal: 'asc' } },
} as const satisfies Prisma.CloudWorkspaceSelect;

type ProjectRow = Prisma.CloudWorkspaceGetPayload<{
  select: typeof PROJECT_SELECT;
}>;

function isCanonicalUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

function configurationOf(
  project: CloudWorkspaceCompositionConfiguration,
): CloudWorkspaceCompositionConfiguration {
  return {
    defaultAgentInstructions: project.defaultAgentInstructions,
    defaultPluginSelections: project.defaultPluginSelections,
    defaultModelDefinitionId: project.defaultModelDefinitionId,
    egressAllowedHosts: project.egressAllowedHosts,
    hostModeEnabled: project.hostModeEnabled,
    hostPorts: project.hostPorts,
  };
}

/** A READY, active repository project whose repositories are all mounted. */
function isCombinable(project: ProjectRow | undefined): project is ProjectRow {
  return (
    project !== undefined &&
    project.executionKind === 'REPOSITORY' &&
    project.repositoryProvisioningState === 'READY' &&
    project.archivedAt === null &&
    project.purgedAt === null &&
    project.repositories.length > 0 &&
    project.repositories.every(
      (repository) =>
        repository.provider === 'GITHUB' && repository.coreProjectId !== null,
    )
  );
}

function sameLineage(
  snapshot: CloudWorkspaceCompositionSnapshotV1 | null,
  request: CloudWorkspaceCompositionRequest,
): boolean {
  return (
    snapshot !== null &&
    snapshot.lineage.sourceWorkspaceExternalId ===
      request.sourceWorkspaceExternalId &&
    stableStringify(snapshot.lineage.selectedWorkspaceExternalIds) ===
      stableStringify(request.selectedWorkspaceExternalIds)
  );
}

async function readReservation(
  client: Prisma.TransactionClient,
  accountId: number,
  request: CloudWorkspaceCompositionRequest,
): Promise<CloudWorkspaceCompositionResolution | null> {
  const row = await client.cloudWorkspace.findUnique({
    where: {
      accountId_compositionReservationKey: {
        accountId,
        compositionReservationKey: request.reservationKey,
      },
    },
    select: PROJECT_SELECT,
  });
  if (row === null) return null;
  if (
    !sameLineage(
      parseCloudWorkspaceCompositionSnapshot(row.compositionSnapshot),
      request,
    )
  ) {
    return { kind: 'refused', reason: 'idempotency-conflict' };
  }
  return destinationOf(row, 'replayed', null);
}

function destinationOf(
  row: ProjectRow,
  disposition: CloudWorkspaceCompositionDisposition,
  authorizationGeneration: number | null,
): CloudWorkspaceCompositionResolution {
  if (
    row.repositoryProvisioningState === null ||
    row.compositionCompatibilityKey === null
  ) {
    throw new Error('Composition destination is not a combination');
  }
  return {
    kind: 'destination',
    disposition,
    workspaceExternalId: row.externalId,
    temporary: row.temporary,
    provisioningState: row.repositoryProvisioningState,
    compatibilityKey: row.compositionCompatibilityKey,
    authorizationGeneration,
  };
}

/** Plain JSON for a write, or nothing for a null column. */
function jsonColumn(
  value: Prisma.JsonValue | null,
): Prisma.InputJsonValue | undefined {
  if (value === null) return undefined;
  const copy: Prisma.InputJsonValue = JSON.parse(JSON.stringify(value));
  return copy;
}

function destinationName(projects: readonly ProjectRow[]): string {
  const name = projects.map((project) => project.name).join(' + ');
  return name.length <= NAME_MAX_LENGTH
    ? name
    : `${name.slice(0, NAME_MAX_LENGTH - 1)}…`;
}

/**
 * A combined project's compatibility key from its frozen snapshot and its
 * live settings: what reusing it, or a combine's COMMIT into it, must still
 * match. Null when the snapshot is unreadable.
 */
export function liveCompositionCompatibilityKey(
  project: CloudWorkspaceCompositionConfiguration & {
    readonly accountId: number;
    readonly ownerOrganizationId: number | null;
    readonly compositionSnapshot: Prisma.JsonValue | null;
  },
): string | null {
  const snapshot = parseCloudWorkspaceCompositionSnapshot(
    project.compositionSnapshot,
  );
  if (snapshot === null) return null;
  return cloudWorkspaceCompatibilityKey({
    accountId: project.accountId,
    ownerOrganizationId: project.ownerOrganizationId,
    repositories: snapshot.repositories,
    configuration: configurationOf(project),
  });
}

/** Whether `candidate`'s repositories carry the freshly authorized bindings. */
function sameBindings(
  candidate: ProjectRow,
  snapshot: CloudWorkspaceCompositionSnapshotV1,
  rows: ReadonlyMap<string, ProjectRow['repositories'][number]>,
): boolean {
  return snapshot.repositories.every((repository, ordinal) => {
    const fresh = rows.get(repository.sourceRepositoryExternalId);
    const stored = candidate.repositories[ordinal];
    return (
      fresh !== undefined &&
      stored?.providerRepoId === fresh.providerRepoId &&
      stored.installationId === fresh.installationId &&
      stored.coreProjectSourceId === fresh.coreProjectSourceId
    );
  });
}

/**
 * Inside the account lock: the best compatible destination, else a fresh
 * temporary one. A permanent candidate must be READY; a temporary one may
 * still be PENDING (an equivalent reservation is provisioning it).
 */
async function chooseOrReserve(
  tx: Prisma.TransactionClient,
  input: {
    readonly now: Date;
    readonly request: CloudWorkspaceCompositionRequest;
    readonly source: ProjectRow;
    readonly selected: readonly ProjectRow[];
    readonly snapshot: CloudWorkspaceCompositionSnapshotV1;
    readonly rows: ReadonlyMap<string, ProjectRow['repositories'][number]>;
    readonly generation: number;
  },
): Promise<CloudWorkspaceCompositionResolution> {
  const { source, snapshot } = input;
  const compatibilityKey = cloudWorkspaceCompatibilityKey({
    accountId: source.accountId,
    ownerOrganizationId: source.ownerOrganizationId,
    repositories: snapshot.repositories,
    configuration: configurationOf(source),
  });
  // shortcut: permanent MANIFEST projects never match (layout differs), revisit with Desktop parity follow-up
  const candidates = await tx.cloudWorkspace.findMany({
    where: {
      accountId: source.accountId,
      ownerOrganizationId: source.ownerOrganizationId,
      executionKind: 'REPOSITORY',
      repositorySourceKind: 'COMPOSITION',
      compositionCompatibilityKey: compatibilityKey,
      archivedAt: null,
      purgedAt: null,
      repositoryProvisioningState: { in: ['READY', 'PENDING'] },
    },
    orderBy: [{ temporary: 'asc' }, { id: 'asc' }],
    select: PROJECT_SELECT,
  });
  for (const candidate of candidates) {
    if (
      !candidate.temporary &&
      candidate.repositoryProvisioningState !== 'READY'
    ) {
      continue;
    }
    // The stored key is a hint: its live configuration must still match,
    // and so must each repository's GitHub binding (READY ones are never
    // re-provisioned, so a stale installation or Core source would stay).
    if (
      liveCompositionCompatibilityKey(candidate) === compatibilityKey &&
      sameBindings(candidate, snapshot, input.rows)
    ) {
      return destinationOf(
        candidate,
        candidate.temporary ? 'reused-temporary' : 'reused-permanent',
        input.generation,
      );
    }
  }
  const created = await tx.cloudWorkspace.create({
    data: {
      accountId: source.accountId,
      ownerOrganizationId: source.ownerOrganizationId,
      name: destinationName([source, ...input.selected]),
      executionKind: 'REPOSITORY',
      repositoryProvisioningState: 'PENDING',
      repositorySourceKind: 'COMPOSITION',
      temporary: true,
      compositionSnapshot: snapshot,
      compositionHash: hashCloudWorkspaceComposition(snapshot),
      compositionCompatibilityKey: compatibilityKey,
      compositionReservationKey: input.request.reservationKey,
      // The source's effective configuration, so chats keep theirs. Never
      // an environment, secret or install of any project.
      defaultAgentInstructions: source.defaultAgentInstructions,
      defaultPluginSelections: jsonColumn(source.defaultPluginSelections),
      // Web audit §5d: a moved chat's applied revision remaps from here.
      defaultPluginSelectionsRevision: Math.max(
        source.defaultPluginSelectionsRevision,
        1,
      ),
      // Which of those defaults "All projects" added (CAN-7661).
      mcpScopeFills: jsonColumn(source.mcpScopeFills),
      defaultModelDefinitionId: source.defaultModelDefinitionId,
      egressAllowedHosts: source.egressAllowedHosts,
      hostModeEnabled: source.hostModeEnabled,
      hostPorts: source.hostPorts,
      starterPrompts: jsonColumn(source.starterPrompts),
      startPage: jsonColumn(source.startPage),
      repositories: {
        create: snapshot.repositories.map((repository, ordinal) => {
          const row = input.rows.get(repository.sourceRepositoryExternalId);
          if (row === undefined) throw new Error('Planned row vanished');
          return {
            provider: row.provider,
            host: GITHUB_HOST,
            ownerLogin: row.ownerLogin,
            repoName: row.repoName,
            providerRepoId: row.providerRepoId,
            defaultBranch: row.defaultBranch,
            ordinal,
            verificationState: 'VERIFIED',
            verifiedAt: input.now,
            description: row.description,
            visibility: row.visibility,
            providerUpdatedAt: row.providerUpdatedAt,
            installationId: row.installationId,
            coreProjectSourceId: row.coreProjectSourceId,
            subdirectoryName: cloudChildRepositorySubdirectory(repository.id),
            // The same Core project the source mounts (keyed by source and
            // name in Core); only the template and its mounts are new.
            coreProjectId: row.coreProjectId,
          };
        }),
      },
    },
    select: PROJECT_SELECT,
  });
  return destinationOf(created, 'reserved', input.generation);
}

/**
 * The destination project for combining the source project's worktree with
 * `selectedWorkspaceExternalIds`: a compatible permanent combination, else a
 * compatible temporary one, else a freshly reserved temporary project
 * (PENDING; provision it with {@link provisionCompositionDestination}). The
 * same reservation key always answers the destination it reserved. Throws
 * the typed GitHub/repository failure when the user may no longer use a
 * repository.
 */
export async function resolveCompositionDestination(
  deps: CloudWorkspaceCompositionDependencies,
  request: CloudWorkspaceCompositionRequest,
): Promise<CloudWorkspaceCompositionResolution> {
  const selection = request.selectedWorkspaceExternalIds;
  if (
    !isCanonicalUuid(request.reservationKey) ||
    !isCanonicalUuid(request.sourceWorkspaceExternalId) ||
    selection.length === 0 ||
    selection.length > MAX_SELECTED_PROJECTS ||
    !selection.every(isCanonicalUuid) ||
    new Set(selection).size !== selection.length ||
    selection.includes(request.sourceWorkspaceExternalId)
  ) {
    return { kind: 'refused', reason: 'selection-invalid' };
  }
  const account = await prisma.cloudAccount.findUnique({
    where: { userId: request.userId },
    select: { id: true },
  });
  if (account === null) return { kind: 'refused', reason: 'source-invalid' };
  // Replay before any GitHub read, as every durable create does.
  const replay = await readReservation(prisma, account.id, request);
  if (replay !== null) return replay;

  const projects = await prisma.cloudWorkspace.findMany({
    where: {
      accountId: account.id,
      externalId: { in: [request.sourceWorkspaceExternalId, ...selection] },
    },
    select: PROJECT_SELECT,
  });
  const byId = new Map(
    projects.map((project) => [project.externalId, project]),
  );
  const source = byId.get(request.sourceWorkspaceExternalId);
  if (!isCombinable(source))
    return { kind: 'refused', reason: 'source-invalid' };
  const selected: ProjectRow[] = [];
  for (const externalId of selection) {
    const project = byId.get(externalId);
    if (
      !isCombinable(project) ||
      project.ownerOrganizationId !== source.ownerOrganizationId
    ) {
      return { kind: 'refused', reason: 'selection-invalid' };
    }
    selected.push(project);
  }
  const plan = planCloudWorkspaceComposition({
    reservationKey: request.reservationKey,
    source,
    selected,
  });
  if (!plan.ok) return { kind: 'refused', reason: plan.reason };

  const rows = new Map(
    [source, ...selected].flatMap((project) =>
      project.repositories.map((row) => [row.externalId, row] as const),
    ),
  );
  const generation = await reauthorizeStoredRepositories(
    deps,
    request.userId,
    plan.snapshot.repositories.map((repository) => {
      const row = rows.get(repository.sourceRepositoryExternalId);
      if (row === undefined) throw new Error('Planned row vanished');
      return row;
    }),
  );

  const lockKey = `cloud-workspace-composition:${account.id}`;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const raced = await readReservation(tx, account.id, request);
    if (raced !== null) return raced;
    // Live membership of the live owner organization, re-checked under the
    // lock as a repository project's insert does (REG-3091).
    if (
      source.ownerOrganizationId !== null &&
      (await liveOrganizationMembershipId(tx, request.userId, {
        id: source.ownerOrganizationId,
      })) === null
    ) {
      return { kind: 'refused', reason: 'owner-unavailable' };
    }
    return chooseOrReserve(tx, {
      now: deps.now(),
      request,
      source,
      selected,
      snapshot: plan.snapshot,
      rows,
      generation,
    });
  });
}

// ---------------------------------------------------------------------------
// Provisioning
// ---------------------------------------------------------------------------

const PROVISIONING_SELECT = {
  id: true,
  externalId: true,
  executionKind: true,
  repositorySourceKind: true,
  repositoryProvisioningState: true,
  archivedAt: true,
  purgedAt: true,
  coreSandboxTemplateId: true,
  sandboxTemplateRevision: true,
  compositionSnapshot: true,
  compositionHash: true,
  account: {
    select: { coreContextAccountId: true, coreBillingProfileId: true },
  },
  repositories: {
    orderBy: { ordinal: 'asc' },
    select: {
      ordinal: true,
      providerRepoId: true,
      ownerLogin: true,
      repoName: true,
      subdirectoryName: true,
      installationId: true,
      coreProjectSourceId: true,
      coreProjectId: true,
      coreMountId: true,
    },
  },
} as const satisfies Prisma.CloudWorkspaceSelect;

type ProvisioningRow = Prisma.CloudWorkspaceGetPayload<{
  select: typeof PROVISIONING_SELECT;
}>;

function isLiveComposition(
  row: ProvisioningRow | null,
): row is ProvisioningRow {
  return (
    row !== null &&
    row.executionKind === 'REPOSITORY' &&
    row.repositorySourceKind === 'COMPOSITION' &&
    row.archivedAt === null &&
    row.purgedAt === null
  );
}

function templateConflict(): Error {
  return repositoryFailure('cloud-repository-template-conflict');
}

/** Set once: the stored id, or the new one when none is stored. */
function setOnce(
  stored: string | null,
  next: string | undefined,
): string | null {
  if (next === undefined || stored === next) return stored;
  if (stored !== null) throw templateConflict();
  return next;
}

/**
 * A combined project's convergence run. No creation attempt exists, so the
 * fence is the project row: still a live, unpublished combination, under
 * the current GitHub generation, with every Core id set once.
 */
class CompositionProvisioningRun implements CoreConvergenceRun {
  readonly deps: { readonly core: CloudRepositoryCorePort };

  constructor(
    dependencies: CloudWorkspaceCompositionDependencies,
    private readonly authority: CompositionAuthority,
    private readonly workspaceId: number,
    readonly account: CloudRepositoryCoreAccount,
  ) {
    this.deps = { core: dependencies.core };
  }

  async keepAlive(): Promise<void> {
    // No lease to renew: every mutation is fenced by `checkpoint`.
  }

  async checkpoint(
    installationId: string,
    expectedSourceId: string | null,
  ): Promise<string> {
    const row = await prisma.cloudWorkspace.findUnique({
      where: { id: this.workspaceId },
      select: PROVISIONING_SELECT,
    });
    if (
      !isLiveComposition(row) ||
      row.repositoryProvisioningState === 'READY'
    ) {
      throw new CloudNotFoundError('workspace not found');
    }
    const sourceId = await this.authority.target(installationId);
    if (expectedSourceId !== null && sourceId !== expectedSourceId) {
      throw repositoryFailure('cloud-repository-identity-changed');
    }
    return sourceId;
  }

  async recordCoreResources(
    resources: CloudRepositoryCoreResources,
  ): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await lockCloudWorkspace(tx, this.workspaceId);
      const row = await tx.cloudWorkspace.findUnique({
        where: { id: this.workspaceId },
        select: PROVISIONING_SELECT,
      });
      if (!isLiveComposition(row)) {
        throw new CloudNotFoundError('workspace not found');
      }
      const template = setOnce(
        row.coreSandboxTemplateId,
        resources.coreSandboxTemplateId,
      );
      if (template !== row.coreSandboxTemplateId) {
        await tx.cloudWorkspace.update({
          where: { id: row.id },
          data: { coreSandboxTemplateId: template },
        });
      }
      for (const ids of resources.repositories) {
        const stored = row.repositories.find(
          (repository) => repository.ordinal === ids.ordinal,
        );
        if (stored === undefined) throw templateConflict();
        const project = setOnce(stored.coreProjectId, ids.coreProjectId);
        const mount = setOnce(stored.coreMountId, ids.coreMountId);
        if (project !== stored.coreProjectId || mount !== stored.coreMountId) {
          await tx.cloudWorkspaceRepository.updateMany({
            where: { cloudWorkspaceId: row.id, ordinal: ids.ordinal },
            data: { coreProjectId: project, coreMountId: mount },
          });
        }
      }
    });
  }
}

/** The stored rows must be exactly the frozen snapshot's, in order. */
function frozenRepositories(
  row: ProvisioningRow,
): readonly CloudWorkspaceCompositionRepositoryV1[] {
  const snapshot = parseCloudWorkspaceCompositionSnapshot(
    row.compositionSnapshot,
  );
  if (
    snapshot === null ||
    hashCloudWorkspaceComposition(snapshot) !== row.compositionHash ||
    snapshot.repositories.length !== row.repositories.length ||
    snapshot.repositories.some(
      (repository, index) =>
        row.repositories[index].ordinal !== index ||
        row.repositories[index].providerRepoId !== repository.providerRepoId ||
        row.repositories[index].subdirectoryName !==
          cloudChildRepositorySubdirectory(repository.id),
    )
  ) {
    throw new Error('Stored composition is incomplete');
  }
  return snapshot.repositories;
}

async function publishReady(workspaceId: number): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockCloudWorkspace(tx, workspaceId);
    const unmounted = await tx.cloudWorkspaceRepository.count({
      where: {
        cloudWorkspaceId: workspaceId,
        OR: [{ coreProjectId: null }, { coreMountId: null }],
      },
    });
    if (unmounted > 0)
      throw repositoryFailure('cloud-repository-provisioning-failed');
    const published = await tx.cloudWorkspace.updateMany({
      where: {
        id: workspaceId,
        repositorySourceKind: 'COMPOSITION',
        archivedAt: null,
        purgedAt: null,
        sandboxTemplateRevision: 0,
        coreSandboxTemplateId: { not: null },
        repositoryProvisioningState: { in: ['PENDING', 'FAILED'] },
      },
      data: {
        repositoryProvisioningState: 'READY',
        repositoryProvisioningErrorCode: null,
        sandboxTemplateRevision: 1,
      },
    });
    if (published.count !== 1) {
      throw new CloudNotFoundError('workspace not found');
    }
  });
}

/**
 * Converges a combined project's Core template from its frozen snapshot,
 * reusing each repository's existing Core project: one rootless revision-1
 * template, one mount per repository at `workspace/repos/<id>`, each with
 * its own frozen commands. Publishes READY and returns it; a READY project
 * answers at once. A typed failure is recorded as FAILED (a later call
 * retries) and rethrown. Never creates a sandbox, session or VM.
 */
export async function provisionCompositionDestination(
  deps: CloudWorkspaceCompositionDependencies,
  input: { readonly userId: number; readonly workspaceExternalId: string },
): Promise<RepositoryProvisioningState> {
  const row = await prisma.cloudWorkspace.findFirst({
    where: {
      externalId: input.workspaceExternalId,
      account: { userId: input.userId },
    },
    select: PROVISIONING_SELECT,
  });
  if (!isLiveComposition(row)) {
    throw new CloudNotFoundError('workspace not found');
  }
  if (row.repositoryProvisioningState === 'READY') return 'READY';
  const repositories = frozenRepositories(row);
  await prisma.cloudWorkspace.updateMany({
    where: { id: row.id, repositoryProvisioningState: 'FAILED' },
    data: {
      repositoryProvisioningState: 'PENDING',
      repositoryProvisioningErrorCode: null,
    },
  });
  const run = new CompositionProvisioningRun(
    deps,
    new CompositionAuthority(
      deps,
      input.userId,
      await deps.connection.requireGitHubCloudAccess(input.userId),
    ),
    row.id,
    row.account,
  );
  try {
    await convergeCoreResources(run, {
      workspaceExternalId: row.externalId,
      coreSandboxTemplateId: row.coreSandboxTemplateId,
      repositories: repositories.map((repository, ordinal) => {
        const stored = row.repositories[ordinal];
        return {
          ordinal,
          identity: stored,
          subdirectoryName: stored.subdirectoryName,
          coreProjectId: stored.coreProjectId,
          coreMountId: stored.coreMountId,
          setupCommands: repository.setupCommands,
          teardownCommands: repository.teardownCommands,
        };
      }),
    });
    await publishReady(row.id);
  } catch (error) {
    // A concurrent provisioner published READY first: its answer is ours.
    const current = await prisma.cloudWorkspace.findUnique({
      where: { id: row.id },
      select: { repositoryProvisioningState: true },
    });
    if (current?.repositoryProvisioningState === 'READY') return 'READY';
    if (isCloudRepositoryTypedFailure(error)) {
      await prisma.cloudWorkspace.updateMany({
        where: { id: row.id, repositoryProvisioningState: 'PENDING' },
        data: {
          repositoryProvisioningState: 'FAILED',
          repositoryProvisioningErrorCode: error.code,
        },
      });
    }
    throw error;
  }
  return 'READY';
}
