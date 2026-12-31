import type { WorkspaceContextOrganizationRole } from '../workspace-context';
export * from './shared-multi-repo';

export function canManageOrganizationProjects(
  role: WorkspaceContextOrganizationRole,
): boolean {
  return role === 'OWNER' || role === 'ADMIN';
}

export function organizationProjectsPath(organizationId: string): string {
  return `/organization/${encodeURIComponent(organizationId)}/projects`;
}

export function organizationIntegrationsPath(organizationId: string): string {
  return `/organization/${encodeURIComponent(organizationId)}/settings?tab=integrations`;
}

export const ORG_REPOSITORY_OWNER_URL_MAX_LENGTH = 2048;

export interface OrgRepositoryOwnerMatch {
  kind: 'organization';
  organizationId: string;
  organizationName: string;
  projectId: string;
  projectName: string;
  repositoryName: string;
}

export type OrgRepositoryOwnerLookup =
  | { kind: 'none' }
  | OrgRepositoryOwnerMatch;

export function isOrgRepositoryOwnerLookup(
  value: unknown,
): value is OrgRepositoryOwnerLookup {
  if (!isRecordValue(value)) return false;
  if (value.kind === 'none') return true;
  return (
    value.kind === 'organization' &&
    typeof value.organizationId === 'string' &&
    typeof value.organizationName === 'string' &&
    typeof value.projectId === 'string' &&
    typeof value.projectName === 'string' &&
    typeof value.repositoryName === 'string'
  );
}

export const ORG_PROJECT_PREFERENCES = [
  'FOLLOW_DEFAULTS',
  'ADDED',
  'DISMISSED',
] as const;
export type OrgProjectPreference = (typeof ORG_PROJECT_PREFERENCES)[number];

export function isOrgProjectPreference(
  value: unknown,
): value is OrgProjectPreference {
  return (
    typeof value === 'string' &&
    ORG_PROJECT_PREFERENCES.some((preference) => preference === value)
  );
}

export type OrgProjectState = 'ACTIVE' | 'ARCHIVED' | 'DELETED';
export type OrgProjectKind = 'CODE' | 'COWORK';
export type OrgProjectPurpose = 'project' | 'default-chats';
export type OrgProjectVisibility = 'organization' | 'private';
export type OrgProjectLocation = 'LOCAL' | 'CLOUD';
export type OrgProjectTopology = 'single-repo' | 'multi-repo';
export type OrgProjectRepositoryVerification =
  | 'VERIFIED'
  | 'STALE'
  | 'UNVERIFIED';

export type OrgProjectRepositoryVisibility = 'PUBLIC' | 'PRIVATE' | 'INTERNAL';

export interface OrgProjectRepository {
  provider: 'github';
  host: string;
  owner: string;
  name: string;
  providerRepoId: string | null;
  defaultBranch: string | null;
  verification: OrgProjectRepositoryVerification;
  description?: string | null;
  visibility?: OrgProjectRepositoryVisibility | null;
  updatedAt?: string | null;
}

export type OrgProjectInstanceState =
  | 'CLAIMED'
  | 'READY'
  | 'DETACHED'
  | 'ACCESS_REVOKED';

export interface OrgProjectCapabilities {
  administer: boolean;
  manageCloud: boolean;
  use: boolean;
}

export interface OrgProjectSummary {
  privateMemory?: boolean;
  id: string;
  organizationId: string | null;
  name: string;
  description: string | null;
  kind: OrgProjectKind;
  purpose: OrgProjectPurpose;
  visibility: OrgProjectVisibility;
  memberOwned: boolean;
  location: OrgProjectLocation;
  repository: OrgProjectRepository | null;
  topology?: OrgProjectTopology;
  repositories?: readonly OrgProjectRepository[];
  repositoryCount?: number;
  repositoriesComplete?: boolean;
  materializationVersion?: number;
  state: OrgProjectState;
  revision: number;
  authorizationVersion: number;
  defaultListed: boolean;
  preference: OrgProjectPreference;
  listed: boolean;
  capabilities: OrgProjectCapabilities;
  instance: { id: string; state: OrgProjectInstanceState } | null;
}

