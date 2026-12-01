import { z } from 'zod';
import {
  DigestInsufficientCreditsError,
  DigestOnDemandConflictError,
  DigestRequestIdempotencyConflictError,
  DigestRequestIdempotencyInProgressError,
  DigestRequestIdempotencyKeyError,
  DigestSubjectIneligibleError,
  DigestSubjectNotFoundError,
  DigestUnbilledWorkLimitError,
  reconcileOnDemandDigestRequest,
  requestOnDemandDigest,
  type RequestOnDemandDigestResult,
} from '@/lib/digests/digest-enqueue-service';
import { requestAuthorizedOrgDigest } from '@/lib/digests/authorized-enqueue';
import { onDemandDigestRange } from '@/lib/digests/on-demand-range';
import {
  DigestPreferencesError,
  requireEditableOrg,
} from '@/lib/digests/preferences-service';
import {
  isDigestSurfaceEnabled,
  digestSurfaceUnavailable,
  canonicalUuidSchema,
  safeDigestDisplayName,
} from './common';
import { defineTool, type ToolServiceOutcome } from '../../define-tool';
import { resolveOrganizationTarget } from '../../organization-target';
import {
  toolError,
  toolErrorResult,
  toolSuccessResult,
  type ToolError,
  type McpToolResult,
} from '../../tool-errors';
import type {
  ServerAuthorizedToolContext,
  ToolPrepareResult,
} from '../../types';

const requestInput = z.strictObject({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  idempotencyKey: z.string().regex(/^[\x21-\x7e]{1,128}$/),
  organizationId: canonicalUuidSchema.optional(),
});

const requestOutput = z.strictObject({
  status: z.enum(['already_exists', 'enqueued', 'publishing_disabled']),
  digestExternalId: canonicalUuidSchema,
});

type RequestInput = z.infer<typeof requestInput>;
type RequestOutput = z.infer<typeof requestOutput>;

function resultText(result: RequestOnDemandDigestResult): string {
  if (result.status === 'already_exists') {
    return 'An on-demand digest already exists for this date range.';
  }
  if (result.status === 'publishing_disabled') {
    return 'The digest request was accepted, but publishing is disabled; it will be processed after publishing is restored.';
  }
  return 'The on-demand digest request was accepted.';
}

function outputFor(result: RequestOnDemandDigestResult): RequestOutput {
  return {
    status: result.status,
    digestExternalId: result.digestExternalId,
  };
}

function outcomeFor(
  result: RequestOnDemandDigestResult,
): ToolServiceOutcome<RequestOutput> {
  return {
    ok: true,
    output: outputFor(result),
    text: resultText(result),
  };
}

function mapServiceError(error: unknown): ToolError {
  if (error instanceof DigestRequestIdempotencyConflictError) {
    return toolError('idempotency_conflict', error.message);
  }
  if (error instanceof DigestRequestIdempotencyInProgressError) {
    return toolError('unavailable', error.message, { keyedMutation: true });
  }
  if (error instanceof DigestRequestIdempotencyKeyError) {
    return toolError('invalid_argument', error.message);
  }
  if (error instanceof DigestSubjectNotFoundError) {
    return toolError(
      'not_found',
      'The requested digest subject was not found.',
    );
  }
  if (error instanceof DigestSubjectIneligibleError) {
    return toolError('conflict', error.message);
  }
  if (error instanceof DigestOnDemandConflictError) {
    return toolError('conflict', error.message);
  }
  if (error instanceof DigestInsufficientCreditsError) {
    return toolError('insufficient_credits', error.message);
  }
  if (error instanceof DigestUnbilledWorkLimitError) {
    return toolError('rate_limited', error.message);
  }
  if (error instanceof DigestPreferencesError) {
    return error.status === 404
      ? toolError('not_found', 'This organization was not found.')
      : toolError('role_required', 'A higher organization role is required.');
  }
  return toolError(
    'internal_error',
    'The digest request could not be completed.',
  );
}

async function requestSurfaceAvailable(input: RequestInput): Promise<boolean> {
  const listSurface =
    input.organizationId === undefined ? 'digest-list' : 'org-digest-list';
  return (
    (await isDigestSurfaceEnabled(listSurface)) &&
    (await isDigestSurfaceEnabled('digest-generate'))
  );
}

async function resolveRequestOrganization(
  context: ServerAuthorizedToolContext,
  organizationId: string,
) {
  const resolved = await resolveOrganizationTarget(context, organizationId, {
    access: 'write',
    minRole: 'ADMIN',
  });
  if (!resolved.ok) return resolved;
  if (resolved.organization.personal) {
    return {
      ok: false as const,
      error: toolError(
        'role_required',
        'A higher organization role is required.',
      ),
    };
  }
  return resolved;
}

// shortcut: refuses any configured ceiling; phase 14 reserves against it.
function ceilingRefusal(
  context: ServerAuthorizedToolContext,
): ToolError | null {
  return context.policy.limits.aiCreditCeiling === null
    ? null
    : toolError(
        'credit_ceiling_exceeded',
        "This connection has an AI credit limit that digest requests can't apply yet.",
      );
}

