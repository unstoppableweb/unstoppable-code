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
  readManifest(input: {
    readonly token: string;
    readonly owner: string;
    readonly repo: string;
    readonly commitSha: string;
    readonly multiRepo: boolean;
  }): Promise<CloudManifestMultiRepoReadResult>;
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

export type CloudRepositoryConnectionPort = Pick<
  GitHubCloudConnectionService,
  | 'requireGitHubCloudAccess'
  | 'requireGitHubCloudTarget'
  | 'markGitHubCloudNeedsReauth'
>;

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

export interface CloudRepositoryCoreAccount {
  readonly coreContextAccountId: string;
  readonly coreBillingProfileId: string;
}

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
  organizationInstallation(
    userId: number,
    organizationExternalId: string,
  ): Promise<string | null>;
  admitOrganizationProject(
    userId: number,
    organizationExternalId: string,
    workspaceExternalId: string,
    providerRepoId: string | null,
  ): Promise<void>;
}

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

export class CloudRepositoryFenceStop extends Error {
  readonly refusal: CloudRepositoryFenceRefusal;

  constructor(refusal: CloudRepositoryFenceRefusal) {
    super(`Cloud repository provisioning stopped: ${refusal}`);
    this.name = 'CloudRepositoryFenceStop';
    this.refusal = refusal;
  }
}

export class GitHubCredentialRejected extends GitHubCloudConnectionError {
  constructor() {
    super('github-cloud-needs-reauth');
    this.name = 'GitHubCredentialRejected';
  }
}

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

export type GitHubCallContext = 'repository' | 'installation';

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

const RENEW_BELOW_MS = CLOUD_REPOSITORY_CREATION_LEASE_MS / 2;

export class ProvisioningRun {
  readonly deps: CloudRepositoryServiceDependencies;
  readonly userId: number;
  readonly request: CloudRepositoryCreateRequest;
  readonly access: GitHubCloudAccess;
  readonly account: CloudRepositoryCoreAccount;
  private currentLease: CloudRepositoryCreationLease;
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

  async fenced<T>(work: Promise<CloudRepositoryFencedResult<T>>): Promise<T> {
    const result = await work;
    if (result.kind === 'refused') {
      throw new CloudRepositoryFenceStop(result.refusal);
    }
    return result.value;
  }

  async renew(): Promise<void> {
    this.currentLease = await this.fenced(
      this.deps.store.renewCreationLease(this.currentLease),
    );
  }

  async keepAlive(): Promise<void> {
    const left =
      this.currentLease.expiresAt.getTime() - this.deps.now().getTime();
    if (left < RENEW_BELOW_MS) await this.renew();
  }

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
