// ---------------------------------------------------------------------------
// Repository project provisioning (REG-3021): Core project, template, mount
// and command convergence. Server-only. A multi-repo project (REG-3023) has
// one Core project and one mount per repository row (the root, then each
// canopy.json child, `sortOrder` = ordinal) in its one template. Each row
// carries its own command lists: a manifest project gives the root the
// snapshot's composed commands and every child none; a combined
// (COMPOSITION) project gives each repository its frozen ones.
//
// Each resource is adopted when it already exists exactly as expected and
// created otherwise; its id is persisted under the fenced lease as soon as it
// is known, and a later run resumes from the stored ids. Core's mutations are
// not idempotent by request (a template name collision is an uncoded 500, a
// duplicate mount is 409 MOUNT_PATH_OVERLAP, a project is keyed by source and
// the repository's CURRENT fullName), so after any error from a mutation, a
// timeout included, the service re-reads once and adopts only an exact match:
// several calls may happen across ambiguous answers and crashes, but they
// converge on one durable project, template and mount. Nothing is deleted as
// compensation and nothing here creates a sandbox, session or VM.
// ---------------------------------------------------------------------------

import { CoreApiError } from '@/lib/agentic-core/core-facade';
import { isUuid } from '@/lib/uuid';
import type { CloudManifestCommand } from './cloud-manifest';
import {
  connectionFailure,
  repositoryFailure,
  type CloudRepositoryCoreAccount,
  type CloudRepositoryCorePort,
  type CloudRepositoryTypedFailure,
} from './cloud-repository-run';
import type {
  CloudRepositoryCoreResources,
  CloudRepositoryResolvedIdentity,
} from './cloud-repository-store';
import type {
  CloudCoreProject,
  CloudCoreProjectSourceRepository,
  CloudCoreSandboxTemplateCommand,
  CloudCoreSandboxTemplateDetail,
  CloudCoreSandboxTemplateMount,
  CloudCoreSandboxTemplateMountDetail,
} from './core-wire';

/** The runtime every repository template is created with (Core's default). */
const CLOUD_REPOSITORY_TEMPLATE_RUNTIME = 'node24';

/** The plaintext environment every repository template carries, exactly. */
const CLOUD_REPOSITORY_TEMPLATE_ENV: Readonly<Record<string, string>> =
  Object.freeze({ IS_UNSTOPPABLE_CLOUD_SANDBOX: '1' });

/** The first row: a manifest project's root, a combination's first repository. */
const ROOT_ORDINAL = 0;

/**
 * Revision 1 of a project's template, named deterministically so a lost
 * create is found again by name. Templates are immutable after READY; a later
 * layout must be a new, explicitly migrated revision.
 */
function cloudRepositoryTemplateName(workspaceExternalId: string): string {
  return `canopy-cloud-git:${workspaceExternalId}:r1`;
}

/** What convergence reads of a frozen repository identity. */
type RepositoryIdentity = Pick<
  CloudRepositoryResolvedIdentity,
  | 'installationId'
  | 'coreProjectSourceId'
  | 'providerRepoId'
  | 'ownerLogin'
  | 'repoName'
>;

/** One repository row, in ordinal order (`sortOrder` = ordinal). */
export interface CoreConvergenceRepository {
  readonly ordinal: number;
  readonly identity: RepositoryIdentity;
  /** The row's mount directory, mounted at `sortOrder` = ordinal. */
  readonly subdirectoryName: string;
  readonly coreProjectId: string | null;
  readonly coreMountId: string | null;
  /** This mount's exact command lists (empty lists included). */
  readonly setupCommands: readonly CloudManifestCommand[];
  readonly teardownCommands: readonly CloudManifestCommand[];
}

/** What one convergence pass works from: frozen rows and stored ids. */
export interface CoreConvergenceTarget {
  readonly workspaceExternalId: string;
  readonly coreSandboxTemplateId: string | null;
  /** Every row in ordinal order, ordinal 0 first. */
  readonly repositories: readonly CoreConvergenceRepository[];
}

/**
 * The run a convergence pass needs: Core, the tenancy, a fence before every
 * mutation (`checkpoint`, which also re-reads the installation's current
 * source) and set-once recording of every Core id. A creation run holds its
 * attempt's lease; a combined project's provisioning fences on its own row.
 */
export interface CoreConvergenceRun {
  readonly deps: { readonly core: CloudRepositoryCorePort };
  readonly account: CloudRepositoryCoreAccount;
  keepAlive(): Promise<void>;
  checkpoint(
    installationId: string,
    expectedSourceId: string | null,
  ): Promise<string>;
  recordCoreResources(resources: CloudRepositoryCoreResources): Promise<void>;
}

