import { lockCloudWorkspace } from '@/lib/cloud/cloud-lifecycle-service';
import { randomUUID } from 'node:crypto';
import {
  SHARED_WORKSPACE_TEMPLATE_READER_VERSION,
  validateSharedWorkspaceTemplateDocument,
  workspaceTemplateForReader,
  WORKSPACE_LABEL,
  WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER,
  workspaceTemplateSharePath,
  type PublicWorkspaceTemplateShareSnapshot,
  type SharedWorkspaceTemplateDocument,
  type WorkspaceTemplateShareAudience,
  type WorkspaceTemplateShareSummary,
} from '@canopy/protocol';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import {
  createWorkspaceWithDisposition,
  completeClaimedWorkspaceTemplateInstallation,
  ensureAccount,
  type CloudWorkspaceSummary,
} from '@/lib/cloud/cloud-service';
import { prisma } from '@/lib/prisma';
import { recordShareEvent } from '@/lib/share-analytics/share-analytics-service';
import { notifySharedItemUpdated } from '@/lib/shared-item-updates/notify-service';
import {
  removeWorkspaceTemplateCloudInstall,
  upsertWorkspaceTemplateCloudInstall,
} from '@/lib/shared-item-updates/subscription-service';
import { isUuid } from '@/lib/uuid';
import type { Prisma } from '../../../generated/client';
import { parseSharedSkill, SkillParseError } from '../skills/skill-parser';
import {
  scanSharedSkillForSecrets,
  templateInstallSkillSecretMessage,
} from '@canopy/protocol/skills';
import { resolveWorkspaceTemplateRefsForUser } from './resolve-refs';
import {
  hashWorkspaceTemplateDocument,
  WorkspaceTemplateServiceError,
  type WorkspaceTemplateServiceErrorCode,
} from './workspace-template-core';
import {
  templatePublicationSecretRefusal,
  WorkspaceTemplateSecretRefusalError,
} from './workspace-template-secret-refusal';
import { applyCapabilityPackageAttachment } from '@/lib/pipelines/pipeline-package-service';
import { pipelinePackageRouteError } from '@/lib/pipelines/pipeline-package-route';
import { toPipelinePackageSummary } from '@/lib/pipelines/pipeline-package-summary';
import { requiredPipelinePackageClientVersion } from '@canopy/protocol/pipelines';
import {
  canReadSharedResource,
  resolveSharedResourceOwnerForCreate,
  SharedResourceAuthError,
  sharedResourceRefusalBody,
  type SharedResourceRefusalBody,
} from '@/lib/shared-resources/shared-resource-auth';
import { CLOUD_WORKSPACE_REVISION_BUMP } from '@/lib/cloud/cloud-workspace-revision';

/**
 * A refused audience that keeps the shared-resource refusal body, so share
 * clients can explain an organization without a plan or a viewer role.
 */
class WorkspaceTemplateRefusalError extends WorkspaceTemplateServiceError {
  constructor(
    status: number,
    readonly body: SharedResourceRefusalBody,
  ) {
    super(status, body.error);
    this.name = 'WorkspaceTemplateRefusalError';
  }
}

/**
 * Refuses an install before any of the template's skills is created when one
 * of them looks like it holds a secret, so a refused install writes no skill.
 * The person installing can't edit the template, so the copy points them to
 * whoever shared it.
 */
function assertTemplateSkillsHoldNoSecret(
  document: SharedWorkspaceTemplateDocument,
): void {
  for (const customSkill of document.customSkills) {
    const finding = scanSharedSkillForSecrets({
      skillName: customSkill.name,
      files: [{ path: 'SKILL.md', text: customSkill.rawSkill }],
    });
    if (finding === null) continue;
    throw new WorkspaceTemplateServiceError(
      422,
      templateInstallSkillSecretMessage(finding),
    );
  }
}

/**
 * Whether an existing share's new audience reaches people it doesn't reach
 * now. A public share already reaches everyone, so moving it never widens it,
 * and an organization share moved to one of that organization's own teams
 * narrows it. Anything else that changes the audience widens it: a team to
 * its organization, one team to another, or anything to public. A team whose
 * organization can't be read counts as widening.
 */
async function templateAudienceWidens(
  tx: Prisma.TransactionClient,
  current: {
    audience: WorkspaceTemplateShareAudience;
    ownerOrganizationTeamId: number | null;
    ownerOrganizationId: number | null;
  },
  next: {
    audience: WorkspaceTemplateShareAudience;
    ownerOrganizationTeamId: number | null;
    ownerOrganizationId: number | null;
  },
): Promise<boolean> {
  if (current.audience === 'PUBLIC') return false;
  if (
    next.audience === current.audience &&
    next.ownerOrganizationTeamId === current.ownerOrganizationTeamId &&
    next.ownerOrganizationId === current.ownerOrganizationId
  )
    return false;
  if (
    current.audience === 'ORGANIZATION' &&
    next.audience === 'TEAM' &&
    current.ownerOrganizationId !== null &&
    next.ownerOrganizationTeamId !== null
  ) {
    const team = await tx.organizationTeam.findFirst({
      where: {
        id: next.ownerOrganizationTeamId,
        organization: { deletedAt: null },
      },
      select: { organizationId: true },
    });
    return team?.organizationId !== current.ownerOrganizationId;
  }
  return true;
}

export function canReadWorkspaceTemplateShare(
  user: CurrentCanopyApiUser,
  share: {
    audience?: WorkspaceTemplateShareAudience;
    createdByUserId?: number;
    ownerOrganizationTeamId?: number | null;
    ownerOrganizationId?: number | null;
  },
): boolean {
  if (share.audience === undefined || share.audience === 'PUBLIC') return true;
  return canReadSharedResource(user, {
    ownerType: share.audience === 'TEAM' ? 'TEAM' : 'ORGANIZATION',
    createdByUserId: share.createdByUserId,
    ownerOrganizationTeamId: share.ownerOrganizationTeamId,
    ownerOrganizationId: share.ownerOrganizationId,
  });
}

const TEMPLATE_MUTATION_SELECT = {
  id: true,
  externalId: true,
  curated: true,
  pinnedContentHash: true,
  audience: true,
  createdByUserId: true,
  ownerOrganizationTeamId: true,
  ownerOrganizationId: true,
} satisfies Prisma.WorkspaceTemplateShareSelect;

function requireCuratedPublicAudience(
  share: { curated: boolean },
  audience: WorkspaceTemplateShareAudience,
): void {
  if (share.curated && audience !== 'PUBLIC') {
    throw new WorkspaceTemplateServiceError(
      409,
      `Curated ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} shares must stay public.`,
    );
  }
}

function templateMutationWhere(
  user: CurrentCanopyApiUser,
): Prisma.WorkspaceTemplateShareWhereInput {
  return {
    createdByUserId: user.id,
    revokedAt: null,
    OR: [
      { audience: 'PUBLIC' },
      {
        audience: 'TEAM',
        ownerOrganizationTeamId: { in: user.organizationTeamIds },
      },
      {
        audience: 'ORGANIZATION',
        ownerOrganizationId: { in: user.organizationIds },
      },
    ],
  };
}

