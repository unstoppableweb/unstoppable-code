export { summarizeSharedContainerCapabilityPackage } from './package-summary';
export * from './capability-definitions';
import type { WorkspaceContext } from '../workspace-context';
import type { RemoteControlChatMessage } from '../remote-control/shell';
import { isUuid } from '../uuid';

export const SHARED_CONTAINERS_API_VERSION = 1;

export const SHARED_CONTAINER_TYPES = [
  'CODE_WORKTREE',
  'COWORK_WORK_ENTRY',
  'CLOUD_CHAT',
] as const;
export type SharedContainerType = (typeof SHARED_CONTAINER_TYPES)[number];

export type SharedContainerOwnerDepartureReason = 'LEFT' | 'REMOVED';

export interface SharedContainerOwnerDepartureNotice {
  id: string;
  organizationId: string;
  containerId: string;
  containerType: SharedContainerType;
  cloudChatId?: string;
  title: string;
  ownerName: string;
  reason: SharedContainerOwnerDepartureReason;
  createdAt: string;
}

export interface ListSharedContainerOwnerDeparturesResponse {
  notices: SharedContainerOwnerDepartureNotice[];
}

export const SHARED_CONTAINER_OWNER_DEPARTURE_NOT_FOUND_ERROR_CODE =
  'shared_container_owner_departure_not_found';

export function isSharedContainerOwnerDepartureNotice(
  value: unknown,
): value is SharedContainerOwnerDepartureNotice {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    isUuid(value.id) &&
    typeof value.organizationId === 'string' &&
    isUuid(value.organizationId) &&
    typeof value.containerId === 'string' &&
    isUuid(value.containerId) &&
    SHARED_CONTAINER_TYPES.some((type) => type === value.containerType) &&
    (value.cloudChatId === undefined ||
      (typeof value.cloudChatId === 'string' && isUuid(value.cloudChatId))) &&
    typeof value.title === 'string' &&
    [...value.title].length <= 256 &&
    typeof value.ownerName === 'string' &&
    [...value.ownerName].length <= 256 &&
    (value.reason === 'LEFT' || value.reason === 'REMOVED') &&
    typeof value.createdAt === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(
      value.createdAt,
    ) &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    new Date(value.createdAt).toISOString().slice(0, 19) ===
      value.createdAt.slice(0, 19)
  );
}

export function isListSharedContainerOwnerDeparturesResponse(
  value: unknown,
): value is ListSharedContainerOwnerDeparturesResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.notices) &&
    value.notices.every(isSharedContainerOwnerDepartureNotice)
  );
}

export const SHARED_CONTAINER_CAPABILITIES = ['VIEW', 'PROMPT'] as const;
export type SharedContainerCapability =
  (typeof SHARED_CONTAINER_CAPABILITIES)[number];

export const SHARED_CONTAINER_LINK_AUDIENCES = [
  'ANYONE',
  'ORGANIZATION',
] as const;
export type SharedContainerLinkAudience =
  (typeof SHARED_CONTAINER_LINK_AUDIENCES)[number];

export const SHARED_CONTAINER_LINK_PATH_PREFIX = '/share/view';

export const LIVE_COLLABORATION_JOIN_PATH_PREFIX = '/share/live';

export const MAX_SHARED_CONTAINER_MEMBER_SEARCH_QUERY_LENGTH = 256;
export const MAX_SHARED_CONTAINER_MEMBER_SEARCH_LIMIT = 50;
export const DEFAULT_SHARED_CONTAINER_LIST_LIMIT = 20;
export const MAX_SHARED_CONTAINER_LIST_LIMIT = 50;
export const MAX_SHARED_CONTAINER_CAPABILITIES =
  SHARED_CONTAINER_CAPABILITIES.length;

export const SHARED_CONTAINER_CONTENT_REPRESENTATIONS = [
  'BLOB',
  'OPERATION_MANIFEST',
] as const;
export type SharedContainerContentRepresentation =
  (typeof SHARED_CONTAINER_CONTENT_REPRESENTATIONS)[number];

export const SHARED_CONTAINER_PUBLISHED_PANEL_KINDS = [
  'chat',
  'file',
  'file-diff',
  'browser',
  'file-explorer',
  'activity-section',
  'activity-card',
  'change-diagram',
] as const;
export type SharedContainerPublishedPanelKind =
  (typeof SHARED_CONTAINER_PUBLISHED_PANEL_KINDS)[number];

