import { z } from 'zod';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_PULL_REQUEST_PICKER_LIST_LIMIT = 50;
export const CORE_PULL_REQUEST_PICKER_SEARCH_LIMIT = 20;

const OpaqueIdSchema = z.string().min(1).max(512);

export const CorePullRequestPickerSummarySchema = z.strictObject({
  number: z.number().int().min(1),
  title: z.string().max(1024),
  headRefName: z.string().max(512),
  baseRefName: z.string().max(512),
  url: z.string().max(8192),
  authorLogin: z.string().max(256),
  isDraft: z.boolean(),
  isCrossRepo: z.boolean(),
  updatedAt: z.string().max(64).optional(),
});

export type CorePullRequestPickerSummary = z.output<
  typeof CorePullRequestPickerSummarySchema
>;

export const CorePullRequestPickerListParamsSchema = z.strictObject({
  repositoryId: OpaqueIdSchema,
  query: z.string().min(1).max(100).optional(),
});

export const CorePullRequestPickerListResultSchema = z.strictObject({
  pullRequests: z
    .array(CorePullRequestPickerSummarySchema)
    .max(CORE_PULL_REQUEST_PICKER_LIST_LIMIT),
});

export const CorePullRequestPickerResolveParamsSchema = z.strictObject({
  pullRequestId: OpaqueIdSchema,
});

export const CorePullRequestPickerResolveResultSchema = z.strictObject({
  number: z.number().int().min(1),
  title: z.string().max(1024),
  url: z.string().max(8192),
  headBranch: z.string().max(512),
  baseBranch: z.string().max(512),
  headRepository: z.string().max(512).nullable(),
});

export type CorePullRequestPickerResolveResult = z.output<
  typeof CorePullRequestPickerResolveResultSchema
>;

const PICKER_READ_CODES = [
  'core.pullRequest.invalidId',
  'core.pullRequest.repositoryUnavailable',
  'core.pullRequest.notAuthenticated',
  'core.pullRequest.noCredential',
] as const;

export const CORE_PULL_REQUEST_PICKER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pullRequest.picker.list': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestPickerListParamsSchema,
      result: CorePullRequestPickerListResultSchema,
      error: inherentOperationErrorSchema([
        ...PICKER_READ_CODES,
        'core.pullRequest.list.invalidFilter',
      ]),
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
    'core.pullRequest.picker.resolve': defineCanopyQuery({
      plane: 'core',
      domain: 'pullRequest',
      version: 1,
      placement: 'core-only',
      params: CorePullRequestPickerResolveParamsSchema,
      result: CorePullRequestPickerResolveResultSchema,
      error: inherentOperationErrorSchema([
        ...PICKER_READ_CODES,
        'core.pullRequest.notFound',
      ]),
      idempotency: 'inherent',
      requiredGrants: ['core.pullRequest.read'],
    }),
  });
