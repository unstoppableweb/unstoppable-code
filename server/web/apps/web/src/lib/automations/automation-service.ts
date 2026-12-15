import {
  LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
  type LibraryCreateOptions,
  type LibraryDeleteOptions,
  type LibraryUpdateOptions,
} from '@/lib/shared-resources/library-create-receipt';
import { LIVE_OWNER_ORGANIZATION_FILTER } from '@/lib/shared-resources/owner-organization-visibility';
import {
  automationSharePath,
  type PublicAutomationShareSnapshot,
  type SharedAutomationPublicShareInfo,
} from '@canopy/protocol';
import {
  SHARED_AUTOMATION_READER_VERSION,
  validatePipelinePluginPins,
  type SharedAutomationDocument,
  type SharedAutomationPipelineRef,
} from '@canopy/protocol/automations';
import type { PinnedShareablePluginRef } from '@canopy/protocol/plugins';

/**
 * CAN-10044 rule A1: only the REST publication routes keep a publisher's
 * plugin pins; other callers (the library tools) store refs unpinned.
 */
export type AutomationPublicationOptions = {
  readonly keepPluginPins?: boolean;
};
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import type {
  CurrentCanopyApiUser,
  ResourceAccessMode,
} from '@/lib/canopy-api-auth';
import {
  buildAutomationVisibilityWhere,
  canManageSharedResource,
  canMutateSharedResource,
  canReadSharedResource,
  existingSharedResourceOwnerOrg,
  resolveSharedResourceOwnerForCreate,
  sharedResourceVisibilityAtLeastAsBroad,
  SharedResourceAuthError,
  sharedResourceAuthErrorResponse,
  type SharedResourceOwnerData,
  type SharedResourceOwnerRecord,
  type SharedResourceShareScope,
} from '@/lib/shared-resources/shared-resource-auth';
import {
  AUTOMATION_INCLUDE,
  readStoredAutomationDocument,
  storedPipelinePluginPins,
  storedPipelinePluginPinsValue,
  toAutomationOwnerApi,
  toSharedAutomationDetail,
  toSharedAutomationSummary,
  type AutomationRecord,
} from './automation-api';
import {
  AutomationParseError,
  parseSharedAutomation,
  type ParsedSharedAutomation,
} from './automation-parser';
import { buildAutomationRevisionCreateData } from './automation-revisions';
import {
  CHAT_FORM_AUTOMATION_RETIRED_CODE,
  CHAT_FORM_AUTOMATION_RETIRED_MESSAGE,
  isRetiredChatFormAutomation,
} from './chat-form-guard';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import {
  notifySharedItemUpdated,
  type SharedItemUpdateTrigger,
} from '@/lib/shared-item-updates/notify-service';
import {
  applyAutomationPackageAttachment,
  pinAutomationPackageForPublicShare,
} from '@/lib/pipelines/pipeline-package-service';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { Prisma, type AutomationPublicShare } from '../../../generated/client';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';

interface ParsedCreateRequest {
  automation: unknown;
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  committedPackageUploadId?: string;
  savedFrom?: { remoteId: string; contentHash: string };
  pipelinePluginPins?: unknown;
}

interface ParsedUpdateRequest {
  automation: unknown;
  expectedContentHash?: string;
  shareScope?: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
  committedPackageUploadId?: string;
  revokePublicShare?: { externalId: string; updatedAt: Date };
  pipelinePluginPins?: unknown;
}

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const QUERY_MODE_INSENSITIVE = 'insensitive' as const;

export class AutomationServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: unknown,
  ) {
    super(message);
    this.name = 'AutomationServiceError';
  }
}

