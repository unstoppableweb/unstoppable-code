import type { DigestArchiveItem } from '@/lib/digests/digest-profile-contracts';
import type { DigestFlagSurface } from '@/lib/feature-flags/digests';
import { z } from 'zod';
import { defineTool } from '../../define-tool';
import { toolError } from '../../tool-errors';
import type { ServerAuthorizedToolContext } from '../../types';
import {
  canonicalUuidSchema,
  digestSurfaceUnavailable,
  isDigestSurfaceEnabled,
  mapDigestReadError,
  resolveDigestOrganization,
} from './common';

const archiveItemSchema = z.strictObject({
  externalId: canonicalUuidSchema,
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'ON_DEMAND']),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  headline: z.string().nullable(),
  variant: z.enum(['FULL', 'NUDGE']),
  status: z.enum([
    'PENDING',
    'GENERATING',
    'READY',
    'SKIPPED_EMPTY',
    'SKIPPED_INELIGIBLE',
    'FAILED',
  ]),
  billedCredits: z.number().finite().nullable(),
  createdAt: z.iso.datetime(),
});

const contributorSchema = z.union([
  z.strictObject({}),
  z.strictObject({
    // Null for the aggregated row of activity with no resolvable actor.
    userExternalId: canonicalUuidSchema.nullable(),
    userName: z.string().nullable(),
    turnCount: z.number().finite().nullable(),
    totalCostUsd: z.number().finite().nullable(),
    impactScore: z.number().finite().nullable(),
  }),
]);

const digestMetricsSchema = z.strictObject({
  turnTotals: z.strictObject({
    turnCount: z.number().finite().nullable(),
    totalCostUsd: z.number().finite().nullable().optional(),
  }),
  worktreeCount: z.number().finite().nullable(),
  planCount: z.number().finite().nullable(),
  mergedPullRequestCount: z.number().finite(),
  previousPeriod: z
    .strictObject({
      turnCount: z.number().finite().nullable(),
      worktreeCount: z.number().finite().nullable(),
      planCount: z.number().finite().nullable(),
      mergedPullRequestCount: z.number().finite().nullable(),
      contributorCount: z.number().finite().nullable(),
      totalCostUsd: z.number().finite().nullable().optional(),
    })
    .nullable(),
  mergedPullRequests: z.array(z.strictObject({})),
  contributors: z.array(contributorSchema),
});

const digestDetailOutputSchema = z.strictObject({
  externalId: canonicalUuidSchema,
  subjectType: z.enum(['USER', 'ORGANIZATION']),
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'ON_DEMAND']),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  headline: z.string().nullable(),
  executiveSummaryMarkdown: z.string().nullable(),
  bodyMarkdown: z.string().nullable(),
  metrics: digestMetricsSchema.nullable(),
  variant: z.enum(['FULL', 'NUDGE']),
  sharingEnabled: z.boolean().optional(),
});

// The service also returns owner/editor-only bearer link fields. This
// non-strict source schema intentionally strips service-only and database
// fields before the finite MCP DTO is validated below.
const digestDetailSourceSchema = z.object({
  externalId: canonicalUuidSchema,
  subjectType: z.enum(['USER', 'ORGANIZATION']),
  cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY', 'ON_DEMAND']),
  periodStart: z.iso.datetime(),
  periodEnd: z.iso.datetime(),
  headline: z.string().nullable(),
  executiveSummaryMarkdown: z.string().nullable(),
  bodyMarkdown: z.string().nullable(),
  metrics: z.unknown(),
  variant: z.enum(['FULL', 'NUDGE']),
  sharingEnabled: z.boolean().optional(),
});