async function prepareRequest(
  input: RequestInput,
  context: ServerAuthorizedToolContext,
): Promise<ToolPrepareResult> {
  if (!(await requestSurfaceAvailable(input))) {
    return { ok: false, error: digestSurfaceUnavailable() };
  }
  const ceiling = ceilingRefusal(context);
  if (ceiling) return { ok: false, error: ceiling };
  if (input.organizationId === undefined) {
    return { ok: true, resolvedTargets: [] };
  }
  const resolved = await resolveRequestOrganization(
    context,
    input.organizationId,
  );
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    resolvedTargets: [
      {
        resourceKind: 'organization',
        displayName: safeDigestDisplayName(resolved.organization.name),
      },
    ],
  };
}

async function reconcileRequest(
  input: RequestInput,
  context: ServerAuthorizedToolContext,
): Promise<McpToolResult | null> {
  const period = onDemandDigestRange(
    input.startDate,
    input.endDate,
    context.now,
  );
  if ('error' in period)
    return toolErrorResult(toolError('invalid_argument', period.error));

  let subjectType: 'USER' | 'ORGANIZATION' = 'USER';
  let subjectExternalId = context.user.externalId;
  if (input.organizationId !== undefined) {
    const resolved = await resolveRequestOrganization(
      context,
      input.organizationId,
    );
    if (!resolved.ok) return toolErrorResult(resolved.error);
    try {
      await requireEditableOrg(
        context.user.id,
        resolved.organization.externalId,
      );
    } catch (error) {
      return toolErrorResult(mapServiceError(error));
    }
    subjectType = 'ORGANIZATION';
    subjectExternalId = resolved.organization.externalId;
  }

  try {
    const result = await reconcileOnDemandDigestRequest({
      subjectType,
      subjectExternalId,
      ...period,
      idempotency: {
        connectionExternalId: context.connection.externalId,
        toolName: 'digests_request',
        key: input.idempotencyKey,
      },
    });
    return result === null
      ? null
      : toolSuccessResult(outputFor(result), resultText(result));
  } catch (error) {
    if (
      error instanceof DigestRequestIdempotencyConflictError ||
      error instanceof DigestPreferencesError
    ) {
      return toolErrorResult(mapServiceError(error));
    }
    return null;
  }
}

/** Requests a billed personal or explicitly selected organization digest. */
export const digestsRequest = defineTool({
  name: 'digests_request',
  server: 'account',
  title: 'Request an on-demand digest',
  description:
    'Requests a Work Digest for a date range of up to 90 days. The request may spend AI credits. Organization requests require an organization admin.',
  group: 'digests',
  access: 'write',
  requiredScope: 'digests:write',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'partial',
  featureGates: ['digests:request'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: {
    class: 'content',
    action: 'Request an on-demand digest',
    effects: [
      'This starts a Work Digest for the requested date range.',
      'Generating the digest may spend AI credits.',
    ],
    targetResolvers: [
      {
        argument: 'organizationId',
        resourceKind: 'organization',
        resolution: 'server_authoritative',
      },
    ],
  },
  markers: {
    defaultOff: false,
    spendsCredits: true,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'keyed',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/digests/request.test.ts',
    testCase:
      'matches the personal route result and binds the request to the connection user',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: requestInput,
  output: requestOutput,
  prepare: prepareRequest,
  reconcile: reconcileRequest,
  run: async (input, context): Promise<ToolServiceOutcome<RequestOutput>> => {
    if (!(await requestSurfaceAvailable(input))) {
      return { ok: false, error: digestSurfaceUnavailable() };
    }
    const ceiling = ceilingRefusal(context);
    if (ceiling) return { ok: false, error: ceiling };

    const period = onDemandDigestRange(
      input.startDate,
      input.endDate,
      context.now,
    );
    if ('error' in period)
      return { ok: false, error: toolError('invalid_argument', period.error) };

    try {
      if (input.organizationId === undefined) {
        return outcomeFor(
          await requestOnDemandDigest({
            subjectType: 'USER',
            subjectExternalId: context.user.externalId,
            requestedByUserId: context.user.id,
            ...period,
            now: context.now,
            idempotency: {
              connectionExternalId: context.connection.externalId,
              toolName: 'digests_request',
              key: input.idempotencyKey,
            },
          }),
        );
      }

      const resolved = await resolveRequestOrganization(
        context,
        input.organizationId,
      );
      if (!resolved.ok) return { ok: false, error: resolved.error };
      return outcomeFor(
        await requestAuthorizedOrgDigest({
          userId: context.user.id,
          organizationExternalId: resolved.organization.externalId,
          ...period,
          now: context.now,
          idempotency: {
            connectionExternalId: context.connection.externalId,
            toolName: 'digests_request',
            key: input.idempotencyKey,
          },
        }),
      );
    } catch (error) {
      return { ok: false, error: mapServiceError(error) };
    }
  },
});
