import { createHash } from 'node:crypto';
import { BUILTIN_SOURCE_ID, CUSTOM_SOURCE_ID } from './paths';
import { parseInstalledSkillLocalId } from './installed-skill-cloud-copy';
import { withPackageVersionNegotiation } from '../canopy-cloud/package-version-negotiation';
import {
  assertSkillContext,
  assertSkillContextSnapshot,
  listSkillLanes,
  skillContextSnapshot,
  skillResourceContextEnabled,
} from './resource-lanes';
import type { ResourceLane } from '@canopy/desktop-shared/lib/resource-lanes';
import type {
  CreateSharedSkillRequest,
  DeleteSharedSkillRequest,
  ListSharedSkillsRequest,
  ListSharedSkillsResponse,
  SharedSkillDetail,
  SharedSkillPublicShareInfo,
  UpdateSharedSkillRequest,
} from '@canopy/desktop-shared/types/skills';
import { BRAND } from '@canopy/brand/current';
import {
  PIPELINE_PACKAGE_CLIENT_VERSION,
  PIPELINE_PACKAGE_VERSION_HEADER,
} from '@canopy/protocol/pipelines';
import {
  scanSharedSkillForSecrets,
  sharedSkillCreateBody,
  sharedSkillSecretMessage,
  sharedSkillUpdateBody,
  type SharedSkillCreateBody,
  type SharedSkillUpdateBody,
} from '@canopy/protocol/skills';
import {
  assertCanopyCloudCapability,
  type CanopyCloudConditionalResult,
  type CanopyCloudCredentialContext,
  requestCanopyCloudJson,
  requestCanopyCloudJsonConditional,
  requestCanopyCloudNoContent,
} from '../canopy-cloud/client';
import {
  assertResourceShareDestination,
  assertResourceShareTransition,
} from '../lib/resource-share-context';
import {
  assertResourceAccountSnapshot,
  resourceAccountSnapshot,
} from '../lib/resource-context';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { assertShareScopeTarget } from '../lib/share-scope-target';
import {
  ShareOperationError,
  SkillSecretDetectedError,
} from '../sharing/share-operation-result';
import { parseFrontmatter } from '../lib/frontmatter';

const API_PREFIX = `/api/v1/${BRAND.web.apiNamespace}`;

function assertCheckedSource(
  rawSkill: string,
  expectedSourceSha256: string | undefined,
): void {
  if (
    expectedSourceSha256 !== undefined &&
    createHash('sha256').update(rawSkill).digest('hex') !== expectedSourceSha256
  )
    throw new ShareOperationError(
      'dependency-review',
      'This skill changed after its files were checked. Check them again.',
      'prepare',
    );
}

const PACKAGE_HEADERS: Record<string, string> = {
  [PIPELINE_PACKAGE_VERSION_HEADER]: String(PIPELINE_PACKAGE_CLIENT_VERSION),
};

const SKILLS_CAPABILITY = 'skills-crud-v1';

export async function assertSharedSkillsSupported(
  credentials?: CanopyCloudCredentialContext,
): Promise<void> {
  await assertCanopyCloudCapability(SKILLS_CAPABILITY, credentials);
}

export async function listSharedSkills(
  request: ListSharedSkillsRequest,
): Promise<ListSharedSkillsResponse> {
  if (skillResourceContextEnabled()) {
    return listSkillLanes(request, (lane, cursor, etag) =>
      listSharedSkillLane(request, lane, cursor, etag),
    );
  }
  const query = sharedSkillQuery(request);
  const suffix = query.size > 0 ? `?${query.toString()}` : '';
  return requestCanopyCloudJson<ListSharedSkillsResponse>(
    `${API_PREFIX}/skills${suffix}`,
  );
}

export function listSharedSkillLane(
  request: ListSharedSkillsRequest,
  lane: ResourceLane,
  cursor: string | undefined,
  etag: string | null,
): Promise<CanopyCloudConditionalResult<ListSharedSkillsResponse>> {
  const query = sharedSkillQuery({ ...request, cursor });
  query.set(
    'shareScope',
    lane.kind === 'personal' ? 'private' : 'organization',
  );
  if (lane.kind === 'organization')
    query.set('organizationId', lane.organizationId);
  return requestCanopyCloudJsonConditional<ListSharedSkillsResponse>(
    `${API_PREFIX}/skills?${query.toString()}`,
    { etag },
  );
}

function sharedSkillQuery(request: ListSharedSkillsRequest): URLSearchParams {
  const query = new URLSearchParams();
  if (request.limit !== undefined) query.set('limit', String(request.limit));
  if (request.cursor) query.set('cursor', request.cursor);
  if (request.query) query.set('q', request.query);
  if (request.createdBy) query.set('createdBy', request.createdBy);
  return query;
}