// ---------------------------------------------------------------------------
// Core failures
// ---------------------------------------------------------------------------

type CoreFailure =
  /** A 5xx, timeout or transport failure: the call may have taken effect. */
  | { readonly kind: 'unknown' }
  /** A 4xx: Core refused and changed nothing. */
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly code: string | undefined;
    };

type CoreOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: CoreFailure };

function classifyCoreFailure(error: unknown): CoreFailure {
  if (!(error instanceof CoreApiError)) return { kind: 'unknown' };
  if (error.status >= 500 || error.status === 408 || error.status === 429) {
    return { kind: 'unknown' };
  }
  return { kind: 'refused', status: error.status, code: error.code };
}

function provisioningFailed(): CloudRepositoryTypedFailure {
  return repositoryFailure('cloud-repository-provisioning-failed');
}

function templateConflict(): CloudRepositoryTypedFailure {
  return repositoryFailure('cloud-repository-template-conflict');
}

/** Core's installation/access refusals in the connection/repository vocabulary. */
function refusalFailure(
  failure: Extract<CoreFailure, { kind: 'refused' }>,
  notFound: () => CloudRepositoryTypedFailure,
): CloudRepositoryTypedFailure {
  if (failure.code === 'GITHUB_INSTALLATION_NOT_ACTIVE') {
    return connectionFailure('github-cloud-needs-install');
  }
  if (failure.code === 'GITHUB_REPOSITORY_NOT_ACCESSIBLE') {
    return repositoryFailure('cloud-repository-not-installed');
  }
  return failure.status === 404 ? notFound() : provisioningFailed();
}

function failureOf(
  failure: CoreFailure,
  notFound: () => CloudRepositoryTypedFailure,
): CloudRepositoryTypedFailure {
  return failure.kind === 'refused'
    ? refusalFailure(failure, notFound)
    : provisioningFailed();
}

/** A Core read; reads are repeated freely by a later retry. */
async function coreRead<T>(
  run: CoreConvergenceRun,
  read: (core: CloudRepositoryCorePort, accountId: string) => Promise<T>,
  notFound: () => CloudRepositoryTypedFailure,
): Promise<T> {
  await run.keepAlive();
  try {
    return await read(run.deps.core, run.account.coreContextAccountId);
  } catch (error) {
    throw failureOf(classifyCoreFailure(error), notFound);
  }
}

/**
 * A Core mutation, after the full fence and the target check of the
 * repository it is for (the root's for the template); never throws Core's
 * error.
 */
async function coreMutation<T>(
  run: CoreConvergenceRun,
  identity: RepositoryIdentity,
  mutate: (core: CloudRepositoryCorePort, accountId: string) => Promise<T>,
): Promise<CoreOutcome<T>> {
  await run.checkpoint(identity.installationId, identity.coreProjectSourceId);
  try {
    return {
      ok: true,
      value: await mutate(run.deps.core, run.account.coreContextAccountId),
    };
  } catch (error) {
    return { ok: false, failure: classifyCoreFailure(error) };
  }
}

async function record(
  run: CoreConvergenceRun,
  resources: CloudRepositoryCoreResources,
): Promise<void> {
  await run.recordCoreResources(resources);
}

function rootOf(target: CoreConvergenceTarget): CoreConvergenceRepository {
  const [root] = target.repositories;
  if (root?.ordinal !== ROOT_ORDINAL) {
    throw new Error('Convergence needs the root repository first');
  }
  return root;
}

// ---------------------------------------------------------------------------
// Project
// ---------------------------------------------------------------------------

function fullNameOf(identity: RepositoryIdentity): string {
  return `${identity.ownerLogin}/${identity.repoName}`;
}

async function findCoreRepository(
  run: CoreConvergenceRun,
  identity: RepositoryIdentity,
  refresh: boolean,
): Promise<CloudCoreProjectSourceRepository | undefined> {
  const listed = await coreRead(
    run,
    (core, accountId) =>
      core.listProjectSourceGithubRepositories(
        accountId,
        identity.coreProjectSourceId,
        refresh ? { refresh: true } : undefined,
      ),
    () => connectionFailure('github-cloud-needs-install'),
  );
  return listed.find(
    (repository) => repository.githubRepositoryId === identity.providerRepoId,
  );
}

/**
 * Core's view of the frozen repository, by GitHub's stable id (one refresh
 * when absent). Core keys projects by the CURRENT fullName, so a name that no
 * longer matches the frozen identity is never handed to the create.
 */