export function isOrgProjectCatalogSetupSupported(
  project: Pick<OrgProjectSummary, 'topology'> & Partial<OrgProjectSummary>,
): boolean {
  if (project.topology !== 'multi-repo') return true;
  return (
    project.organizationId !== null &&
    typeof project.organizationId === 'string' &&
    project.visibility === 'organization' &&
    project.memberOwned === false &&
    project.kind === 'CODE' &&
    project.location === 'LOCAL' &&
    project.purpose === 'project' &&
    hasCompleteOrgProjectRepositories(project)
  );
}

export function hasCompleteOrgProjectRepositories(
  project: Partial<OrgProjectSummary>,
): boolean {
  const repositories = project.repositories;
  if (
    project.materializationVersion !== 1 ||
    project.repositoriesComplete !== true ||
    !Number.isSafeInteger(project.revision) ||
    (project.revision ?? 0) < 1 ||
    !repositories ||
    repositories.length < 1 ||
    repositories.length > 32 ||
    project.repositoryCount !== repositories.length ||
    !project.repository
  )
    return false;
  const ids = new Set<string>();
  const coordinates = new Set<string>();
  for (const repository of repositories) {
    if (
      !isOrgProjectRepository(repository) ||
      repository.host !== 'github.com' ||
      !/^[a-z\d](?:[a-z\d-]*[a-z\d])?$/i.test(repository.owner) ||
      !/^[a-z\d_.-]+$/i.test(repository.name) ||
      repository.name === '.' ||
      repository.name === '..' ||
      (repository.providerRepoId !== null &&
        !/^[1-9]\d*$/.test(repository.providerRepoId))
    )
      return false;
    const coordinate =
      `${repository.host}/${repository.owner}/${repository.name}`.toLowerCase();
    const id =
      repository.providerRepoId === null
        ? coordinate
        : `${repository.provider}:${repository.host}:${repository.providerRepoId}`;
    if (ids.has(id) || coordinates.has(coordinate)) return false;
    ids.add(id);
    coordinates.add(coordinate);
  }
  const primary = repositories[0];
  return (
    primary !== undefined &&
    primary.provider === project.repository.provider &&
    primary.host === project.repository.host &&
    primary.owner === project.repository.owner &&
    primary.name === project.repository.name &&
    primary.providerRepoId === project.repository.providerRepoId &&
    primary.defaultBranch === project.repository.defaultBranch
  );
}

export function isOrgProjectRepository(
  value: unknown,
): value is OrgProjectRepository {
  return (
    isRecordValue(value) &&
    value.provider === 'github' &&
    typeof value.host === 'string' &&
    typeof value.owner === 'string' &&
    typeof value.name === 'string' &&
    (value.providerRepoId === null ||
      typeof value.providerRepoId === 'string') &&
    (value.defaultBranch === null || typeof value.defaultBranch === 'string') &&
    (value.verification === 'VERIFIED' ||
      value.verification === 'STALE' ||
      value.verification === 'UNVERIFIED') &&
    hasValidRepositoryMetadata(value)
  );
}

export function isOrgProjectPlaceholder(
  project: Pick<OrgProjectSummary, 'instance' | 'listed' | 'state'>,
): boolean {
  return (
    project.listed &&
    project.state === 'ACTIVE' &&
    project.instance?.state !== 'READY'
  );
}

export type OrgProjectGrantPrincipal =
  | { type: 'user'; userId: string }
  | { type: 'team'; teamId: string }
  | { type: 'organization' };

export interface OrgProjectGrant {
  principal: OrgProjectGrantPrincipal;
  defaultListed: boolean;
}

export interface OrgProjectDetail extends OrgProjectSummary {
  grants: OrgProjectGrant[];
  createdBy: { id: string; name: string | null };
  createdAt: string;
  updatedAt: string;
}

export interface OrgProjectPage<T> {
  data: T[];
  revision: string;
  nextCursor: string | null;
}

export type OrgProjectCatalogResponse = OrgProjectPage<OrgProjectSummary>;

export const ORG_PROJECT_LIMITS = {
  nameLength: 256,
  descriptionLength: 1024,
  repositoriesPerCreate: 32,
  grantsPerProject: 500,
  catalogPageSize: 500,
} as const;

export const MEMBER_ORG_PROJECT_LIMIT = 100;

