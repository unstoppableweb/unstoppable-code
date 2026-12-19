import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  type CanopyInstructionDefinition,
} from '../../definitions';
import type { CanopyOperationCode } from '../../names';
import { keyedOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

/*
 * CAN-9911 B' PR3a: the `<data>/skills` writes Electron main makes outside the
 * five catalog skill instructions (a raw SKILL.md write, a share link, a cloud
 * copy consent, an organization skill copy). Nothing serves or routes them
 * yet; main stays the writer.
 */

const IdSchema = z.string().min(1).max(512);
const Keyed = CanopyRequestMetadataSchema.extend({ idempotencyKey: IdSchema });
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const TimestampSchema = z.string().min(1).max(64);
export const CATALOG_SKILL_CONSENT_MAX_ITEMS = 10_000;

const PublicShareOriginSchema = z.strictObject({
  externalId: IdSchema,
  contentHash: ContentHashSchema,
  collection: z
    .strictObject({ externalId: IdSchema, contentHash: ContentHashSchema })
    .nullable(),
});

export const CatalogSkillRawWriteParamsSchema = z.strictObject({
  skillName: z.string().min(1).max(255),
  rawSkill: z.string().max(2_000_000), // as a custom save admits
  sourceRemoteId: IdSchema.nullable(),
  /** The public share the bytes came from; ignored with a sourceRemoteId. */
  publicShare: PublicShareOriginSchema.nullable(),
  inCollection: z.boolean(),
  /** Trusted main-only local template import without a shared skill origin. */
  directLocal: z.boolean().optional(),
  replaceInstalled: z
    .strictObject({
      skillName: z.string().min(1).max(255),
      expectedLocalContentHash: ContentHashSchema,
      expectedSourceContentHash: ContentHashSchema,
      /** The reviewed package digest; null means the source has none. */
      expectedSourcePackageDigest: z
        .string()
        .regex(/^pp:v1:[A-Za-z0-9_-]{43}$/)
        .nullable(),
    })
    .nullable(),
  _meta: Keyed,
});
export const CatalogSkillRawWriteResultSchema = z.strictObject({
  skillId: IdSchema,
  skillName: z.string().min(1).max(255),
  subscriptionWarning: z.literal('subscription-update-failed').nullable(),
});

/** A skill's author-side link to its cloud share, as the store keeps it. */
export const CatalogSkillShareLinkSchema = z.strictObject({
  accountId: IdSchema.nullable(),
  remoteId: IdSchema,
  contentHash: ContentHashSchema,
  shareScope: z.enum(['private', 'team', 'organization']),
  sharedAt: z.iso.datetime(), // UTC, so the store's link reader accepts it
  publicLink: z.string().max(4096).nullable(),
  ownerName: z.string().max(512).nullable(),
});

export const CatalogSkillRemoteMetadataWriteParamsSchema = z.strictObject({
  /** `<sourceId>/<skillName>`; a renamed skill's link follows the rename. */
  localId: IdSchema,
  remote: CatalogSkillShareLinkSchema,
  /** The link generation the caller read before it read the skill. */
  linkSince: z.number().int().min(0),
  /** Only refresh this copy's own link; a link cleared or replaced meanwhile stands. */
  replaceOnly: z.boolean(),
  _meta: Keyed,
});
export const CatalogSkillByRemoteIdParamsSchema = z.strictObject({
  remoteId: IdSchema,
  _meta: Keyed,
});
export const CatalogSkillRemoteMetadataClearResultSchema = z.strictObject({
  cleared: z.number().int().min(0).max(100_000),
});

const ConsentListSchema = z
  .array(z.string().max(4096))
  .max(CATALOG_SKILL_CONSENT_MAX_ITEMS);

/** What a person agreed to when a custom skill was added to the cloud (CAN-6176). */
export const CatalogSkillCloudConsentSchema = z.strictObject({
  accountId: IdSchema,
  remoteId: IdSchema,
  keepInStep: z.boolean(),
  consentedAt: TimestampSchema,
  selectedOptionalResourceIds: ConsentListSchema,
  files: ConsentListSchema,
  withheld: ConsentListSchema,
  audience: z
    .enum(['private', 'public_link', 'team', 'organization'])
    .nullable(),
  sourceFingerprint: z.string().max(512).nullable(),
});

export const CatalogSkillCloudConsentSetParamsSchema = z.strictObject({
  localId: IdSchema,
  consent: CatalogSkillCloudConsentSchema,
  _meta: Keyed,
});

/**
 * An organization skill copy (CAN-6236): the daemon derives the
 * `org:<organizationId>` source, so neither field names another source or a
 * path. Names are main's `organizationSkillName` slugs; the prototype names
 * stay refused (`__proto__` fails the charset).
 */
const OrgCopyTargetShape = {
  organizationId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  skillName: z
    .string()
    .max(128)
    .regex(/^(?!(?:constructor|prototype)$)[a-z0-9]+(?:-[a-z0-9]+)*$/),
};

export const CatalogSkillOrgCopyWriteParamsSchema = z.strictObject({
  ...OrgCopyTargetShape,
  rawSkill: z.string().max(2_000_000),
  _meta: Keyed,
});
export const CatalogSkillOrgCopyRemoveParamsSchema = z.strictObject({
  ...OrgCopyTargetShape,
  _meta: Keyed,
});

const EmptyResultSchema = z.strictObject({});

const shareLink = [
  'core.catalog.skillSaveFailed',
  'core.catalog.skillsUnavailable',
] as const;
const rawWrite = [
  'core.catalog.skillInvalid',
  'core.catalog.skillContextRefused',
  ...shareLink,
] as const;
const orgCopy = ['core.catalog.skillInvalid', ...shareLink] as const;

const instruction = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
  codes: readonly [CanopyOperationCode, ...CanopyOperationCode[]],
): CanopyInstructionDefinition<
  'core',
  'catalog',
  readonly [typeof CATALOG_GRANTS.write],
  P,
  R