export type SharedContainerPublishedPanel =
  | { kind: 'chat'; chatId: string }
  | {
      kind: 'file' | 'file-diff';
      repoId: string;
      relativePath: string;
      viewMode?: 'raw' | 'rich' | 'diff';
    }
  | { kind: 'browser'; repoId: string; relativePath: string }
  | { kind: 'browser'; url: string }
  | { kind: 'activity-card'; sectionId: string }
  | {
      kind: 'file-explorer' | 'activity-section' | 'change-diagram';
    };

export type SharedContainerPublishedPanelNode =
  | {
      type: 'leaf';
      size: number;
      tabs: SharedContainerPublishedPanel[];
      activeTabIndex: number;
    }
  | {
      type: 'branch';
      size: number;
      children: SharedContainerPublishedPanelNode[];
    };

export interface SharedContainerPublishedChat {
  schemaVersion: 1;
  chatId: string;
  title: string;
  createdAt: string;
  description?: string;
  messages: RemoteControlChatMessage[];
}

export interface SharedContainerForkProvenance {
  sourceContainerId: string;
  sourceRevisionId: string;
  sourceRevisionCreatedAt?: string;
  sourceOwnerDisplayName: string;
  organizationId?: string;
  forkedAt: string;
}

export type SharedContainerForkDestination =
  | { kind: 'existing-workspace'; workspaceId: string }
  | {
      kind: 'new-workspace';
      owner: WorkspaceContext;
      parentDirectory?: string;
    };

export interface SharedContainerForkRequest {
  containerId: string;
  revisionId: string;
  organizationId?: string;
  sourceOwnerDisplayName: string;
  destination: SharedContainerForkDestination;
  expectedPackageDigest?: string;
}

export interface SharedContainerForkResponse {
  containerType: SharedContainerType;
  projectId: string;
  worktreeId: string;
  warnings: string[];
  provenance: SharedContainerForkProvenance;
}

export type SharedContainerForkErrorCode =
  | 'invalid-destination'
  | 'owner-mismatch'
  | 'source-unavailable'
  | 'destination-unavailable'
  | 'organization-creation-unavailable'
  | 'organization-project-limit'
  | 'organization-already-bound'
  | 'organization-repository-inaccessible'
  | 'organization-shape-unsupported'
  | 'organization-repositories-missing'
  | 'organization-creation-failed';

export interface SharedContainerForkRefusal {
  ok: false;
  code: SharedContainerForkErrorCode;
  message: string;
}

export type SharedContainerForkResult =
  | SharedContainerForkResponse
  | SharedContainerForkRefusal;

export interface SharedContainerArtifactDetail {
  artifactId: string;
  path: string;
  representation: SharedContainerContentRepresentation;
  hash: string;
  objectSizeBytes: string;
}

export interface SharedContainerUploadTarget {
  artifactId: string;
  target: {
    url: string;
    method: 'PUT';
    headers: Record<string, string>;
    expiresAt: string;
  };
  key: SharedContainerArtifactKey;
}

export interface SharedContainerArtifactKey {
  scheme: 'AES_256_GCM_CHUNKED_V1';
  dataKey: string;
  aad: string;
}

export interface SharedContainerStageRevisionResponse {
  stagingSessionId: string;
  revisionId: string;
  uploadTargets: SharedContainerUploadTarget[];
}

export interface SharedContainerCommitRevisionRequest {
  stagingSessionId: string;
}

export interface SharedContainerCommitRevisionResponse {
  revision: SharedContainerRevisionDetail;
}

export interface SharedContainerFetchRevisionResponse {
  revision: SharedContainerRevisionDetail;
}

export interface SharedContainerDownloadUrlsRequest {
  artifactIds: string[];
}

export interface SharedContainerDownloadTarget {
  artifactId: string;
  target: { url: string; expiresAt: string };
  key: SharedContainerArtifactKey;
}

export interface SharedContainerDownloadUrlsResponse {
  downloads: SharedContainerDownloadTarget[];
}

export const SHARED_CONTAINER_INSUFFICIENT_ROLE_ERROR_CODE =
  'insufficient-role' as const;
export const SHARED_CONTAINER_CLOUD_CHAT_OWNER_ORGANIZATION_MISMATCH_ERROR_CODE =
  'cloud-chat-owner-organization-mismatch' as const;