async function coreRepositoryFor(
  run: CoreConvergenceRun,
  identity: RepositoryIdentity,
): Promise<CloudCoreProjectSourceRepository> {
  const repository =
    (await findCoreRepository(run, identity, false)) ??
    (await findCoreRepository(run, identity, true));
  if (repository === undefined || repository.accessStatus !== 'ACTIVE') {
    throw repositoryFailure('cloud-repository-not-installed');
  }
  if (repository.fullName !== fullNameOf(identity)) {
    throw repositoryFailure('cloud-repository-identity-changed');
  }
  // The create route takes Core's repository UUID only; anything else is a
  // contract violation, never an ambiguous answer to recover from.
  if (!isUuid(repository.externalId)) {
    throw new Error('Core repository id is not a UUID');
  }
  return repository;
}

async function createProject(
  run: CoreConvergenceRun,
  identity: RepositoryIdentity,
): Promise<CoreOutcome<CloudCoreProject>> {
  const repository = await coreRepositoryFor(run, identity);
  return coreMutation(run, identity, (core, accountId) =>
    core.createProjectFromRepository(
      accountId,
      identity.coreProjectSourceId,
      repository.externalId,
      { name: identity.repoName },
    ),
  );
}

async function convergeProject(
  run: CoreConvergenceRun,
  row: CoreConvergenceRepository,
): Promise<string> {
  const { identity } = row;
  let created = await createProject(run, identity);
  if (!created.ok && created.failure.kind === 'unknown') {
    // One bounded re-read, then the idempotent create once more. It can only
    // answer the source + fullName project, and the re-read just confirmed
    // that fullName is still the frozen one.
    created = await createProject(run, identity);
  }
  if (!created.ok) {
    throw failureOf(created.failure, () =>
      repositoryFailure('cloud-repository-not-installed'),
    );
  }
  const project = created.value;
  if (
    project.githubRepositoryId !== identity.providerRepoId ||
    project.projectSourceId !== identity.coreProjectSourceId
  ) {
    throw repositoryFailure('cloud-repository-identity-changed');
  }
  await record(run, {
    repositories: [{ ordinal: row.ordinal, coreProjectId: project.externalId }],
  });
  return project.externalId;
}

// ---------------------------------------------------------------------------
// Template and mount validation
// ---------------------------------------------------------------------------

interface ExpectedMount {
  readonly projectId: string;
  readonly subdirectoryName: string;
  /** The row's ordinal. */
  readonly sortOrder: number;
  /** The stored mount, when one is; any id is acceptable before that. */
  readonly mountId: string | null;
}

function environmentMatches(
  env: Readonly<Record<string, unknown>> | null,
): boolean {
  if (env === null) return false;
  const expected = Object.entries(CLOUD_REPOSITORY_TEMPLATE_ENV);
  return (
    Object.keys(env).length === expected.length &&
    expected.every(([key, value]) => env[key] === value)
  );
}

function templateSettingsMatch(
  run: CoreConvergenceRun,
  target: CoreConvergenceTarget,
  templateId: string,
  detail: CloudCoreSandboxTemplateDetail,
): boolean {
  return (
    detail.externalId === templateId &&
    detail.name === cloudRepositoryTemplateName(target.workspaceExternalId) &&
    detail.billingProfileId === run.account.coreBillingProfileId &&
    detail.runtime === CLOUD_REPOSITORY_TEMPLATE_RUNTIME &&
    detail.persistent &&
    detail.isEnabled &&
    environmentMatches(detail.envPlaintext) &&
    detail.files.length === 0
  );
}

function isExpectedMount(
  mount: CloudCoreSandboxTemplateMount,
  expected: ExpectedMount,
): boolean {
  return (
    mount.projectId === expected.projectId &&
    mount.subdirectoryName === expected.subdirectoryName &&
    mount.sortOrder === expected.sortOrder &&
    mount.isEnabled &&
    mount.checkoutRef === null &&
    mount.checkoutBranch === null &&
    mount.checkoutDepth === null &&
    (expected.mountId === null || mount.externalId === expected.mountId)
  );
}

/**
 * Per expected mount, the template's mount that is exactly it, or null when
 * it has none yet (and none is stored). Every mount must be an expected one.
 * Any other account scope, name, runtime, billing profile, environment,
 * persistence, file (Core rejects files at or under a root project anyway)
 * or mount is a conflicting setup this project must not adopt.
 */
