import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  MAX_SHARED_CONTAINER_LIST_LIMIT,
  SHARED_CONTAINER_CAPABILITIES,
  SHARED_CONTAINER_TYPES,
} from '@canopy/protocol/shared-containers';
import type { SharedContainerSummary } from '@canopy/protocol/shared-containers';
import { getCanopyApiUserById } from '@/lib/plans/plan-web-session';
import { visibleMembershipWhere } from '@/lib/teams/personal-organization';
import { prisma } from '@/lib/prisma';
import {
  listSharedByMe,
  listSharedWithMe,
  resolveLatestAccessibleRevision,
} from '@/lib/shared-containers/container-service';
import { SharedContainerServiceError } from '@/lib/shared-containers/shared-container-errors';
import { SharedResourceAuthError } from '@/lib/shared-resources/shared-resource-auth';
import { defineTool } from '../../define-tool';
import {
  organizationOwnerFilter,
  resolveOrganizationTarget,
} from '../../organization-target';
import { createToolCursor, readToolCursor } from '../../tool-cursors';
import { TOOL_RESULT_MAX_BYTES, toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import { canonicalUuidSchema, organizationIdSchema } from '../org/common';

const TOOL_LIST_DEFAULT_LIMIT = 5;
const TOOL_LIST_MAX_LIMIT = Math.min(10, MAX_SHARED_CONTAINER_LIST_LIMIT);
const TOOL_NAME = 'work_shared_containers_list';
const SUMMARY_TEXT_MAX = 128;
const OWNER_NAME_MAX = 64;
const ORGANIZATION_NAME_MAX = 64;
const WORKSPACE_NAME_MAX = 64;
const SUMMARY_OMITTED_FIELDS = [
  'owner.image',
  'revision artifact details',
] as const;
const DETAIL_OMITTED_FIELDS = [
  'owner.image',
  'latestRevision.artifactObjectKey',
  'latestRevision.artifactHash',
  'latestRevision.artifactSizeBytes',
  'latestRevision.sourceDeviceId',
  'latestRevision.artifacts',
] as const;

const directionSchema = z.enum(['shared_by_me', 'shared_with_me']);

const summarySchema = z.strictObject({
  id: canonicalUuidSchema,
  organizationId: organizationIdSchema.optional(),
  ownerUserId: canonicalUuidSchema,
  owner: z.strictObject({
    userId: canonicalUuidSchema,
    name: z.string().max(2 * OWNER_NAME_MAX),
  }),
  organizationName: z
    .string()
    .max(2 * ORGANIZATION_NAME_MAX)
    .optional(),
  access: z.enum(['organization', 'direct']),
  worktreeId: canonicalUuidSchema.optional(),
  cloudChatId: canonicalUuidSchema.optional(),
  backend: z.enum(['cloud', 'desktop']).optional(),
  cloudWorkspace: z
    .strictObject({
      id: canonicalUuidSchema,
      name: z.string().max(2 * WORKSPACE_NAME_MAX),
    })
    .optional(),
  containerType: z.enum(SHARED_CONTAINER_TYPES),
  title: z.string().max(2 * SUMMARY_TEXT_MAX),
  revision: z.number().int().min(0),
  capabilities: z.array(z.enum(SHARED_CONTAINER_CAPABILITIES)).max(2),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  titleTruncated: z.boolean(),
  ownerNameTruncated: z.boolean(),
  organizationNameTruncated: z.boolean(),
  workspaceNameTruncated: z.boolean(),
});

const listInputSchema = z.strictObject({
  direction: directionSchema,
  organizationId: organizationIdSchema.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(TOOL_LIST_MAX_LIMIT)
    .default(TOOL_LIST_DEFAULT_LIMIT),
  cursor: canonicalUuidSchema.optional(),
});

const listOutputSchema = z.strictObject({
  items: z.array(summarySchema).max(TOOL_LIST_MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
  hasMore: z.boolean(),
  truncatedItemIds: z.array(canonicalUuidSchema).max(TOOL_LIST_MAX_LIMIT),
  omittedFields: z.array(z.enum(SUMMARY_OMITTED_FIELDS)).length(2),
});

const listCursorPayloadSchema = z.strictObject({
  serviceCursor: z.string().min(1).max(512).nullable(),
});

const detailInputSchema = z.strictObject({
  containerId: canonicalUuidSchema,
});

const revisionSchema = z.strictObject({
  id: canonicalUuidSchema,
  revision: z.number().int().min(0),
  schemaVersion: z.number().int().min(1),
  parentRevisionId: canonicalUuidSchema.optional(),
  actorUserId: canonicalUuidSchema.optional(),
  createdAt: z.string().datetime(),
});

const detailOutputSchema = z.strictObject({
  container: summarySchema,
  latestRevision: revisionSchema.optional(),
  truncatedFields: z
    .array(
      z.enum([
        'title',
        'owner.name',
        'organizationName',
        'cloudWorkspace.name',
      ]),
    )
    .max(4),
  omittedFields: z.array(z.enum(DETAIL_OMITTED_FIELDS)).length(6),
});

type SummaryProjection = z.output<typeof summarySchema>;
type ListOutput = z.output<typeof listOutputSchema>;
type DetailOutput = z.output<typeof detailOutputSchema>;

function truncateText(
  value: string,
  maxLength: number,
): { readonly value: string; readonly truncated: boolean } {
  const characters = Array.from(value);
  return characters.length > maxLength
    ? { value: characters.slice(0, maxLength).join(''), truncated: true }
    : { value, truncated: false };
}

function projectSummary(summary: SharedContainerSummary): SummaryProjection {
  const title = truncateText(summary.title, SUMMARY_TEXT_MAX);
  const ownerName = truncateText(summary.owner.name, OWNER_NAME_MAX);
  const organizationName =
    summary.organizationName === undefined
      ? undefined
      : truncateText(summary.organizationName, ORGANIZATION_NAME_MAX);
  const workspaceName =
    summary.cloudWorkspace === undefined
      ? undefined
      : truncateText(summary.cloudWorkspace.name, WORKSPACE_NAME_MAX);
  return {
    id: summary.id,
    ...(summary.organizationId === undefined
      ? {}
      : { organizationId: summary.organizationId }),
    ownerUserId: summary.ownerUserId,
    owner: { userId: summary.owner.userId, name: ownerName.value },
    ...(organizationName === undefined
      ? {}
      : { organizationName: organizationName.value }),
    access: summary.access,
    ...(summary.worktreeId === undefined
      ? {}
      : { worktreeId: summary.worktreeId }),
    ...(summary.cloudChatId === undefined
      ? {}
      : { cloudChatId: summary.cloudChatId }),
    ...(summary.backend === undefined ? {} : { backend: summary.backend }),
    ...(workspaceName === undefined || summary.cloudWorkspace === undefined
      ? {}
      : {
          cloudWorkspace: {
            id: summary.cloudWorkspace.id,
            name: workspaceName.value,
          },
        }),
    containerType: summary.containerType,
    title: title.value,
    revision: summary.revision,
    capabilities: [...summary.capabilities],
    createdAt: summary.createdAt,
    updatedAt: summary.updatedAt,
    titleTruncated: title.truncated,
    ownerNameTruncated: ownerName.truncated,
    organizationNameTruncated: organizationName?.truncated ?? false,
    workspaceNameTruncated: workspaceName?.truncated ?? false,
  };
}

function summaryWasTruncated(summary: SummaryProjection): boolean {
  return (
    summary.titleTruncated ||
    summary.ownerNameTruncated ||
    summary.organizationNameTruncated ||
    summary.workspaceNameTruncated
  );
}

function cursorBinding(
  direction: z.output<typeof directionSchema>,
  organizationId: string | undefined,
  limit: number,
) {
  return { direction, organizationId: organizationId ?? null, limit };
}

async function connectionOrganizations(
  context: ServerAuthorizedToolContext,
): Promise<number[]> {
  const db = context.db ?? prisma;
  const memberships = await db.organizationUser.findMany({
    where: visibleMembershipWhere(context.user.id),
    select: { organization: { select: { id: true, externalId: true } } },
  });
  const canReadOwner = organizationOwnerFilter(context, 'read');
  const resolved = await Promise.all(
    memberships.map(async ({ organization }) => {
      const ownerOrganization = await canReadOwner(organization.externalId);
      return ownerOrganization?.id === organization.id ? organization.id : null;
    }),
  );
  return resolved.flatMap((organizationId) =>
    organizationId === null ? [] : [organizationId],
  );
}

async function resolveExplicitOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
): Promise<
  | { readonly ok: true; readonly externalId: string }
  | { readonly ok: false; readonly error: ReturnType<typeof toolError> }
> {
  const target = await resolveOrganizationTarget(context, organizationId, {
    access: 'read',
    minRole: null,
  });
  if (!target.ok) return target;
  const owner = await organizationOwnerFilter(
    context,
    'read',
  )(target.organization.externalId);
  if (owner === null || owner.id !== target.organization.id) {
    return {
      ok: false,
      error: toolError('not_found', 'The organization was not found.'),
    };
  }
  return { ok: true, externalId: target.organization.externalId };
}

function resultFits(output: Record<string, unknown>, text: string): boolean {
  return (
    Buffer.byteLength(
      JSON.stringify({
        content: [{ type: 'text' as const, text }],
        structuredContent: output,
        isError: false,
      }),
      'utf8',
    ) < TOOL_RESULT_MAX_BYTES
  );
}

function listFailure(error: unknown) {
  if (error instanceof SharedContainerServiceError && error.status === 400) {
    return toolError(
      'invalid_argument',
      'The shared-container cursor is invalid.',
    );
  }
  if (
    (error instanceof SharedContainerServiceError ||
      error instanceof SharedResourceAuthError) &&
    (error.status === 403 || error.status === 404)
  ) {
    return toolError('not_found', 'Shared containers were not found.');
  }
  return toolError('internal_error', 'Shared containers could not be loaded.');
}

function detailFailure(error: unknown) {
  if (
    (error instanceof SharedContainerServiceError ||
      error instanceof SharedResourceAuthError) &&
    (error.status === 403 || error.status === 404)
  ) {
    return toolError('not_found', 'The shared container was not found.');
  }
  return toolError(
    'internal_error',
    'The shared container could not be loaded.',
  );
}

/** Lists shared containers through the browser/account surface for the connection user. */
export const workSharedContainersList = defineTool({
  name: TOOL_NAME,
  server: 'account',
  title: 'List shared containers',
  description:
    'Lists containers you shared or can access, using the browser account surface. Organization visibility follows the MCP connection policy; item titles and names are bounded.',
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
  paging: {
    kind: 'cursor',
    defaultLimit: TOOL_LIST_DEFAULT_LIMIT,
    maxLimit: TOOL_LIST_MAX_LIMIT,
    cursorType: 'UUID',
  },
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
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/work/container-tools.test.ts',
    testCase:
      'uses the browser account surface and filters connection-permitted organizations before paging',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: listInputSchema,
  output: listOutputSchema,
  run: async (input, context) => {
    let organizationExternalId: string | undefined;
    let allowedOrganizationIds: number[] | undefined;
    if (input.organizationId !== undefined) {
      const resolved = await resolveExplicitOrganization(
        context,
        input.organizationId,
      );
      if (!resolved.ok) return resolved;
      organizationExternalId = resolved.externalId;
    } else {
      allowedOrganizationIds = await connectionOrganizations(context);
    }

    let serviceCursor: string | undefined;
    const binding = cursorBinding(
      input.direction,
      input.organizationId,
      input.limit,
    );
    if (input.cursor !== undefined) {
      let payload: unknown;
      try {
        payload = await readToolCursor(context, {
          toolName: TOOL_NAME,
          cursor: input.cursor,
          binding,
        });
      } catch {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'The shared-container cursor could not be loaded.',
          ),
        };
      }
      const parsed = listCursorPayloadSchema.safeParse(payload);
      if (!parsed.success) {
        return {
          ok: false,
          error: toolError(
            'invalid_argument',
            'The shared-container cursor is invalid or expired.',
          ),
        };
      }
      serviceCursor = parsed.data.serviceCursor ?? undefined;
    }

    if (input.direction === 'shared_with_me') {
      let apiUser;
      try {
        apiUser = await getCanopyApiUserById(context.user.id);
      } catch {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'The connection user could not be loaded.',
          ),
        };
      }
      if (apiUser === null || apiUser.externalId !== context.user.externalId) {
        return {
          ok: false,
          error: toolError(
            'not_found',
            'The connection user could not be found.',
          ),
        };
      }
      try {
        const page = await listSharedWithMe(apiUser, organizationExternalId, {
          surface: 'account',
          limit: input.limit,
          cursor: serviceCursor,
          ...(allowedOrganizationIds === undefined
            ? {}
            : { allowedOrganizationIds }),
        });
        return await listOutcome(page.items, page.nextCursor);
      } catch (error) {
        return { ok: false, error: listFailure(error) };
      }
    }

    try {
      const page = await listSharedByMe(
        { id: context.user.id },
        organizationExternalId,
        {
          surface: 'account',
          limit: input.limit,
          cursor: serviceCursor,
          ...(allowedOrganizationIds === undefined
            ? {}
            : { allowedOrganizationIds }),
        },
      );
      return await listOutcome(page.items, page.nextCursor);
    } catch (error) {
      return { ok: false, error: listFailure(error) };
    }

    async function listOutcome(
      summaries: readonly SharedContainerSummary[],
      nextServiceCursor: string | null,
    ) {
      const items = summaries.map(projectSummary);
      const hasMore = nextServiceCursor !== null;
      const nextCursor = hasMore
        ? await createToolCursor(context, {
            toolName: TOOL_NAME,
            binding,
            payload: { serviceCursor: nextServiceCursor },
          })
        : null;
      const output: ListOutput = {
        items,
        nextCursor,
        hasMore,
        truncatedItemIds: items
          .filter(summaryWasTruncated)
          .map((summary) => summary.id),
        omittedFields: [...SUMMARY_OMITTED_FIELDS],
      };
      const text = `Returned ${items.length} shared containers. Owner images and revision artifact details are omitted.`;
      if (!resultFits(output, text)) {
        return {
          ok: false as const,
          error: toolError(
            'resource_exhausted',
            'The shared-container page is too large to return safely.',
          ),
        };
      }
      return { ok: true as const, output, text };
    }
  },
});