type TemplateShareOwner = Parameters<typeof canReadWorkspaceTemplateShare>[1];

function recordTemplatePublication(
  previous: TemplateShareOwner | null,
  next: TemplateShareOwner,
  externalId: string,
  actorUserId: number,
): void {
  if (
    previous &&
    (previous.audience ?? 'PUBLIC') === (next.audience ?? 'PUBLIC') &&
    (previous.ownerOrganizationTeamId ?? null) ===
      (next.ownerOrganizationTeamId ?? null) &&
    (previous.ownerOrganizationId ?? null) ===
      (next.ownerOrganizationId ?? null)
  )
    return;
  if (previous)
    void recordShareEvent({
      entityType: 'WORKSPACE_TEMPLATE',
      eventType: 'REVOKED',
      surface: 'API',
      audience: previous.audience ?? 'PUBLIC',
      entityExternalId: externalId,
      actorUserId,
    });
  void recordShareEvent({
    entityType: 'WORKSPACE_TEMPLATE',
    eventType: 'PUBLISHED',
    surface: 'API',
    audience: next.audience ?? 'PUBLIC',
    entityExternalId: externalId,
    actorUserId,
  });
}

/**
 * Tell installers a template they installed was republished with new content.
 * Runs after the owner's write commits, only when the pinned hash moved.
 * Scheduling must never fail that save.
 */
function scheduleTemplateRepublishNotification(
  shareId: number,
  previousContentHash: string,
  pinnedContentHash: string,
  actorUserId: number,
): void {
  if (previousContentHash === pinnedContentHash) return;
  try {
    notifySharedItemUpdated({
      kind: 'workspace-template',
      itemId: shareId,
      contentHash: pinnedContentHash,
      actorUserId,
      trigger: 'template-republish',
    });
  } catch {
    // The notify service already swallows its own failures.
  }
}

// Re-exported so the existing route, action, and test call sites keep importing
// these from the service. The definitions live in the leaf module so the
// curated Blueprint seed can take them without this file's Prisma/Next graph.
//
// The re-export means production reaches ONE class through two specifiers, so
// `instanceof WorkspaceTemplateServiceError` (which `serializeWorkspaceTemplateError`
// depends on) holds for errors thrown from either. A test that `jest.mock`s
// this module with a locally declared error class breaks that identity, and
// would silently turn a 4xx from `blueprint-admin-service` into a 500. Every
// such test today also mocks `blueprint-admin-service`, which is what keeps
// them correct; keep mocking both, or mock neither.
export {
  hashWorkspaceTemplateDocument,
  WorkspaceTemplateServiceError,
  type WorkspaceTemplateServiceErrorCode,
};

export interface WorkspaceTemplateShareInfo {
  externalId: string;
  sharePath: string;
  pinnedContentHash: string;
}

interface WorkspaceTemplateAudienceInput {
  audience?: WorkspaceTemplateShareAudience;
  teamId?: string;
  organizationId?: string;
}

export interface ResolvedTemplateAudience {
  audience: WorkspaceTemplateShareAudience;
  ownerOrganizationTeamId: number | null;
  ownerOrganizationId: number | null;
}

/** Checks the caller may share to the audience; reads outside any transaction. */
export async function resolveTemplateAudience(
  user: CurrentCanopyApiUser,
  input: WorkspaceTemplateAudienceInput,
): Promise<ResolvedTemplateAudience> {
  const audience = input.audience ?? 'PUBLIC';
  if (audience === 'PUBLIC') {
    return {
      audience,
      ownerOrganizationTeamId: null,
      ownerOrganizationId: null,
    };
  }
  try {
    const owner = await resolveSharedResourceOwnerForCreate(user, {
      shareScope: audience === 'TEAM' ? 'team' : 'organization',
      teamId: input.teamId,
      organizationId: input.organizationId,
    });
    return {
      audience,
      ownerOrganizationTeamId: owner.ownerOrganizationTeamId,
      ownerOrganizationId: owner.ownerOrganizationId,
    };
  } catch (error) {
    if (error instanceof SharedResourceAuthError) {
      throw new WorkspaceTemplateRefusalError(
        error.status,
        sharedResourceRefusalBody(error.message, error.code, error.refusal),
      );
    }
    throw error;
  }
}

function inputJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function validatedDocument(
  value: unknown,
  keepPluginPins = false,
): SharedWorkspaceTemplateDocument {
  const result = validateSharedWorkspaceTemplateDocument(value, {
    keepPluginPins,
  });
  if (!result.ok) throw new WorkspaceTemplateServiceError(400, result.error);
  return result.document;
}

/**
 * CAN-10044 rule W4: a desktop's publication keeps the plugin pins its main
 * process read from its own catalog (`keepPluginPins`); a cloud workspace's
 * has no reviewed commit to pin, so it keeps the unpinned read.
 */
function validatedPublicationDocument(
  value: unknown,
  keepPluginPins = false,
): SharedWorkspaceTemplateDocument {
  const document = validatedDocument(value, keepPluginPins);
  return {
    ...document,
    customSkills: document.customSkills.map((customSkill) => {
      try {
        const parsed = parseSharedSkill(customSkill.rawSkill);
        if (parsed.name !== customSkill.name) {
          throw new WorkspaceTemplateServiceError(
            400,
            `Custom skill "${customSkill.name}" does not match the embedded skill name "${parsed.name}".`,
          );
        }
        return customSkill;
      } catch (error) {
        if (error instanceof WorkspaceTemplateServiceError) throw error;
        if (!(error instanceof SkillParseError)) throw error;
        throw new WorkspaceTemplateServiceError(
          400,
          `Custom skill "${customSkill.name}" is invalid: ${error.message}.`,
        );
      }
    }),
  };
}

const hashDocument = hashWorkspaceTemplateDocument;

function shareInfo(row: {
  externalId: string;
  pinnedContentHash: string;
}): WorkspaceTemplateShareInfo {
  return {
    externalId: row.externalId,
    sharePath: workspaceTemplateSharePath(row.externalId),
    pinnedContentHash: row.pinnedContentHash,
  };
}

export async function resolveOwnedSourceWorkspaceId(
  userId: number,
  externalId: string | undefined,
  db: Prisma.TransactionClient = prisma,
): Promise<number | undefined> {
  if (externalId === undefined) return undefined;
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(
      400,
      'sourceCloudWorkspaceExternalId must be a UUID.',
    );
  }
  const workspace = await db.cloudWorkspace.findFirst({
    where: {
      externalId,
      archivedAt: null,
      account: { userId },
    },
    select: { id: true },
  });
  if (!workspace) {
    throw new WorkspaceTemplateServiceError(
      404,
      `${WORKSPACE_LABEL} not found.`,
    );
  }
  return workspace.id;
}

