import {
  isGitHubCloudErrorCode,
  type GitHubCloudErrorCode,
} from './github-cloud-errors';
import { isGitHubRepositoryFullName } from './github-repository-url';

export const REPOSITORY_PROVISIONING_STATES = [
  'PENDING',
  'READY',
  'FAILED',
] as const;
export type RepositoryProvisioningState =
  (typeof REPOSITORY_PROVISIONING_STATES)[number];

export const GITHUB_REPOSITORY_VISIBILITIES = [
  'public',
  'private',
  'internal',
] as const;
export type GitHubRepositoryVisibility =
  (typeof GITHUB_REPOSITORY_VISIBILITIES)[number];

export const CLOUD_REPOSITORY_ERROR_CODES = [
  'cloud-repository-disabled',
  'cloud-repository-url-invalid',
  'cloud-repository-name-invalid',
  'cloud-repository-request-invalid',
  'cloud-repository-not-found',
  'cloud-repository-forbidden',
  'cloud-repository-read-only',
  'cloud-repository-archived',
  'cloud-repository-empty',
  'cloud-repository-owner-mismatch',
  'cloud-repository-not-installed',
  'cloud-repository-name-taken',
  'cloud-repository-idempotency-conflict',
  'cloud-repository-template-conflict',
  'cloud-repository-identity-changed',
  'cloud-repository-creation-uncertain',
  'cloud-repository-manifest-invalid',
  'cloud-repository-manifest-unsupported',
  'cloud-repository-multi-repo-unsupported',
  'cloud-repository-provisioning-in-progress',
  'cloud-repository-provisioning-failed',
  'cloud-repository-not-ready',
  'cloud-repository-execution-unavailable',
  'cloud-repository-org-github-not-connected',
  'cloud-repository-outside-organization',
  'cloud-repository-org-unavailable',
  'cloud-repository-member-project-limit',
  'cloud-repository-org-copy-exists',
] as const;
export type CloudRepositoryErrorCode =
  (typeof CLOUD_REPOSITORY_ERROR_CODES)[number];

export type CloudRepositoryFailureCode =
  | CloudRepositoryErrorCode
  | GitHubCloudErrorCode;

function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return values.some((candidate) => candidate === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isCloudRepositoryErrorCode(
  value: unknown,
): value is CloudRepositoryErrorCode {
  return isOneOf(CLOUD_REPOSITORY_ERROR_CODES, value);
}

export function isCloudRepositoryFailureCode(
  value: unknown,
): value is CloudRepositoryFailureCode {
  return isCloudRepositoryErrorCode(value) || isGitHubCloudErrorCode(value);
}

export interface CloudRepositoryErrorDetails {
  requestId?: string;
  workspaceId?: string;
  manifestCommitSha?: string;
  manifestHash?: string;
  repositoryFullName?: string;
}

const CANONICAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function isCanonicalUuidValue(value: unknown): value is string {
  return typeof value === 'string' && CANONICAL_UUID.test(value);
}

function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX.test(value);
}

export function readCloudRepositoryErrorDetails(
  value: unknown,
): CloudRepositoryErrorDetails | null {
  if (!isRecord(value)) return null;
  const {
    requestId,
    workspaceId,
    manifestCommitSha,
    manifestHash,
    repositoryFullName,
  } = value;
  const details: CloudRepositoryErrorDetails = {
    ...(isCanonicalUuidValue(requestId) ? { requestId } : {}),
    ...(isCanonicalUuidValue(workspaceId) ? { workspaceId } : {}),
    ...(isCommitSha(manifestCommitSha) ? { manifestCommitSha } : {}),
    ...(isSha256Hex(manifestHash) ? { manifestHash } : {}),
    ...(typeof repositoryFullName === 'string' &&
    isGitHubRepositoryFullName(repositoryFullName)
      ? { repositoryFullName }
      : {}),
  };
  return Object.keys(details).length > 0 ? details : null;
}