/** Refuses storing a chat document the guard retires (CAN-6455). */
async function assertNotRetiredChatForm(
  automation: SharedAutomationDocument,
): Promise<void> {
  if (await isRetiredChatFormAutomation(automation)) {
    throw new AutomationServiceError(
      409,
      CHAT_FORM_AUTOMATION_RETIRED_MESSAGE,
      {
        error: CHAT_FORM_AUTOMATION_RETIRED_MESSAGE,
        code: CHAT_FORM_AUTOMATION_RETIRED_CODE,
      },
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isForeignKeyConstraintError(error: unknown): boolean {
  return isRecord(error) && error.code === 'P2003';
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') return DEFAULT_LIMIT;
  if (!/^\d+$/.test(value)) {
    throw new AutomationServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  const limit = Number.parseInt(value, 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new AutomationServiceError(
      400,
      `limit must be an integer between 1 and ${MAX_LIMIT}`,
    );
  }
  return limit;
}

function parseShareScope(value: unknown): SharedResourceShareScope {
  if (value === undefined) return 'private';
  if (value === 'private' || value === 'team' || value === 'organization') {
    return value;
  }
  throw new AutomationParseError(
    'shareScope must be one of: private, team, organization',
  );
}

function parseOptionalUuid(
  value: unknown,
  fieldName: string,
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (!isUuid(value))
    throw new AutomationParseError(`${fieldName} must be a valid UUID`);
  return value;
}

function parseExpectedContentHash(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new AutomationParseError(
      'expectedContentHash must be a non-empty string',
    );
  }
  return value;
}

function parseRevokePublicShare(
  value: unknown,
): ParsedUpdateRequest['revokePublicShare'] {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.externalId !== 'string' ||
    !isUuid(value.externalId) ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new AutomationParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  const updatedAt = new Date(value.updatedAt);
  if (Number.isNaN(updatedAt.getTime())) {
    throw new AutomationParseError(
      'revokePublicShare must carry a valid externalId and updatedAt',
    );
  }
  return { externalId: value.externalId, updatedAt };
}

const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;

function parseSavedFrom(
  value: unknown,
): { remoteId: string; contentHash: string } | undefined {
  if (value === undefined) return undefined;
  if (
    !isRecord(value) ||
    typeof value.remoteId !== 'string' ||
    !isUuid(value.remoteId) ||
    typeof value.contentHash !== 'string' ||
    !CONTENT_HASH_PATTERN.test(value.contentHash)
  ) {
    throw new AutomationParseError(
      'savedFrom must carry a remoteId UUID and a 64-hex-character contentHash',
    );
  }
  return { remoteId: value.remoteId, contentHash: value.contentHash };
}

/**
 * Share-event audience for a scoped automation. Private automations return
 * null — they are not shares in the funnel sense, and `ShareEventAudience`
 * has no PRIVATE value by design.
 */
function shareAudience(
  owner: Pick<SharedResourceOwnerRecord, 'ownerType'>,
): 'TEAM' | 'ORGANIZATION' | null {
  switch (owner.ownerType ?? 'USER') {
    case 'TEAM':
      return 'TEAM';
    case 'ORGANIZATION':
      return 'ORGANIZATION';
    case 'USER':
      return null;
  }
}

/**
 * `automationId` is undefined exactly when the row no longer exists (the
 * post-delete REVOKED event): inserting a dangling FK would fail and the
 * fire-and-forget analytics call would swallow the event entirely.
 */
function recordAutomationShareEvent(
  eventType: 'PUBLISHED' | 'REVOKED' | 'VIEWED',
  audience: 'TEAM' | 'ORGANIZATION' | 'PUBLIC',
  entityExternalId: string,
  automationId: number | undefined,
  actorUserId: number,
): void {
  void recordShareEvent({
    entityType: 'AUTOMATION',
    eventType,
    surface: 'API',
    audience,
    entityExternalId,
    ...(automationId !== undefined ? { automationId } : {}),
    actorUserId,
  });
}

/**
 * Tell installers an automation they installed has new content. Runs after the
 * owner's write commits. Scheduling must never fail that save.
 */
function scheduleAutomationUpdateNotification(
  automationId: number,
  contentHash: string,
  actorUserId: number,
  trigger: SharedItemUpdateTrigger,
): void {
  try {
    notifySharedItemUpdated({
      kind: 'automation',
      itemId: automationId,
      contentHash,
      actorUserId,
      trigger,
    });
  } catch {
    // The notify service already swallows its own failures.
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2002'
  );
}

function parseScopeFields(parsed: Record<string, unknown>): {
  shareScope: SharedResourceShareScope;
  teamId?: string;
  organizationId?: string;
} {
  const shareScope = parseShareScope(parsed.shareScope);
  const teamId = parseOptionalUuid(parsed.teamId, 'teamId');
  const organizationId = parseOptionalUuid(
    parsed.organizationId,
    'organizationId',
  );
  if (shareScope === 'team' && !teamId) {
    throw new AutomationParseError(
      'teamId is required when shareScope is "team"',
    );
  }
  if (shareScope === 'organization' && !organizationId) {
    throw new AutomationParseError(
      'organizationId is required when shareScope is "organization"',
    );
  }
  return {
    shareScope,
    teamId: shareScope === 'team' ? teamId : undefined,
    organizationId: shareScope === 'organization' ? organizationId : undefined,
  };
}

function parseBodyJson(bodyText: string): Record<string, unknown> {
  if (!bodyText.trim()) {
    throw new AutomationParseError('Automation document cannot be empty');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new AutomationParseError('Request body is not valid JSON');
  }
  if (!isRecord(parsed) || !('automation' in parsed)) {
    throw new AutomationParseError('automation is required');
  }
  return parsed;
}

function parseCreateRequestBody(bodyText: string): ParsedCreateRequest {
  const parsed = parseBodyJson(bodyText);
  return {
    automation: parsed.automation,
    ...parseScopeFields(parsed),
    committedPackageUploadId: parseOptionalUuid(
      parsed.committedPackageUploadId,
      'committedPackageUploadId',
    ),
    savedFrom: parseSavedFrom(parsed.savedFrom),
    pipelinePluginPins: parsed.pipelinePluginPins,
  };
}

function parseUpdateRequestBody(bodyText: string): ParsedUpdateRequest {
  const parsed = parseBodyJson(bodyText);
  const scope =
    parsed.shareScope === undefined ? undefined : parseScopeFields(parsed);
  return {
    automation: parsed.automation,
    expectedContentHash: parseExpectedContentHash(parsed.expectedContentHash),
    shareScope: scope?.shareScope,
    teamId: scope?.teamId,
    organizationId: scope?.organizationId,
    committedPackageUploadId: parseOptionalUuid(
      parsed.committedPackageUploadId,
      'committedPackageUploadId',
    ),
    revokePublicShare: parseRevokePublicShare(parsed.revokePublicShare),
    pipelinePluginPins: parsed.pipelinePluginPins,
  };
}

/**
 * CAN-10044 rules B1/B2: the workflow plugin pins a publication stores
 * beside its document. Only the REST publication routes keep them (the
 * library tools publish unpinned); they come in the body's
 * `pipelinePluginPins`, outside the document, so an older server ignores
 * them. Pins on a document that isn't a workflow are refused.
 */
function pipelinePluginPinsForWrite(
  value: unknown,
  automation: SharedAutomationDocument,
  options: AutomationPublicationOptions,
): PinnedShareablePluginRef[] | undefined {
  if (options.keepPluginPins !== true || value === undefined || value === null)
    return undefined;
  if (automation.action.type !== 'worktree_pipeline')
    throw new AutomationServiceError(
      400,
      'Only a workflow schedule carries workflow plugin pins.',
    );
  const pins = validatePipelinePluginPins(value);
  if (!pins.ok) throw new AutomationServiceError(400, pins.error);
  return pins.value.length > 0 ? pins.value : undefined;
}

function decodeCursor(cursor: string): { updatedAt: Date; id: string } {
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      !isRecord(parsed) ||
      typeof parsed.updatedAt !== 'string' ||
      typeof parsed.id !== 'string' ||
      !isUuid(parsed.id)
    ) {
      throw new Error('Invalid cursor');
    }
    const updatedAt = new Date(parsed.updatedAt);
    if (Number.isNaN(updatedAt.getTime())) throw new Error('Invalid cursor');
    return { updatedAt, id: parsed.id };
  } catch {
    throw new AutomationServiceError(
      400,
      'cursor must be a valid pagination cursor',
    );
  }
}

function encodeCursor(updatedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: updatedAt.toISOString(), id }),
    'utf8',
  ).toString('base64url');
}

async function loadAutomation(
  automationId: string,
  client: Pick<Prisma.TransactionClient, 'automation'> = prisma,
): Promise<AutomationRecord | null> {
  if (!isUuid(automationId)) return null;
  return client.automation.findUnique({
    where: { externalId: automationId },
    include: AUTOMATION_INCLUDE,
  });
}

async function loadLockedAutomation(
  tx: Prisma.TransactionClient,
  externalId: string,
) {
  if (!isUuid(externalId)) return null;
  await tx.$executeRaw`SELECT id FROM automations WHERE external_id = ${externalId}::uuid FOR UPDATE`;
  return loadAutomation(externalId, tx);
}

