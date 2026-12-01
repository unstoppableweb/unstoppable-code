// ---------------------------------------------------------------------------
// Repository project provisioning (REG-3021): the dependencies of the
// orchestration service and the context one lease-holding run shares between
// its GitHub resolution and Core convergence steps. Server-only.
//
// A run holds one fenced creation lease (A1). Before every external mutation
// it renews that lease under the full fence (consent, GitHub identity,
// authorization generation, lease token and expiry, workspace lifecycle) and
// re-reads the current installation target; between bounded provider reads it
// renews once the lease is half spent. A refused fence never becomes a
// generic error: it surfaces as `CloudRepositoryFenceStop` with the typed
// refusal, and the service decides whether to reacquire, replay or stop.
// ---------------------------------------------------------------------------

import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  GitHubApiError,
  type CreateUserRepositoryInput,
  type GitHubBranchHead,
  type GitHubRepositoryCreateResult,
  type GitHubUserInstallation,
  type GitHubUserInstallationRepositoryPage,
  type GitHubUserRepository,
} from '@/lib/github/app-client';
import type {
  GitHubCloudAccess,
  GitHubCloudConnectionService,
} from '@/lib/github/cloud-connection';
import {
  GitHubCloudConnectionError,
  isGitHubCloudConnectionError,
} from '@/lib/github/cloud-connection-errors';
import type {
  CloudChildManifestReadResult,
  CloudManifestMultiRepoReadResult,
  CloudManifestScriptOverrides,
} from './cloud-manifest';
import type { CloudRepositoryCreateRequest } from './cloud-repository-contracts';
import { CloudRepositoryError } from './cloud-repository-errors';
import {
  CLOUD_REPOSITORY_CREATION_LEASE_MS,
  type CloudRepositoryCreationLease,
  type CloudRepositoryFencedResult,
  type CloudRepositoryFenceRefusal,
  type CloudRepositoryStore,
} from './cloud-repository-store';
import type {
  OwnedRepositoryWorkspace,
  PersistedRepositoryWorkspace,
  RepositoryWorkspaceInsertInput,
} from './cloud-service';

// ---------------------------------------------------------------------------
// Dependencies (each a port, so tests inject in-memory worlds)
// ---------------------------------------------------------------------------

/** The user-token GitHub calls the service makes (A3 transport, A4 reader). */
export interface CloudRepositoryGitHubPort {
  listInstallations(token: string): Promise<readonly GitHubUserInstallation[]>;
  getRepository(
    token: string,
    owner: string,
    repo: string,
  ): Promise<GitHubUserRepository | null>;
  getRepositoryById(
    token: string,
    id: string,
  ): Promise<GitHubUserRepository | null>;
  listInstallationRepositories(
    token: string,
    installationId: string,
    options: { readonly page: number },
  ): Promise<GitHubUserInstallationRepositoryPage>;
  getBranchHead(
    token: string,
    owner: string,
    repo: string,
    branch: string,
  ): Promise<GitHubBranchHead | null>;
  /** With `multiRepo` (the creation switch), a multi-repo root is read. */
  readManifest(input: {
    readonly token: string;
    readonly owner: string;
    readonly repo: string;
    readonly commitSha: string;
    readonly multiRepo: boolean;
  }): Promise<CloudManifestMultiRepoReadResult>;
  /** A canopy.json child's own manifest (REG-3023). */
  readChildManifest(input: {
    readonly scriptOverrides: CloudManifestScriptOverrides;
    readonly token: string;
    readonly owner: string;
    readonly repo: string;
    readonly commitSha: string;
  }): Promise<CloudChildManifestReadResult>;
  createRepository(
    token: string,
    input: CreateUserRepositoryInput,
  ): Promise<GitHubRepositoryCreateResult>;
}

/** REG-3020's authorization gates; nothing else of the connection service. */
export type CloudRepositoryConnectionPort = Pick<
  GitHubCloudConnectionService,
  | 'requireGitHubCloudAccess'
  | 'requireGitHubCloudTarget'
  | 'markGitHubCloudNeedsReauth'
>;

/**
 * The Core calls repository provisioning may make. Deliberately no sandbox,
 * session or VM method: creation and retry never execute anything.
 */
export type CloudRepositoryCorePort = Pick<
  CoreFacade,
  | 'listProjectSourceGithubRepositories'
  | 'createProjectFromRepository'
  | 'listSandboxTemplates'
  | 'getSandboxTemplate'
  | 'createSandboxTemplate'
  | 'createSandboxTemplateProject'
  | 'replaceSandboxTemplateProjectSetupCommands'
  | 'replaceSandboxTemplateProjectTeardownCommands'
>;