export interface CreateOrgProjectRepositoryInput {
  providerRepoId: string;
  owner: string;
  name: string;
  defaultBranch?: string | null;
  displayName?: string;
}

export interface CreateOrgProjectsRequest {
  privateMemory?: boolean;
  repositories: CreateOrgProjectRepositoryInput[];
  grants: OrgProjectGrant[];
}

export interface CreateOrgProjectOutcome {
  providerRepoId: string;
  outcome: 'created' | 'exists' | 'error';
  project?: OrgProjectDetail;
  error?: string;
}

export interface CreateOrgProjectsResponse {
  results: CreateOrgProjectOutcome[];
}

export interface EnsureOrgDefaultChatsRequest {
  organizationId: string;
}

export type EnsureOrgDefaultChatsResponse = OrgProjectSummary;

export type CreateMemberOrgProjectRequest =
  | {
      organizationId: string;
      creationKey?: string;
      kind: 'COWORK';
      name: string;
      privateMemory?: boolean;
    }
  | {
      organizationId: string;
      creationKey?: string;
      kind: 'CODE';
      name: string;
      privateMemory?: boolean;
      repository: {
        host: 'github.com';
        owner: string;
        name: string;
      } | null;
    };

export type CreateMemberOrgProjectResponse = OrgProjectSummary;

export interface CreateMemberMultiRepoOrgProjectRequest {
  privateMemory?: boolean;
  organizationId: string;
  name: string;
  localWorkspaceId: string;
  repositoryProjectIds: string[];
}

export type CreateMemberMultiRepoOrgProjectResponse = OrgProjectSummary;

export interface UpdateMemberMultiRepoOrgProjectRequest {
  repositoryProjectIds: string[];
}

export type UpdateMemberMultiRepoOrgProjectResponse = OrgProjectSummary;

export interface RefreshOrgProjectRepositoriesRequest {
  organizationId: string;
}

export const ORG_PROJECT_REPOSITORY_REFRESH_STATUSES = [
  'refreshed',
  'recent',
  'timed-out',
  'failed',
  'not-connected',
] as const;
export type OrgProjectRepositoryRefreshStatus =
  (typeof ORG_PROJECT_REPOSITORY_REFRESH_STATUSES)[number];

export interface RefreshOrgProjectRepositoriesResponse {
  status: OrgProjectRepositoryRefreshStatus;
}

export interface UpdateOrgProjectRequest {
  privateMemory?: boolean;
  revision: number;
  name?: string;
  description?: string | null;
}

export interface ReplaceOrgProjectGrantsRequest {
  authorizationVersion: number;
  grants: OrgProjectGrant[];
  confirmShare?: boolean;
}

export interface SetOrgProjectPreferenceRequest {
  preference: OrgProjectPreference;
}

export type OrgProjectLifecycleAction = 'archive' | 'restore' | 'delete';

export interface OrgProjectLifecycleRequest {
  revision: number;
  action: OrgProjectLifecycleAction;
}

export interface OrgProjectLifecycleResult extends OrgProjectDetail {
  sharedConnectionsToDisconnect?: { id: string; name: string }[];
}

export interface ClaimOrgProjectInstanceRequest {
  materializationVersion?: 1;
  expectedDefinitionRevision?: number;
  idempotencyKey: string;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
  reclaim?: OrgProjectReclaimTarget;
}

export interface OrgProjectReclaimTarget {
  instanceId: string;
  operationId: string;
  fencingGeneration: number;
}

export interface ClaimOrgProjectInstanceResponse {
  project?: OrgProjectSummary;
  definitionRevision?: number;
  instanceId: string;
  operationId: string;
  fencingGeneration: number;
  state: OrgProjectInstanceState;
  eventsCursor?: string;
}

export const ORG_PROJECT_CLAIM_CONFLICT_REASONS = {
  instanceLimit: 'instance_limit',
  projectInstanceLimit: 'project_instance_limit',
  claimAliasLimit: 'claim_alias_limit',
  checkoutConflict: 'checkout_conflict',
  claimInvalid: 'claim_invalid',
  idempotencyMismatch: 'idempotency_mismatch',
} as const;
export type OrgProjectClaimConflictReason =
  (typeof ORG_PROJECT_CLAIM_CONFLICT_REASONS)[keyof typeof ORG_PROJECT_CLAIM_CONFLICT_REASONS];