export const SHARED_CONTAINER_BLOCKED_BY_ORG_BILLING_ERROR_CODE =
  'blocked-by-org-billing' as const;
export const SHARED_CONTAINER_EXTERNAL_SHARING_DISABLED_ERROR_CODE =
  'external-sharing-disabled' as const;
export const SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE =
  'shared-container-grant-not-found' as const;
export const SHARED_CONTAINER_DISMISSAL_NOT_FOUND_ERROR_CODE =
  'shared-container-dismissal-not-found' as const;
export const SHARED_CONTAINER_STAGE_ALREADY_COMMITTED_ERROR_CODE =
  'shared-container-stage-already-committed' as const;
export const SHARED_CONTAINER_UPLOAD_TARGET_REFRESH_EXHAUSTED_ERROR_CODE =
  'shared-container-upload-target-refresh-exhausted' as const;
export const SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE =
  'shared-container-cleanup-in-progress' as const;
export const SHARED_CONTAINER_PACKAGE_UPLOAD_EXPIRED_ERROR_CODE =
  'shared_container_package_upload_expired' as const;
export const SHARED_CONTAINER_PARENT_PACKAGE_UNAVAILABLE_ERROR_CODE =
  'shared_container_parent_package_unavailable' as const;
export const SHARED_CONTAINER_ERROR_CODES = [
  SHARED_CONTAINER_OWNER_DEPARTURE_NOT_FOUND_ERROR_CODE,
  SHARED_CONTAINER_INSUFFICIENT_ROLE_ERROR_CODE,
  SHARED_CONTAINER_BLOCKED_BY_ORG_BILLING_ERROR_CODE,
  SHARED_CONTAINER_EXTERNAL_SHARING_DISABLED_ERROR_CODE,
  SHARED_CONTAINER_GRANT_NOT_FOUND_ERROR_CODE,
  SHARED_CONTAINER_DISMISSAL_NOT_FOUND_ERROR_CODE,
  SHARED_CONTAINER_STAGE_ALREADY_COMMITTED_ERROR_CODE,
  SHARED_CONTAINER_UPLOAD_TARGET_REFRESH_EXHAUSTED_ERROR_CODE,
  SHARED_CONTAINER_CLEANUP_IN_PROGRESS_ERROR_CODE,
  SHARED_CONTAINER_PACKAGE_UPLOAD_EXPIRED_ERROR_CODE,
  SHARED_CONTAINER_PARENT_PACKAGE_UNAVAILABLE_ERROR_CODE,
  SHARED_CONTAINER_CLOUD_CHAT_OWNER_ORGANIZATION_MISMATCH_ERROR_CODE,
] as const;
export type SharedContainerErrorCode =
  (typeof SHARED_CONTAINER_ERROR_CODES)[number];

export type SharedContainerRecipientRequest =
  | { kind: 'member'; userId: string }
  | { kind: 'email'; email: string };

interface SharedContainerCreateRequestBase {
  organizationId?: string;
  worktreeId?: string;
  cloudChatId?: string;
  capabilities: SharedContainerCapability[];
}

export type SharedContainerCreateRequest = SharedContainerCreateRequestBase &
  (
    | { recipient: SharedContainerRecipientRequest; recipientUserId?: never }
    | { recipient?: never; recipientUserId: string }
  );

export interface SharedContainerOwnerSummary {
  userId: string;
  name: string;
  image?: string;
}

export interface SharedContainerRef {
  id: string;
  organizationId?: string;
  ownerUserId: string;
  owner: SharedContainerOwnerSummary;
  organizationName?: string;
  access: 'organization' | 'direct';
  worktreeId?: string;
  cloudChatId?: string;
  backend?: 'cloud' | 'desktop';
  containerType: SharedContainerType;
}

export interface SharedContainerSummary extends SharedContainerRef {
  cloudWorkspace?: { id: string; name: string };
  title: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  capabilities: SharedContainerCapability[];
}

export interface SharedContainerCapabilityPackageCounts {
  skills: number;
  pipelines: number;
  agents: number;
  automations: number;
  hooks: number;
}

export interface SharedContainerRevisionPackage {
  digest: string;
  counts: SharedContainerCapabilityPackageCounts;
  executableFiles: string[];
}