async function validateLockedAutomationUpdate(
  tx: Prisma.TransactionClient,
  previous: AutomationRecord,
  user: CurrentCanopyApiUser,
  accessMode: ResourceAccessMode,
  scopedOwnerRequested: boolean,
  revokingPublicShare: boolean,
  expectedOwner: LibraryUpdateOptions['expectedOwner'],
  expectNoPackage: LibraryUpdateOptions['expectNoPackage'],
): Promise<void> {
  const current = await loadLockedAutomation(tx, previous.externalId);
  if (!current || !canReadSharedResource(user, current, accessMode)) {
    throw new AutomationServiceError(404, 'Workflow not found');
  }
  if (expectedOwner !== undefined) {
    const owner = toAutomationOwnerApi(current);
    if (owner.type !== expectedOwner.type || owner.id !== expectedOwner.id) {
      throw new AutomationServiceError(404, 'Workflow not found');
    }
  }
  if (!canManageSharedResource(user, current, accessMode)) {
    throw new AutomationServiceError(
      403,
      'You do not have permission to modify this workflow',
    );
  }
  if (expectNoPackage && current.packageLink) {
    throw new AutomationServiceError(
      409,
      LIBRARY_UPDATE_PACKAGE_CONFLICT_MESSAGE,
    );
  }
  if (
    current.contentHash !== previous.contentHash ||
    current.ownerType !== previous.ownerType ||
    (current.ownerUserId ?? null) !== (previous.ownerUserId ?? null) ||
    (current.ownerOrganizationTeamId ?? null) !==
      (previous.ownerOrganizationTeamId ?? null) ||
    (current.ownerOrganizationId ?? null) !==
      (previous.ownerOrganizationId ?? null)
  ) {
    throw new AutomationServiceError(
      409,
      'Workflow has changed since it was loaded',
    );
  }
  if (scopedOwnerRequested && current.publicShare && !revokingPublicShare) {
    throw new AutomationServiceError(
      409,
      'Revoke the public link before changing the sharing audience.',
    );
  }
}

function isPrismaInputJsonValue(
  value: unknown,
): value is Prisma.InputJsonValue {
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(
      (item): boolean => item === null || isPrismaInputJsonValue(item),
    );
  }
  if (isRecord(value)) {
    return Object.values(value).every(
      (item): boolean => item === null || isPrismaInputJsonValue(item),
    );
  }
  return false;
}

function requirePrismaInputJsonValue(value: unknown): Prisma.InputJsonValue {
  if (!isPrismaInputJsonValue(value)) {
    throw new AutomationServiceError(
      500,
      'Stored Automation snapshot is not valid JSON',
    );
  }
  return value;
}

function requireMutableAutomation(
  user: CurrentCanopyApiUser,
  automation: AutomationRecord | null,
  accessMode: ResourceAccessMode,
): AutomationRecord {
  if (!automation || !canReadSharedResource(user, automation, accessMode)) {
    throw new AutomationServiceError(404, 'Workflow not found');
  }
  if (!canMutateSharedResource(user, automation, accessMode)) {
    throw new AutomationServiceError(
      403,
      'You do not have permission to modify this workflow',
    );
  }
  return automation;
}

/**
 * Organization owners/admins may revoke public links for automations owned
 * by their organization or its teams, regardless of creator membership.
 */
async function canOrganizationAdminRevokeAutomationShare(
  user: CurrentCanopyApiUser,
  automation: AutomationRecord,
): Promise<boolean> {
  const organizationId =
    automation.ownerType === 'TEAM'
      ? automation.ownerOrganizationTeam?.organizationId
      : automation.ownerType === 'ORGANIZATION'
        ? automation.ownerOrganizationId
        : null;
  if (organizationId == null) return false;
  const actorMembership = await prisma.organizationUser.findUnique({
    where: { organizationId_userId: { organizationId, userId: user.id } },
    select: { role: true },
  });
  return actorMembership?.role === 'OWNER' || actorMembership?.role === 'ADMIN';
}

export async function publishAutomationPublicShare(
  user: CurrentCanopyApiUser,
  automationId: string,
  accessMode: ResourceAccessMode = 'standard',
  expectedContentHash?: string,
): Promise<SharedAutomationPublicShareInfo> {
  const { automation, share, priorPinnedHash, liveContentHashAfterWrite } =
    await prisma.$transaction(
      async (
        tx,
      ): Promise<{
        automation: AutomationRecord;
        share: AutomationPublicShare;
        priorPinnedHash: string | null;
        liveContentHashAfterWrite: string | undefined;
      }> => {
        if (isUuid(automationId)) {
          await tx.$executeRaw`SELECT id FROM automations WHERE external_id = ${automationId}::uuid FOR UPDATE`;
        }
        const automation = requireMutableAutomation(
          user,
          isUuid(automationId)
            ? await tx.automation.findUnique({
                where: { externalId: automationId },
                include: AUTOMATION_INCLUDE,
              })
            : null,
          accessMode,
        );
        if (automation.ownerType !== 'USER') {
          throw new AutomationServiceError(
            409,
            'Move this workflow to Private before publishing its public link.',
          );
        }
        if (
          expectedContentHash !== undefined &&
          (automation.contentHash !== expectedContentHash ||
            (automation.publicShare !== null &&
              automation.publicShare.pinnedContentHash !== expectedContentHash))
        ) {
          throw new AutomationServiceError(
            409,
            'Workflow has changed since it was loaded',
          );
        }
        // Files travel only to Org and Team audiences; the desktop analysis
        // keeps them out of Public shares, and this keeps an already
        // committed package that carries them off a public link.
        if (manifestHasFileAssets(automation.packageLink?.package.manifest)) {
          throw new AutomationServiceError(
            409,
            'This workflow includes files, which are not available for Public shares. Share it with your team or organization instead.',
          );
        }
        const document = readStoredAutomationDocument(automation);
        const pinnedAutomation = requirePrismaInputJsonValue(
          automation.rawAutomation,
        );
        const pinnedFields = {
          pinnedAutomation,
          pinnedPipelinePluginPins:
            automation.pipelinePluginPins === null
              ? Prisma.DbNull
              : requirePrismaInputJsonValue(automation.pipelinePluginPins),
          pinnedContentHash: automation.contentHash,
          pinnedName: automation.name,
          pinnedDescription: automation.description,
          pinnedTriggerKind: document.trigger.kind,
          pinnedActionType: document.action.type,
          publishedByUserId: user.id,
        };
        const share = await tx.automationPublicShare.upsert({
          where: { automationId: automation.id },
          create: { automationId: automation.id, ...pinnedFields },
          update: pinnedFields,
        });
        await pinAutomationPackageForPublicShare(
          tx,
          share.id,
          automation.packageLink?.packageId ?? null,
        );
        const liveAutomation = await tx.automation.findUnique({
          where: { id: automation.id },
          select: { contentHash: true },
        });
        return {
          automation,
          share,
          priorPinnedHash: automation.publicShare?.pinnedContentHash ?? null,
          liveContentHashAfterWrite: liveAutomation?.contentHash,
        };
      },
    );
  recordAutomationShareEvent(
    'PUBLISHED',
    'PUBLIC',
    share.externalId,
    automation.id,
    user.id,
  );
  if (
    expectedContentHash === undefined &&
    share.pinnedContentHash !== priorPinnedHash
  ) {
    scheduleAutomationUpdateNotification(
      automation.id,
      share.pinnedContentHash,
      user.id,
      'public-pin',
    );
  }
  return {
    externalId: share.externalId,
    pinnedContentHash: share.pinnedContentHash,
    upToDate: share.pinnedContentHash === liveContentHashAfterWrite,
    sharePath: automationSharePath(automation.externalId),
    createdAt: share.createdAt.toISOString(),
    updatedAt: share.updatedAt.toISOString(),
  };
}

