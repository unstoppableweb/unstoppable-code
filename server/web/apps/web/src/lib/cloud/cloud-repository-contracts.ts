// ---------------------------------------------------------------------------
// Repository-backed cloud projects: browser contract (REG-3021).
//
// Browser-safe: no server, Node or Prisma imports (a census test enforces the
// import list). Holds the create request and its strict parser, the canonical
// request identity, the repository DTOs and their runtime guards, and the
// allowlisted error details. Error status/copy tables and the error class live
// in `cloud-repository-errors.ts`; the server-only create result in
// `cloud-repositories.ts`; the SHA-256 fingerprint in
// `cloud-repository-fingerprint.ts`.
//
// - Requests are strict: an unknown or incompatible field is refused, never
//   ignored. Response guards tolerate additive fields.
// - GitHub ids are canonical decimal strings within the signed 64-bit range.
// - A repository project is Personal or owned by a Canopy organization
//   (REG-3091), named by its external id; a GitHub organization may own the
//   repository either way.
// - No DTO carries a token, a credential-bearing URL, a raw provider message
//   or manifest contents. Browse/clone URLs must equal the ones derived from
//   the resolved identity.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import { isCanopyJsonId } from '@canopy/protocol/canopy-json';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import { canonicalizeUuid, isUuid } from '@/lib/uuid';
import { isCanonicalGitHubId } from '@/lib/github/cloud-connection-contracts';
import {
  CLOUD_REPOSITORY_ERROR_CODES,
  GITHUB_REPOSITORY_VISIBILITIES,
  REPOSITORY_PROVISIONING_STATES,
  isCloudRepositoryErrorCode,
  isCloudRepositoryFailureCode,
  readCloudRepositoryErrorDetails,
  type CloudRepositoryErrorCode,
  type CloudRepositoryErrorDetails,
  type CloudRepositoryFailureCode,
  type GitHubRepositoryVisibility,
  type RepositoryProvisioningState,
} from '@canopy/protocol/settings/cloud-repository-contracts';
import {
  deriveGitHubRepositoryUrls,
  isGitHubOwnerLogin,
  isGitHubRepositoryFullName,
  isGitHubRepositoryName,
  parseGitHubRepositoryUrl,
} from '@/lib/github/repository-url';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** How a cloud project executes. Absent on older payloads, which are Cowork. */
export const CLOUD_WORKSPACE_EXECUTION_KINDS = [
  'COWORK',
  'REPOSITORY',
] as const;
export type CloudWorkspaceExecutionKind =
  (typeof CLOUD_WORKSPACE_EXECUTION_KINDS)[number];

/**
 * Where a repository project's repositories come from: a root repository
 * and its canopy.json children (MANIFEST), or an ad-hoc combination with no
 * root (COMPOSITION, Add repository). Server vocabulary; the browser sees a
 * combination as a summary's `composition`.
 */
export const CLOUD_WORKSPACE_REPOSITORY_SOURCE_KINDS = [
  'MANIFEST',
  'COMPOSITION',
] as const;
export type CloudWorkspaceRepositorySourceKind =
  (typeof CLOUD_WORKSPACE_REPOSITORY_SOURCE_KINDS)[number];

export const CLOUD_REPOSITORY_SOURCES = [
  'github-picker',
  'github-url',
  'create-new',
] as const;
export type CloudRepositorySource = (typeof CLOUD_REPOSITORY_SOURCES)[number];

// The provisioning states, repository visibilities, failure codes and error
// details moved to `@canopy/protocol/settings/cloud-repository-contracts` so
// the shared GitHub UI reads the same vocabulary; re-exported here.
export {
  CLOUD_REPOSITORY_ERROR_CODES,
  GITHUB_REPOSITORY_VISIBILITIES,
  REPOSITORY_PROVISIONING_STATES,
  isCloudRepositoryErrorCode,
  isCloudRepositoryFailureCode,
  readCloudRepositoryErrorDetails,
  type CloudRepositoryErrorCode,
  type CloudRepositoryErrorDetails,
  type CloudRepositoryFailureCode,
  type GitHubRepositoryVisibility,
  type RepositoryProvisioningState,
};

/** Persisted manifest warnings, shown as visible copy (never script bodies). */
export const CLOUD_REPOSITORY_WARNING_CODES = [
  'interactive-script-skipped',
  'script-not-scheduled',
  'root-gitignore-missing-repos',
] as const;
export type CloudRepositoryWarningCode =
  (typeof CLOUD_REPOSITORY_WARNING_CODES)[number];

