import { z } from 'zod';
import { organizationMemberships } from '@/lib/canopy-api-auth';
import type { CurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import {
  loadReadableSharedPlanRecord,
  listSharedPlanCommentIdentities,
} from '@/lib/plans/plan-service';
import {
  createPlanCommentThread,
  setPlanCommentThreadStatus,
} from '@/lib/plans/plan-comments';
import { PlanParseError, PlanServiceError } from '@/lib/plans/plan-errors';
import {
  loadReadableSharedRunRecord,
  listSharedRunCommentIdentities,
} from '@/lib/runs/run-service';
import {
  createRunCommentThread,
  setRunCommentThreadStatus,
} from '@/lib/runs/run-comments';
import { RunParseError, RunServiceError } from '@/lib/runs/run-errors';
import {
  existingSharedResourceOwnerOrg,
  SharedResourceAuthError,
} from '@/lib/shared-resources/shared-resource-auth';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { safeDisplayName } from '../../display-name';
import { organizationOwnerFilter } from '../../organization-target';
import {
  readToolReceipt,
  runWithToolReceipt,
  ToolReceiptSettledError,
  type ToolReceiptHook,
  type ToolReceiptResource,
} from '../../tool-receipts';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type McpToolResult,
  type ToolError,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';
import {
  canonicalUuidSchema,
  idempotencyKeySchema,
  resolveOrgWrite,
} from '../org/common';

const CREATE_TOOL_NAME = 'work_comment_create';
const RESOLVE_TOOL_NAME = 'work_comment_resolve';
const COMMENT_THREAD_RESOURCE_KIND = 'work_comment_thread';
const COMMENT_PARENT_RESOURCE_KIND = 'work_comment_parent';

const planCommentAnchorSchema = z.strictObject({
  quote: z.string().max(32_768).optional(),
  renderedText: z.string().max(32_768).optional(),
  lineStart: z.number().optional(),
  lineEnd: z.number().optional(),
  planNodeId: z.string().max(256).optional(),
  headingPath: z.array(z.string().max(1_024)).max(64).optional(),
  unanchored: z.boolean().optional(),
  source: z.enum(['document', 'diagram']).optional(),
  diagramKind: z.enum(['sequence', 'logicDiff', 'dataModelDiff']).optional(),
});

const runCommentAnchorSchema = z.union([
  z.strictObject({ kind: z.literal('run') }),
  z.strictObject({
    kind: z.literal('message'),
    messageId: z.string().min(1).max(512),
  }),
]);

const commentAnchorSchema = z.union([
  planCommentAnchorSchema,
  runCommentAnchorSchema,
]);

const createInputSchema = z.strictObject({
  parentKind: z.enum(['plan', 'run']),
  parentId: canonicalUuidSchema,
  body: z.string().min(1).max(16_384),
  anchor: commentAnchorSchema.optional(),
  idempotencyKey: idempotencyKeySchema,
});

const resolveInputSchema = z.strictObject({
  parentKind: z.enum(['plan', 'run']),
  parentId: canonicalUuidSchema,
  threadId: canonicalUuidSchema,
  resolved: z.boolean(),
});

const commentCreateOutputSchema = z.strictObject({
  parentKind: z.enum(['plan', 'run']),
  parentId: canonicalUuidSchema,
  threadId: canonicalUuidSchema,
  status: z.literal('open'),
  omittedFields: z.array(z.string()),
  truncated: z.literal(false),
});

const commentResolveOutputSchema = z.strictObject({
  parentKind: z.enum(['plan', 'run']),
  parentId: canonicalUuidSchema,
  threadId: canonicalUuidSchema,
  resolved: z.boolean(),
  omittedFields: z.array(z.string()),
  truncated: z.literal(false),
});

type CreateInput = z.infer<typeof createInputSchema>;
type ResolveInput = z.infer<typeof resolveInputSchema>;
type CreateOutput = z.infer<typeof commentCreateOutputSchema>;
type ResolveOutput = z.infer<typeof commentResolveOutputSchema>;

type ParentIdentity = Pick<CreateInput, 'parentKind' | 'parentId'>;
type ParentAuthorization =
  | {
      ok: true;
      user: CurrentCanopyApiUser;
      ownerOrganizationExternalId: string | null;
    }
  | { ok: false; error: ToolError };

const WRITE_MARKERS = {
  defaultOff: false,
  spendsCredits: false,
  sendsEmail: false,
  publicEffect: false,
  actsOnRemote: false,
} as const;

function missingParent(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', 'The shared resource was not found.'),
  };
}

function missingThread(): { ok: false; error: ToolError } {
  return {
    ok: false,
    error: toolError('not_found', 'The comment thread was not found.'),
  };
}