export interface CompleteOrgProjectInstanceRequest {
  expectedDefinitionRevision?: number;
  operationId: string;
  fencingGeneration: number;
  outcome: 'ready' | 'failed';
  errorCode?: string;
}

export interface OrgProjectInstanceView {
  instanceId: string;
  state: OrgProjectInstanceState;
  readyAt: string | null;
}

export interface OrgProjectActivityTransferRequest {
  localWorkspaceId: string;
  withheldKinds?: OrgProjectActivityKind[];
}

export const ORG_PROJECT_ACTIVITY_KINDS = [
  'transcripts',
  'plans',
  'summaries',
] as const;
export type OrgProjectActivityKind =
  (typeof ORG_PROJECT_ACTIVITY_KINDS)[number];

export interface PersonalActivityReturnRequest {
  localWorkspaceId: string;
}

export type PersonalActivityReturnOutcome = 'returned' | 'nothing-to-return';

export interface PersonalActivityReturnResponse {
  outcome: PersonalActivityReturnOutcome;
  transferIds: string[];
  counts: OrgProjectActivityTransferCounts | null;
}

export type OrgProjectActivityTransferOutcome =
  | 'moved'
  | 'already-moved'
  | 'nothing-to-move'
  | 'returned'
  | 'nothing-to-return';

export interface OrgProjectActivityTransferCounts {
  worktrees: number;
  turns: number;
  plans: number;
  pullRequests: number;
  skippedPullRequests: number;
  pipelineRuns: number;
  rekeyedBodies: number;
}

export interface OrgProjectActivityTransferResponse {
  outcome: OrgProjectActivityTransferOutcome;
  transferId: string | null;
  counts: OrgProjectActivityTransferCounts | null;
}

export type OrgProjectSetupState =
  | 'claiming'
  | 'materializing'
  | 'ready'
  | 'failed'
  | 'cancelled';

export interface OrgProjectSetupProgress {
  errorCode?: string;
  projectId: string;
  instanceId: string | null;
  state: OrgProjectSetupState;
  message: string | null;
  percent: number | null;
  updatedAt: string;
}

export interface OrgProjectCatalogSnapshot {
  context: string;
  revision: string;
  projects: OrgProjectSummary[];
  fetchedAt: string;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasValidRepositoryMetadata(
  repository: Record<string, unknown>,
): boolean {
  const { description, visibility, updatedAt } = repository;
  return (
    (description === undefined ||
      description === null ||
      typeof description === 'string') &&
    (visibility === undefined ||
      visibility === null ||
      visibility === 'PUBLIC' ||
      visibility === 'PRIVATE' ||
      visibility === 'INTERNAL') &&
    (updatedAt === undefined ||
      updatedAt === null ||
      (typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt))))
  );
}

export function isRefreshOrgProjectRepositoriesResponse(
  value: unknown,
): value is RefreshOrgProjectRepositoriesResponse {
  return (
    isRecordValue(value) &&
    ORG_PROJECT_REPOSITORY_REFRESH_STATUSES.some(
      (status) => status === value.status,
    )
  );
}

function validRepositoryProjection(value: Record<string, unknown>): boolean {
  if (
    !Array.isArray(value.repositories) ||
    !value.repositories.every(isOrgProjectRepository) ||
    typeof value.repositoryCount !== 'number' ||
    !Number.isSafeInteger(value.repositoryCount) ||
    value.repositoryCount < value.repositories.length ||
    typeof value.repositoriesComplete !== 'boolean' ||
    !Number.isSafeInteger(value.revision) ||
    typeof value.revision !== 'number' ||
    value.revision < 1
  )
    return false;
  if (!value.repositoriesComplete) return true;
  if (value.repositoryCount !== value.repositories.length) return false;
  if (value.repositories.length === 0) return value.repository === null;
  if (!isOrgProjectRepository(value.repository)) return false;
  const first = value.repositories[0];
  if (
    !first ||
    first.host !== value.repository.host ||
    first.owner !== value.repository.owner ||
    first.name !== value.repository.name ||
    first.providerRepoId !== value.repository.providerRepoId ||
    first.defaultBranch !== value.repository.defaultBranch
  )
    return false;
  const identities = new Set<string>();
  const coordinates = new Set<string>();
  for (const repository of value.repositories) {
    const coordinate =
      `${repository.host}/${repository.owner}/${repository.name}`.toLowerCase();
    const id =
      `${repository.host}/${repository.providerRepoId ?? coordinate}`.toLowerCase();
    if (
      !repository.host ||
      !repository.owner ||
      !repository.name ||
      identities.has(id) ||
      coordinates.has(coordinate)
    )
      return false;
    identities.add(id);
    coordinates.add(coordinate);
  }
  return true;
}