export async function createWorkspaceTemplateShare(
  user: CurrentCanopyApiUser,
  value: unknown,
  options: {
    sourceCloudWorkspaceId?: number;
    clientPublicationKey?: string;
    expectedPackageDigest?: string;
    committedPackageUploadId?: string;
    detachPackage?: boolean;
  } & WorkspaceTemplateAudienceInput = {},
): Promise<WorkspaceTemplateShareInfo> {
  const publicationKey = options.clientPublicationKey;
  if (publicationKey !== undefined && !isUuid(publicationKey)) {
    throw new WorkspaceTemplateServiceError(
      400,
      'clientPublicationKey must be a UUID.',
    );
  }
  if (
    options.sourceCloudWorkspaceId !== undefined &&
    publicationKey !== undefined
  ) {
    throw new WorkspaceTemplateServiceError(
      400,
      `Choose either a source ${WORKSPACE_LABEL.toLowerCase()} or a client publication key.`,
    );
  }
  if (options.sourceCloudWorkspaceId !== undefined) {
    const published = await publishWorkspaceTemplateShareForSource(
      user,
      options.sourceCloudWorkspaceId,
      value,
      options,
    );
    return shareInfo(published);
  }
  const document = validatedPublicationDocument(value, true);
  const secretRefusal = templatePublicationSecretRefusal(document);
  if (secretRefusal) throw secretRefusal;
  const pinnedContentHash = hashDocument(document);
  const audience = await resolveTemplateAudience(user, options);
  const published = await prisma.$transaction(async (tx) => {
    if (publicationKey !== undefined) {
      const lockKey = `workspace-template-client-publish:${user.id}:${publicationKey}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      await tx.$queryRaw`SELECT id FROM workspace_template_shares
        WHERE created_by_user_id = ${user.id}
          AND client_publication_key = ${publicationKey}::uuid
          AND revoked_at IS NULL FOR UPDATE`;
      const existing = await tx.workspaceTemplateShare.findFirst({
        where: {
          createdByUserId: user.id,
          clientPublicationKey: publicationKey,
          revokedAt: null,
        },
        select: TEMPLATE_MUTATION_SELECT,
      });
      if (existing) {
        if (!canReadWorkspaceTemplateShare(user, existing)) {
          throw new WorkspaceTemplateServiceError(404, 'Share not found.');
        }
        requireCuratedPublicAudience(existing, audience.audience);
        const updated = await tx.workspaceTemplateShare.updateMany({
          where: { id: existing.id, ...templateMutationWhere(user) },
          data: {
            pinnedDocument: inputJson(document),
            pinnedContentHash,
            pinnedName: document.name,
            pinnedDescription: document.description,
            ...audience,
          },
        });
        if (updated.count === 1) {
          if (
            options.expectedPackageDigest !== undefined ||
            options.committedPackageUploadId !== undefined ||
            options.detachPackage === true
          )
            await applyCapabilityPackageAttachment(tx, {
              owner: { kind: 'blueprint', subjectId: existing.id },
              ownerUserId: user.id,
              ...(options.expectedPackageDigest === undefined
                ? { distributionMode: 'definition_only' as const }
                : {
                    distributionMode: 'package' as const,
                    expectedDigest: options.expectedPackageDigest,
                    contentHash: pinnedContentHash,
                  }),
              ...(options.committedPackageUploadId === undefined
                ? {}
                : {
                    committedPackageUploadId: options.committedPackageUploadId,
                  }),
            });
          return {
            share: { externalId: existing.externalId, pinnedContentHash },
            created: false,
            previous: existing,
          };
        }
      }
    }
    const needsPackageId =
      options.expectedPackageDigest !== undefined ||
      options.committedPackageUploadId !== undefined;
    const share = await tx.workspaceTemplateShare.create({
      data: {
        pinnedDocument: inputJson(document),
        pinnedContentHash,
        pinnedName: document.name,
        pinnedDescription: document.description,
        createdByUserId: user.id,
        sourceCloudWorkspaceId: undefined,
        clientPublicationKey: publicationKey,
        ...audience,
      },
      select: {
        ...(needsPackageId ? { id: true } : {}),
        externalId: true,
        pinnedContentHash: true,
      },
    });
    if (needsPackageId && 'id' in share)
      await applyCapabilityPackageAttachment(tx, {
        owner: { kind: 'blueprint', subjectId: share.id },
        ownerUserId: user.id,
        ...(options.expectedPackageDigest === undefined
          ? { distributionMode: 'definition_only' as const }
          : {
              distributionMode: 'package' as const,
              expectedDigest: options.expectedPackageDigest,
              contentHash: pinnedContentHash,
            }),
        ...(options.committedPackageUploadId === undefined
          ? {}
          : { committedPackageUploadId: options.committedPackageUploadId }),
      });
    return { share, created: true, previous: null };
  });
  recordTemplatePublication(
    published.previous,
    audience,
    published.share.externalId,
    user.id,
  );
  if (published.previous)
    scheduleTemplateRepublishNotification(
      published.previous.id,
      published.previous.pinnedContentHash,
      pinnedContentHash,
      user.id,
    );
  return shareInfo(published.share);
}

export interface SourceWorkspaceTemplatePublishResult extends WorkspaceTemplateShareInfo {
  created: boolean;
}

/**
 * A caller's transaction to write in (CAN-6924: the web core commits its
 * replay outcome with the share). Effects that must follow the commit, such
 * as notifications and share events, go to `afterCommit`.
 */
export interface TemplateShareTransaction {
  readonly tx: Prisma.TransactionClient;
  readonly afterCommit: (effect: () => void) => void;
}

export async function publishWorkspaceTemplateShareForSource(
  user: CurrentCanopyApiUser,
  sourceCloudWorkspaceId: number,
  value: unknown,
  options: {
    skillPackages?: Array<{ clientKey: string; packageId: number }>;
    /** Resolved before a caller's transaction, whose connection it can't share. */
    resolvedAudience?: ResolvedTemplateAudience;
  } & WorkspaceTemplateAudienceInput = {},
  inTransaction?: TemplateShareTransaction,
): Promise<SourceWorkspaceTemplatePublishResult> {
  const document = validatedPublicationDocument(value);
  // A new share is always checked. Republishing the same text to the same or
  // a narrower audience isn't, so a stored share can still be narrowed
  // (CAN-7325, the rule CAN-7226 uses for skill updates).
  const secretRefusal = templatePublicationSecretRefusal(document);
  const pinnedContentHash = hashDocument(document);
  const audience =
    options.resolvedAudience ?? (await resolveTemplateAudience(user, options));
  const lockKey = `workspace-template-publish:${sourceCloudWorkspaceId}`;
  const write = async (tx: Prisma.TransactionClient) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
    const source = await tx.cloudWorkspace.findFirst({
      where: {
        id: sourceCloudWorkspaceId,
        account: { userId: user.id },
      },
      select: { sharedTemplateExternalId: true },
    });
    if (!source) {
      throw new WorkspaceTemplateServiceError(
        404,
        `${WORKSPACE_LABEL} not found.`,
      );
    }

    let share: { id: number; externalId: string; pinnedContentHash: string };
    let created = false;
    let previous: TemplateShareOwner | null = null;
    let previousContentHash: string | null = null;
    if (source.sharedTemplateExternalId) {
      await tx.$queryRaw`SELECT id FROM workspace_template_shares
        WHERE external_id = ${source.sharedTemplateExternalId}::uuid FOR UPDATE`;
      const mutable = await tx.workspaceTemplateShare.findFirst({
        where: {
          externalId: source.sharedTemplateExternalId,
          createdByUserId: user.id,
          revokedAt: null,
        },
        select: TEMPLATE_MUTATION_SELECT,
      });
      if (mutable) {
        if (!canReadWorkspaceTemplateShare(user, mutable)) {
          throw new WorkspaceTemplateServiceError(404, 'Share not found.');
        }
        requireCuratedPublicAudience(mutable, audience.audience);
        if (
          secretRefusal &&
          (mutable.pinnedContentHash !== pinnedContentHash ||
            (await templateAudienceWidens(tx, mutable, audience)))
        )
          throw secretRefusal;
        const updated = await tx.workspaceTemplateShare.updateMany({
          where: { id: mutable.id, ...templateMutationWhere(user) },
          data: {
            pinnedDocument: inputJson(document),
            pinnedContentHash,
            pinnedName: document.name,
            pinnedDescription: document.description,
            sourceCloudWorkspaceId,
            ...audience,
          },
        });
        if (updated.count === 1) {
          previous = mutable;
          previousContentHash = mutable.pinnedContentHash;
          share = {
            id: mutable.id,
            externalId: mutable.externalId,
            pinnedContentHash,
          };
        } else {
          created = true;
          if (secretRefusal) throw secretRefusal;
          share = await tx.workspaceTemplateShare.create({
            data: {
              pinnedDocument: inputJson(document),
              pinnedContentHash,
              pinnedName: document.name,
              pinnedDescription: document.description,
              createdByUserId: user.id,
              sourceCloudWorkspaceId,
              ...audience,
            },
            select: { id: true, externalId: true, pinnedContentHash: true },
          });
        }
      } else {
        created = true;
        if (secretRefusal) throw secretRefusal;
        share = await tx.workspaceTemplateShare.create({
          data: {
            pinnedDocument: inputJson(document),
            pinnedContentHash,
            pinnedName: document.name,
            pinnedDescription: document.description,
            createdByUserId: user.id,
            sourceCloudWorkspaceId,
            ...audience,
          },
          select: { id: true, externalId: true, pinnedContentHash: true },
        });
      }
    } else {
      created = true;
      if (secretRefusal) throw secretRefusal;
      share = await tx.workspaceTemplateShare.create({
        data: {
          pinnedDocument: inputJson(document),
          pinnedContentHash,
          pinnedName: document.name,
          pinnedDescription: document.description,
          createdByUserId: user.id,
          sourceCloudWorkspaceId,
          ...audience,
        },
        select: { id: true, externalId: true, pinnedContentHash: true },
      });
    }
    await tx.cloudWorkspace.update({
      where: { id: sourceCloudWorkspaceId },
      data: {
        sharedTemplateExternalId: share.externalId,
        sharedTemplateContentHash: share.pinnedContentHash,
      },
    });
    if (options.skillPackages !== undefined) {
      await tx.workspaceTemplateShareSkillPackageLink.deleteMany({
        where: { shareId: share.id },
      });
    }
    if ((options.skillPackages?.length ?? 0) > 0) {
      await tx.workspaceTemplateShareSkillPackageLink.createMany({
        data: options.skillPackages!.map(({ clientKey, packageId }) => ({
          shareId: share.id,
          clientKey,
          packageId,
        })),
      });
    }
    return {
      ...shareInfo(share),
      shareId: share.id,
      created,
      previous,
      previousContentHash,
    };
  };
  const published = inTransaction
    ? await write(inTransaction.tx)
    : await prisma.$transaction(write);
  const effects = (): void => {
    recordTemplatePublication(
      published.previous,
      audience,
      published.externalId,
      user.id,
    );
    if (published.previousContentHash !== null)
      scheduleTemplateRepublishNotification(
        published.shareId,
        published.previousContentHash,
        published.pinnedContentHash,
        user.id,
      );
  };
  if (inTransaction) inTransaction.afterCommit(effects);
  else effects();
  return { ...shareInfo(published), created: published.created };
}

async function mutableShare(
  user: CurrentCanopyApiUser,
  externalId: string,
  db: Prisma.TransactionClient = prisma,
) {
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  const share = await db.workspaceTemplateShare.findFirst({
    where: { externalId, createdByUserId: user.id, revokedAt: null },
    select: TEMPLATE_MUTATION_SELECT,
  });
  if (!share || !canReadWorkspaceTemplateShare(user, share)) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  return share;
}

export async function listWorkspaceTemplateShares(
  user: CurrentCanopyApiUser,
  searchParams: URLSearchParams = new URLSearchParams(),
  db: Prisma.TransactionClient = prisma,
): Promise<{ shares: WorkspaceTemplateShareSummary[] }> {
  const createdBy = searchParams.get('createdBy')?.trim();
  if (createdBy && createdBy !== 'me' && createdBy !== 'anyone') {
    throw new WorkspaceTemplateServiceError(
      400,
      'createdBy must be "me" or "anyone"',
    );
  }
  const filters: Prisma.WorkspaceTemplateShareWhereInput[] = [];
  const query = searchParams.get('q')?.trim();
  if (query) {
    filters.push({
      OR: [
        { pinnedName: { contains: query, mode: 'insensitive' } },
        { pinnedDescription: { contains: query, mode: 'insensitive' } },
      ],
    });
  }
  const shareScope = searchParams.get('shareScope');
  if (shareScope === 'private') {
    filters.push({ audience: 'PUBLIC', createdByUserId: user.id });
  } else if (shareScope === 'organization') {
    const organizationId = searchParams.get('organizationId');
    if (!organizationId || !isUuid(organizationId)) {
      throw new WorkspaceTemplateServiceError(
        400,
        'A valid organizationId is required',
      );
    }
    filters.push({
      OR: [
        {
          audience: 'ORGANIZATION',
          ownerOrganization: { externalId: organizationId },
        },
        {
          audience: 'TEAM',
          ownerOrganizationTeam: {
            organization: { externalId: organizationId },
          },
        },
      ],
    });
  } else if (shareScope === 'team') {
    const teamId = searchParams.get('teamId');
    if (!teamId || !isUuid(teamId)) {
      throw new WorkspaceTemplateServiceError(
        400,
        'A valid teamId is required',
      );
    }
    filters.push({
      audience: 'TEAM',
      ownerOrganizationTeam: { externalId: teamId },
    });
  } else if (shareScope !== null) {
    throw new WorkspaceTemplateServiceError(
      400,
      'Invalid shared resource inventory scope',
    );
  }
  const rows = await db.workspaceTemplateShare.findMany({
    where: {
      revokedAt: null,
      ...(createdBy === 'me' ? { createdByUserId: user.id } : {}),
      ...(filters.length > 0 ? { AND: filters } : {}),
      OR: [
        { audience: 'PUBLIC', createdByUserId: user.id },
        {
          audience: 'TEAM',
          ownerOrganizationTeamId: { in: user.organizationTeamIds },
        },
        {
          audience: 'ORGANIZATION',
          ownerOrganizationId: { in: user.organizationIds },
        },
      ],
    },
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    include: {
      createdByUser: { select: { externalId: true, name: true } },
      ownerOrganizationTeam: {
        select: {
          externalId: true,
          name: true,
          organization: { select: { externalId: true, name: true } },
        },
      },
      ownerOrganization: { select: { externalId: true, name: true } },
    },
  });
  return {
    shares: rows.map((row) => {
      const owner =
        row.audience === 'TEAM' && row.ownerOrganizationTeam
          ? {
              type: 'team' as const,
              id: row.ownerOrganizationTeam.externalId,
              name: row.ownerOrganizationTeam.name,
              organization: {
                id: row.ownerOrganizationTeam.organization.externalId,
                name: row.ownerOrganizationTeam.organization.name,
              },
            }
          : row.audience === 'ORGANIZATION' && row.ownerOrganization
            ? {
                type: 'organization' as const,
                id: row.ownerOrganization.externalId,
                name: row.ownerOrganization.name,
              }
            : {
                type: 'user' as const,
                id: row.createdByUser.externalId,
                name: row.createdByUser.name,
              };
      return {
        externalId: row.externalId,
        sharePath: workspaceTemplateSharePath(row.externalId),
        pinnedContentHash: row.pinnedContentHash,
        name: row.pinnedName,
        description: row.pinnedDescription,
        audience: row.audience,
        owner,
        createdBy: {
          id: row.createdByUser.externalId,
          name: row.createdByUser.name,
        },
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
  };
}

export async function republishWorkspaceTemplateShare(
  user: CurrentCanopyApiUser,
  externalId: string,
  value: unknown,
  options: {
    sourceCloudWorkspaceId?: number;
    expectedPackageDigest?: string;
    committedPackageUploadId?: string;
    detachPackage?: boolean;
  } & WorkspaceTemplateAudienceInput = {},
): Promise<{ pinnedContentHash: string }> {
  const [share, document] = await Promise.all([
    mutableShare(user, externalId),
    Promise.resolve(
      validatedPublicationDocument(
        value,
        options.sourceCloudWorkspaceId === undefined,
      ),
    ),
  ]);
  const secretRefusal = templatePublicationSecretRefusal(document);
  const pinnedContentHash = hashDocument(document);
  if (share.curated && options.audience && options.audience !== 'PUBLIC') {
    throw new WorkspaceTemplateServiceError(
      409,
      `Curated ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} shares must stay public.`,
    );
  }
  const audience =
    options.audience === undefined
      ? undefined
      : await resolveTemplateAudience(user, options);
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM workspace_template_shares
      WHERE external_id = ${externalId}::uuid FOR UPDATE`;
    const current = await tx.workspaceTemplateShare.findFirst({
      where: { externalId, createdByUserId: user.id, revokedAt: null },
      select: TEMPLATE_MUTATION_SELECT,
    });
    if (!current || !canReadWorkspaceTemplateShare(user, current)) {
      throw new WorkspaceTemplateServiceError(404, 'Share not found.');
    }
    requireCuratedPublicAudience(
      current,
      audience?.audience ?? current.audience,
    );
    // New text, or the same text reaching people it doesn't reach now, is a
    // publication; the same text to the same or a narrower audience isn't.
    if (
      secretRefusal &&
      (current.pinnedContentHash !== pinnedContentHash ||
        (audience !== undefined &&
          (await templateAudienceWidens(tx, current, audience))))
    )
      throw secretRefusal;
    const detachPackage =
      options.detachPackage === true ||
      (current.pinnedContentHash !== pinnedContentHash &&
        options.expectedPackageDigest === undefined &&
        options.committedPackageUploadId === undefined);
    const updated = await tx.workspaceTemplateShare.updateMany({
      where: { id: current.id, ...templateMutationWhere(user) },
      data: {
        pinnedDocument: inputJson(document),
        pinnedContentHash,
        pinnedName: document.name,
        pinnedDescription: document.description,
        ...(audience ?? {}),
        ...(options.sourceCloudWorkspaceId === undefined
          ? {}
          : { sourceCloudWorkspaceId: options.sourceCloudWorkspaceId }),
      },
    });
    if (updated.count !== 1) {
      throw new WorkspaceTemplateServiceError(404, 'Share not found.');
    }
    if (options.sourceCloudWorkspaceId === undefined || detachPackage) {
      if (
        options.expectedPackageDigest !== undefined ||
        options.committedPackageUploadId !== undefined ||
        detachPackage
      )
        await applyCapabilityPackageAttachment(tx, {
          owner: { kind: 'blueprint', subjectId: current.id },
          ownerUserId: user.id,
          ...(options.expectedPackageDigest === undefined
            ? { distributionMode: 'definition_only' as const }
            : {
                distributionMode: 'package' as const,
                expectedDigest: options.expectedPackageDigest,
                contentHash: pinnedContentHash,
              }),
          ...(options.committedPackageUploadId === undefined
            ? {}
            : { committedPackageUploadId: options.committedPackageUploadId }),
        });
    }
    if (options.sourceCloudWorkspaceId !== undefined) {
      await tx.cloudWorkspace.update({
        where: { id: options.sourceCloudWorkspaceId },
        data: {
          sharedTemplateExternalId: externalId,
          sharedTemplateContentHash: pinnedContentHash,
        },
      });
    }
    return { pinnedContentHash, previous: current };
  });
  if (audience)
    recordTemplatePublication(result.previous, audience, externalId, user.id);
  scheduleTemplateRepublishNotification(
    result.previous.id,
    result.previous.pinnedContentHash,
    result.pinnedContentHash,
    user.id,
  );
  return { pinnedContentHash: result.pinnedContentHash };
}