function internalFailure(): ToolError {
  return toolError(
    'internal_error',
    'The comment operation could not be completed.',
  );
}

function serviceError(error: unknown): ToolError {
  if (error instanceof SharedResourceAuthError && error.status === 403) {
    return toolError(
      'capability_missing',
      'The organization does not currently allow comment writes.',
    );
  }
  if (error instanceof PlanParseError || error instanceof RunParseError) {
    return toolError('invalid_argument', 'The comment arguments are invalid.');
  }
  if (error instanceof PlanServiceError || error instanceof RunServiceError) {
    if (error.status === 404) {
      return toolError('not_found', 'The shared resource was not found.');
    }
    if (error.status === 400) {
      return toolError(
        'invalid_argument',
        'The comment arguments are invalid.',
      );
    }
    if (error.status === 409) {
      return toolError(
        'conflict',
        'The comment could not be saved after a concurrent change.',
      );
    }
    if (error.status === 429) {
      return toolError(
        'resource_exhausted',
        'The comment limit has been reached.',
      );
    }
    if (error.status === 403) {
      return toolError(
        'capability_missing',
        'The organization does not currently allow comment writes.',
      );
    }
  }
  return internalFailure();
}

function anchorMatchesParent(input: CreateInput): boolean {
  if (input.anchor === undefined) return true;
  return input.parentKind === 'plan'
    ? planCommentAnchorSchema.safeParse(input.anchor).success
    : runCommentAnchorSchema.safeParse(input.anchor).success;
}

/** A persisted thread identity is public only when it is a canonical UUID. */
function canonicalThreadId(threadId: string): string | null {
  const parsed = canonicalUuidSchema.safeParse(threadId);
  return parsed.success ? parsed.data : null;
}

async function authorizeParentForWrite(
  parent: ParentIdentity,
  context: ServerAuthorizedToolContext,
): Promise<ParentAuthorization> {
  const user = await getCanopyApiUserById(context.user.id);
  if (user === null) return missingParent();

  try {
    let ownerOrganizationExternalId: string | null = null;
    if (parent.parentKind === 'plan') {
      const record = await loadReadableSharedPlanRecord(user, parent.parentId);
      const owner = existingSharedResourceOwnerOrg(record);
      if (owner.kind === 'unresolvable') return missingParent();
      if (owner.kind === 'organization') {
        ownerOrganizationExternalId = owner.orgExternalId;
      }
    } else {
      const record = await loadReadableSharedRunRecord(user, parent.parentId);
      if (record.ownerType === 'ORGANIZATION') {
        const membership = organizationMemberships(user).find(
          (organization) => organization.id === record.ownerOrganizationId,
        );
        if (
          membership === undefined ||
          membership.externalId !== record.ownerOrganizationExternalId
        ) {
          return missingParent();
        }
        ownerOrganizationExternalId = membership.externalId;
      } else if (record.ownerType === 'TEAM') {
        // TEAM runs store their organization on the team relation; the direct
        // ownerOrganizationId is intentionally null for this owner type.
        if (record.ownerOrganizationExternalId === null) return missingParent();
        ownerOrganizationExternalId = record.ownerOrganizationExternalId;
      } else if (record.ownerType !== 'USER') {
        return missingParent();
      }
    }

    if (ownerOrganizationExternalId !== null) {
      const owner = await organizationOwnerFilter(
        context,
        'write',
      )(ownerOrganizationExternalId);
      if (owner === null) return missingParent();
      const writeAccess = await resolveOrgWrite(context, owner.externalId, {
        minRole: null,
      });
      if (!writeAccess.ok) return writeAccess;
    }

    return { ok: true, user, ownerOrganizationExternalId };
  } catch (error) {
    return { ok: false, error: serviceError(error) };
  }
}

async function parentOrganizationIsReadable(
  context: ServerAuthorizedToolContext,
  ownerOrganizationExternalId: string | null,
): Promise<boolean> {
  if (ownerOrganizationExternalId === null) return true;
  const owner = await organizationOwnerFilter(
    context,
    'read',
  )(ownerOrganizationExternalId);
  return owner !== null;
}

async function findInternalThreadId(
  user: CurrentCanopyApiUser,
  parent: ParentIdentity,
  requestedThreadId: string,
): Promise<string | null> {
  const identities =
    parent.parentKind === 'plan'
      ? await listSharedPlanCommentIdentities(user, parent.parentId)
      : await listSharedRunCommentIdentities(user, parent.parentId);
  const matches = identities.filter(
    (identity) => canonicalThreadId(identity.externalId) === requestedThreadId,
  );
  return matches.length === 1 ? (matches[0]?.clientThreadId ?? null) : null;
}