export async function revokeAutomationPublicShare(
  user: CurrentCanopyApiUser,
  automationId: string,
  accessMode: ResourceAccessMode = 'standard',
): Promise<void> {
  const automation = await loadAutomation(automationId);
  if (!automation) {
    throw new AutomationServiceError(404, 'Workflow not found');
  }
  if (
    !canReadSharedResource(user, automation, accessMode) ||
    !canMutateSharedResource(user, automation, accessMode)
  ) {
    const canAdminRevoke = await canOrganizationAdminRevokeAutomationShare(
      user,
      automation,
    );
    if (!canAdminRevoke) {
      if (!canReadSharedResource(user, automation, accessMode)) {
        throw new AutomationServiceError(404, 'Workflow not found');
      }
      throw new AutomationServiceError(
        403,
        'You do not have permission to modify this workflow',
      );
    }
  }
  await prisma.automationPublicShare.deleteMany({
    where: { automationId: automation.id },
  });
  recordAutomationShareEvent(
    'REVOKED',
    'PUBLIC',
    automation.publicShare?.externalId ?? automation.externalId,
    automation.id,
    user.id,
  );
}

export async function getPublicAutomationDetail(
  externalId: string,
  readerVersion = 1,
): Promise<{ itemId: string; snapshot: PublicAutomationShareSnapshot } | null> {
  if (!isUuid(externalId)) return null;
  const id = externalId.toLowerCase();
  const select = {
    automation: { select: { externalId: true } },
    externalId: true,
    pinnedAutomation: true,
    pinnedPipelinePluginPins: true,
    pinnedContentHash: true,
    updatedAt: true,
    publishedByUser: {
      select: {
        publicProfile: { select: { username: true, enabled: true } },
      },
    },
    packageLink: { include: { package: true } },
  } as const;
  const [legacy, canonical] = await Promise.all([
    prisma.automationPublicShare.findFirst({
      where: { externalId: id, automation: LIVE_OWNER_ORGANIZATION_FILTER },
      select,
    }),
    prisma.automationPublicShare.findFirst({
      where: {
        automation: { ...LIVE_OWNER_ORGANIZATION_FILTER, externalId: id },
      },
      select,
    }),
  ]);
  // UUIDs are unique within each table, not across the item and snapshot tables.
  // Refuse ambiguity instead of allowing an ID to select another item's content.
  if (
    legacy &&
    canonical &&
    legacy.automation.externalId !== canonical.automation.externalId
  )
    return null;
  const share = legacy ?? canonical;
  if (!share) return null;
  let parsed: ParsedSharedAutomation;
  try {
    // CAN-10044 rules A1/A4: pins are parsed for a pin-reading reader only.
    parsed = parseSharedAutomation(share.pinnedAutomation, {
      keepPluginPins: readerVersion >= SHARED_AUTOMATION_READER_VERSION,
    });
  } catch {
    return null;
  }
  const profile = share.publishedByUser?.publicProfile;
  const capabilityPackage = toPipelinePackageSummary(share.packageLink);
  const snapshot: PublicAutomationShareSnapshot = {
    entity: 'automation',
    externalId: share.externalId,
    automation: parsed.automation,
    ...(readerVersion >= SHARED_AUTOMATION_READER_VERSION
      ? storedPipelinePluginPins(
          share.pinnedPipelinePluginPins,
          parsed.automation,
          share.pinnedContentHash,
        )
      : {}),
    contentHash: share.pinnedContentHash,
    distributionMode: capabilityPackage ? 'package' : 'definition_only',
    ...(capabilityPackage ? { package: capabilityPackage } : {}),
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };

  return { itemId: share.automation.externalId, snapshot };
}

/**
 * The breadth check for a TEAM container against an ORGANIZATION item needs
 * the owning team's organization id; `SharedResourceOwnerData` does not carry
 * it, so enrich the record the same way the collections service does.
 */
async function enrichOwnerForVisibility(
  ownerData: SharedResourceOwnerData,
): Promise<SharedResourceOwnerRecord> {
  if (
    ownerData.ownerType !== 'TEAM' ||
    ownerData.ownerOrganizationTeamId == null
  ) {
    return ownerData;
  }
  const team = await prisma.organizationTeam.findUnique({
    where: { id: ownerData.ownerOrganizationTeamId },
    select: { organizationId: true },
  });
  return {
    ...ownerData,
    ownerOrganizationTeam: team,
  };
}

/**
 * Resolve the shared pipeline referenced by a `worktree_pipeline` document to
 * its internal id, enforcing that everyone who can see the automation can
 * also see the pipeline (the collection-containment rule). Bundled pipeline
 * refs resolve to `null` — they ship with every install — and so do
 * `packaged` refs, whose YAML travels in the automation's own capability
 * package rather than in a remote pipeline row.
 */