function inspectTemplate(
  run: CoreConvergenceRun,
  target: CoreConvergenceTarget,
  templateId: string,
  detail: CloudCoreSandboxTemplateDetail,
  expected: readonly ExpectedMount[],
): (CloudCoreSandboxTemplateMountDetail | null)[] {
  if (!templateSettingsMatch(run, target, templateId, detail)) {
    throw templateConflict();
  }
  const mounts: readonly CloudCoreSandboxTemplateMountDetail[] =
    detail.projects;
  const found = expected.map((wanted) => {
    const mount = mounts.find((candidate) =>
      isExpectedMount(candidate, wanted),
    );
    if (mount === undefined && wanted.mountId !== null) {
      throw templateConflict();
    }
    return mount ?? null;
  });
  // Expected mounts differ by directory, so each matches at most one mount.
  if (found.filter((mount) => mount !== null).length !== mounts.length) {
    throw templateConflict();
  }
  return found;
}

function readTemplate(
  run: CoreConvergenceRun,
  templateId: string,
): Promise<CloudCoreSandboxTemplateDetail> {
  return coreRead(
    run,
    (core, accountId) => core.getSandboxTemplate(accountId, templateId),
    // Gone, soft-deleted or another account's: never this project's template.
    templateConflict,
  );
}

// ---------------------------------------------------------------------------
// Template
// ---------------------------------------------------------------------------

async function findTemplateByName(
  run: CoreConvergenceRun,
  name: string,
): Promise<string | null> {
  const templates = await coreRead(
    run,
    (core, accountId) => core.listSandboxTemplates(accountId),
    provisioningFailed,
  );
  return (
    templates.find((template) => template.name === name)?.externalId ?? null
  );
}

async function createTemplate(
  run: CoreConvergenceRun,
  target: CoreConvergenceTarget,
  name: string,
): Promise<string> {
  const created = await coreMutation(
    run,
    rootOf(target).identity,
    (core, accountId) =>
      core.createSandboxTemplate(accountId, {
        name,
        contextAccountBillingProfileId: run.account.coreBillingProfileId,
        envPlaintext: CLOUD_REPOSITORY_TEMPLATE_ENV,
        persistent: true,
      }),
  );
  if (created.ok) {
    if (created.value.name !== name) throw templateConflict();
    return created.value.externalId;
  }
  const { failure } = created;
  if (failure.kind === 'refused' && failure.status !== 409) {
    throw refusalFailure(failure, provisioningFailed);
  }
  // A duplicate or an unknown outcome: one bounded re-read, never a second
  // create and never an invented revision.
  const found = await findTemplateByName(run, name);
  if (found !== null) return found;
  // Only Core's coded 409 says the name is taken. An uncoded 500 is how Core
  // answers a soft-deleted template's reserved name, but also a transient
  // failure; the two are indistinguishable, so it stays a failure Retry setup
  // is offered for and never strands the project as a conflict.
  throw failure.kind === 'refused' ? templateConflict() : provisioningFailed();
}

async function convergeTemplate(
  run: CoreConvergenceRun,
  target: CoreConvergenceTarget,
  expected: readonly ExpectedMount[],
): Promise<{
  readonly templateId: string;
  readonly mounts: readonly (CloudCoreSandboxTemplateMountDetail | null)[];
}> {
  const name = cloudRepositoryTemplateName(target.workspaceExternalId);
  const templateId =
    target.coreSandboxTemplateId ??
    (await findTemplateByName(run, name)) ??
    (await createTemplate(run, target, name));
  const mounts = inspectTemplate(
    run,
    target,
    templateId,
    await readTemplate(run, templateId),
    expected,
  );
  if (target.coreSandboxTemplateId === null) {
    await record(run, { coreSandboxTemplateId: templateId, repositories: [] });
  }
  return { templateId, mounts };
}

// ---------------------------------------------------------------------------
// Mount
// ---------------------------------------------------------------------------

