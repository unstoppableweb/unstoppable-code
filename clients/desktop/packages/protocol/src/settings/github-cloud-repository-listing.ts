import { isCanonicalGitHubId } from './account-github';
import {
  GITHUB_REPOSITORY_VISIBILITIES,
  type GitHubRepositoryVisibility,
} from './cloud-repository-contracts';
import {
  isGitHubOwnerLogin,
  isGitHubRepositoryName,
} from './github-repository-url';
import { GITHUB_REPOSITORY_QUERY_MAX_LENGTH } from './organization-repositories';

export const GITHUB_CLOUD_REPOSITORY_PAGE_SIZE = 100;
export const GITHUB_CLOUD_REPOSITORY_SCAN_MAX_PAGES = 3;
export const GITHUB_CLOUD_REPOSITORY_MAX_CURSOR = 100;

export const GITHUB_CLOUD_REPOSITORY_PERMISSIONS = [
  'none',
  'read',
  'write',
  'admin',
] as const;
export type GitHubCloudRepositoryPermission =
  (typeof GITHUB_CLOUD_REPOSITORY_PERMISSIONS)[number];

export interface GitHubCloudRepositoryDto {
  readonly providerRepoId: string;
  readonly ownerLogin: string;
  readonly ownerType: 'User' | 'Organization';
  readonly name: string;
  readonly fullName: string;
  readonly private: boolean;
  readonly visibility: GitHubRepositoryVisibility;
  readonly archived: boolean;
  readonly permission: GitHubCloudRepositoryPermission;
  readonly description: string | null;
  readonly defaultBranch: string | null;
  readonly updatedAt: string | null;
}

export interface GitHubCloudRepositoryPageDto {
  readonly installationId: string;
  readonly repositories: readonly GitHubCloudRepositoryDto[];
  readonly repositorySelection: 'all' | 'selected' | null;
  readonly totalCount: number;
  readonly nextCursor: number | null;
  readonly searchIncomplete: boolean;
}

export interface GitHubCloudRepositoryListingInput {
  readonly installationId: string;
  readonly cursor: number;
  readonly query: string;
}

export type GitHubCloudRepositoryListingQueryResult =
  | { readonly ok: true; readonly input: GitHubCloudRepositoryListingInput }
  | { readonly ok: false };

export type GitHubCloudInstallationQueryResult =
  | { readonly ok: true; readonly installationId: string }
  | { readonly ok: false };

const CURSOR = /^[1-9][0-9]{0,2}$/;

function single(
  params: URLSearchParams,
  name: string,
): string | null | undefined {
  const values = params.getAll(name);
  if (values.length > 1) return undefined;
  return values[0] ?? null;
}

function readInstallationId(params: URLSearchParams): string | null {
  const value = single(params, 'installationId');
  return typeof value === 'string' && isCanonicalGitHubId(value) ? value : null;
}

function readCursor(params: URLSearchParams): number | null {
  const value = single(params, 'cursor');
  if (value === null) return 1;
  if (value === undefined || !CURSOR.test(value)) return null;
  const cursor = Number.parseInt(value, 10);
  return cursor <= GITHUB_CLOUD_REPOSITORY_MAX_CURSOR ? cursor : null;
}

export function parseGitHubCloudRepositoryListingQuery(
  params: URLSearchParams,
): GitHubCloudRepositoryListingQueryResult {
  const installationId = readInstallationId(params);
  const cursor = readCursor(params);
  const query = single(params, 'q');
  if (
    installationId === null ||
    cursor === null ||
    query === undefined ||
    (query !== null && query.length > GITHUB_REPOSITORY_QUERY_MAX_LENGTH)
  ) {
    return { ok: false };
  }
  return { ok: true, input: { installationId, cursor, query: query ?? '' } };
}

export function parseGitHubCloudInstallationQuery(
  params: URLSearchParams,
): GitHubCloudInstallationQueryResult {
  const installationId = readInstallationId(params);
  return installationId === null ? { ok: false } : { ok: true, installationId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

function isNullableString(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

function isIsoTimestampOrNull(value: unknown): boolean {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

function isRepository(value: unknown): value is GitHubCloudRepositoryDto {
  if (!isRecord(value)) return false;
  const { ownerLogin, name } = value;
  return (
    isCanonicalGitHubId(value.providerRepoId) &&
    typeof ownerLogin === 'string' &&
    isGitHubOwnerLogin(ownerLogin) &&
    typeof name === 'string' &&
    isGitHubRepositoryName(name) &&
    value.fullName === `${ownerLogin}/${name}` &&
    (value.ownerType === 'User' || value.ownerType === 'Organization') &&
    typeof value.private === 'boolean' &&
    isOneOf(GITHUB_REPOSITORY_VISIBILITIES, value.visibility) &&
    (value.visibility === 'public') === !value.private &&
    typeof value.archived === 'boolean' &&
    isOneOf(GITHUB_CLOUD_REPOSITORY_PERMISSIONS, value.permission) &&
    isNullableString(value.description) &&
    isNullableString(value.defaultBranch) &&
    isIsoTimestampOrNull(value.updatedAt)
  );
}

function areRepositories(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const entries: readonly unknown[] = value;
  return entries.every(isRepository);
}

function isNextCursor(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 1 &&
      value <= GITHUB_CLOUD_REPOSITORY_MAX_CURSOR)
  );
}

export function isGitHubCloudRepositoryPageDto(
  value: unknown,
): value is GitHubCloudRepositoryPageDto {
  return (
    isRecord(value) &&
    isCanonicalGitHubId(value.installationId) &&
    areRepositories(value.repositories) &&
    (value.repositorySelection === null ||
      value.repositorySelection === 'all' ||
      value.repositorySelection === 'selected') &&
    typeof value.totalCount === 'number' &&
    Number.isSafeInteger(value.totalCount) &&
    value.totalCount >= 0 &&
    isNextCursor(value.nextCursor) &&
    typeof value.searchIncomplete === 'boolean'
  );
}