/** The Core tenancy a repository project's resources live in. */
export interface CloudRepositoryCoreAccount {
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
}

/** A6's persistence and stored read, plus the account they require. */
export interface CloudRepositoryWorkspacePort {
  ensureAccount(userId: number): Promise<CloudRepositoryCoreAccount>;
  persist(
    lease: CloudRepositoryCreationLease,
    input: RepositoryWorkspaceInsertInput,
  ): Promise<CloudRepositoryFencedResult<PersistedRepositoryWorkspace>>;
  read(
    userId: number,
    workspaceExternalId: string,
  ): Promise<OwnedRepositoryWorkspace>;
  /**
   * The installation id of the owner organization's ACTIVE GitHub
   * connection, or null without one (REG-3091). Throws
   * `CloudOwnerOrganizationNotFoundError` for a non-member.
   */
  organizationInstallation(
    userId: number,
    organizationExternalId: string,
  ): Promise<string | null>;
  /**
   * Refuses a new project the owner organization may not take from this
   * member (REG-3091): `cloud-repository-org-unavailable` without Teams,
   * `cloud-repository-member-project-limit` at the member limit, and
   * `cloud-repository-org-copy-exists` when the member already has a copy of
   * `providerRepoId` there (null when it is not known before GitHub). Throws
   * `CloudOwnerOrganizationNotFoundError` for a non-member.
   */
  admitOrganizationProject(
    userId: number,
    organizationExternalId: string,
    workspaceExternalId: string,
    providerRepoId: string | null,
  ): Promise<void>;
}

/** The signed-in user a repository project is created for. */
export interface CloudRepositoryUser extends BrowserFeatureFlagUser {
  readonly id: number;
  readonly isAnonymous: boolean;
}

export interface CloudRepositoryServiceDependencies {
  readonly github: CloudRepositoryGitHubPort;
  readonly connection: CloudRepositoryConnectionPort;
  readonly core: CloudRepositoryCorePort;
  readonly store: CloudRepositoryStore;
  readonly workspaces: CloudRepositoryWorkspacePort;
  readonly now: () => Date;
}

// ---------------------------------------------------------------------------
// Typed stops and failures
// ---------------------------------------------------------------------------

/** A fenced call was refused: stop this run's work at once. */
export class CloudRepositoryFenceStop extends Error {
  readonly refusal: CloudRepositoryFenceRefusal;

  constructor(refusal: CloudRepositoryFenceRefusal) {
    super(`Cloud repository provisioning stopped: ${refusal}`);
    this.name = 'CloudRepositoryFenceStop';
    this.refusal = refusal;
  }
}

/**
 * GitHub answered 401 for the user's token. Serialized as the ordinary
 * `github-cloud-needs-reauth`; the service additionally reports it to
 * `markGitHubCloudNeedsReauth` with the generation the token was issued at,
 * after recording the failure (which needs the still-current generation).
 */
export class GitHubCredentialRejected extends GitHubCloudConnectionError {
  constructor() {
    super('github-cloud-needs-reauth');
    this.name = 'GitHubCredentialRejected';
  }
}

/** The typed failures a run may record and surface. */
export type CloudRepositoryTypedFailure =
  | CloudRepositoryError
  | GitHubCloudConnectionError;

export function isCloudRepositoryTypedFailure(
  error: unknown,
): error is CloudRepositoryTypedFailure {
  return (
    error instanceof CloudRepositoryError || isGitHubCloudConnectionError(error)
  );
}

export function repositoryFailure(
  code: CloudRepositoryError['code'],
): CloudRepositoryError {
  return new CloudRepositoryError(code);
}

export function connectionFailure(
  code: GitHubCloudConnectionError['code'],
): GitHubCloudConnectionError {
  return new GitHubCloudConnectionError(code);
}

/**
 * Run work about one canopy.json child repository (REG-3023): its typed
 * failure keeps its code and gains `repositoryFullName` (`owner/name`), so
 * the client can say which repository failed. A credential rejection and
 * every untyped error pass through unchanged.
 */
export async function namingRepository<T>(
  repositoryFullName: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CloudRepositoryError) {
      throw new CloudRepositoryError(error.code, {
        details: { ...error.details, repositoryFullName },
        retryAfterSeconds: error.retryAfterSeconds ?? undefined,
      });
    }
    if (
      isGitHubCloudConnectionError(error) &&
      !(error instanceof GitHubCredentialRejected)
    ) {
      throw new GitHubCloudConnectionError(error.code, { repositoryFullName });
    }
    throw error;
  }
}

/** Where a GitHub call failed, for the 403/404 meaning. */
export type GitHubCallContext = 'repository' | 'installation';