export function isOrgProjectSummary(
  value: unknown,
): value is OrgProjectSummary {
  if (!isRecordValue(value)) return false;
  return (
    (value.materializationVersion !== 1 || validRepositoryProjection(value)) &&
    typeof value.id === 'string' &&
    (value.organizationId === null ||
      typeof value.organizationId === 'string') &&
    typeof value.name === 'string' &&
    (value.description === null || typeof value.description === 'string') &&
    (value.kind === 'CODE' || value.kind === 'COWORK') &&
    (value.purpose === 'project' || value.purpose === 'default-chats') &&
    (value.visibility === 'organization' || value.visibility === 'private') &&
    typeof value.memberOwned === 'boolean' &&
    (value.location === 'LOCAL' || value.location === 'CLOUD') &&
    (value.repository === null ||
      (isRecordValue(value.repository) &&
        value.repository.provider === 'github' &&
        typeof value.repository.host === 'string' &&
        typeof value.repository.owner === 'string' &&
        typeof value.repository.name === 'string' &&
        (value.repository.providerRepoId === null ||
          typeof value.repository.providerRepoId === 'string') &&
        (value.repository.defaultBranch === null ||
          typeof value.repository.defaultBranch === 'string') &&
        (value.repository.verification === 'VERIFIED' ||
          value.repository.verification === 'STALE' ||
          value.repository.verification === 'UNVERIFIED') &&
        hasValidRepositoryMetadata(value.repository))) &&
    (value.topology === undefined ||
      value.topology === 'single-repo' ||
      value.topology === 'multi-repo') &&
    (value.repositories === undefined ||
      (Array.isArray(value.repositories) &&
        value.repositories.every(isOrgProjectRepository))) &&
    (value.repositoryCount === undefined ||
      (Number.isSafeInteger(value.repositoryCount) &&
        typeof value.repositoryCount === 'number' &&
        value.repositoryCount >= 0)) &&
    (value.repositoriesComplete === undefined ||
      typeof value.repositoriesComplete === 'boolean') &&
    (value.materializationVersion === undefined ||
      (typeof value.materializationVersion === 'number' &&
        Number.isSafeInteger(value.materializationVersion))) &&
    (value.privateMemory === undefined ||
      typeof value.privateMemory === 'boolean') &&
    (value.state === 'ACTIVE' || value.state === 'ARCHIVED') &&
    typeof value.revision === 'number' &&
    typeof value.authorizationVersion === 'number' &&
    typeof value.defaultListed === 'boolean' &&
    isOrgProjectPreference(value.preference) &&
    typeof value.listed === 'boolean' &&
    isRecordValue(value.capabilities) &&
    typeof value.capabilities.administer === 'boolean' &&
    typeof value.capabilities.use === 'boolean' &&
    typeof value.capabilities.manageCloud === 'boolean' &&
    (value.instance === null ||
      (isRecordValue(value.instance) &&
        typeof value.instance.id === 'string' &&
        (value.instance.state === 'CLAIMED' ||
          value.instance.state === 'READY' ||
          value.instance.state === 'DETACHED' ||
          value.instance.state === 'ACCESS_REVOKED')))
  );
}

export function isOrgProjectCatalogResponse(
  value: unknown,
): value is OrgProjectCatalogResponse {
  return (
    isRecordValue(value) &&
    Array.isArray(value.data) &&
    value.data.every(isOrgProjectSummary) &&
    typeof value.revision === 'string' &&
    (value.nextCursor === null || typeof value.nextCursor === 'string')
  );
}