export async function revokeWorkspaceTemplateShare(
  user: CurrentCanopyApiUser,
  externalId: string,
  inTransaction?: TemplateShareTransaction,
): Promise<void> {
  const share = await mutableShare(user, externalId, inTransaction?.tx);
  if (share.curated) {
    throw new WorkspaceTemplateServiceError(
      409,
      `Clear ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} curation before revoking this share.`,
    );
  }
  const write = async (tx: Prisma.TransactionClient) => {
    const revoked = await tx.workspaceTemplateShare.updateMany({
      where: { id: share.id, ...templateMutationWhere(user), curated: false },
      data: { revokedAt: new Date(), clientPublicationKey: null },
    });
    if (revoked.count !== 1) {
      throw new WorkspaceTemplateServiceError(
        409,
        `Clear ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} curation before revoking this share.`,
      );
    }
    await tx.cloudWorkspace.updateMany({
      where: { sharedTemplateExternalId: externalId },
      data: {
        sharedTemplateExternalId: null,
        sharedTemplateContentHash: null,
      },
    });
  };
  if (inTransaction) await write(inTransaction.tx);
  else await prisma.$transaction(write);
  const effect = (): void => {
    void recordShareEvent({
      entityType: 'WORKSPACE_TEMPLATE',
      eventType: 'REVOKED',
      surface: 'API',
      audience: share.audience ?? 'PUBLIC',
      entityExternalId: externalId,
      actorUserId: user.id,
    });
  };
  if (inTransaction) inTransaction.afterCommit(effect);
  else effect();
}