function targetForParent(parentKind: ParentIdentity['parentKind']) {
  return {
    resourceKind: COMMENT_PARENT_RESOURCE_KIND,
    displayName: safeDisplayName(
      parentKind === 'plan' ? 'this plan' : 'this run',
    ),
  };
}

function createSuccess(
  input: ParentIdentity,
  threadId: string,
): ToolServiceOutcome<CreateOutput> {
  return {
    ok: true,
    output: {
      parentKind: input.parentKind,
      parentId: input.parentId,
      threadId,
      status: 'open',
      omittedFields: ['commentBody', 'threadComments'],
      truncated: false,
    },
    text: 'Created a new comment thread. The body and thread details are omitted; nothing was truncated.',
  };
}

async function rebuildCreate(
  input: CreateInput,
  user: CurrentCanopyApiUser,
  ownerOrganizationExternalId: string | null,
  context: ServerAuthorizedToolContext,
  resource: ToolReceiptResource,
): Promise<ToolServiceOutcome<CreateOutput>> {
  if (resource.kind !== COMMENT_THREAD_RESOURCE_KIND) {
    return { ok: false, error: internalFailure() };
  }
  const threadId = canonicalThreadId(resource.externalId);
  if (threadId === null) return { ok: false, error: internalFailure() };
  try {
    if (
      !(await parentOrganizationIsReadable(
        context,
        ownerOrganizationExternalId,
      ))
    ) {
      return missingParent();
    }
    const existingThreadId = await findInternalThreadId(user, input, threadId);
    if (existingThreadId === null) return missingThread();
    return createSuccess(input, threadId);
  } catch (error) {
    return { ok: false, error: serviceError(error) };
  }
}

async function prepareCreate(
  input: CreateInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  if (!anchorMatchesParent(input)) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'The comment anchor does not match the selected resource.',
      ),
    };
  }
  const authorized = await authorizeParentForWrite(input, context);
  return authorized.ok
    ? { ok: true, resolvedTargets: [targetForParent(input.parentKind)] }
    : authorized;
}

async function prepareResolve(
  input: ResolveInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  const authorized = await authorizeParentForWrite(input, context);
  if (!authorized.ok) return authorized;
  try {
    if (
      !(await parentOrganizationIsReadable(
        context,
        authorized.ownerOrganizationExternalId,
      ))
    ) {
      return missingParent();
    }
    const internalThreadId = await findInternalThreadId(
      authorized.user,
      input,
      input.threadId,
    );
    if (internalThreadId === null) return missingThread();
    return {
      ok: true,
      resolvedTargets: [targetForParent(input.parentKind)],
    };
  } catch (error) {
    return { ok: false, error: serviceError(error) };
  }
}

async function reconcileCreate(
  input: CreateInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  if (!anchorMatchesParent(input)) {
    return toolErrorResult(
      toolError(
        'invalid_argument',
        'The comment anchor does not match the selected resource.',
      ),
    );
  }
  const authorized = await authorizeParentForWrite(input, context);
  if (!authorized.ok) return toolErrorResult(authorized.error);
  try {
    const resource = await readToolReceipt(
      context,
      CREATE_TOOL_NAME,
      input.idempotencyKey,
      input,
    );
    if (resource === null) return null;
    const rebuilt = await rebuildCreate(
      input,
      authorized.user,
      authorized.ownerOrganizationExternalId,
      context,
      resource,
    );
    return rebuilt.ok
      ? toolSuccessResult(rebuilt.output, rebuilt.text)
      : toolErrorResult(rebuilt.error);
  } catch {
    return null;
  }
}

const parityPath =
  'apps/web/src/lib/mcp-server/tools/__tests__/work/comment-writes.test.ts';

