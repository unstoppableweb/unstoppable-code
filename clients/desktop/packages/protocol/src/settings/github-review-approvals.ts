import { z } from 'zod';
import {
  defineSettingsRead,
  defineSettingsWrite,
  settingsPathWithQuery,
  type SettingsOperationDefinition,
  type SettingsOperationRequest,
} from './operation-definition';
import {
  GITHUB_REPOSITORY_QUERY_MAX_LENGTH,
  gitHubRepositoryPickerPageSchema,
} from './organization-repositories';
import { settingsRouteIdSchema } from './routes';

export type ReviewApprovalOwner =
  | {
      kind: 'organization';
      organizationId: string;
    }
  | { kind: 'personal' };

export interface ReviewApprovalRepository {
  id: string;
  fullName: string;
}

export const REVIEW_APPROVAL_REPO_SCOPES = ['all', 'selected'] as const;
export type ReviewApprovalRepoScope =
  (typeof REVIEW_APPROVAL_REPO_SCOPES)[number];

export const REVIEW_APPROVAL_MIN_SCORE_MIN = 1;
export const REVIEW_APPROVAL_MIN_SCORE_MAX = 10;
export const REVIEW_APPROVAL_DEFAULT_MIN_SCORE = 8;
export const REVIEW_APPROVAL_MAX_REPOSITORIES = 200;

export interface ReviewApprovalPolicy {
  enabled: boolean;
  minScore: number;
  repoScope: ReviewApprovalRepoScope;
  repositories: ReviewApprovalRepository[];
}

export const DEFAULT_REVIEW_APPROVAL_POLICY: ReviewApprovalPolicy = {
  enabled: false,
  minScore: REVIEW_APPROVAL_DEFAULT_MIN_SCORE,
  repoScope: 'all',
  repositories: [],
};

export interface ReviewApprovalPolicyReadResult {
  available: boolean;
  policy: ReviewApprovalPolicy;
  scopeLabel: string | null;
}

export interface ReviewApprovalPolicyUpdateInput {
  owner: ReviewApprovalOwner;
  enabled: boolean;
  minScore: number;
  repoScope: ReviewApprovalRepoScope;
  repositoryIds: string[];
}

export const REVIEW_APPROVAL_POLICY_ERROR_CODES = [
  'unavailable',
  'not_connected',
  'invalid_repository',
] as const;
export type ReviewApprovalPolicyErrorCode =
  (typeof REVIEW_APPROVAL_POLICY_ERROR_CODES)[number];

export const ReviewApprovalRepositoryIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/);

export const ReviewApprovalOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('organization'),
    organizationId: settingsRouteIdSchema,
  }),
  z.strictObject({ kind: z.literal('personal') }),
]);

export const ReviewApprovalRepositorySchema = z.strictObject({
  id: ReviewApprovalRepositoryIdSchema,
  fullName: z.string().min(1).max(256),
});

export const ReviewApprovalMinScoreSchema = z
  .number()
  .int()
  .min(REVIEW_APPROVAL_MIN_SCORE_MIN)
  .max(REVIEW_APPROVAL_MIN_SCORE_MAX);

export const ReviewApprovalPolicySchema = z.strictObject({
  enabled: z.boolean(),
  minScore: ReviewApprovalMinScoreSchema,
  repoScope: z.enum(REVIEW_APPROVAL_REPO_SCOPES),
  repositories: z
    .array(ReviewApprovalRepositorySchema)
    .max(REVIEW_APPROVAL_MAX_REPOSITORIES),
});

export const ReviewApprovalPolicyReadResultSchema = z.strictObject({
  available: z.boolean(),
  policy: ReviewApprovalPolicySchema,
  scopeLabel: z.string().max(256).nullable(),
});

export const ReviewApprovalPolicyUpdateInputSchema = z.strictObject({
  owner: ReviewApprovalOwnerSchema,
  enabled: z.boolean(),
  minScore: ReviewApprovalMinScoreSchema,
  repoScope: z.enum(REVIEW_APPROVAL_REPO_SCOPES),
  repositoryIds: z
    .array(ReviewApprovalRepositoryIdSchema)
    .max(REVIEW_APPROVAL_MAX_REPOSITORIES)
    .refine((ids) => new Set(ids).size === ids.length, 'duplicate id'),
});

export const REVIEW_APPROVAL_POLICY_PATH =
  '/api/v1/github/review-approval-policy';
export const REVIEW_APPROVAL_POLICY_REPOSITORIES_PATH = `${REVIEW_APPROVAL_POLICY_PATH}/repositories`;

export function reviewApprovalOwnerQuery(
  owner: ReviewApprovalOwner,
): Record<string, string> {
  return owner.kind === 'organization'
    ? { owner: 'organization', organizationId: owner.organizationId }
    : { owner: 'personal' };
}