async function readWorkspaceTemplateShareSnapshot(
  externalId: string,
  options: {
    clientPackageVersion?: number | null;
    user?: CurrentCanopyApiUser;
    /** CAN-10044: 2 reads plugin pins; anything less, or absent, doesn't. */
    readerVersion?: number;
  } = {},
): Promise<PublicWorkspaceTemplateShareSnapshot | null> {
  if (!isUuid(externalId)) return null;
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: {
      externalId,
      revokedAt: null,
      ...(options.user === undefined ? { audience: 'PUBLIC' as const } : {}),
    },
    select: {
      externalId: true,
      audience: true,
      createdByUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      pinnedDocument: true,
      pinnedContentHash: true,
      updatedAt: true,
      packageLink: {
        select: {
          package: { select: { digest: true, manifest: true } },
        },
      },
      skillPackageLinks: {
        select: {
          clientKey: true,
          package: { select: { digest: true, manifest: true } },
        },
      },
      createdByUser: {
        select: {
          publicProfile: { select: { username: true, enabled: true } },
        },
      },
    },
  });
  if (!share) return null;
  if (
    options.user !== undefined &&
    !canReadWorkspaceTemplateShare(options.user, share)
  )
    return null;
  // A reader 1 parses exactly as before, so a stored pin it can't read never
  // hides the share from it.
  const readerVersion = options.readerVersion ?? 1;
  const parsed = validateSharedWorkspaceTemplateDocument(share.pinnedDocument, {
    keepPluginPins: readerVersion >= SHARED_WORKSPACE_TEMPLATE_READER_VERSION,
  });
  if (!parsed.ok) return null;
  const profile = share.createdByUser?.publicProfile;
  const packageSummary = toPipelinePackageSummary(share.packageLink);
  const skillPackages = (share.skillPackageLinks ?? []).flatMap((link) => {
    const packageSummary = toPipelinePackageSummary({ package: link.package });
    if (!packageSummary) return [];
    const requiredVersion = requiredPipelinePackageClientVersion(
      link.package.manifest,
    );
    if (
      options.clientPackageVersion === null ||
      (options.clientPackageVersion !== undefined &&
        options.clientPackageVersion < requiredVersion)
    ) {
      return [];
    }
    return [{ clientKey: link.clientKey, package: packageSummary }];
  });
  const packageReadable =
    packageSummary !== undefined &&
    options.clientPackageVersion !== null &&
    (options.clientPackageVersion === undefined ||
      options.clientPackageVersion >=
        requiredPipelinePackageClientVersion(
          share.packageLink?.package.manifest,
        ));
  return {
    entity: 'workspace',
    externalId: share.externalId,
    template: workspaceTemplateForReader(parsed.document, readerVersion),
    contentHash: share.pinnedContentHash,
    // CAN-10044 rule U1: say that this template is a reader-2 projection, so
    // a reader compares pins only with a web that stores and serves them.
    ...(readerVersion >= SHARED_WORKSPACE_TEMPLATE_READER_VERSION
      ? { readerVersion: SHARED_WORKSPACE_TEMPLATE_READER_VERSION }
      : {}),
    ...(packageSummary
      ? {
          distributionMode: packageReadable
            ? ('package' as const)
            : ('definition_only' as const),
          ...(packageReadable ? { package: packageSummary } : {}),
        }
      : {}),
    ...(skillPackages.length > 0 ? { skillPackages } : {}),
    authorUsername: profile?.enabled ? profile.username : null,
    updatedAt: share.updatedAt.toISOString(),
  };
}