export type OrgProjectPlaceholderState =
  | 'ready-to-set-up'
  | 'choose-folder'
  | 'needs-github-access'
  | 'offline'
  | 'access-changed'
  | 'not-local';

export const ORG_PROJECT_PLACEHOLDER_LOCAL_ID_PREFIX = 'org-project:';

export function orgProjectPlaceholderLocalId(projectId: string): string {
  return `${ORG_PROJECT_PLACEHOLDER_LOCAL_ID_PREFIX}${projectId}`;
}

export function deriveOrgProjectPlaceholderState({
  snapshotError,
  project,
}: {
  snapshotError: 'unavailable' | 'offline' | 'access-changed' | null;
  project: Pick<
    OrgProjectSummary,
    'repository' | 'instance' | 'kind' | 'location' | 'memberOwned'
  >;
}): OrgProjectPlaceholderState {
  if (
    project.location !== 'LOCAL' ||
    (project.kind !== 'CODE' && project.kind !== 'COWORK')
  )
    return 'not-local';
  if (snapshotError === 'offline') return 'offline';
  if (
    snapshotError === 'access-changed' ||
    project.instance?.state === 'ACCESS_REVOKED'
  )
    return 'access-changed';
  if (project.kind === 'COWORK') return 'ready-to-set-up';
  if (project.memberOwned) {
    return project.repository === null ? 'choose-folder' : 'ready-to-set-up';
  }
  if (project.repository?.verification !== 'VERIFIED')
    return 'needs-github-access';
  return 'ready-to-set-up';
}

export function isOrgProjectSetupProgress(
  value: unknown,
): value is OrgProjectSetupProgress {
  return (
    isRecordValue(value) &&
    typeof value.projectId === 'string' &&
    value.projectId.length > 0 &&
    (value.instanceId === null || typeof value.instanceId === 'string') &&
    ['claiming', 'materializing', 'ready', 'failed', 'cancelled'].some(
      (state) => state === value.state,
    ) &&
    (value.message === null || typeof value.message === 'string') &&
    (value.percent === null ||
      (typeof value.percent === 'number' &&
        Number.isFinite(value.percent) &&
        value.percent >= 0 &&
        value.percent <= 100)) &&
    typeof value.updatedAt === 'string' &&
    Number.isFinite(Date.parse(value.updatedAt)) &&
    (value.errorCode === undefined || typeof value.errorCode === 'string')
  );
}

export const ORG_PROJECT_STATE_TEXT: Record<
  OrgProjectPlaceholderState,
  string
> = {
  'ready-to-set-up': 'Ready to set up',
  'choose-folder': 'Choose the project folder',
  'needs-github-access': 'Needs GitHub access',
  offline: 'Offline',
  'access-changed': 'Access changed',
  'not-local': 'Runs in the cloud',
};

export function buildOrgProjectDeepLink(
  scheme: string,
  projectId: string,
  organizationId: string,
): string {
  if (/^[a-z][a-z0-9+.-]*$/.test(scheme) === false)
    throw new Error('Invalid desktop scheme');
  return `${scheme}://org-project/${encodeURIComponent(projectId)}?org=${encodeURIComponent(organizationId)}`;
}

export type OrgProjectDeepLinkOpenEvent =
  | { ok: false }
  | {
      ok: true;
      projectId: string;
      organizationId: string;
      workspaceId: string | null;
    };

export interface PersonalCatalogRegistration {
  personalCatalogId: string;
  name: string;
  kind: OrgProjectKind;
  topology: 'SINGLE_REPO' | 'MULTI_REPO';
  location: 'LOCAL';
  repositories: Array<{ host: string; ownerLogin: string; repoName: string }>;
  deviceId: string;
  installationGeneration: number;
  localWorkspaceId: string;
  revision: number;
  restorePersonalCatalog?: boolean;
}

export type OrgProjectMoveErrorCode =
  | 'unavailable'
  | 'workspace-not-found'
  | 'workspace-unreadable'
  | 'unsupported-workspace'
  | 'not-personal'
  | 'repository-outside-organization'
  | 'repository-unavailable'
  | 'limit-reached'
  | 'project-unavailable'
  | 'project-already-bound'
  | 'busy'
  | 'offline'
  | 'move-failed';