const digestListInputSchema = z.strictObject({
  organizationId: canonicalUuidSchema.optional(),
  cursor: canonicalUuidSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const digestListOutputSchema = z.strictObject({
  items: z.array(archiveItemSchema).max(100),
  nextCursor: canonicalUuidSchema.nullable(),
  // Recent in-flight or failed on-demand requests; first page only.
  inFlight: z.array(archiveItemSchema).max(20),
});

const digestGetInputSchema = z.strictObject({
  digestId: canonicalUuidSchema,
  organizationId: canonicalUuidSchema.optional(),
});

type DigestListInput = z.infer<typeof digestListInputSchema>;
type DigestGetInput = z.infer<typeof digestGetInputSchema>;
type DigestListOutput = z.infer<typeof digestListOutputSchema>;
type DigestDetailOutput = z.infer<typeof digestDetailOutputSchema>;

function projectArchiveItem(item: DigestArchiveItem): DigestArchiveItem {
  return {
    externalId: item.externalId,
    cadence: item.cadence,
    periodStart: item.periodStart,
    periodEnd: item.periodEnd,
    headline: item.headline,
    variant: item.variant,
    status: item.status,
    billedCredits: item.billedCredits,
    createdAt: item.createdAt,
  };
}

async function listArchive(
  input: DigestListInput,
  context: ServerAuthorizedToolContext,
): Promise<
  | { ok: true; output: DigestListOutput; text: string }
  | { ok: false; error: ReturnType<typeof toolError> }
> {
  const surface: DigestFlagSurface = input.organizationId
    ? 'org-digest-list'
    : 'digest-list';
  if (!(await isDigestSurfaceEnabled(surface))) {
    return { ok: false, error: digestSurfaceUnavailable() };
  }

  const page = {
    cursor: input.cursor ?? null,
    limit: input.limit ?? 20,
  };
  let archive: {
    items: DigestArchiveItem[];
    inFlight: DigestArchiveItem[];
    nextCursor: string | null;
  } | null;
  if (input.organizationId !== undefined) {
    const target = await resolveDigestOrganization(
      context,
      input.organizationId,
      'read',
      'MEMBER',
    );
    if (!target.ok) return target;
    try {
      const { listOrgDigestPage } =
        await import('@/lib/digests/digest-read-service');
      archive = await listOrgDigestPage(
        context.user.id,
        target.organization.externalId,
        page,
      );
    } catch (error) {
      return { ok: false, error: mapDigestReadError(error) };
    }
  } else {
    try {
      const { listUserDigestPage } =
        await import('@/lib/digests/digest-read-service');
      archive = await listUserDigestPage(context.user.id, page);
    } catch (error) {
      return { ok: false, error: mapDigestReadError(error) };
    }
  }
  if (archive === null) {
    return {
      ok: false,
      error: toolError(
        'invalid_argument',
        'The digest archive cursor is invalid.',
      ),
    };
  }

  const items = archive.items.map(projectArchiveItem);
  const inFlight = archive.inFlight.map(projectArchiveItem);
  const hasMore = archive.nextCursor !== null;
  return {
    ok: true,
    output: { items, nextCursor: archive.nextCursor, inFlight },
    text: `Returned ${items.length} ready digest${items.length === 1 ? '' : 's'}${inFlight.length > 0 ? ` and ${inFlight.length} in-flight or failed request${inFlight.length === 1 ? '' : 's'}` : ''}${hasMore ? '; more results are available.' : '.'}`,
  };
}

/** Lists the caller's personal archive or an explicitly selected org archive. */
export const digestsList = defineTool({
  name: 'digests_list',
  server: 'account',
  title: 'List digests',
  description:
    'Lists your personal digest archive or an explicitly selected organization archive. items holds ready digests, newest first, and every one is reachable by paging. The first page also returns up to 20 recent in-flight or failed on-demand requests in inFlight. Cost visibility follows the archive rules.',
  group: 'digests',
  access: 'read',
  requiredScope: 'digests:read',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
  backingStatus: 'partial',
  featureGates: ['digests:list'],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: {
    kind: 'cursor',
    defaultLimit: 20,
    maxLimit: 100,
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/digests/reads.test.ts',
    testCase:
      'matches the personal archive route and pages its bounded response',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: digestListInputSchema,
  output: digestListOutputSchema,
  run: listArchive,
});

function projectDigestDetail(value: unknown): DigestDetailOutput | null {
  const source = digestDetailSourceSchema.safeParse(value);
  if (!source.success) return null;
  const metrics = digestMetricsSchema.safeParse(source.data.metrics);
  if (!metrics.success && source.data.metrics !== null) return null;
  const projected = digestDetailOutputSchema.safeParse({
    externalId: source.data.externalId,
    subjectType: source.data.subjectType,
    cadence: source.data.cadence,
    periodStart: source.data.periodStart,
    periodEnd: source.data.periodEnd,
    headline: source.data.headline,
    executiveSummaryMarkdown: source.data.executiveSummaryMarkdown,
    bodyMarkdown: source.data.bodyMarkdown,
    metrics: metrics.success ? metrics.data : null,
    variant: source.data.variant,
    ...(source.data.sharingEnabled === undefined
      ? {}
      : { sharingEnabled: source.data.sharingEnabled }),
  });
  return projected.success ? projected.data : null;
}

/** Reads a READY digest owned by the caller or the selected organization. */
export const digestsGet = defineTool({
  name: 'digests_get',
  server: 'account',
  title: 'Read a digest',
  description:
    'Returns a READY digest report owned by you or belonging to an explicitly selected organization. Cost data follows the organization usage-visibility threshold; bearer share links are never returned.',
  group: 'digests',
  access: 'read',
  requiredScope: 'digests:read',
  minOrganizationRole: null,
  lapsedOrganization: 'requires_teams',
  backingStatus: 'existing',
  featureGates: ['digests:detail'],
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
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/digests/reads.test.ts',
    testCase:
      'matches the personal READY detail fields while withholding bearer share links',
  },
  shippingPreconditions: [],
  shippingSlice: 'S3',
  input: digestGetInputSchema,
  output: digestDetailOutputSchema,
  run: async (
    input: DigestGetInput,
    context: ServerAuthorizedToolContext,
  ): Promise<
    | { ok: true; output: DigestDetailOutput; text: string }
    | { ok: false; error: ReturnType<typeof toolError> }
  > => {
    const surface: DigestFlagSurface = input.organizationId
      ? 'org-digest-detail'
      : 'digest-detail';
    if (!(await isDigestSurfaceEnabled(surface))) {
      return { ok: false, error: digestSurfaceUnavailable() };
    }

    try {
      const digestReadService =
        await import('@/lib/digests/digest-read-service');
      let report: unknown;
      if (input.organizationId !== undefined) {
        const target = await resolveDigestOrganization(
          context,
          input.organizationId,
          'read',
          'MEMBER',
        );
        if (!target.ok) return target;
        report = await digestReadService.getOrgDigest(
          context.user.id,
          target.organization.externalId,
          input.digestId,
        );
      } else {
        report = await digestReadService.getUserDigest(
          context.user.id,
          input.digestId,
        );
      }

      const safeReport = projectDigestDetail(report);
      if (safeReport === null) {
        return {
          ok: false,
          error: toolError(
            'internal_error',
            'The digest report could not be safely projected.',
          ),
        };
      }
      return {
        ok: true,
        output: safeReport,
        text: 'The digest report is ready.',
      };
    } catch (error) {
      return { ok: false, error: mapDigestReadError(error) };
    }
  },
});