export async function getPublicWorkspaceTemplateShare(
  externalId: string,
  options: {
    clientPackageVersion?: number | null;
    readerVersion?: number;
  } = {},
): Promise<PublicWorkspaceTemplateShareSnapshot | null> {
  return readWorkspaceTemplateShareSnapshot(externalId, options);
}

/** Member-authorized pinned snapshot for Team and Organization recipients. */
export async function getReadableWorkspaceTemplateShare(
  user: CurrentCanopyApiUser,
  externalId: string,
  options: {
    clientPackageVersion?: number | null;
    readerVersion?: number;
  } = {},
): Promise<PublicWorkspaceTemplateShareSnapshot | null> {
  return readWorkspaceTemplateShareSnapshot(externalId, { ...options, user });
}

export interface InstallWorkspaceTemplateResult {
  workspaceExternalId: string;
  unresolvedRefs: string[];
  alreadyInstalled: boolean;
}

export interface SeedCuratedBlueprintWorkspaceResult {
  workspace: CloudWorkspaceSummary;
  unresolvedRefs: string[];
}

export async function seedCuratedBlueprintWorkspace(
  user: { id: number },
  externalId: string,
  expectedContentHash: string,
  name?: string,
  /**
   * The caller's own workspace uuid claim, forwarded verbatim so a retried
   * seed (the create can come back 503 + `Retry-After` while the account's
   * tenancy provisions) replays onto the SAME row instead of creating a
   * second seeded workspace.
   */
  claimedWorkspaceExternalId?: string,
  /**
   * Internal owner organization id (CAN-3458), already membership-checked by
   * the caller through `resolveCloudWorkspaceOwnerOrganization`. Null =
   * Personal.
   */
  ownerOrganizationId: number | null = null,
): Promise<SeedCuratedBlueprintWorkspaceResult> {
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: {
      externalId,
      curated: true,
      revokedAt: null,
      audience: 'PUBLIC',
    },
    select: {
      externalId: true,
      curated: true,
      pinnedDocument: true,
      pinnedContentHash: true,
    },
  });
  if (!share) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  if (share.pinnedContentHash !== expectedContentHash) {
    throw new WorkspaceTemplateServiceError(
      409,
      `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} changed. Refresh and try again.`,
    );
  }
  const document = validatedDocument(share.pinnedDocument);
  assertTemplateSkillsHoldNoSecret(document);
  const { workspace, inserted } = await createWorkspaceWithDisposition(
    user.id,
    {
      name: name ?? document.name,
      ownerOrganizationId,
      ...(claimedWorkspaceExternalId === undefined
        ? {}
        : { externalId: claimedWorkspaceExternalId }),
      seededFromBlueprintExternalId: share.externalId,
      settings: {
        description: document.description || null,
        color: document.color ?? null,
        defaultAgentInstructions: document.instructions || null,
        starterPrompts: document.starterPrompts,
        startPage: document.startPage ?? null,
      },
    },
  );
  if (inserted) {
    void recordShareEvent({
      entityType: 'WORKSPACE_TEMPLATE',
      eventType: 'INSTALLED',
      surface: 'WEB',
      audience: 'PUBLIC',
      entityExternalId: share.externalId,
      actorUserId: user.id,
    });
  }
  return { workspace, unresolvedRefs: [] };
}