// ---------------------------------------------------------------------------
// Create request
// ---------------------------------------------------------------------------

export type CloudRepositorySourceInput =
  | { source: 'github-picker'; installationId: string; providerRepoId: string }
  | { source: 'github-url'; url: string }
  | {
      source: 'create-new';
      installationId: string;
      name: string;
      private: boolean;
      description?: string;
    };

/**
 * A repository create. `externalId` is the client's idempotency key (a UUID,
 * required here; Cowork keeps its optional key). After
 * `parseCloudRepositoryCreateRequest` the fields are normalized: lower-case
 * externalId, trimmed names/description, and a github-url `url` replaced by
 * its case-folded normalized form, and a lower-case `ownerOrganizationId`.
 */
export interface CloudRepositoryCreateRequest {
  externalId: string;
  name: string;
  repository: CloudRepositorySourceInput;
  /** The owner organization's external id; null is Personal. */
  ownerOrganizationId: string | null;
}

/** The existing Cowork create limit for a project name. */
export const CLOUD_WORKSPACE_NAME_MAX_LENGTH = 256;
/**
 * Upper bound for a new repository's description, refused above it (never
 * truncated). Single line: control characters are refused too.
 */
export const GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH = 350;

export type CloudRepositoryCreateRequestRejection = Extract<
  CloudRepositoryErrorCode,
  | 'cloud-repository-request-invalid'
  | 'cloud-repository-url-invalid'
  | 'cloud-repository-name-invalid'
>;

export type CloudRepositoryCreateRequestParseResult =
  | { readonly ok: true; readonly request: CloudRepositoryCreateRequest }
  | {
      readonly ok: false;
      readonly code: CloudRepositoryCreateRequestRejection;
    };

const gitHubIdSchema = z.string().refine((value) => isCanonicalGitHubId(value));

const sourceSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('github-picker'),
    installationId: gitHubIdSchema,
    providerRepoId: gitHubIdSchema,
  }),
  z.strictObject({ source: z.literal('github-url'), url: z.string() }),
  z.strictObject({
    source: z.literal('create-new'),
    installationId: gitHubIdSchema,
    name: z.string(),
    private: z.boolean(),
    description: z.string().optional(),
  }),
]);

/**
 * Strict: blueprint fields, `firstWorkspaceOnly` and any unknown key are
 * refused. `ownerOrganizationId` is an org external id; absent or null is
 * Personal.
 */
const createRequestSchema = z.strictObject({
  externalId: z.string().refine((value) => isUuid(value)),
  name: z.string(),
  repository: sourceSchema,
  ownerOrganizationId: z
    .string()
    .refine((value) => isUuid(value))
    .nullable()
    .optional(),
});

type ParsedSource = z.infer<typeof sourceSchema>;
type SourceNormalization =
  | { readonly ok: true; readonly source: CloudRepositorySourceInput }
  | {
      readonly ok: false;
      readonly code: CloudRepositoryCreateRequestRejection;
    };

/**
 * Whether a create body asks for a repository project: presence of the
 * `repository` key, not its truthiness, so `repository: null` is parsed (and
 * refused) as a repository request instead of falling through to Cowork.
 */
