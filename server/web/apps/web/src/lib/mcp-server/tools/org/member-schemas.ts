import { API_PIPELINE_TRIGGER_TYPES } from '@canopy/protocol/pipelines';
import { z } from 'zod';
import { canonicalUuidSchema } from './common';

export const ORG_MEMBER_GET_DEFAULT_LIMIT = 50;
export const ORG_MEMBER_GET_MAX_LIMIT = 50;

export const orgMemberGetSectionSchema = z.enum([
  'plans',
  'runs',
  'pipelines',
  'digests',
]);

export const orgMemberGetInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema,
  memberId: canonicalUuidSchema,
  section: orgMemberGetSectionSchema,
  cursor: canonicalUuidSchema.nullable().optional(),
  limit: z.number().int().min(1).max(ORG_MEMBER_GET_MAX_LIMIT).optional(),
});

const planItemSchema = z.strictObject({
  id: canonicalUuidSchema,
  title: z.string().max(512),
  repositoryNames: z.array(z.string().max(256)).max(50),
  shareScope: z.enum(['team', 'organization']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const runItemSchema = z.strictObject({
  id: canonicalUuidSchema,
  title: z.string().max(256),
  shareScope: z.literal('organization'),
  status: z.string().max(128),
  provider: z.string().max(128),
  model: z.string().max(256).nullable(),
  turnCount: z.number().int().nonnegative(),
  toolUseCount: z.number().int().nonnegative(),
  totalCostUsd: z.number().finite().nonnegative().nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const pipelineItemSchema = z.strictObject({
  id: canonicalUuidSchema,
  name: z.string().max(256),
  description: z.string().max(4_000),
  icon: z.string().max(128),
  version: z.string().max(128),
  triggerTypes: z
    .array(z.enum(API_PIPELINE_TRIGGER_TYPES))
    .max(API_PIPELINE_TRIGGER_TYPES.length),
  shareScope: z.enum(['team', 'organization']),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const digestItemSchema = z.strictObject({
  externalId: canonicalUuidSchema,
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'ON_DEMAND']),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  headline: z.string().max(1_000).nullable(),
  variant: z.enum(['FULL', 'NUDGE']),
  status: z.enum([
    'PENDING',
    'GENERATING',
    'READY',
    'SKIPPED_EMPTY',
    'SKIPPED_INELIGIBLE',
    'FAILED',
  ]),
  billedCredits: z.number().finite().nonnegative().nullable(),
  createdAt: z.iso.datetime(),
});

export const orgMemberGetOutputSchema = z.strictObject({
  section: orgMemberGetSectionSchema,
  items: z
    .array(
      z.union([
        planItemSchema,
        runItemSchema,
        pipelineItemSchema,
        digestItemSchema,
      ]),
    )
    .max(ORG_MEMBER_GET_MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
});

export type OrgMemberGetInput = z.infer<typeof orgMemberGetInputSchema>;
export type OrgMemberGetOutput = z.infer<typeof orgMemberGetOutputSchema>;