/** Create from a member-visible Team/Organization template after rechecking its pin. */
export async function seedSharedWorkspaceTemplateWorkspace(
  user: Pick<CurrentCanopyApiUser, 'id'>,
  externalId: string,
  expectedContentHash: string,
  name: string,
  claimedWorkspaceExternalId?: string,
  ownerOrganizationId: number | null = null,
): Promise<SeedCuratedBlueprintWorkspaceResult> {
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  const share = await prisma.workspaceTemplateShare.findFirst({
    where: { externalId, revokedAt: null },
    select: {
      externalId: true,
      audience: true,
      createdByUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
      pinnedDocument: true,
      pinnedContentHash: true,
    },
  });
  const readable =
    share?.audience === 'PUBLIC' ||
    (share?.audience === 'TEAM' &&
      share.ownerOrganizationTeamId !== null &&
      (await prisma.organizationTeamUser.findFirst({
        where: {
          organizationTeamId: share.ownerOrganizationTeamId,
          userId: user.id,
          organizationTeam: {
            organization: {
              deletedAt: null,
              users: { some: { userId: user.id } },
            },
          },
        },
        select: { userId: true },
      })) !== null) ||
    (share?.audience === 'ORGANIZATION' &&
      share.ownerOrganizationId !== null &&
      (await prisma.organizationUser.findUnique({
        where: {
          organizationId_userId: {
            organizationId: share.ownerOrganizationId,
            userId: user.id,
          },
        },
        select: { userId: true },
      })) !== null);
  if (!share || !readable) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  if (share.pinnedContentHash !== expectedContentHash) {
    throw new WorkspaceTemplateServiceError(
      409,
      `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} changed. Refresh and try again.`,
      'content-changed',
    );
  }
  const document = validatedDocument(share.pinnedDocument);
  const { workspace, inserted } = await createWorkspaceWithDisposition(
    user.id,
    {
      name,
      ownerOrganizationId,
      ...(claimedWorkspaceExternalId === undefined
        ? {}
        : { externalId: claimedWorkspaceExternalId }),
      seededFromBlueprintExternalId: share.externalId,
      settings: {
        description: document.description || null,
        color: document.color ?? null,
        defaultAgentInstructions: document.instructions || null,
        starterPrompts: document.starterPrompts,
        startPage: document.startPage ?? null,
      },
    },
  );
  if (inserted) {
    void recordShareEvent({
      entityType: 'WORKSPACE_TEMPLATE',
      eventType: 'INSTALLED',
      surface: 'WEB',
      audience: share.audience,
      entityExternalId: share.externalId,
      actorUserId: user.id,
    });
  }
  return { workspace, unresolvedRefs: [] };
}

async function findCurrentWorkspaceTemplateShare(
  externalId: string,
): Promise<{ id: number } | null> {
  if (!isUuid(externalId)) return null;
  return prisma.workspaceTemplateShare.findFirst({
    where: { externalId, revokedAt: null, audience: 'PUBLIC' },
    select: { id: true },
  });
}

export async function getInstalledWorkspaceTemplateExternalId(
  userId: number,
  externalId: string,
): Promise<string | null> {
  const share = await findCurrentWorkspaceTemplateShare(externalId);
  if (!share) return null;
  const workspace = await prisma.cloudWorkspace.findFirst({
    where: {
      installedFromTemplateShareId: share.id,
      installedFromTemplateContentHash: { not: null },
      archivedAt: null,
      account: { userId },
    },
    select: { externalId: true },
  });
  return workspace?.externalId ?? null;
}

export async function uninstallWorkspaceTemplateShare(
  userId: number,
  externalId: string,
): Promise<boolean> {
  const share = await findCurrentWorkspaceTemplateShare(externalId);
  if (!share) return false;
  const where = {
    installedFromTemplateShareId: share.id,
    archivedAt: null,
    account: { userId },
  };
  return prisma.$transaction(async (tx) => {
    const installed = await tx.cloudWorkspace.findMany({
      where,
      select: { externalId: true },
    });
    const result = await tx.cloudWorkspace.updateMany({
      where,
      data: { archivedAt: new Date(), ...CLOUD_WORKSPACE_REVISION_BUMP },
    });
    for (const workspace of installed) {
      await removeWorkspaceTemplateCloudInstall(tx, {
        userId,
        workspaceTemplateShareId: share.id,
        cloudWorkspaceExternalId: workspace.externalId,
      });
    }
    return result.count > 0;
  });
}

