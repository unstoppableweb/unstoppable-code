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

export const CLOUD_WORKSPACE_EXECUTION_KINDS = [
  'COWORK',
  'REPOSITORY',
] as const;
export type CloudWorkspaceExecutionKind =
  (typeof CLOUD_WORKSPACE_EXECUTION_KINDS)[number];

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

export const CLOUD_REPOSITORY_WARNING_CODES = [
  'interactive-script-skipped',
  'script-not-scheduled',
  'root-gitignore-missing-repos',
] as const;
export type CloudRepositoryWarningCode =
  (typeof CLOUD_REPOSITORY_WARNING_CODES)[number];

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

export interface CloudRepositoryCreateRequest {
  externalId: string;
  name: string;
  repository: CloudRepositorySourceInput;
  ownerOrganizationId: string | null;
}

export const CLOUD_WORKSPACE_NAME_MAX_LENGTH = 256;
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
      ownerOrganizationId:
        parsed.data.ownerOrganizationId == null
          ? null
          : canonicalizeUuid(parsed.data.ownerOrganizationId),
    },
  };
}

export const CLOUD_REPOSITORY_PERSONAL_OWNER = 'personal';
const CANONICAL_REQUEST_VERSION = 'cloud-repository-request:v1';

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

export interface CloudWorkspaceRepositoryProvisioningDto {
  state: RepositoryProvisioningState;
  errorCode: CloudRepositoryFailureCode | null;
  retryable: boolean;
}

export interface CloudWorkspaceRepositoryManifestDto {
  commitSha: string;
  hash: string | null;
  present: boolean;
}

export interface CloudRepositoryWarningDto {
  code: CloudRepositoryWarningCode;
  scriptName: string;
  repoId?: string;
}

export const CLOUD_WORKSPACE_ROOT_SUBDIRECTORY = 'workspace';
const CHILD_SUBDIRECTORY_PREFIX = `${CLOUD_WORKSPACE_ROOT_SUBDIRECTORY}/repos/`;

export function cloudChildRepositorySubdirectory(id: string): string {
  return `${CHILD_SUBDIRECTORY_PREFIX}${id}`;
}

export function readCloudChildRepositoryId(
  subdirectoryName: string,
): string | null {
  if (!subdirectoryName.startsWith(CHILD_SUBDIRECTORY_PREFIX)) return null;
  const id = subdirectoryName.slice(CHILD_SUBDIRECTORY_PREFIX.length);
  return isCanopyJsonId(id) ? id : null;
}

export function cloudRepositoryManifestId(
  subdirectoryName: string,
  repositoryCount: number,
): string | null {
  if (repositoryCount < 2) return null;
  return subdirectoryName === CLOUD_WORKSPACE_ROOT_SUBDIRECTORY
    ? WORKSPACE_ROOT_REPO_ID
    : readCloudChildRepositoryId(subdirectoryName);
}

export function cloudRepositoryDisplayName(
  manifestId: string | null,
  childName: string,
): string | null {
  if (manifestId === null) return null;
  return manifestId === WORKSPACE_ROOT_REPO_ID
    ? WORKSPACE_ROOT_REPO_NAME
    : childName;
}

export interface CloudWorkspaceChildRepositoryDto {
  id: string;
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
}

export interface CloudWorkspaceRepositoryDto {
  provider: 'github';
  host: 'github.com';
  ownerLogin: string;
  repoName: string;
  fullName: string;
  providerRepoId: string;
  visibility: GitHubRepositoryVisibility | null;
  defaultBranch: string;
  verifiedAt: string;
  htmlUrl: string;
  cloneUrl: string;
  installationId: string;
  subdirectoryName: string;
  provisioning: CloudWorkspaceRepositoryProvisioningDto;
  coreSandboxTemplateId: string | null;
  manifest: CloudWorkspaceRepositoryManifestDto;
  templateRevision: number;
  warnings: readonly CloudRepositoryWarningDto[];
  children?: readonly CloudWorkspaceChildRepositoryDto[];
}

export interface CloudWorkspaceChildRepositorySummaryDto {
  id: string;
  name: string;
}

export interface CloudWorkspaceCompositionSummaryDto {
  temporary: boolean;
}

export interface CloudWorkspaceRepositorySummaryDto {
  fullName: string;
  providerRepoId?: string;
  provisioningState: RepositoryProvisioningState;
  children?: readonly CloudWorkspaceChildRepositorySummaryDto[];
  composition?: CloudWorkspaceCompositionSummaryDto;
}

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