/** Create mount `index` of `expected` (the others as known so far). */
async function createMount(
  run: CoreConvergenceRun,
  target: CoreConvergenceTarget,
  templateId: string,
  expected: readonly ExpectedMount[],
  index: number,
): Promise<string> {
  const wanted = expected[index];
  const created = await coreMutation(
    run,
    target.repositories[index].identity,
    (core, accountId) =>
      core.createSandboxTemplateProject(accountId, templateId, {
        contextAccountProjectId: wanted.projectId,
        subdirectoryName: wanted.subdirectoryName,
        sortOrder: wanted.sortOrder,
      }),
  );
  if (created.ok) {
    if (!isExpectedMount(created.value, wanted)) throw templateConflict();
    return created.value.externalId;
  }
  const { failure } = created;
  if (failure.kind === 'refused' && failure.status !== 409) {
    throw refusalFailure(failure, templateConflict);
  }
  // Overlap (even for an exact duplicate) or an unknown outcome: re-read and
  // adopt only an exact match.
  const mount = inspectTemplate(
    run,
    target,
    templateId,
    await readTemplate(run, templateId),
    expected,
  )[index];
  if (mount !== null) return mount.externalId;
  throw failure.kind === 'refused' ? templateConflict() : provisioningFailed();
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function commandsMatch(
  actual: readonly CloudCoreSandboxTemplateCommand[],
  expected: readonly CloudManifestCommand[],
): boolean {
  return (
    actual.length === expected.length &&
    expected.every((command, index) => {
      const stored = actual.at(index);
      return (
        stored !== undefined &&
        stored.sortOrder === index &&
        stored.command === command.command &&
        stored.timeoutMs === command.timeoutMs &&
        stored.continueOnError === command.continueOnError &&
        (stored.cwd ?? null) === (command.cwd ?? null)
      );
    })
  );
}

type CommandList = 'setup' | 'teardown';

/** A row's own command list. */
function commandsFor(
  row: CoreConvergenceRepository,
  list: CommandList,
): readonly CloudManifestCommand[] {
  return list === 'setup' ? row.setupCommands : row.teardownCommands;
}

function mountCommandsMatch(
  row: CoreConvergenceRepository,
  mount: CloudCoreSandboxTemplateMountDetail,
): { readonly setup: boolean; readonly teardown: boolean } {
  return {
    setup: commandsMatch(mount.setupCommands, commandsFor(row, 'setup')),
    teardown: commandsMatch(
      mount.teardownCommands,
      commandsFor(row, 'teardown'),
    ),
  };
}

async function replaceCommands(
  run: CoreConvergenceRun,
  row: CoreConvergenceRepository,
  location: { readonly templateId: string; readonly mountId: string },
  list: CommandList,
): Promise<void> {
  const commands = commandsFor(row, list);
  const replaced = await coreMutation(run, row.identity, (core, accountId) =>
    list === 'setup'
      ? core.replaceSandboxTemplateProjectSetupCommands(
          accountId,
          location.templateId,
          location.mountId,
          commands,
        )
      : core.replaceSandboxTemplateProjectTeardownCommands(
          accountId,
          location.templateId,
          location.mountId,
          commands,
        ),
  );
  // An unknown outcome is settled by the verification read that follows.
  if (!replaced.ok && replaced.failure.kind === 'refused') {
    throw refusalFailure(replaced.failure, templateConflict);
  }
}

// ---------------------------------------------------------------------------
// The pass
// ---------------------------------------------------------------------------

/**
 * Converge every row's Core project, the template (revision 1), every row's
 * mount and both of its frozen command lists (empty lists included), then
 * re-read the template and
 * verify every invariant. The caller publishes READY only after this
 * resolves.
 */
export async function convergeCoreResources(
  run: CoreConvergenceRun,
  target: CoreConvergenceTarget,
): Promise<void> {
  rootOf(target);
  const expected: ExpectedMount[] = [];
  for (const row of target.repositories) {
    expected.push({
      projectId: row.coreProjectId ?? (await convergeProject(run, row)),
      subdirectoryName: row.subdirectoryName,
      sortOrder: row.ordinal,
      mountId: row.coreMountId,
    });
  }
  const { templateId, mounts } = await convergeTemplate(run, target, expected);
  for (const [index, row] of target.repositories.entries()) {
    const mountId =
      mounts[index]?.externalId ??
      (await createMount(run, target, templateId, expected, index));
    if (row.coreMountId === null) {
      await record(run, {
        repositories: [{ ordinal: row.ordinal, coreMountId: mountId }],
      });
    }
    expected[index] = { ...expected[index], mountId };
  }

  const current = mounts.every((mount) => mount !== null)
    ? mounts
    : inspectTemplate(
        run,
        target,
        templateId,
        await readTemplate(run, templateId),
        expected,
      );
  for (const [index, row] of target.repositories.entries()) {
    const mount = current[index];
    if (mount === null) throw templateConflict();
    const location = { templateId, mountId: mount.externalId };
    const matches = mountCommandsMatch(row, mount);
    if (!matches.setup) {
      await replaceCommands(run, row, location, 'setup');
    }
    if (!matches.teardown) {
      await replaceCommands(run, row, location, 'teardown');
    }
  }

  const verified = inspectTemplate(
    run,
    target,
    templateId,
    await readTemplate(run, templateId),
    expected,
  );
  for (const [index, row] of target.repositories.entries()) {
    const mount = verified[index];
    const matches = mount === null ? null : mountCommandsMatch(row, mount);
    if (matches === null || !matches.setup || !matches.teardown) {
      throw provisioningFailed();
    }
  }
}