export async function installWorkspaceTemplateShare(
  user: CurrentCanopyApiUser,
  brandExternalId: string,
  externalId: string,
  expectedContentHash: string,
): Promise<InstallWorkspaceTemplateResult> {
  if (!isUuid(externalId)) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  const reviewedShare = await prisma.workspaceTemplateShare.findFirst({
    where: { externalId, revokedAt: null },
    select: {
      pinnedDocument: true,
      pinnedContentHash: true,
      audience: true,
      createdByUserId: true,
      ownerOrganizationTeamId: true,
      ownerOrganizationId: true,
    },
  });
  if (!reviewedShare || !canReadWorkspaceTemplateShare(user, reviewedShare)) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  if (reviewedShare.pinnedContentHash !== expectedContentHash) {
    throw new WorkspaceTemplateServiceError(
      409,
      `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} changed. Refresh the page to review the latest version.`,
      'content-changed',
    );
  }
  if (
    !validateSharedWorkspaceTemplateDocument(reviewedShare.pinnedDocument).ok
  ) {
    throw new WorkspaceTemplateServiceError(404, 'Share not found.');
  }
  const account = await ensureAccount(user.id);
  const claimToken = randomUUID();
  const claimedAt = new Date();
  const staleBefore = new Date(claimedAt.getTime() - 10 * 60 * 1000);
  const claim = await prisma.$transaction(async (tx) => {
    const share = await tx.workspaceTemplateShare.findFirst({
      where: { externalId, revokedAt: null },
      select: {
        id: true,
        externalId: true,
        pinnedDocument: true,
        pinnedContentHash: true,
        audience: true,
        createdByUserId: true,
        ownerOrganizationTeamId: true,
        ownerOrganizationId: true,
      },
    });
    if (!share || !canReadWorkspaceTemplateShare(user, share)) {
      throw new WorkspaceTemplateServiceError(404, 'Share not found.');
    }
    if (share.pinnedContentHash !== expectedContentHash) {
      throw new WorkspaceTemplateServiceError(
        409,
        `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} changed. Refresh the page to review the latest version.`,
        'content-changed',
      );
    }
    const parsed = validateSharedWorkspaceTemplateDocument(
      share.pinnedDocument,
    );
    if (!parsed.ok) {
      throw new WorkspaceTemplateServiceError(404, 'Share not found.');
    }
    const reservationData = {
      // The reservation row intentionally defers best-effort sandbox minting.
      // The first chat uses the ordinary lazy workspace sandbox path.
      accountId: account.id,
      archivedAt: claimedAt,
      name: parsed.document.name,
      installedFromTemplateShareId: share.id,
      installedFromTemplateClaimToken: claimToken,
      installedFromTemplateClaimedAt: claimedAt,
    };
    const reservationSelect = {
      id: true,
      externalId: true,
      archivedAt: true,
      purgedAt: true,
      expiresAt: true,
      installedFromTemplateShareId: true,
      installedFromTemplateContentHash: true,
      installedFromTemplateClaimToken: true,
    } as const;
    let existing = await tx.cloudWorkspace.upsert({
      where: {
        accountId_installedFromTemplateShareId: {
          accountId: account.id,
          installedFromTemplateShareId: share.id,
        },
      },
      update: {},
      create: reservationData,
      select: reservationSelect,
    });
    await lockCloudWorkspace(tx, existing.id);
    const current = await tx.cloudWorkspace.findUnique({
      where: { id: existing.id },
      select: reservationSelect,
    });
    if (!current)
      throw new WorkspaceTemplateServiceError(404, 'Project not found.');
    existing = current;
    // An installer can detach this row between our upsert and lock acquisition.
    // Retry against the account/share slot rather than claiming it twice.
    if (existing.installedFromTemplateShareId !== share.id) {
      throw new WorkspaceTemplateServiceError(
        409,
        `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} installation changed. Try again.`,
      );
    }
    if (
      existing.purgedAt !== null ||
      existing.expiresAt !== null ||
      (existing.archivedAt !== null &&
        existing.installedFromTemplateContentHash !== null)
    )
      throw new WorkspaceTemplateServiceError(
        409,
        'Restore the project before installing this template.',
      );
    if (existing.installedFromTemplateContentHash !== null) {
      return {
        completed: {
          workspaceExternalId: existing.externalId,
          unresolvedRefs: [],
          alreadyInstalled: true,
        },
      };
    }
    if (existing.installedFromTemplateClaimToken !== claimToken) {
      const takeover = await tx.cloudWorkspace.updateMany({
        where: {
          id: existing.id,
          installedFromTemplateContentHash: null,
          purgedAt: null,
          expiresAt: null,
          OR: [
            { installedFromTemplateClaimToken: null },
            { installedFromTemplateClaimedAt: null },
            { installedFromTemplateClaimedAt: { lte: staleBefore } },
          ],
        },
        data: {
          archivedAt: claimedAt,
          ...CLOUD_WORKSPACE_REVISION_BUMP,
          installedFromTemplateClaimToken: claimToken,
          installedFromTemplateClaimedAt: claimedAt,
        },
      });
      if (takeover.count !== 1) {
        throw new WorkspaceTemplateServiceError(
          409,
          `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} is already being installed. Try again in a moment.`,
        );
      }
    }
    await upsertWorkspaceTemplateCloudInstall(tx, {
      userId: user.id,
      workspaceTemplateShareId: share.id,
      contentHash: share.pinnedContentHash,
      cloudWorkspaceId: existing.id,
      cloudWorkspaceExternalId: existing.externalId,
    });
    return {
      completed: null,
      shareId: share.id,
      document: parsed.document,
      pinnedContentHash: share.pinnedContentHash,
      shareExternalId: share.externalId,
      audience: share.audience ?? 'PUBLIC',
      workspaceId: existing.id,
      workspaceExternalId: existing.externalId,
    };
  });
  if (claim.completed) return claim.completed;

  try {
    assertTemplateSkillsHoldNoSecret(claim.document);
    const resolved = await resolveWorkspaceTemplateRefsForUser(
      user,
      brandExternalId,
      claim.document,
    );
    const finalized = await completeClaimedWorkspaceTemplateInstallation({
      userId: user.id,
      workspaceId: claim.workspaceId,
      claimToken,
      pinnedContentHash: claim.pinnedContentHash,
      settings: {
        name: claim.document.name,
        description: claim.document.description || null,
        color: claim.document.color ?? null,
        defaultAgentInstructions: claim.document.instructions || null,
        defaultPluginSelections: resolved.selections,
        starterPrompts: claim.document.starterPrompts,
        startPage: claim.document.startPage ?? null,
      },
    });
    if (!finalized) {
      throw new WorkspaceTemplateServiceError(
        409,
        `This ${WORKSPACE_TEMPLATE_SHARE_LABEL_LOWER} installation changed. Try again.`,
      );
    }
    void recordShareEvent({
      entityType: 'WORKSPACE_TEMPLATE',
      eventType: 'INSTALLED',
      surface: 'WEB',
      audience: claim.audience,
      entityExternalId: claim.shareExternalId,
      actorUserId: user.id,
    });
    return {
      workspaceExternalId: claim.workspaceExternalId,
      unresolvedRefs: resolved.unresolvedRefs,
      alreadyInstalled: false,
    };
  } catch (error) {
    await prisma.$transaction(async (tx) => {
      const released = await tx.cloudWorkspace.updateMany({
        where: {
          id: claim.workspaceId,
          installedFromTemplateContentHash: null,
          installedFromTemplateClaimToken: claimToken,
        },
        data: {
          installedFromTemplateClaimToken: null,
          installedFromTemplateClaimedAt: null,
        },
      });
      // The claim wrote the install record. Drop it while the install is
      // still unfinished and ours, so a failed install sends no update emails.
      if (released.count === 1)
        await removeWorkspaceTemplateCloudInstall(tx, {
          userId: user.id,
          workspaceTemplateShareId: claim.shareId,
          cloudWorkspaceExternalId: claim.workspaceExternalId,
        });
    });
    throw error;
  }
}

export function serializeWorkspaceTemplateError(
  error: unknown,
): Response | null {
  if (
    error instanceof WorkspaceTemplateRefusalError ||
    error instanceof WorkspaceTemplateSecretRefusalError
  )
    return Response.json(error.body, { status: error.status });
  const packageError = pipelinePackageRouteError(error);
  if (packageError) return packageError;
  return error instanceof WorkspaceTemplateServiceError
    ? Response.json({ error: error.message }, { status: error.status })
    : null;
}
