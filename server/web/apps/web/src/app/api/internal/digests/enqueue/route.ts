import { annotateRequestError } from '@/lib/observability/request-context';
import { z } from 'zod';
import { requireAdmin } from '@/lib/admin/require-admin';
import {
  DigestSubjectIneligibleError,
  DigestSubjectNotFoundError,
  enqueueDigestForSubject,
} from '@/lib/digests/digest-enqueue-service';
import { isDigestsEnabled } from '@/lib/feature-flags/digests';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const DAY_MS = 24 * 60 * 60 * 1_000;
const MAX_PERIOD_MS_BY_CADENCE = {
  DAILY: 7 * DAY_MS,
  WEEKLY: 31 * DAY_MS,
  MONTHLY: 366 * DAY_MS,
} as const;
const UtcDateTimeSchema = z.iso.datetime();
const EnqueueDigestRequestSchema = z
  .object({
    subjectType: z.enum(['USER', 'ORGANIZATION']),
    subjectExternalId: z.uuid(),
    cadence: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
    periodStart: UtcDateTimeSchema,
    periodEnd: UtcDateTimeSchema,
  })
  .superRefine((value, context) => {
    const start = Date.parse(value.periodStart);
    const end = Date.parse(value.periodEnd);
    const maxPeriodMs = MAX_PERIOD_MS_BY_CADENCE[value.cadence];
    if (end <= start) {
      context.addIssue({
        code: 'custom',
        path: ['periodEnd'],
        message: 'must be after periodStart',
      });
    } else if (end - start > maxPeriodMs) {
      context.addIssue({
        code: 'custom',
        path: ['periodEnd'],
        message: `${value.cadence} period cannot exceed ${maxPeriodMs / DAY_MS} days`,
      });
    }
  });

export const POST = internalRoute(
  'digests/enqueue',
  async (request: Request): Promise<Response> => {
    const auth = await requireAdmin(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (!(await isDigestsEnabled('digest-fanout'))) {
      return jsonError(503, 'Work Digests are disabled');
    }
    if (!(await isDigestsEnabled('digest-generate'))) {
      return jsonError(503, 'Work Digest generation is disabled');
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonError(400, 'Invalid JSON body');
    }
    const parsed = EnqueueDigestRequestSchema.safeParse(body);
    if (!parsed.success) {
      return jsonError(400, 'Invalid digest enqueue request');
    }

    try {
      const result = await enqueueDigestForSubject({
        subjectType: parsed.data.subjectType,
        subjectExternalId: parsed.data.subjectExternalId,
        cadence: parsed.data.cadence,
        periodStart: new Date(parsed.data.periodStart),
        periodEnd: new Date(parsed.data.periodEnd),
        now: new Date(),
      });
      return Response.json(result, {
        status:
          result.status === 'already_exists' ||
          result.status === 'publishing_disabled'
            ? 200
            : 202,
      });
    } catch (error) {
      if (error instanceof DigestSubjectNotFoundError) {
        return jsonError(404, error.message);
      }
      if (error instanceof DigestSubjectIneligibleError) {
        return jsonError(409, error.message);
      }
      annotateRequestError(error);
      return jsonError(500, 'Digest enqueue failed');
    }
  },
);
