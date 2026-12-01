import {
  isOrgProjectPreference,
  ORG_PROJECT_LIMITS,
  type CreateOrgProjectRepositoryInput,
  type CreateOrgProjectsRequest,
  type OrgProjectGrant,
  type OrgProjectLifecycleRequest,
  type ReplaceOrgProjectGrantsRequest,
  type SetOrgProjectPreferenceRequest,
  type UpdateOrgProjectRequest,
} from '@canopy/protocol/org-projects';
import type { SetOrganizationRepositoryHiddenRequest } from './organization-repository-admin-types';

/**
 * Shape validation for the organization project request bodies. Routes call
 * these before the service so a malformed body is a 400 with a plain message
 * and never reaches a database query. Semantic checks (membership, limits
 * that need data) stay in the service.
 */

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

function fail<T>(error: string): ParseResult<T> {
  return { ok: false, error };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuidLike(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      value,
    )
  );
}

function parseGrant(value: unknown): OrgProjectGrant | null {
  if (
    !isRecord(value) ||
    typeof value.defaultListed !== 'boolean' ||
    !isRecord(value.principal)
  ) {
    return null;
  }
  const principal = value.principal;
  if (principal.type === 'user' && isUuidLike(principal.userId)) {
    return {
      principal: { type: 'user', userId: principal.userId },
      defaultListed: value.defaultListed,
    };
  }
  if (principal.type === 'team' && isUuidLike(principal.teamId)) {
    return {
      principal: { type: 'team', teamId: principal.teamId },
      defaultListed: value.defaultListed,
    };
  }
  // CAN-3411: every current member of the owning organization. The service
  // rejects it when listed by default or repeated.
  if (principal.type === 'organization') {
    return {
      principal: { type: 'organization' },
      defaultListed: value.defaultListed,
    };
  }
  return null;
}

function parseGrants(value: unknown): OrgProjectGrant[] | null {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.length > ORG_PROJECT_LIMITS.grantsPerProject
  ) {
    return null;
  }
  const grants: OrgProjectGrant[] = [];
  for (const entry of value) {
    const grant = parseGrant(entry);
    if (!grant) {
      return null;
    }
    grants.push(grant);
  }
  return grants;
}

function parseRepository(
  value: unknown,
): CreateOrgProjectRepositoryInput | null {
  if (
    !isRecord(value) ||
    typeof value.providerRepoId !== 'string' ||
    typeof value.owner !== 'string' ||
    typeof value.name !== 'string'
  ) {
    return null;
  }
  const repository: CreateOrgProjectRepositoryInput = {
    providerRepoId: value.providerRepoId,
    owner: value.owner,
    name: value.name,
  };
  if (value.defaultBranch !== undefined) {
    if (
      value.defaultBranch !== null &&
      (typeof value.defaultBranch !== 'string' ||
        value.defaultBranch.length > 255)
    ) {
      return null;
    }
    repository.defaultBranch = value.defaultBranch;
  }
  if (value.displayName !== undefined) {
    if (typeof value.displayName !== 'string') {
      return null;
    }
    repository.displayName = value.displayName;
  }
  return repository;
}

export function parseCreateOrgProjectsRequest(
  body: unknown,
): ParseResult<CreateOrgProjectsRequest> {
  if (!isRecord(body) || !Array.isArray(body.repositories)) {
    return fail('repositories must be an array');
  }
  if (
    body.repositories.length === 0 ||
    body.repositories.length > ORG_PROJECT_LIMITS.repositoriesPerCreate
  ) {
    return fail(
      `Select 1 to ${ORG_PROJECT_LIMITS.repositoriesPerCreate} repositories`,
    );
  }
  const repositories: CreateOrgProjectRepositoryInput[] = [];
  for (const entry of body.repositories) {
    const repository = parseRepository(entry);
    if (!repository) {
      return fail('Each repository needs a providerRepoId, owner, and name');
    }
    repositories.push(repository);
  }
  const grants = parseGrants(body.grants);
  if (!grants) {
    return fail(
      'grants must be a list of user, team, or organization principals with defaultListed',
    );
  }
  if (
    body.privateMemory !== undefined &&
    typeof body.privateMemory !== 'boolean'
  ) {
    return fail('privateMemory must be a boolean');
  }
  return {
    ok: true,
    value: {
      repositories,
      grants,
      ...(body.privateMemory !== undefined
        ? { privateMemory: body.privateMemory }
        : {}),
    },
  };
}

function parsePositiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
    ? value
    : null;
}

export function parseUpdateOrgProjectRequest(
  body: unknown,
): ParseResult<UpdateOrgProjectRequest> {
  if (!isRecord(body)) {
    return fail('Request body must be an object');
  }
  const revision = parsePositiveInteger(body.revision);
  if (revision === null) {
    return fail('revision must be a positive integer');
  }
  const value: UpdateOrgProjectRequest = { revision };
  if (body.name !== undefined) {
    if (typeof body.name !== 'string') {
      return fail('name must be a string');
    }
    value.name = body.name;
  }
  if (body.description !== undefined) {
    if (body.description !== null && typeof body.description !== 'string') {
      return fail('description must be a string or null');
    }
    value.description = body.description;
  }
  if (body.privateMemory !== undefined) {
    if (typeof body.privateMemory !== 'boolean')
      return fail('privateMemory must be a boolean');
    value.privateMemory = body.privateMemory;
  }
  return { ok: true, value };
}

export function parseReplaceOrgProjectGrantsRequest(
  body: unknown,
): ParseResult<ReplaceOrgProjectGrantsRequest> {
  if (!isRecord(body)) {
    return fail('Request body must be an object');
  }
  const authorizationVersion = parsePositiveInteger(body.authorizationVersion);
  if (authorizationVersion === null) {
    return fail('authorizationVersion must be a positive integer');
  }
  if (!Array.isArray(body.grants)) {
    return fail('grants must be an array');
  }
  const grants = parseGrants(body.grants);
  if (!grants) {
    return fail(
      'grants must be a list of user, team, or organization principals with defaultListed',
    );
  }
  if (
    body.confirmShare !== undefined &&
    typeof body.confirmShare !== 'boolean'
  ) {
    return fail('confirmShare must be a boolean');
  }
  return {
    ok: true,
    value: {
      authorizationVersion,
      grants,
      ...(body.confirmShare === true ? { confirmShare: true } : {}),
    },
  };
}

export function parseSetOrgProjectPreferenceRequest(
  body: unknown,
): ParseResult<SetOrgProjectPreferenceRequest> {
  if (!isRecord(body) || !isOrgProjectPreference(body.preference)) {
    return fail('preference must be FOLLOW_DEFAULTS, ADDED, or DISMISSED');
  }
  return { ok: true, value: { preference: body.preference } };
}

export function parseOrgProjectLifecycleRequest(
  body: unknown,
): ParseResult<OrgProjectLifecycleRequest> {
  if (!isRecord(body)) {
    return fail('Request body must be an object');
  }
  const revision = parsePositiveInteger(body.revision);
  if (revision === null) {
    return fail('revision must be a positive integer');
  }
  if (
    body.action !== 'archive' &&
    body.action !== 'restore' &&
    body.action !== 'delete'
  ) {
    return fail('action must be archive, restore, or delete');
  }
  return { ok: true, value: { revision, action: body.action } };
}

const REPOSITORY_DISPLAY_NAME_MAX_LENGTH = 255;

function parseOptionalDisplayName(value: unknown): string | undefined | null {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === 'string' &&
    value.length <= REPOSITORY_DISPLAY_NAME_MAX_LENGTH
    ? value
    : null;
}

/** `PUT .../projects/repositories/[repositoryId]` (CAN-3414). */
export function parseSetOrganizationRepositoryHiddenRequest(
  body: unknown,
): ParseResult<SetOrganizationRepositoryHiddenRequest> {
  if (!isRecord(body)) {
    return fail('Request body must be an object');
  }
  if (typeof body.hidden !== 'boolean') {
    return fail('hidden must be a boolean');
  }
  const owner = parseOptionalDisplayName(body.owner);
  const name = parseOptionalDisplayName(body.name);
  if (owner === null || name === null) {
    return fail(
      `owner and name must be strings of at most ${REPOSITORY_DISPLAY_NAME_MAX_LENGTH} characters`,
    );
  }
  return {
    ok: true,
    value: {
      hidden: body.hidden,
      ...(owner !== undefined ? { owner } : {}),
      ...(name !== undefined ? { name } : {}),
    },
  };
}