export function isCloudRepositoryCreateBody(
  body: Readonly<Record<string, unknown>>,
): boolean {
  return Object.prototype.hasOwnProperty.call(body, 'repository');
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function normalizeCreateNew(
  source: Extract<ParsedSource, { source: 'create-new' }>,
): SourceNormalization {
  const name = source.name.trim();
  if (!isGitHubRepositoryName(name)) {
    return { ok: false, code: 'cloud-repository-name-invalid' };
  }
  const description = source.description?.trim() ?? '';
  if (
    description.length > GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH ||
    hasControlCharacter(description)
  ) {
    return { ok: false, code: 'cloud-repository-request-invalid' };
  }
  return {
    ok: true,
    source: {
      source: 'create-new',
      installationId: source.installationId,
      name,
      private: source.private,
      ...(description.length === 0 ? {} : { description }),
    },
  };
}

function normalizeSource(source: ParsedSource): SourceNormalization {
  switch (source.source) {
    case 'github-picker':
      return {
        ok: true,
        source: {
          source: 'github-picker',
          installationId: source.installationId,
          providerRepoId: source.providerRepoId,
        },
      };
    case 'github-url': {
      const parsed = parseGitHubRepositoryUrl(source.url);
      return parsed.ok
        ? {
            ok: true,
            source: { source: 'github-url', url: parsed.normalizedUrl },
          }
        : { ok: false, code: 'cloud-repository-url-invalid' };
    }
    case 'create-new':
      return normalizeCreateNew(source);
  }
}

/**
 * Validates and normalizes a repository create body before any side effect.
 * Order: the strict shape (request-invalid), then the project name, then
 * source details (url-invalid / name-invalid). Organization membership is the
 * route's check, not the parser's. Shared by the route and the browser client.
 */
export function parseCloudRepositoryCreateRequest(
  body: unknown,
): CloudRepositoryCreateRequestParseResult {
  if (!isRecord(body)) {
    return { ok: false, code: 'cloud-repository-request-invalid' };
  }
  const parsed = createRequestSchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, code: 'cloud-repository-request-invalid' };
  }
  const name = parsed.data.name.trim();
  if (name.length === 0 || name.length > CLOUD_WORKSPACE_NAME_MAX_LENGTH) {
    return { ok: false, code: 'cloud-repository-request-invalid' };
  }
  const repository = normalizeSource(parsed.data.repository);
  if (!repository.ok) return repository;
  return {
    ok: true,
    request: {
      externalId: canonicalizeUuid(parsed.data.externalId),
      name,
      repository: repository.source,
      // Absent stays null so stored v1 (Personal-only) requests re-parse.
      ownerOrganizationId:
        parsed.data.ownerOrganizationId == null
          ? null
          : canonicalizeUuid(parsed.data.ownerOrganizationId),
    },
  };
}

// ---------------------------------------------------------------------------
// Canonical request identity
// ---------------------------------------------------------------------------

/** The canonical owner slot of a Personal repository request. */
export const CLOUD_REPOSITORY_PERSONAL_OWNER = 'personal';
/** Bump when the canonical layout changes; stored fingerprints keep theirs. */
const CANONICAL_REQUEST_VERSION = 'cloud-repository-request:v1';

/**
 * The request identity as one fixed-order JSON array, independent of property
 * order: version, source, owner (the org external id, or `personal`, so
 * Personal fingerprints are unchanged), project name, installation id,
 * provider repo id, normalized URL, new repository name, private, description
 * (null where a source has no such field). The idempotency key itself is
 * excluded.
 *
 * Pass only a request returned by `parseCloudRepositoryCreateRequest`, whose
 * normalization makes equivalent inputs (URL case and `.git`, surrounding
 * whitespace, a blank description) identical while keeping real differences
 * (visibility, description, a new repository name's case) distinct. The
 * server hashes this with SHA-256 (`fingerprintCloudRepositoryRequest`); the
 * browser may use it directly as its create-claim key.
 */
export function canonicalCloudRepositoryRequest(
  request: CloudRepositoryCreateRequest,
): string {
  const { repository } = request;
  const fields: readonly (string | boolean | null)[] = [
    CANONICAL_REQUEST_VERSION,
    repository.source,
    request.ownerOrganizationId ?? CLOUD_REPOSITORY_PERSONAL_OWNER,
    request.name,
    repository.source === 'github-url' ? null : repository.installationId,
    repository.source === 'github-picker' ? repository.providerRepoId : null,
    repository.source === 'github-url' ? repository.url : null,
    repository.source === 'create-new' ? repository.name : null,
    repository.source === 'create-new' ? repository.private : null,
    repository.source === 'create-new'
      ? (repository.description ?? null)
      : null,
  ];
  return JSON.stringify(fields);
}

const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

// ---------------------------------------------------------------------------
// Repository DTOs
// ---------------------------------------------------------------------------

export interface CloudWorkspaceRepositoryProvisioningDto {
  state: RepositoryProvisioningState;
  /** The stored failure; set exactly when FAILED. */
  errorCode: CloudRepositoryFailureCode | null;
  /** Whether Retry setup can repair it; never true when READY. */
  retryable: boolean;
}

export interface CloudWorkspaceRepositoryManifestDto {
  /** The default-branch commit the manifest snapshot was read at. */
  commitSha: string;
  /** SHA-256 of the raw manifest; null exactly when no manifest was present. */
  hash: string | null;
  present: boolean;
}

export interface CloudRepositoryWarningDto {
  code: CloudRepositoryWarningCode;
  scriptName: string;
  /** The canopy.json child a multi-repo warning is about; absent for the root. */
  repoId?: string;
}

