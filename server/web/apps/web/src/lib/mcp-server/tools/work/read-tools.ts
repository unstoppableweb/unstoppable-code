import { z } from 'zod';
import type { SharedPlanDetail } from '@canopy/protocol/plans';
import type { SharedRunDetail } from '@canopy/protocol/runs';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import {
  getSharedPlan,
  loadReadableSharedPlanRecord,
  listSharedPlanCommentIdentities,
} from '@/lib/plans/plan-service';
import {
  getSharedRunForViewer,
  loadReadableSharedRunRecord,
  listSharedRunCommentIdentities,
} from '@/lib/runs/run-service';
import { PlanServiceError } from '@/lib/plans/plan-errors';
import { RunServiceError } from '@/lib/runs/run-errors';
import { defineTool } from '../../define-tool';
import { organizationOwnerFilter } from '../../organization-target';
import { toolError, type ToolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { canonicalUuidSchema } from '../org/common';

const parentInput = z.strictObject({
  parentKind: z.enum(['plan', 'run']),
  parentId: canonicalUuidSchema,
});

const planAnchor = z.strictObject({
  quote: z.string(),
  renderedText: z.string().optional(),
  lineStart: z.number().optional(),
  lineEnd: z.number().optional(),
  planNodeId: z.string().optional(),
  headingPath: z.array(z.string()).optional(),
  unanchored: z.boolean().optional(),
  source: z.enum(['document', 'diagram']).optional(),
  diagramKind: z.enum(['sequence', 'logicDiff', 'dataModelDiff']).optional(),
});
const planThread = z.strictObject({
  id: canonicalUuidSchema,
  status: z.enum(['open', 'resolved']),
  createdAt: z.string(),
  anchor: planAnchor,
  anchorState: z.enum(['matched', 'outdated']),
  comments: z.array(
    z.strictObject({
      id: canonicalUuidSchema,
      author: z.enum(['user', 'agent', 'remote']),
      remoteAuthor: z
        .strictObject({
          userId: z.string(),
          displayName: z.string().nullable(),
        })
        .optional(),
      body: z.string(),
      createdAt: z.string(),
    }),
  ),
});
const runThread = z.strictObject({
  id: canonicalUuidSchema,
  status: z.enum(['open', 'resolved']),
  createdAt: z.string(),
  anchor: z.union([
    z.strictObject({ kind: z.literal('run') }),
    z.strictObject({ kind: z.literal('message'), messageId: z.string() }),
  ]),
  anchorState: z.enum(['matched', 'orphaned']),
  comments: z.array(
    z.strictObject({
      id: canonicalUuidSchema,
      author: z.strictObject({
        userId: z.string(),
        displayName: z.string().nullable(),
        image: z.string().nullable(),
      }),
      body: z.string(),
      createdAt: z.string(),
    }),
  ),
});
const threadSchema = z.union([planThread, runThread]);
const commentsOutput = z.strictObject({
  parentKind: z.enum(['plan', 'run']),
  parentId: canonicalUuidSchema,
  threads: z.array(threadSchema),
  totalThreads: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
const planOutput = z.strictObject({
  id: canonicalUuidSchema,
  title: z.string(),
  shareScope: z.enum(['private', 'team', 'organization']),
  createdAt: z.string(),
  updatedAt: z.string(),
  content: z.string(),
  contentTruncated: z.boolean(),
  omittedFields: z.array(z.string()),
});
const runOutput = z.strictObject({
  externalId: canonicalUuidSchema,
  title: z.string(),
  shareScope: z.enum(['private', 'team', 'organization']),
  createdAt: z.string(),
  updatedAt: z.string(),
  summary: z.string(),
  summaryTruncated: z.boolean(),
  omittedFields: z.array(z.string()),
});

type AuthorizedOwner = { userOwned: boolean; organizationId: string | null };
type ApiUser = NonNullable<Awaited<ReturnType<typeof getCanopyApiUserById>>>;

/** Authorize the resource, then constrain its authoritative owner organization. */
async function readableParent(
  input: z.infer<typeof parentInput>,
  context: ServerAuthorizedToolContext,
): Promise<{ user: ApiUser; owner: AuthorizedOwner } | null> {
  const user = await getCanopyApiUserById(context.user.id);
  if (user === null) return null;
  let ownerOrganizationId: string | null = null;
  let userOwned = false;
  if (input.parentKind === 'plan') {
    const record = await loadReadableSharedPlanRecord(user, input.parentId);
    userOwned = (record.ownerType ?? 'USER') === 'USER';
    ownerOrganizationId =
      record.ownerType === 'TEAM'
        ? (record.ownerOrganizationTeam?.organization.externalId ?? null)
        : (record.ownerOrganization?.externalId ?? null);
  } else {
    const record = await loadReadableSharedRunRecord(user, input.parentId);
    userOwned = (record.ownerType ?? 'USER') === 'USER';
    ownerOrganizationId = record.ownerOrganizationExternalId;
  }
  if (
    !userOwned &&
    (ownerOrganizationId === null ||
      (await organizationOwnerFilter(context, 'read')(ownerOrganizationId)) ===
        null)
  )
    return null;
  return {
    user,
    owner: { userOwned, organizationId: ownerOrganizationId },
  };
}

/**
 * The detail is a second read, so promotion can change its owner after the
 * first read was authorized. Return it only when its owner is the one the
 * first read authorized.
 */
function planOwnerMatches(owner: AuthorizedOwner, detail: SharedPlanDetail) {
  const returned = detail.owner;
  if (returned.type === 'user') return owner.userOwned;
  if (owner.userOwned) return false;
  const organizationId =
    returned.type === 'team'
      ? returned.organization.id
      : returned.type === 'organization'
        ? returned.id
        : null;
  return organizationId !== null && organizationId === owner.organizationId;
}

/** As planOwnerMatches; a team run's detail names no organization. */
function runOwnerMatches(owner: AuthorizedOwner, detail: SharedRunDetail) {
  if (detail.shareScope === 'private') return owner.userOwned;
  if (owner.userOwned) return false;
  return (
    detail.organizationId === null ||
    detail.organizationId === owner.organizationId
  );
}
function readError(error: unknown): ToolError {
  if (
    (error instanceof PlanServiceError || error instanceof RunServiceError) &&
    error.status === 404
  ) {
    return toolError('not_found', 'The shared resource was not found.');
  }
  return toolError(
    'internal_error',
    'The shared resource could not be loaded.',
  );
}
function missing(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', 'The shared resource was not found.'),
  };
}
const readMetadata = {
  server: 'account',
  group: 'work',
  access: 'read',
  requiredScope: 'work:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  shippingPreconditions: [],
  shippingSlice: 'S7',
} as const;
const parityPath =
  'apps/web/src/lib/mcp-server/tools/__tests__/work/read-tools.test.ts';

export const workPlanGet = defineTool({
  ...readMetadata,
  name: 'work_plan_get',
  title: 'Read a shared plan',
  description:
    'Reads an authorized shared plan. Content is truncated to 4,000 characters with a flag; diagrams, comments, and extended metadata are omitted. Use work_comments_list for review threads.',
  parityTestReference: {
    status: 'wired',
    path: parityPath,
    testCase:
      'matches plan detail service after parent authorization and permits lapsed reads',
  },
  input: z.strictObject({ planId: canonicalUuidSchema }),
  output: planOutput,
  run: async (input, context) => {
    try {
      const parent = await readableParent(
        { parentKind: 'plan', parentId: input.planId },
        context,
      );
      if (parent === null) return missing();
      const detail = await getSharedPlan(parent.user, input.planId);
      if (!planOwnerMatches(parent.owner, detail)) return missing();
      return {
        ok: true,
        output: {
          id: detail.id,
          title: detail.title,
          shareScope: detail.shareScope,
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          content: detail.content.slice(0, 4000),
          contentTruncated: detail.content.length > 4000,
          omittedFields: [
            'diagrams',
            'commentThreads',
            'owner',
            'createdBy',
            'repositories',
            'hashes',
            'revisions',
            'mutationCapabilities',
          ],
        },
        text: 'Loaded the shared plan; extended metadata, diagrams, and comments are omitted.',
      };
    } catch (error) {
      return { ok: false, error: readError(error) };
    }
  },
});
export const workRunGet = defineTool({
  ...readMetadata,
  name: 'work_run_get',
  title: 'Read a shared run',
  description:
    'Reads an authorized shared run summary (up to 4,000 characters, explicitly flagged). Transcript, projected messages, diff, captured plans, comments, and extended metadata are omitted to stay below 64 KiB.',
  parityTestReference: {
    status: 'wired',
    path: parityPath,
    testCase:
      'matches run detail service after parent authorization and permits lapsed reads',
  },
  input: z.strictObject({ runId: canonicalUuidSchema }),
  output: runOutput,
  run: async (input, context) => {
    try {
      const parent = await readableParent(
        { parentKind: 'run', parentId: input.runId },
        context,
      );
      if (parent === null) return missing();
      const detail = await getSharedRunForViewer(parent.user, input.runId);
      if (!runOwnerMatches(parent.owner, detail)) return missing();
      return {
        ok: true,
        output: {
          externalId: detail.externalId,
          title: detail.title,
          shareScope: detail.shareScope,
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          summary: detail.summary.slice(0, 4000),
          summaryTruncated: detail.summary.length > 4000,
          omittedFields: [
            'transcript',
            'messages',
            'diff',
            'plans',
            'commentThreads',
            'rollup',
            'author',
            'clientChatId',
            'organizationId',
            'commentRevision',
            'viewerUserId',
          ],
        },
        text: 'Loaded the shared run summary; transcript and extended detail are omitted.',
      };
    } catch (error) {
      return { ok: false, error: readError(error) };
    }
  },
});
export const workCommentsList = defineTool({
  ...readMetadata,
  name: 'work_comments_list',
  title: 'List review comments',
  description:
    'Reads review threads only after authorizing the parent plan or run. Returns an oldest-first prefix bounded to 24 KiB of thread JSON, with totalThreads and an explicit truncation flag.',
  parityTestReference: {
    status: 'wired',
    path: parityPath,
    testCase:
      'lists embedded plan and run threads only after authorizing the parent',
  },
  input: parentInput,
  output: commentsOutput,
  run: async (input, context) => {
    try {
      const parent = await readableParent(input, context);
      if (parent === null) return missing();
      const { user } = parent;
      let detail: SharedPlanDetail | SharedRunDetail;
      if (input.parentKind === 'plan') {
        const plan = await getSharedPlan(user, input.parentId);
        if (!planOwnerMatches(parent.owner, plan)) return missing();
        detail = plan;
      } else {
        const run = await getSharedRunForViewer(user, input.parentId);
        if (!runOwnerMatches(parent.owner, run)) return missing();
        detail = run;
      }
      const identities =
        input.parentKind === 'plan'
          ? await listSharedPlanCommentIdentities(user, input.parentId)
          : await listSharedRunCommentIdentities(user, input.parentId);
      const byClientId = new Map(
        identities.map((identity) => [identity.clientThreadId, identity]),
      );
      const threads: z.infer<typeof threadSchema>[] = [];
      let bytes = 2;
      for (const thread of detail.commentThreads) {
        const identity = byClientId.get(thread.id);
        if (identity === undefined)
          throw new Error('Missing canonical comment identity.');
        const commentIds = new Map(
          identity.comments.map((comment) => [
            comment.clientCommentId,
            comment.externalId,
          ]),
        );
        const projected = {
          ...thread,
          id: identity.externalId,
          comments: thread.comments.map((comment) => {
            const id = commentIds.get(comment.id);
            if (id === undefined)
              throw new Error('Missing canonical comment identity.');
            return { ...comment, id };
          }),
        };
        const size = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1;
        if (bytes + size > 24 * 1024) break;
        threads.push(threadSchema.parse(projected));
        bytes += size;
      }
      return {
        ok: true,
        output: {
          ...input,
          threads,
          totalThreads: detail.commentThreads.length,
          truncated: threads.length < detail.commentThreads.length,
        },
        text: 'Loaded the parent review threads; see truncated for omitted threads.',
      };
    } catch (error) {
      return { ok: false, error: readError(error) };
    }
  },
});