async function readSharedSkill(
  skillId: string,
  credentialContext?: CanopyCloudCredentialContext,
  signal?: AbortSignal,
): Promise<SharedSkillDetail> {
  return withPackageVersionNegotiation((version) =>
    requestCanopyCloudJson<SharedSkillDetail>(
      `${API_PREFIX}/skills/${encodeURIComponent(skillId)}`,
      {
        headers: { [PIPELINE_PACKAGE_VERSION_HEADER]: String(version) },
        ...(credentialContext ? { credentialContext } : {}),
        ...(signal ? { signal } : {}),
      },
    ),
  );
}

export async function getSharedSkill(
  skillId: string,
  credentialContext?: CanopyCloudCredentialContext,
  signal?: AbortSignal,
): Promise<SharedSkillDetail> {
  const snapshot = skillResourceContextEnabled()
    ? await skillContextSnapshot()
    : undefined;
  const detail = await readSharedSkill(skillId, credentialContext, signal);
  if (snapshot !== undefined) {
    await assertSkillContext({ owner: detail.owner });
    await assertSkillContextSnapshot(snapshot);
  }
  return detail;
}

export async function getSharedSkillForContext(
  skillId: string,
  context: WorkspaceContext,
): Promise<SharedSkillDetail> {
  const snapshot = await resourceAccountSnapshot();
  const detail = await readSharedSkill(skillId);
  await assertSkillContext({ owner: detail.owner }, undefined, context);
  await assertResourceAccountSnapshot(snapshot);
  return detail;
}

export interface SkillShareSourceOptions {
  readonly allowInstalledSource?: boolean;
}

async function authorizedSkillSource(
  sourceSkillId: string | undefined,
  owner: unknown,
  options: SkillShareSourceOptions = {},
): Promise<string> {
  const installed =
    options.allowInstalledSource === true &&
    sourceSkillId !== undefined &&
    parseInstalledSkillLocalId(sourceSkillId) !== null;
  if (
    !sourceSkillId ||
    (!sourceSkillId.startsWith(`${CUSTOM_SOURCE_ID}/`) &&
      !sourceSkillId.startsWith(`${BUILTIN_SOURCE_ID}/`) &&
      !installed)
  )
    throw new Error('A source-qualified local skill is required.');
  const { assertStoredSkillContext, assertSkillShareOrigin } =
    await import('./skill-install-context');
  const { readRawSkill, readInstalledSkillForCloudCopy } =
    await import('./skill-service');
  await assertStoredSkillContext(sourceSkillId);
  await assertSkillShareOrigin(sourceSkillId, owner);
  return installed
    ? readInstalledSkillForCloudCopy(sourceSkillId)
    : readRawSkill(sourceSkillId);
}

function sharedSkillDisplayName(rawSkill: string): string {
  const name = parseFrontmatter<Record<string, unknown>>(rawSkill)?.['name'];
  if (typeof name === 'string' && name.trim()) return name.trim();
  for (const line of rawSkill.split(/\r?\n/)) {
    const heading = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/)?.[1]?.trim();
    if (heading) return heading;
  }
  return 'Untitled skill';
}

function assertSkillHoldsNoSecret(rawSkill: string): void {
  const finding = scanSharedSkillForSecrets({
    skillName: sharedSkillDisplayName(rawSkill),
    files: [{ path: 'SKILL.md', text: rawSkill }],
  });
  if (finding !== null)
    throw new SkillSecretDetectedError(
      sharedSkillSecretMessage(finding),
      'access',
    );
}

function assertInstalledSourceScope(
  shareScope: string | undefined,
  options: SkillShareSourceOptions,
  creating: boolean,
): void {
  if (options.allowInstalledSource !== true) return;
  if (creating ? shareScope !== 'private' : shareScope !== undefined)
    throw new Error('A copy of an installed skill stays private.');
}

export async function prepareSharedSkillCreate(
  request: CreateSharedSkillRequest,
  options: SkillShareSourceOptions = {},
): Promise<SharedSkillCreateBody> {
  assertShareScopeTarget(request, 'a skill');
  assertInstalledSourceScope(request.shareScope, options, true);
  let rawSkill = request.rawSkill;
  if (skillResourceContextEnabled()) {
    const { listSharedTeams } =
      await import('../pipelines/canopy-server-client');
    const team =
      request.shareScope === 'team'
        ? (await listSharedTeams({ id: request.teamId })).data.find(
            (row) => row.id === request.teamId,
          )
        : undefined;
    const owner =
      request.shareScope === 'organization'
        ? { type: 'organization', id: request.organizationId, name: null }
        : request.shareScope === 'team'
          ? team
            ? { ...team, type: 'team' }
            : undefined
          : { type: 'user', id: 'local', name: null };
    await assertSkillContext({ owner });
    rawSkill = await authorizedSkillSource(
      request.sourceSkillId,
      owner,
      options,
    );
  }
  assertCheckedSource(rawSkill, request.expectedSourceSha256);
  assertSkillHoldsNoSecret(rawSkill);
  return sharedSkillCreateBody({ ...request, rawSkill });
}