/**
 * A multi-repo project's root mount directory: Core's workspace root, which
 * its canopy.json children are nested under (REG-3023).
 */
export const CLOUD_WORKSPACE_ROOT_SUBDIRECTORY = 'workspace';
const CHILD_SUBDIRECTORY_PREFIX = `${CLOUD_WORKSPACE_ROOT_SUBDIRECTORY}/repos/`;

/** Where the canopy.json child `id` is mounted: `workspace/repos/<id>`. */
export function cloudChildRepositorySubdirectory(id: string): string {
  return `${CHILD_SUBDIRECTORY_PREFIX}${id}`;
}

/** The canopy.json id of a `workspace/repos/<id>` directory, else null. */
export function readCloudChildRepositoryId(
  subdirectoryName: string,
): string | null {
  if (!subdirectoryName.startsWith(CHILD_SUBDIRECTORY_PREFIX)) return null;
  const id = subdirectoryName.slice(CHILD_SUBDIRECTORY_PREFIX.length);
  return isCanopyJsonId(id) ? id : null;
}

/**
 * The id the browser and the git and pull request routes use for one
 * repository of a multi-repo worktree (REG-3023): `WORKSPACE_ROOT_REPO_ID`
 * for the root, the canopy.json id for a child. Null in a single-repository
 * worktree (`repositoryCount` 1), whose routes keep the ids they had.
 */
export function cloudRepositoryManifestId(
  subdirectoryName: string,
  repositoryCount: number,
): string | null {
  if (repositoryCount < 2) return null;
  return subdirectoryName === CLOUD_WORKSPACE_ROOT_SUBDIRECTORY
    ? WORKSPACE_ROOT_REPO_ID
    : readCloudChildRepositoryId(subdirectoryName);
}

/**
 * The name a multi-repo worktree shows for one of its repositories, as
 * desktop shows it (REG-3023): `WORKSPACE_ROOT_REPO_NAME` for the root, and
 * for a child `childName` (its canopy.json `name`, else its GitHub name).
 * Null for a single repository (`manifestId` null), whose names are its own.
 */
export function cloudRepositoryDisplayName(
  manifestId: string | null,
  childName: string,
): string | null {
  if (manifestId === null) return null;
  return manifestId === WORKSPACE_ROOT_REPO_ID
    ? WORKSPACE_ROOT_REPO_NAME
    : childName;
}

/** A canopy.json child repository of a multi-repo project (REG-3023). */
export interface CloudWorkspaceChildRepositoryDto {
  /** The canopy.json `repos[].id`; mounted at `workspace/repos/<id>`. */
  id: string;
  /** `owner/repo` as GitHub resolved it. */
  fullName: string;
  /** Derived from the identity; never stored or accepted from input. */
  htmlUrl: string;
  defaultBranch: string;
}

/**
 * One validated, persisted repository of a repository project. Fields known
 * only before identity resolution belong to the create attempt (error
 * details), never to a partially valid repository DTO.
 */
export interface CloudWorkspaceRepositoryDto {
  provider: 'github';
  host: 'github.com';
  ownerLogin: string;
  repoName: string;
  /** `${ownerLogin}/${repoName}`. */
  fullName: string;
  /** Stable GitHub repository id (survives rename and transfer). */
  providerRepoId: string;
  visibility: GitHubRepositoryVisibility | null;
  defaultBranch: string;
  /** ISO-8601 time the identity was last verified with GitHub. */
  verifiedAt: string;
  /** Derived from the identity; never stored or accepted from input. */
  htmlUrl: string;
  cloneUrl: string;
  installationId: string;
  /**
   * The mount directory: the validated repository name at creation, or
   * `workspace` for a multi-repo root.
   */
  subdirectoryName: string;
  provisioning: CloudWorkspaceRepositoryProvisioningDto;
  coreSandboxTemplateId: string | null;
  manifest: CloudWorkspaceRepositoryManifestDto;
  /** 0 until READY; revision 1 is frozen at READY. */
  templateRevision: number;
  warnings: readonly CloudRepositoryWarningDto[];
  /** canopy.json children in manifest order; absent for one repository. */
  children?: readonly CloudWorkspaceChildRepositoryDto[];
}

/** A canopy.json child as a listing row names it (REG-3023). */
export interface CloudWorkspaceChildRepositorySummaryDto {
  /** The canopy.json `repos[].id`; checked out at `repos/<id>`. */
  id: string;
  /**
   * What desktop shows for it: its canopy.json `name`, else (a stored
   * manifest that does not name it) its GitHub repository name. Plain text.
   */
  name: string;
}