export interface SharedContainerRevisionDetail {
  package?: SharedContainerRevisionPackage;
  id: string;
  revision: number;
  schemaVersion: number;
  parentRevisionId?: string;
  actorUserId?: string;
  sourceDeviceId: string;
  artifactObjectKey: string;
  artifactHash: string;
  artifactSizeBytes: string;
  artifacts?: SharedContainerArtifactDetail[];
  artifactCount?: number;
  totalSizeBytes?: string;
  createdAt: string;
}

export interface SharedContainerMemberSummary {
  userId: string;
  name: string;
  image?: string;
}

export type SharedContainerGrantRecipient =
  | ({ kind: 'member' } & SharedContainerMemberSummary)
  | { kind: 'email'; email: string; status: 'invited' };

export interface SharedContainerGrantSummary {
  id: string;
  containerId: string;
  recipient: SharedContainerGrantRecipient;
  capabilities: SharedContainerCapability[];
  createdAt: string;
  updatedAt: string;
  via?: 'link';
  dismissedAt?: string;
}

export interface SharedContainerLink {
  audience: SharedContainerLinkAudience;
  url: string;
}

export interface SetSharedContainerLinkRequest {
  audience: SharedContainerLinkAudience;
}

export interface CreateSharedContainerLinkRequest extends SetSharedContainerLinkRequest {
  worktreeId: string;
  organizationId?: string;
}

export interface SharedContainerLinkContents {
  repositoryCount: number;
  repositoryNames: string[];
  chatCount: number;
  fileCount: number;
}

export type SharedContainerLinkState =
  | 'ready'
  | 'sign-in-required'
  | 'not-eligible';

export type SharedContainerLinkLanding =
  | { state: 'sign-in-required' }
  | { state: 'not-eligible' }
  | {
      state: 'ready';
      audience: SharedContainerLinkAudience;
      title: string;
      containerType: 'CODE_WORKTREE' | 'COWORK_WORK_ENTRY';
      owner: SharedContainerOwnerSummary;
      organizationName?: string;
      lastPublishedAt?: string;
      contents: SharedContainerLinkContents;
      eligible?: boolean;
      alreadyHasAccess?: boolean;
      existingAccess?: SharedContainerRef;
    };

export type SharedContainerLinkClaimResult = SharedContainerRef;

export interface CreateSharedContainerLinkResult {
  container: SharedContainerSummary;
  link: SharedContainerLink;
}

export interface ListSharedContainersResponse {
  containers: SharedContainerSummary[];
  nextCursor: string | null;
}

export interface SearchSharedContainerMembersResponse {
  members: SharedContainerMemberSummary[];
}

export interface ListSharedContainerRecipientsResponse {
  recipients: SharedContainerGrantSummary[];
  nextCursor: string | null;
}

export interface CreateSharedContainerGrantResponse {
  container: SharedContainerSummary;
  grant: SharedContainerGrantSummary;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

export function isSharedContainerCapabilitySet(
  value: unknown,
): value is SharedContainerCapability[] {
  return (
    isStringArray(value) &&
    value.length > 0 &&
    value.length <= MAX_SHARED_CONTAINER_CAPABILITIES &&
    new Set(value).size === value.length &&
    value.every((capability) =>
      includesString(SHARED_CONTAINER_CAPABILITIES, capability),
    )
  );
}

export function isSharedContainerCreateRequest(
  value: unknown,
): value is SharedContainerCreateRequest {
  if (!isRecord(value)) return false;
  if (
    (value.worktreeId !== undefined && typeof value.worktreeId !== 'string') ||
    (value.cloudChatId !== undefined && typeof value.cloudChatId !== 'string')
  ) {
    return false;
  }
  const hasWorktree = typeof value.worktreeId === 'string';
  const hasCloudChat = typeof value.cloudChatId === 'string';
  const recipient = value.recipient;
  const hasCanonicalRecipient =
    isRecord(recipient) &&
    ((recipient.kind === 'member' && typeof recipient.userId === 'string') ||
      (recipient.kind === 'email' && typeof recipient.email === 'string'));
  const hasLegacyRecipient = typeof value.recipientUserId === 'string';
  return (
    (value.organizationId === undefined ||
      typeof value.organizationId === 'string') &&
    hasWorktree !== hasCloudChat &&
    hasCanonicalRecipient !== hasLegacyRecipient &&
    isSharedContainerCapabilitySet(value.capabilities)
  );
}

function includesString(values: readonly string[], value: string): boolean {
  return values.includes(value);
}