/** Reads latest detail separately from the list and hides inaccessible resources. */
export const workSharedContainerGet = defineTool({
  name: 'work_shared_container_get',
  server: 'account',
  title: 'Read shared container',
  description:
    'Reads latest shared-container metadata after rechecking current resource access. It does not return artifact payloads, artifact storage locations, or other artifact details; omittedFields identifies those omissions. Lapsed organization details remain not-found even when a list may show a VIEW-only item.',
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
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/work/container-tools.test.ts',
    testCase:
      'rechecks latest detail access independently of listing and returns opaque not-found after organization lapse',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: detailInputSchema,
  output: detailOutputSchema,
  run: async (input, context) => {
    try {
      const detail = await resolveLatestAccessibleRevision(
        { id: context.user.id },
        undefined,
        input.containerId,
      );
      if (detail.organizationId !== undefined) {
        const owner = await organizationOwnerFilter(
          context,
          'read',
        )(detail.organizationId);
        if (owner === null) {
          return {
            ok: false,
            error: toolError(
              'not_found',
              'The shared container was not found.',
            ),
          };
        }
      }

      const container = projectSummary(detail);
      const latestRevision =
        detail.latestRevision === undefined
          ? undefined
          : {
              id: detail.latestRevision.id,
              revision: detail.latestRevision.revision,
              schemaVersion: detail.latestRevision.schemaVersion,
              ...(detail.latestRevision.parentRevisionId === undefined
                ? {}
                : { parentRevisionId: detail.latestRevision.parentRevisionId }),
              ...(detail.latestRevision.actorUserId === undefined
                ? {}
                : { actorUserId: detail.latestRevision.actorUserId }),
              createdAt: detail.latestRevision.createdAt,
            };
      const truncatedFields = [
        ...(container.titleTruncated ? (['title'] as const) : []),
        ...(container.ownerNameTruncated ? (['owner.name'] as const) : []),
        ...(container.organizationNameTruncated
          ? (['organizationName'] as const)
          : []),
        ...(container.workspaceNameTruncated
          ? (['cloudWorkspace.name'] as const)
          : []),
      ];
      const output: DetailOutput = {
        container,
        ...(latestRevision === undefined ? {} : { latestRevision }),
        truncatedFields: [...truncatedFields],
        omittedFields: [...DETAIL_OMITTED_FIELDS],
      };
      const text =
        'Loaded the latest shared-container metadata. Artifact details and owner images are omitted.';
      if (!resultFits(output, text)) {
        return {
          ok: false,
          error: toolError(
            'resource_exhausted',
            'The shared container is too large to return safely.',
          ),
        };
      }
      return { ok: true, output, text };
    } catch (error) {
      return { ok: false, error: detailFailure(error) };
    }
  },
});