async function resolveReferencedPipelineId(
  user: CurrentCanopyApiUser,
  parsed: ParsedSharedAutomation,
  automationOwner: SharedResourceOwnerRecord,
  accessMode: ResourceAccessMode,
): Promise<number | null> {
  const action = parsed.automation.action;
  if (action.type !== 'worktree_pipeline') return null;
  if (action.pipeline.source !== 'shared') return null;
  const remoteId = action.pipeline.remoteId;
  const pipeline = isUuid(remoteId)
    ? await prisma.pipeline.findUnique({
        where: { externalId: remoteId },
        select: {
          id: true,
          ownerType: true,
          ownerUserId: true,
          ownerOrganizationTeamId: true,
          ownerOrganizationId: true,
          createdByUserId: true,
          ownerOrganizationTeam: { select: { organizationId: true } },
        },
      })
    : null;
  if (!pipeline || !canReadSharedResource(user, pipeline, accessMode)) {
    throw new AutomationServiceError(
      400,
      'Referenced shared workflow not found',
    );
  }
  if (!sharedResourceVisibilityAtLeastAsBroad(automationOwner, pipeline)) {
    throw new AutomationServiceError(
      400,
      'The referenced workflow is not visible to everyone who can see this schedule. Share the workflow with the same team or organization first.',
    );
  }
  return pipeline.id;
}

/** Every `packaged` pipeline ref a document carries, action and dependencies. */
function packagedPipelineRefs(
  automation: SharedAutomationDocument,
): Array<Extract<SharedAutomationPipelineRef, { source: 'packaged' }>> {
  const action = automation.action;
  const refs: SharedAutomationPipelineRef[] =
    action.type === 'worktree_pipeline'
      ? [action.pipeline]
      : (action.pipelineDependencies ?? []).map(
          (dependency) => dependency.pipeline,
        );
  return refs.flatMap((ref) => (ref.source === 'packaged' ? [ref] : []));
}

/** `pipelineKey` → `pipelineContentHash` of a manifest's packaged pipelines. */
function manifestAutomationPipelineHashes(
  manifest: unknown,
): Map<string, string> {
  const hashes = new Map<string, string>();
  if (!isRecord(manifest) || !Array.isArray(manifest.resources)) {
    return hashes;
  }
  const resources: unknown[] = manifest.resources;
  for (const resource of resources) {
    if (
      isRecord(resource) &&
      resource.kind === 'automation_pipeline' &&
      typeof resource.pipelineKey === 'string' &&
      typeof resource.pipelineContentHash === 'string'
    ) {
      hashes.set(resource.pipelineKey, resource.pipelineContentHash);
    }
  }
  return hashes;
}

/** Whether a stored capability package manifest carries `file_asset` resources. */
function manifestHasFileAssets(manifest: unknown): boolean {
  if (!isRecord(manifest) || !Array.isArray(manifest.resources)) return false;
  const resources: unknown[] = manifest.resources;
  return resources.some(
    (resource) => isRecord(resource) && resource.kind === 'file_asset',
  );
}

/**
 * Every `packaged` ref in a v5 document must name an `automation_pipeline`
 * resource with the same key and content hash in the capability package the
 * document is bound to. Runs inside the write transaction after the package
 * attachment, which already proved that package is the committed upload the
 * document names, so the package row is read by the document's digest.
 */
async function assertPackagedPipelineRefsMatchPackage(
  tx: Prisma.TransactionClient,
  automation: SharedAutomationDocument,
): Promise<void> {
  const refs = packagedPipelineRefs(automation);
  if (refs.length === 0) return;
  const digest = automation.capabilityPackage?.digest;
  const packageRow =
    digest === undefined
      ? null
      : await tx.pipelinePackage.findUnique({
          where: { digest },
          select: { manifest: true },
        });
  if (!packageRow) {
    throw new AutomationServiceError(
      400,
      'Packaged pipelines require the workflow capability package.',
    );
  }
  const hashes = manifestAutomationPipelineHashes(packageRow.manifest);
  for (const ref of refs) {
    const packagedHash = hashes.get(ref.key);
    if (packagedHash === undefined) {
      throw new AutomationServiceError(
        400,
        `Packaged pipeline "${ref.key}" is missing from the workflow capability package.`,
      );
    }
    if (packagedHash !== ref.pipelineContentHash) {
      throw new AutomationServiceError(
        400,
        `Packaged pipeline "${ref.key}" does not match the pipeline in the workflow capability package.`,
      );
    }
  }
}

/**
 * Resolve optional fork lineage. Lineage is dropped rather than rejected when
 * the source is missing or unreadable: revoking a source share must never
 * block a recipient from re-sharing their own copy, and failing loudly would
 * disclose whether an id exists.
 */
async function resolveSavedFrom(
  user: CurrentCanopyApiUser,
  savedFrom: ParsedCreateRequest['savedFrom'],
  accessMode: ResourceAccessMode,
): Promise<{
  savedFromAutomationId: number | null;
  savedFromContentHash: string | null;
}> {
  if (!savedFrom) {
    return { savedFromAutomationId: null, savedFromContentHash: null };
  }
  const source = await loadAutomation(savedFrom.remoteId);
  if (!source || !canReadSharedResource(user, source, accessMode)) {
    return { savedFromAutomationId: null, savedFromContentHash: null };
  }
  return {
    savedFromAutomationId: source.id,
    savedFromContentHash: savedFrom.contentHash,
  };
}