export const workCommentCreate = defineTool({
  server: 'account',
  name: CREATE_TOOL_NAME,
  title: 'Create a comment thread',
  description:
    'Creates a new comment thread, with one initial comment, on an authorized shared plan or run. It does not reply to an existing thread.',
  group: 'work',
  access: 'write',
  requiredScope: 'work:write',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Create a comment thread on {work_comment_parent}',
    effects: [
      'Creates one new comment thread with an initial comment on the selected plan or run.',
      'Does not add a reply to an existing thread.',
    ],
    targetResolvers: [
      {
        argument: 'parentId',
        resourceKind: COMMENT_PARENT_RESOURCE_KIND,
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: WRITE_MARKERS,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: parityPath,
    testCase:
      'covers allowed and denied plan/run comment writes with live owner-org policy',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: createInputSchema,
  output: commentCreateOutputSchema,
  prepare: prepareCreate,
  reconcile: reconcileCreate,
  run: async (
    input: CreateInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<CreateOutput>> => {
    if (!anchorMatchesParent(input)) {
      return {
        ok: false,
        error: toolError(
          'invalid_argument',
          'The comment anchor does not match the selected resource.',
        ),
      };
    }
    const authorized = await authorizeParentForWrite(input, context);
    if (!authorized.ok) return authorized;

    return runWithToolReceipt(
      context,
      {
        toolName: CREATE_TOOL_NAME,
        key: input.idempotencyKey,
        arguments: input,
      },
      async (onCommit) => {
        let createdThreadId: string | null = null;
        const settleReceipt: ToolReceiptHook = async (tx, resource) => {
          if (resource.kind !== COMMENT_THREAD_RESOURCE_KIND) {
            throw new Error('Unexpected comment receipt resource.');
          }
          const threadId = canonicalThreadId(resource.externalId);
          if (threadId === null) {
            throw new Error('The created thread ID was not canonical.');
          }
          await onCommit(tx, resource);
          createdThreadId = threadId;
        };

        try {
          const createInput = {
            body: input.body,
            ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
          };
          if (input.parentKind === 'plan') {
            await createPlanCommentThread(
              authorized.user,
              input.parentId,
              createInput,
              {
                onCommit: settleReceipt,
                expectedOwnerOrganizationId:
                  authorized.ownerOrganizationExternalId,
              },
            );
          } else {
            await createRunCommentThread(
              authorized.user,
              input.parentId,
              createInput,
              undefined,
              {
                onCommit: settleReceipt,
                expectedOwnerOrganizationId:
                  authorized.ownerOrganizationExternalId,
              },
            );
          }
        } catch (error) {
          if (error instanceof ToolReceiptSettledError) throw error;
          return { ok: false, error: serviceError(error) };
        }

        if (createdThreadId === null) {
          return { ok: false, error: internalFailure() };
        }
        return createSuccess(input, createdThreadId);
      },
      (resource) =>
        rebuildCreate(
          input,
          authorized.user,
          authorized.ownerOrganizationExternalId,
          context,
          resource,
        ),
    );
  },
});

export const workCommentResolve = defineTool({
  server: 'account',
  name: RESOLVE_TOOL_NAME,
  title: 'Resolve or reopen a comment thread',
  description:
    'Resolves or reopens an authorized comment thread on a shared plan or run. The thread must belong to the selected parent.',
  group: 'work',
  access: 'write',
  requiredScope: 'work:write',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Update a comment thread on {work_comment_parent}',
    effects: [
      'Sets the selected comment thread to resolved or open.',
      'Does not change the selected plan or run content.',
    ],
    targetResolvers: [
      {
        argument: 'parentId',
        resourceKind: COMMENT_PARENT_RESOURCE_KIND,
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: WRITE_MARKERS,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: parityPath,
    testCase:
      'covers allowed and denied plan/run comment writes with live owner-org policy',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: resolveInputSchema,
  output: commentResolveOutputSchema,
  prepare: prepareResolve,
  run: async (
    input: ResolveInput,
    context: ServerAuthorizedToolContext,
  ): Promise<ToolServiceOutcome<ResolveOutput>> => {
    const authorized = await authorizeParentForWrite(input, context);
    if (!authorized.ok) return authorized;

    let internalThreadId: string | null;
    try {
      if (
        !(await parentOrganizationIsReadable(
          context,
          authorized.ownerOrganizationExternalId,
        ))
      ) {
        return { ok: false, error: missingParent().error };
      }
      internalThreadId = await findInternalThreadId(
        authorized.user,
        input,
        input.threadId,
      );
    } catch (error) {
      return { ok: false, error: serviceError(error) };
    }
    if (internalThreadId === null) return missingThread();

    try {
      if (input.parentKind === 'plan') {
        await setPlanCommentThreadStatus(
          authorized.user,
          input.parentId,
          internalThreadId,
          input.resolved ? 'resolved' : 'open',
          {
            expectedOwnerOrganizationId: authorized.ownerOrganizationExternalId,
          },
        );
      } else {
        await setRunCommentThreadStatus(
          authorized.user,
          input.parentId,
          internalThreadId,
          input.resolved ? 'resolved' : 'open',
          undefined,
          {
            expectedOwnerOrganizationId: authorized.ownerOrganizationExternalId,
          },
        );
      }
      return {
        ok: true,
        output: {
          parentKind: input.parentKind,
          parentId: input.parentId,
          threadId: input.threadId,
          resolved: input.resolved,
          omittedFields: ['commentBody', 'threadComments'],
          truncated: false,
        },
        text: `${input.resolved ? 'Resolved' : 'Reopened'} the comment thread. Comment contents are omitted; nothing was truncated.`,
      };
    } catch (error) {
      return { ok: false, error: serviceError(error) };
    }
  },
});