> =>
  defineCanopyInstruction({
    plane: 'core',
    domain: 'catalog',
    version: 1,
    placement: 'core-only',
    idempotency: 'keyed',
    requiredGrants: [CATALOG_GRANTS.write],
    params,
    result,
    error: keyedOperationErrorSchema(codes),
  });

/** Core-daemon only, to the desktop's peer; not composed, not served yet. */
export const CORE_CATALOG_SKILL_STORE_WRITE_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skill.raw.write': instruction(
      CatalogSkillRawWriteParamsSchema,
      CatalogSkillRawWriteResultSchema,
      rawWrite,
    ),
    'core.catalog.skill.remoteMetadata.write': instruction(
      CatalogSkillRemoteMetadataWriteParamsSchema,
      EmptyResultSchema,
      shareLink,
    ),
    'core.catalog.skill.remoteMetadata.clear': instruction(
      CatalogSkillByRemoteIdParamsSchema,
      CatalogSkillRemoteMetadataClearResultSchema,
      shareLink,
    ),
    'core.catalog.skill.cloudConsent.set': instruction(
      CatalogSkillCloudConsentSetParamsSchema,
      EmptyResultSchema,
      shareLink,
    ),
    'core.catalog.skill.cloudConsent.clear': instruction(
      CatalogSkillByRemoteIdParamsSchema,
      EmptyResultSchema,
      shareLink,
    ),
    'core.catalog.skill.orgCopy.write': instruction(
      CatalogSkillOrgCopyWriteParamsSchema,
      EmptyResultSchema,
      orgCopy,
    ),
    'core.catalog.skill.orgCopy.remove': instruction(
      CatalogSkillOrgCopyRemoveParamsSchema,
      EmptyResultSchema,
      orgCopy,
    ),
  });