export async function listSharedAutomations(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams,
  accessMode: ResourceAccessMode = 'standard',
) {
  const limit = parseLimit(searchParams.get('limit'));
  const query = searchParams.get('q')?.trim() || undefined;
  const createdByValue = searchParams.get('createdBy')?.trim();
  const createdBy =
    createdByValue === 'me' || createdByValue === 'anyone'
      ? createdByValue
      : undefined;
  if (createdByValue && !createdBy) {
    throw new AutomationServiceError(400, 'createdBy must be "me" or "anyone"');
  }
  const cursorParam = searchParams.get('cursor');
  const cursor = cursorParam ? decodeCursor(cursorParam) : null;
  // Shared lists hide private-only rows (USER-owned with no public link):
  // `private` is a storage value, not an audience. Admin inventory still
  // sees every row, including those left behind by Remove public link.
  const whereClauses: object[] =
    accessMode === 'admin'
      ? []
      : [
          {
            OR: [
              { ownerType: { not: 'USER' } },
              { publicShare: { isNot: null } },
            ],
          },
        ];
  // Scope is an additional predicate, never a replacement for visibility.
  const shareScope = searchParams.get('shareScope');
  if (shareScope === 'private') {
    whereClauses.push({ ownerType: 'USER', ownerUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = searchParams.get('organizationId');
    if (!organizationId || !isUuid(organizationId))
      throw new AutomationServiceError(400, 'organizationId is required');
    whereClauses.push({
      OR: [
        {
          ownerType: 'ORGANIZATION',
          ownerOrganization: { externalId: organizationId },
        },
        {
          ownerType: 'TEAM',
          ownerOrganizationTeam: {
            organization: { externalId: organizationId },
          },
        },
      ],
    });
  } else if (shareScope !== null) {
    throw new AutomationServiceError(
      400,
      'Invalid shared resource inventory scope',
    );
  }
  if (query) {
    whereClauses.push({
      OR: [
        { name: { contains: query, mode: QUERY_MODE_INSENSITIVE } },
        { description: { contains: query, mode: QUERY_MODE_INSENSITIVE } },
      ],
    });
  }
  if (createdBy === 'me') whereClauses.push({ createdByUserId: user.id });
  if (cursor) {
    whereClauses.push({
      OR: [
        { updatedAt: { lt: cursor.updatedAt } },
        {
          AND: [
            { updatedAt: cursor.updatedAt },
            { externalId: { lt: cursor.id } },
          ],
        },
      ],
    });
  }
  const visibilityWhere = buildAutomationVisibilityWhere(user, accessMode);
  if (visibilityWhere) whereClauses.push(visibilityWhere);
  const automations = await prisma.automation.findMany({
    where: whereClauses.length > 0 ? { AND: whereClauses } : undefined,
    include: AUTOMATION_INCLUDE,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });
  const page = automations.slice(0, limit);
  const last = page[page.length - 1];
  return {
    automations: page.map((automation) =>
      toSharedAutomationSummary(automation, user, accessMode),
    ),
    nextCursor:
      automations.length > limit && last
        ? encodeCursor(last.updatedAt, last.externalId)
        : undefined,
  };
}

export async function listSharedAutomationsForBrowserUser(
  user: {
    id: number;
    externalId: string;
    name: string;
    email: string;
    image: string | null;
    role: string;
    status: string;
    isAnonymous: boolean;
    organizationExternalIds: string[];
    organizationTeamExternalIds: string[];
  },
  searchParams: URLSearchParams,
) {
  const memberships = await prisma.user.findUnique({
    where: { id: user.id },
    select: {
      // personal-org-memberships: authorization -- Resource authorization retains every organization the authenticated owner may access.
      organizationUsers: {
        where: {
          organization: {
            externalId: { in: user.organizationExternalIds },
          },
        },
        select: {
          organizationId: true,
          role: true,
          organization: {
            select: { externalId: true, personalOwnerUserId: true },
          },
        },
      },
      organizationTeamUsers: {
        where: {
          organizationTeam: {
            externalId: { in: user.organizationTeamExternalIds },
          },
        },
        select: {
          organizationTeamId: true,
          organizationTeam: {
            select: { organizationId: true, externalId: true },
          },
        },
      },
    },
  });
  if (!memberships) {
    throw new AutomationServiceError(404, 'User not found');
  }
  const role =
    user.role === 'ADMIN' || user.role === 'DEVELOPER' ? user.role : 'VIEWER';
  const status =
    user.status === 'PENDING' || user.status === 'INACTIVE'
      ? user.status
      : 'ACTIVE';
  const organizationContext = projectUserOrganizationContext({
    ...memberships,
    id: user.id,
  });
  const apiUser: CurrentCanopyApiUser = {
    apiKeyId: 0,
    apiKeySource: 'MANUAL',
    id: user.id,
    externalId: user.externalId,
    name: user.name,
    email: user.email,
    image: user.image,
    role,
    status,
    isAnonymous: user.isAnonymous,
    isServiceAccount: false,
    ...organizationContext,
  };
  return listSharedAutomations(apiUser, searchParams);
}

export async function createSharedAutomation(
  user: CurrentCanopyApiUser,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryCreateOptions & AutomationPublicationOptions = {},
) {
  const createRequest = parseCreateRequestBody(bodyText);
  const parsed = parseSharedAutomation(createRequest.automation, {
    keepPluginPins: options.keepPluginPins === true,
  });
  await assertNotRetiredChatForm(parsed.automation);
  const pipelinePluginPins = pipelinePluginPinsForWrite(
    createRequest.pipelinePluginPins,
    parsed.automation,
    options,
  );
  const ownerData = await resolveSharedResourceOwnerForCreate(
    user,
    createRequest,
    accessMode,
  );

  const existing = await prisma.automation.findFirst({
    where: {
      contentHash: parsed.contentHash,
      ...ownerData,
    },
    include: AUTOMATION_INCLUDE,
  });
  if (existing) {
    if (options.onCommit) {
      await prisma.$transaction(async (tx) => {
        await options.onCommit?.(tx, {
          kind: 'library_automation',
          externalId: existing.externalId,
        });
      });
    }
    return toSharedAutomationDetail(existing, user, accessMode);
  }

  const ownerRecord = await enrichOwnerForVisibility(ownerData);
  const referencedPipelineId = await resolveReferencedPipelineId(
    user,
    parsed,
    ownerRecord,
    accessMode,
  );
  const savedFrom = await resolveSavedFrom(
    user,
    createRequest.savedFrom,
    accessMode,
  );

  let createdExternalId: string;
  try {
    createdExternalId = await prisma.$transaction(async (tx) => {
      const created = await tx.automation.create({
        data: {
          name: parsed.automation.name,
          description: parsed.automation.description,
          rawAutomation: parsed.automation as unknown as Prisma.InputJsonValue,
          ...(pipelinePluginPins
            ? {
                pipelinePluginPins: requirePrismaInputJsonValue(
                  storedPipelinePluginPinsValue(
                    parsed.contentHash,
                    pipelinePluginPins,
                  ),
                ),
              }
            : {}),
          contentHash: parsed.contentHash,
          triggerKind: parsed.triggerKind,
          actionType: parsed.actionType,
          createdByUserId: user.id,
          referencedPipelineId,
          ...savedFrom,
          ...ownerData,
        },
      });
      if (parsed.automation.capabilityPackage !== undefined) {
        await applyAutomationPackageAttachment(tx, {
          automationId: created.id,
          ownerUserId: user.id,
          expectedDigest: parsed.automation.capabilityPackage.digest,
          distributionMode: 'package',
          ...(createRequest.committedPackageUploadId !== undefined
            ? {
                committedPackageUploadId:
                  createRequest.committedPackageUploadId,
              }
            : {}),
        });
      }
      await assertPackagedPipelineRefsMatchPackage(tx, parsed.automation);
      await tx.automationRevision.create({
        data: buildAutomationRevisionCreateData({
          automationId: created.id,
          savedByUser: user,
          action: 'CREATE',
          oldAutomation: null,
          newAutomation: parsed.automation,
        }),
      });
      await options.onCommit?.(tx, {
        kind: 'library_automation',
        externalId: created.externalId,
      });
      return created.externalId;
    });
  } catch (error) {
    if (!isUniqueConstraintError(error)) {
      throw error;
    }
    // A concurrent identical share (or a concurrent fork with the same
    // saved-copy identity) won the race. Return the winner instead of a 500.
    const winner = await prisma.automation.findFirst({
      where:
        savedFrom.savedFromAutomationId != null
          ? {
              ownerUserId: ownerData.ownerUserId,
              savedFromAutomationId: savedFrom.savedFromAutomationId,
              savedFromContentHash: savedFrom.savedFromContentHash,
            }
          : { contentHash: parsed.contentHash, ...ownerData },
      include: AUTOMATION_INCLUDE,
    });
    if (!winner) {
      throw error;
    }
    if (options.onCommit) {
      await prisma.$transaction(async (tx) => {
        await options.onCommit?.(tx, {
          kind: 'library_automation',
          externalId: winner.externalId,
        });
      });
    }
    return toSharedAutomationDetail(winner, user, accessMode);
  }
  const automation = await loadAutomation(createdExternalId);
  if (!automation) {
    throw new AutomationServiceError(
      500,
      'Created Automation could not be loaded',
    );
  }
  const audience = shareAudience(automation);
  if (audience) {
    recordAutomationShareEvent(
      'PUBLISHED',
      audience,
      automation.externalId,
      automation.id,
      user.id,
    );
  }
  return toSharedAutomationDetail(automation, user, accessMode);
}

export async function getSharedAutomation(
  user: CurrentCanopyApiUser,
  automationId: string,
  accessMode: ResourceAccessMode = 'standard',
  readerVersion = 1,
): Promise<ReturnType<typeof toSharedAutomationDetail>> {
  const automation = await loadAutomation(automationId);
  if (!automation || !canReadSharedResource(user, automation, accessMode)) {
    throw new AutomationServiceError(404, 'Workflow not found');
  }
  // A non-creator opening the detail is the "preview" funnel stage.
  const audience = shareAudience(automation);
  if (audience && automation.createdByUserId !== user.id) {
    recordAutomationShareEvent(
      'VIEWED',
      audience,
      automation.externalId,
      automation.id,
      user.id,
    );
  }
  return toSharedAutomationDetail(automation, user, accessMode, readerVersion);
}

export async function updateSharedAutomation(
  user: CurrentCanopyApiUser,
  automationId: string,
  bodyText: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryUpdateOptions & AutomationPublicationOptions = {},
) {
  const automation = await loadAutomation(automationId);
  if (!automation || !canReadSharedResource(user, automation, accessMode)) {
    throw new AutomationServiceError(404, 'Workflow not found');
  }
  if (!canManageSharedResource(user, automation, accessMode)) {
    throw new AutomationServiceError(
      403,
      'You do not have permission to modify this workflow',
    );
  }
  const updateRequest = parseUpdateRequestBody(bodyText);
  if (
    updateRequest.expectedContentHash !== undefined &&
    updateRequest.expectedContentHash !== automation.contentHash
  ) {
    throw new AutomationServiceError(
      409,
      'Workflow has changed since it was loaded',
    );
  }
  // A write that reuses the stored owner fails closed on a team- or org-owned
  // row whose backing org is missing, with the uniform not-found error.
  if (
    options.expectedOwner !== undefined ||
    updateRequest.shareScope === undefined
  ) {
    if (existingSharedResourceOwnerOrg(automation).kind === 'unresolvable') {
      throw new AutomationServiceError(404, 'Workflow not found');
    }
  }

  const parsed = parseSharedAutomation(updateRequest.automation, {
    keepPluginPins: options.keepPluginPins === true,
  });
  const ownerData =
    options.expectedOwner !== undefined ||
    updateRequest.shareScope === undefined
      ? undefined
      : await resolveSharedResourceOwnerForCreate(
          user,
          {
            shareScope: updateRequest.shareScope,
            teamId: updateRequest.teamId,
            organizationId: updateRequest.organizationId,
          },
          accessMode,
        );
  const contentChanged = parsed.contentHash !== automation.contentHash;
  if (contentChanged) await assertNotRetiredChatForm(parsed.automation);
  const pipelinePluginPins = pipelinePluginPinsForWrite(
    updateRequest.pipelinePluginPins,
    parsed.automation,
    options,
  );
  if (
    !contentChanged &&
    ownerData === undefined &&
    updateRequest.revokePublicShare === undefined
  ) {
    if (options.expectNoPackage) {
      await prisma.$transaction(async (tx) => {
        await validateLockedAutomationUpdate(
          tx,
          automation,
          user,
          accessMode,
          false,
          false,
          options.expectedOwner,
          options.expectNoPackage,
        );
      });
    }
    return toSharedAutomationDetail(automation, user, accessMode);
  }

  // Re-validate the pipeline reference against the owner the automation will
  // have after this update (scope may be broadening).
  const ownerRecord = await enrichOwnerForVisibility(
    ownerData ?? {
      ownerType: automation.ownerType,
      ownerUserId: automation.ownerUserId,
      ownerOrganizationTeamId: automation.ownerOrganizationTeamId,
      ownerOrganizationId: automation.ownerOrganizationId,
    },
  );
  const referencedPipelineId = await resolveReferencedPipelineId(
    user,
    parsed,
    ownerRecord,
    accessMode,
  );

  const oldAutomation = readStoredAutomationDocument(automation);
  await prisma.$transaction(async (tx) => {
    await validateLockedAutomationUpdate(
      tx,
      automation,
      user,
      accessMode,
      ownerData !== undefined && ownerData.ownerType !== 'USER',
      updateRequest.revokePublicShare !== undefined,
      options.expectedOwner,
      options.expectNoPackage,
    );

    // Conditional write: the row must still carry the content hash this
    // request was validated against, so a concurrent update committed between
    // load and write surfaces as 409 instead of being silently overwritten.
    const written = await tx.automation.updateMany({
      where: { id: automation.id, contentHash: automation.contentHash },
      data: {
        ...(contentChanged
          ? {
              name: parsed.automation.name,
              description: parsed.automation.description,
              rawAutomation:
                parsed.automation as unknown as Prisma.InputJsonValue,
              // Pins belong to the content they were reviewed with: a
              // content change replaces them (none from an older client).
              pipelinePluginPins: pipelinePluginPins
                ? requirePrismaInputJsonValue(
                    storedPipelinePluginPinsValue(
                      parsed.contentHash,
                      pipelinePluginPins,
                    ),
                  )
                : Prisma.DbNull,
              contentHash: parsed.contentHash,
              triggerKind: parsed.triggerKind,
              actionType: parsed.actionType,
            }
          : {}),
        referencedPipelineId,
        ...(ownerData ?? {}),
      },
    });
    if (written.count === 0) {
      throw new AutomationServiceError(
        409,
        'Workflow has changed since it was loaded',
      );
    }
    if (updateRequest.revokePublicShare) {
      const revoked = await tx.automationPublicShare.deleteMany({
        where: {
          automationId: automation.id,
          externalId: updateRequest.revokePublicShare.externalId,
          updatedAt: updateRequest.revokePublicShare.updatedAt,
        },
      });
      if (revoked.count === 0) {
        throw new AutomationServiceError(
          409,
          'The public link changed before it could be revoked. Refresh and try again.',
        );
      }
    }
    if (contentChanged) {
      const nextPackage = parsed.automation.capabilityPackage;
      const packageChanged =
        automation.packageLink?.package.digest !== nextPackage?.digest;
      if (packageChanged) {
        await applyAutomationPackageAttachment(tx, {
          automationId: automation.id,
          ownerUserId: user.id,
          ...(nextPackage !== undefined
            ? {
                expectedDigest: nextPackage.digest,
                distributionMode: 'package' as const,
              }
            : { distributionMode: 'definition_only' as const }),
          ...(updateRequest.committedPackageUploadId !== undefined
            ? {
                committedPackageUploadId:
                  updateRequest.committedPackageUploadId,
              }
            : {}),
        });
      }
      await assertPackagedPipelineRefsMatchPackage(tx, parsed.automation);
    }
    if (contentChanged) {
      await tx.automationRevision.create({
        data: buildAutomationRevisionCreateData({
          automationId: automation.id,
          savedByUser: user,
          action: 'UPDATE',
          oldAutomation,
          newAutomation: parsed.automation,
        }),
      });
    }
  });
  const updated = await loadAutomation(automation.externalId);
  if (!updated) {
    throw new AutomationServiceError(
      500,
      'Updated Automation could not be loaded',
    );
  }
  if (updateRequest.revokePublicShare) {
    recordAutomationShareEvent(
      'REVOKED',
      'PUBLIC',
      updated.externalId,
      updated.id,
      user.id,
    );
  }
  if (ownerData !== undefined) {
    // Owner transitions are share/unshare moments. Compare the full owner
    // identity, not just the audience enum: a transfer from one team (or
    // org) to another keeps the audience equal but still revokes access for
    // the old audience and publishes to the new one.
    const previousAudience = shareAudience(automation);
    const nextAudience = shareAudience(ownerData);
    const ownerChanged =
      ownerData.ownerType !== automation.ownerType ||
      ownerData.ownerUserId !== automation.ownerUserId ||
      ownerData.ownerOrganizationTeamId !==
        automation.ownerOrganizationTeamId ||
      ownerData.ownerOrganizationId !== automation.ownerOrganizationId;
    if (nextAudience && ownerChanged) {
      recordAutomationShareEvent(
        'PUBLISHED',
        nextAudience,
        updated.externalId,
        updated.id,
        user.id,
      );
    }
    if (previousAudience && ownerChanged) {
      recordAutomationShareEvent(
        'REVOKED',
        previousAudience,
        updated.externalId,
        updated.id,
        user.id,
      );
    }
  }
  // A revision row is written exactly when the content changed.
  if (contentChanged && shareAudience(ownerData ?? automation)) {
    scheduleAutomationUpdateNotification(
      automation.id,
      parsed.contentHash,
      user.id,
      'revision',
    );
  }
  return toSharedAutomationDetail(updated, user, accessMode);
}

export async function deleteSharedAutomation(
  user: CurrentCanopyApiUser,
  automationId: string,
  accessMode: ResourceAccessMode = 'standard',
  options: LibraryDeleteOptions = {},
): Promise<void> {
  let deletedAutomation: AutomationRecord;
  const expectedOwner = options.expectedOwner;
  try {
    if (expectedOwner !== undefined) {
      deletedAutomation = await prisma.$transaction(async (tx) => {
        const current = await loadLockedAutomation(tx, automationId);
        if (!current || !canReadSharedResource(user, current, accessMode)) {
          throw new AutomationServiceError(404, 'Workflow not found');
        }
        const owner = toAutomationOwnerApi(current);
        if (
          owner.type !== expectedOwner.type ||
          owner.id !== expectedOwner.id
        ) {
          throw new AutomationServiceError(404, 'Workflow not found');
        }
        if (!canManageSharedResource(user, current, accessMode)) {
          throw new AutomationServiceError(
            403,
            'You do not have permission to modify this workflow',
          );
        }
        await tx.automation.delete({ where: { id: current.id } });
        return current;
      });
    } else {
      const automation = await loadAutomation(automationId);
      if (!automation || !canReadSharedResource(user, automation, accessMode)) {
        throw new AutomationServiceError(404, 'Workflow not found');
      }
      if (!canManageSharedResource(user, automation, accessMode)) {
        throw new AutomationServiceError(
          403,
          'You do not have permission to modify this workflow',
        );
      }
      await prisma.automation.delete({ where: { id: automation.id } });
      deletedAutomation = automation;
    }
  } catch (error) {
    if (isForeignKeyConstraintError(error)) {
      throw new AutomationServiceError(
        409,
        'Workflow is in use and cannot be deleted',
      );
    }
    throw error;
  }
  const audience = shareAudience(deletedAutomation);
  if (audience) {
    recordAutomationShareEvent(
      'REVOKED',
      audience,
      deletedAutomation.externalId,
      undefined,
      user.id,
    );
  }
}

export function serializeAutomationError(error: unknown): Response | null {
  if (error instanceof AutomationServiceError) {
    return Response.json(error.body ?? { error: error.message }, {
      status: error.status,
    });
  }
  if (error instanceof AutomationParseError) {
    return Response.json({ error: error.message }, { status: 400 });
  }
  if (error instanceof SharedResourceAuthError) {
    return sharedResourceAuthErrorResponse(error);
  }
  const packageError = pipelinePackageRouteError(error);
  if (packageError) return packageError;
  return null;
}

/** Snapshot API keeps the public-share row ID and package negotiation unchanged. */
export async function getPublicAutomationShare(
  externalId: string,
  readerVersion = 1,
): Promise<PublicAutomationShareSnapshot | null> {
  return (
    (await getPublicAutomationDetail(externalId, readerVersion))?.snapshot ??
    null
  );
}