export async function createSharedSkill(
  request: CreateSharedSkillRequest,
  credentialContext?: CanopyCloudCredentialContext,
  options: SkillShareSourceOptions = {},
): Promise<SharedSkillDetail> {
  const body = await prepareSharedSkillCreate(request, options);
  return requestCanopyCloudJson<SharedSkillDetail>(`${API_PREFIX}/skills`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: PACKAGE_HEADERS,
    ...(credentialContext ? { credentialContext } : {}),
  });
}

export async function prepareSharedSkillUpdate(
  request: UpdateSharedSkillRequest,
  credentialContext?: CanopyCloudCredentialContext,
  options: SkillShareSourceOptions = {},
): Promise<SharedSkillUpdateBody> {
  assertShareScopeTarget(request, 'a skill');
  assertInstalledSourceScope(request.shareScope, options, false);
  let rawSkill = request.rawSkill;
  let storedContentHash = request.expectedContentHash;
  let currentOwner: SharedSkillDetail['owner'] | undefined;
  if (skillResourceContextEnabled()) {
    const current = await getSharedSkill(request.skillId, credentialContext);
    storedContentHash = current.contentHash;
    currentOwner = current.owner;
    const destination = request.shareScope
      ? await assertResourceShareDestination(request)
      : undefined;
    if (destination) {
      await assertResourceShareTransition(current.owner, destination);
    }
    const destinationOwner =
      destination?.kind === 'organization'
        ? {
            type: 'organization' as const,
            id: destination.organizationId,
            name: null,
          }
        : destination?.kind === 'personal'
          ? { type: 'user' as const, id: 'local', name: null }
          : current.owner;
    rawSkill = await authorizedSkillSource(
      request.sourceSkillId,
      destinationOwner,
      options,
    );
  }
  assertCheckedSource(rawSkill, request.expectedSourceSha256);
  const keepsOwner =
    (request.shareScope === 'team' &&
      currentOwner?.type === 'team' &&
      currentOwner.id === request.teamId) ||
    (request.shareScope === 'organization' &&
      currentOwner?.type === 'organization' &&
      currentOwner.id === request.organizationId);
  if (
    (request.shareScope !== undefined &&
      request.shareScope !== 'private' &&
      !keepsOwner) ||
    createHash('sha256').update(rawSkill).digest('hex') !== storedContentHash
  )
    assertSkillHoldsNoSecret(rawSkill);
  return sharedSkillUpdateBody({ ...request, rawSkill });
}

export async function updateSharedSkill(
  request: UpdateSharedSkillRequest,
  credentialContext?: CanopyCloudCredentialContext,
  beforeWrite?: () => void,
  options: SkillShareSourceOptions = {},
): Promise<SharedSkillDetail> {
  const body = await prepareSharedSkillUpdate(
    request,
    credentialContext,
    options,
  );
  beforeWrite?.();
  return requestCanopyCloudJson<SharedSkillDetail>(
    `${API_PREFIX}/skills/${encodeURIComponent(request.skillId)}`,
    {
      method: 'PUT',
      ...(credentialContext ? { credentialContext } : {}),
      body: JSON.stringify(body),
      headers: PACKAGE_HEADERS,
    },
  );
}

export async function deleteSharedSkill(
  request: DeleteSharedSkillRequest,
  assertCanRemove?: () => void,
): Promise<void> {
  if (skillResourceContextEnabled()) await getSharedSkill(request.skillId);
  assertCanRemove?.();
  await requestCanopyCloudNoContent(
    `${API_PREFIX}/skills/${encodeURIComponent(request.skillId)}`,
    { method: 'DELETE' },
  );
}

export async function publishSkillPublicShare(
  skillId: string,
): Promise<SharedSkillPublicShareInfo> {
  if (skillResourceContextEnabled()) await getSharedSkill(skillId);
  const response = await requestCanopyCloudJson<{
    publicShare: SharedSkillPublicShareInfo;
  }>(`${API_PREFIX}/skills/${encodeURIComponent(skillId)}/public-share`, {
    method: 'POST',
  });
  return response.publicShare;
}

export async function revokeSkillPublicShare(skillId: string): Promise<void> {
  if (skillResourceContextEnabled()) await getSharedSkill(skillId);
  await requestCanopyCloudNoContent(
    `${API_PREFIX}/skills/${encodeURIComponent(skillId)}/public-share`,
    { method: 'DELETE' },
  );
}