export function parseReviewApprovalOwnerQuery(
  params: URLSearchParams,
): ReviewApprovalOwner | null {
  const owner = params.get('owner');
  const organizationId = params.get('organizationId');
  const candidate =
    owner === 'organization'
      ? { kind: 'organization', organizationId }
      : owner === 'personal' && organizationId === null
        ? { kind: 'personal' }
        : null;
  const parsed = ReviewApprovalOwnerSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export const REVIEW_APPROVAL_READINESS_STATES = [
  'unavailable',
  'off',
  'not_covered',
  'connect_github',
  'reconnect_github',
  'ready',
] as const;
export type ReviewApprovalReadinessState =
  (typeof REVIEW_APPROVAL_READINESS_STATES)[number];

export function isReviewApprovalReadinessState(
  value: string,
): value is ReviewApprovalReadinessState {
  return (REVIEW_APPROVAL_READINESS_STATES as readonly string[]).includes(
    value,
  );
}

export interface ReviewApprovalReadiness {
  state: ReviewApprovalReadinessState;
  organizationName: string | null;
}

export const ReviewApprovalRunOwnerSchema = z
  .string()
  .regex(
    /^(?:personal|org:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/,
  );

export const ReviewApprovalGitHubNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/);

export const ReviewApprovalReadinessInputSchema = z.strictObject({
  runOwner: ReviewApprovalRunOwnerSchema,
  repoOwner: ReviewApprovalGitHubNameSchema,
  repoName: ReviewApprovalGitHubNameSchema,
});
export type ReviewApprovalReadinessInput = z.infer<
  typeof ReviewApprovalReadinessInputSchema
>;

export const ReviewApprovalReadinessResultSchema = z.object({
  state: z.string().max(64),
  organizationName: z.string().max(256).nullable(),
});
export type ReviewApprovalReadinessResult = z.infer<
  typeof ReviewApprovalReadinessResultSchema
>;

export const REVIEW_APPROVAL_READINESS_PATH =
  '/api/v1/github/review-approval-readiness';

export function reviewApprovalReadinessQuery(
  input: ReviewApprovalReadinessInput,
): Record<string, string> {
  return {
    runOwner: input.runOwner,
    repoOwner: input.repoOwner,
    repoName: input.repoName,
  };
}

export function parseReviewApprovalReadinessQuery(
  params: URLSearchParams,
): ReviewApprovalReadinessInput | null {
  const parsed = ReviewApprovalReadinessInputSchema.safeParse({
    runOwner: params.get('runOwner'),
    repoOwner: params.get('repoOwner'),
    repoName: params.get('repoName'),
  });
  return parsed.success ? parsed.data : null;
}

const policyFields = {
  enabled: z.boolean(),
  minScore: ReviewApprovalMinScoreSchema,
  repoScope: z.enum(REVIEW_APPROVAL_REPO_SCOPES),
  repositoryIds: ReviewApprovalPolicyUpdateInputSchema.shape.repositoryIds,
};

const repositoryPageFields = {
  cursor: z.string().min(1).max(2048).optional(),
  query: z.string().max(GITHUB_REPOSITORY_QUERY_MAX_LENGTH).optional(),
};

const readResultSchema = ReviewApprovalPolicyReadResultSchema;

function readRequest(owner: ReviewApprovalOwner): SettingsOperationRequest {
  return {
    method: 'GET',
    path: settingsPathWithQuery(
      REVIEW_APPROVAL_POLICY_PATH,
      reviewApprovalOwnerQuery(owner),
    ),
  };
}

function updateRequest(
  owner: ReviewApprovalOwner,
  policy: Omit<ReviewApprovalPolicyUpdateInput, 'owner'>,
): SettingsOperationRequest {
  const body: ReviewApprovalPolicyUpdateInput = {
    owner,
    enabled: policy.enabled,
    minScore: policy.minScore,
    repoScope: policy.repoScope,
    repositoryIds: policy.repositoryIds,
  };
  return { method: 'PATCH', path: REVIEW_APPROVAL_POLICY_PATH, body };
}

function repositoriesRequest(
  owner: ReviewApprovalOwner,
  page: { cursor?: string; query?: string },
): SettingsOperationRequest {
  return {
    method: 'GET',
    path: settingsPathWithQuery(REVIEW_APPROVAL_POLICY_REPOSITORIES_PATH, {
      ...reviewApprovalOwnerQuery(owner),
      cursor: page.cursor,
      q: page.query === '' ? undefined : page.query,
    }),
  };
}

const accountReadInputSchema = z.strictObject({});
const accountUpdateInputSchema = z.strictObject(policyFields);
const accountRepositoriesInputSchema = z.strictObject(repositoryPageFields);

const organizationIdField = { organizationId: settingsRouteIdSchema };
const organizationReadInputSchema = z.strictObject(organizationIdField);
const organizationUpdateInputSchema = z.strictObject({
  ...organizationIdField,
  ...policyFields,
});
const organizationRepositoriesInputSchema = z.strictObject({
  ...organizationIdField,
  ...repositoryPageFields,
});

type ReadResultSchema = typeof readResultSchema;
type RepositoryPageSchema = typeof gitHubRepositoryPickerPageSchema;

export interface AccountReviewApprovalOperations {
  readonly 'account.github.reviewApprovals.read': SettingsOperationDefinition<
    'read',
    typeof accountReadInputSchema,
    ReadResultSchema
  >;
  readonly 'account.github.reviewApprovals.update': SettingsOperationDefinition<
    'write',
    typeof accountUpdateInputSchema,
    ReadResultSchema
  >;
  readonly 'account.github.reviewApprovals.repositories': SettingsOperationDefinition<
    'read',
    typeof accountRepositoriesInputSchema,
    RepositoryPageSchema
  >;
  readonly 'account.github.reviewApprovals.readiness': SettingsOperationDefinition<
    'read',
    typeof ReviewApprovalReadinessInputSchema,
    typeof ReviewApprovalReadinessResultSchema
  >;
}

export interface OrganizationReviewApprovalOperations {
  readonly 'organization.github.reviewApprovals.read': SettingsOperationDefinition<
    'read',
    typeof organizationReadInputSchema,
    ReadResultSchema
  >;
  readonly 'organization.github.reviewApprovals.update': SettingsOperationDefinition<
    'write',
    typeof organizationUpdateInputSchema,
    ReadResultSchema
  >;
  readonly 'organization.github.reviewApprovals.repositories': SettingsOperationDefinition<
    'read',
    typeof organizationRepositoriesInputSchema,
    RepositoryPageSchema
  >;
}

export function accountReviewApprovalOperations(): AccountReviewApprovalOperations {
  const owner: ReviewApprovalOwner = { kind: 'personal' };
  return {
    'account.github.reviewApprovals.read': defineSettingsRead({
      transport: 'backend',
      input: accountReadInputSchema,
      result: readResultSchema,
      request: () => readRequest(owner),
    }),
    'account.github.reviewApprovals.update': defineSettingsWrite({
      transport: 'backend',
      input: accountUpdateInputSchema,
      result: readResultSchema,
      request: (input) => updateRequest(owner, input),
    }),
    'account.github.reviewApprovals.repositories': defineSettingsRead({
      transport: 'backend',
      input: accountRepositoriesInputSchema,
      result: gitHubRepositoryPickerPageSchema,
      request: (input) => repositoriesRequest(owner, input),
    }),
    'account.github.reviewApprovals.readiness': defineSettingsRead({
      transport: 'backend',
      input: ReviewApprovalReadinessInputSchema,
      result: ReviewApprovalReadinessResultSchema,
      request: (input) => ({
        method: 'GET',
        path: settingsPathWithQuery(
          REVIEW_APPROVAL_READINESS_PATH,
          reviewApprovalReadinessQuery(input),
        ),
      }),
    }),
  };
}

export function organizationReviewApprovalOperations(): OrganizationReviewApprovalOperations {
  const ownerOf = (input: { organizationId: string }): ReviewApprovalOwner => ({
    kind: 'organization',
    organizationId: input.organizationId,
  });
  return {
    'organization.github.reviewApprovals.read': defineSettingsRead({
      transport: 'backend',
      input: organizationReadInputSchema,
      result: readResultSchema,
      request: (input) => readRequest(ownerOf(input)),
    }),
    'organization.github.reviewApprovals.update': defineSettingsWrite({
      transport: 'backend',
      input: organizationUpdateInputSchema,
      result: readResultSchema,
      request: (input) => updateRequest(ownerOf(input), input),
    }),
    'organization.github.reviewApprovals.repositories': defineSettingsRead({
      transport: 'backend',
      input: organizationRepositoriesInputSchema,
      result: gitHubRepositoryPickerPageSchema,
      request: (input) => repositoriesRequest(ownerOf(input), input),
    }),
  };
}

const PUBLISH_REVIEW_ACTION = 'github-publish-review';
const BUILTIN_PREFIX = 'builtin/';

function publishesReview(step: unknown): boolean {
  if (typeof step !== 'object' || step === null) return false;
  const uses: unknown = Reflect.get(step, 'uses');
  if (typeof uses !== 'string' || !uses.startsWith(BUILTIN_PREFIX)) {
    return false;
  }
  const segments = uses
    .slice(BUILTIN_PREFIX.length)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  return segments.length === 1 && segments[0] === PUBLISH_REVIEW_ACTION;
}

export function pipelineDefinitionPublishesReview(
  definition: unknown,
): boolean {
  if (typeof definition !== 'object' || definition === null) return false;
  const jobs: unknown = Reflect.get(definition, 'jobs');
  if (typeof jobs !== 'object' || jobs === null) return false;
  return Object.values(jobs).some((job: unknown) => {
    if (typeof job !== 'object' || job === null) return false;
    const steps: unknown = Reflect.get(job, 'steps');
    return Array.isArray(steps) && steps.some(publishesReview);
  });
}