/** A combined (COMPOSITION) project, as a listing row marks it. */
export interface CloudWorkspaceCompositionSummaryDto {
  /** Desktop's Temporary: made for one task, hidden once it holds no work. */
  temporary: boolean;
}

/** The repository part of a workspace listing row. */
export interface CloudWorkspaceRepositorySummaryDto {
  fullName: string;
  /** GitHub's immutable repository id; absent from an older server. */
  providerRepoId?: string;
  provisioningState: RepositoryProvisioningState;
  /**
   * A multi-repo project's canopy.json children in manifest order; absent
   * for one repository. What tells the browser the project is multi-repo.
   * A combination has no root: its first repository is the summary and
   * every later one a child, by its `workspace/repos/<id>` id.
   */
  children?: readonly CloudWorkspaceChildRepositorySummaryDto[];
  /** Present exactly for a combined project (Add repository). */
  composition?: CloudWorkspaceCompositionSummaryDto;
}

/** Summary fields added to a workspace listing row (additive). */
export interface CloudWorkspaceExecutionSummary {
  executionKind: CloudWorkspaceExecutionKind;
  repository: CloudWorkspaceRepositorySummaryDto | null;
}

const MAX_TEXT_LENGTH = 255;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

function isBoundedText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TEXT_LENGTH &&
    !hasControlCharacter(value)
  );
}

function isIsoTimestamp(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function isIdentity(value: Record<string, unknown>): boolean {
  const { ownerLogin, repoName } = value;
  if (
    typeof ownerLogin !== 'string' ||
    typeof repoName !== 'string' ||
    !isGitHubOwnerLogin(ownerLogin) ||
    !isGitHubRepositoryName(repoName)
  ) {
    return false;
  }
  const urls = deriveGitHubRepositoryUrls(ownerLogin, repoName);
  return (
    value.provider === 'github' &&
    value.host === 'github.com' &&
    value.fullName === `${ownerLogin}/${repoName}` &&
    isCanonicalGitHubId(value.providerRepoId) &&
    urls !== null &&
    value.htmlUrl === urls.htmlUrl &&
    value.cloneUrl === urls.cloneUrl
  );
}

function isProvisioning(
  value: unknown,
): value is CloudWorkspaceRepositoryProvisioningDto {
  if (
    !isRecord(value) ||
    !isOneOf(REPOSITORY_PROVISIONING_STATES, value.state) ||
    typeof value.retryable !== 'boolean' ||
    !(value.errorCode === null || isCloudRepositoryFailureCode(value.errorCode))
  ) {
    return false;
  }
  if (value.state === 'FAILED') return value.errorCode !== null;
  if (value.state === 'READY')
    return value.errorCode === null && !value.retryable;
  return value.errorCode === null;
}

function isManifest(
  value: unknown,
): value is CloudWorkspaceRepositoryManifestDto {
  return (
    isRecord(value) &&
    isCommitSha(value.commitSha) &&
    typeof value.present === 'boolean' &&
    (value.present ? isSha256Hex(value.hash) : value.hash === null)
  );
}

function isWarning(value: unknown): value is CloudRepositoryWarningDto {
  return (
    isRecord(value) &&
    isOneOf(CLOUD_REPOSITORY_WARNING_CODES, value.code) &&
    isBoundedText(value.scriptName) &&
    (value.repoId === undefined || isCanopyJsonId(value.repoId))
  );
}

function areWarnings(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const entries: readonly unknown[] = value;
  return entries.every(isWarning);
}

function isTemplateState(value: Record<string, unknown>): boolean {
  const { coreSandboxTemplateId, templateRevision, provisioning } = value;
  if (
    !(coreSandboxTemplateId === null || isUuidValue(coreSandboxTemplateId)) ||
    typeof templateRevision !== 'number' ||
    !Number.isSafeInteger(templateRevision) ||
    templateRevision < 0
  ) {
    return false;
  }
  const ready = isRecord(provisioning) && provisioning.state === 'READY';
  return !ready || (coreSandboxTemplateId !== null && templateRevision >= 1);
}

function isUuidValue(value: unknown): value is string {
  return typeof value === 'string' && isUuid(value);
}

/** A repository name, the multi-repo root, or `workspace/repos/<id>`. */
function isSubdirectoryName(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    (isGitHubRepositoryName(value) ||
      value === CLOUD_WORKSPACE_ROOT_SUBDIRECTORY ||
      readCloudChildRepositoryId(value) !== null)
  );
}