/**
 * GitHub errors by kind before status: 401 is a credential rejection; a
 * rate-limited 403/429 stays rate-limited; an ordinary 403 is forbidden (never
 * reauth); a lookup 404 is not-found; an installation listing's 403/404 means
 * the installation is not visible; anything else is GitHub being unavailable.
 * Non-GitHub errors pass through unchanged.
 */
export function translateGitHubError(
  error: unknown,
  context: GitHubCallContext,
): unknown {
  if (!(error instanceof GitHubApiError)) return error;
  switch (error.kind) {
    case 'unauthorized':
      return new GitHubCredentialRejected();
    case 'rate-limited':
      return connectionFailure('github-rate-limited');
    case 'forbidden':
      return context === 'installation'
        ? connectionFailure('github-cloud-installation-not-visible')
        : repositoryFailure('cloud-repository-forbidden');
    case 'not-found':
      return context === 'installation'
        ? connectionFailure('github-cloud-installation-not-visible')
        : repositoryFailure('cloud-repository-not-found');
    default:
      return connectionFailure('github-unavailable');
  }
}

// ---------------------------------------------------------------------------
// One lease-holding run
// ---------------------------------------------------------------------------

/** Renew once less than this much of the lease is left. */
const RENEW_BELOW_MS = CLOUD_REPOSITORY_CREATION_LEASE_MS / 2;

export class ProvisioningRun {
  readonly deps: CloudRepositoryServiceDependencies;
  readonly userId: number;
  readonly request: CloudRepositoryCreateRequest;
  readonly access: GitHubCloudAccess;
  readonly account: CloudRepositoryCoreAccount;
  private currentLease: CloudRepositoryCreationLease;
  /** The workspace row exists (failures then carry its id). */
  workspaceExists: boolean;

  constructor(input: {
    readonly deps: CloudRepositoryServiceDependencies;
    readonly userId: number;
    readonly request: CloudRepositoryCreateRequest;
    readonly access: GitHubCloudAccess;
    readonly account: CloudRepositoryCoreAccount;
    readonly lease: CloudRepositoryCreationLease;
    readonly workspaceExists: boolean;
  }) {
    this.deps = input.deps;
    this.userId = input.userId;
    this.request = input.request;
    this.access = input.access;
    this.account = input.account;
    this.currentLease = input.lease;
    this.workspaceExists = input.workspaceExists;
  }

  get lease(): CloudRepositoryCreationLease {
    return this.currentLease;
  }

  get token(): string {
    return this.access.accessToken;
  }

  /** The value of a fenced call, or a stop with its refusal. */
  async fenced<T>(work: Promise<CloudRepositoryFencedResult<T>>): Promise<T> {
    const result = await work;
    if (result.kind === 'refused') {
      throw new CloudRepositoryFenceStop(result.refusal);
    }
    return result.value;
  }

  /** Full fence check and a fresh 60 s lease. */
  async renew(): Promise<void> {
    this.currentLease = await this.fenced(
      this.deps.store.renewCreationLease(this.currentLease),
    );
  }

  /** Renew between bounded calls once half the lease is spent. */
  async keepAlive(): Promise<void> {
    const left =
      this.currentLease.expiresAt.getTime() - this.deps.now().getTime();
    if (left < RENEW_BELOW_MS) await this.renew();
  }

  /**
   * Before every external mutation: the full fence, then the installation
   * target as it is now. A frozen source that changed is a different
   * provisioning identity; a target refused for a newer generation means
   * authorization moved under us (reverify and reacquire).
   */
  async checkpoint(
    installationId: string,
    expectedSourceId: string | null,
  ): Promise<string> {
    await this.renew();
    const sourceId = await this.target(installationId);
    if (expectedSourceId !== null && sourceId !== expectedSourceId) {
      throw repositoryFailure('cloud-repository-identity-changed');
    }
    return sourceId;
  }

  /** The adopted Core source of an installation for this run's generation. */
  async target(installationId: string): Promise<string> {
    try {
      const target = await this.deps.connection.requireGitHubCloudTarget(
        this.userId,
        installationId,
        this.access.generation,
      );
      return target.coreProjectSourceId;
    } catch (error) {
      if (
        isGitHubCloudConnectionError(error) &&
        error.code === 'github-cloud-operation-superseded'
      ) {
        throw new CloudRepositoryFenceStop('authorization-superseded');
      }
      throw error;
    }
  }

  /** One bounded GitHub call with the user's token, translated by kind. */
  async github<T>(
    call: (port: CloudRepositoryGitHubPort, token: string) => Promise<T>,
    context: GitHubCallContext = 'repository',
  ): Promise<T> {
    await this.keepAlive();
    try {
      return await call(this.deps.github, this.token);
    } catch (error) {
      throw translateGitHubError(error, context);
    }
  }
}