function isChildRepository(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { fullName } = value;
  if (typeof fullName !== 'string' || !isGitHubRepositoryFullName(fullName)) {
    return false;
  }
  const slash = fullName.indexOf('/');
  const urls = deriveGitHubRepositoryUrls(
    fullName.slice(0, slash),
    fullName.slice(slash + 1),
  );
  return (
    isCanopyJsonId(value.id) &&
    urls !== null &&
    value.htmlUrl === urls.htmlUrl &&
    isBoundedText(value.defaultBranch)
  );
}

function areChildren(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const entries: readonly unknown[] = value;
  return entries.every(isChildRepository);
}

/**
 * Validates a repository DTO, including its invariants: browse/clone URLs are
 * exactly the derived ones, READY has a template at revision 1 or later and
 * no error, FAILED has a known error code, and a manifest hash is present
 * exactly when the manifest was. Additive fields are tolerated.
 */
export function isCloudWorkspaceRepositoryDto(
  value: unknown,
): value is CloudWorkspaceRepositoryDto {
  return (
    isRecord(value) &&
    isIdentity(value) &&
    (value.visibility === null ||
      isOneOf(GITHUB_REPOSITORY_VISIBILITIES, value.visibility)) &&
    isBoundedText(value.defaultBranch) &&
    isIsoTimestamp(value.verifiedAt) &&
    isCanonicalGitHubId(value.installationId) &&
    isSubdirectoryName(value.subdirectoryName) &&
    isProvisioning(value.provisioning) &&
    isManifest(value.manifest) &&
    isTemplateState(value) &&
    areWarnings(value.warnings) &&
    areChildren(value.children)
  );
}

/** A repository name shown as one line of plain text (a canopy.json `name`). */
export function isCloudRepositoryDisplayName(value: unknown): value is string {
  return isBoundedText(value);
}

function isChildRepositorySummary(
  value: unknown,
): value is CloudWorkspaceChildRepositorySummaryDto {
  return (
    isRecord(value) &&
    isCanopyJsonId(value.id) &&
    isCloudRepositoryDisplayName(value.name)
  );
}

function areChildRepositorySummaries(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value)) return false;
  const entries: readonly unknown[] = value;
  return entries.every(isChildRepositorySummary);
}

function isCompositionSummary(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) && typeof value.temporary === 'boolean')
  );
}

export function isCloudWorkspaceRepositorySummaryDto(
  value: unknown,
): value is CloudWorkspaceRepositorySummaryDto {
  return (
    isRecord(value) &&
    typeof value.fullName === 'string' &&
    isGitHubRepositoryFullName(value.fullName) &&
    (value.providerRepoId === undefined ||
      isCanonicalGitHubId(value.providerRepoId)) &&
    isOneOf(REPOSITORY_PROVISIONING_STATES, value.provisioningState) &&
    areChildRepositorySummaries(value.children) &&
    isCompositionSummary(value.composition)
  );
}

/**
 * Reads a workspace listing row's execution fields. An absent kind (an older
 * server) reads as Cowork; anything inconsistent (an unknown kind, Cowork
 * with a repository, a repository without a valid summary) is null, so the
 * caller fails closed instead of treating a repository project as Cowork.
 */
export function readCloudWorkspaceExecution(
  workspace: unknown,
): CloudWorkspaceExecutionSummary | null {
  if (!isRecord(workspace)) return null;
  const { executionKind, repository } = workspace;
  const noRepository = repository === undefined || repository === null;
  if (executionKind === undefined || executionKind === 'COWORK') {
    return noRepository ? { executionKind: 'COWORK', repository: null } : null;
  }
  if (
    executionKind === 'REPOSITORY' &&
    isCloudWorkspaceRepositorySummaryDto(repository)
  ) {
    return {
      executionKind: 'REPOSITORY',
      repository: {
        fullName: repository.fullName,
        ...(repository.providerRepoId === undefined
          ? {}
          : { providerRepoId: repository.providerRepoId }),
        provisioningState: repository.provisioningState,
        ...(repository.children === undefined
          ? {}
          : {
              children: repository.children.map(({ id, name }) => ({
                id,
                name,
              })),
            }),
        ...(repository.composition === undefined
          ? {}
          : {
              composition: { temporary: repository.composition.temporary },
            }),
      },
    };
  }
  return null;
}
