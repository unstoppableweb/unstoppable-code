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
/**
 * Per-cadence span ceilings, generous enough to cover a backfill that spans a
 * few missed periods while keeping the rollup query proportional to the cadence
 * it claims to be. A single 366-day bound let a `DAILY` request drive a
 * year-scale rollup, which is neither a daily digest nor a bounded query.
 */
const MAX_PERIOD_MS_BY_CADENCE = {
  DAILY: 7 * DAY_MS,
  WEEKLY: 31 * DAY_MS,
  MONTHLY: 366 * DAY_MS,
} as const;
// `z.iso.datetime()` already rejects both UTC offsets and naive datetimes, so
// `Z` is the only terminator that can reach the parsed value.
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
    // Deliberately `requireAdmin` rather than the shared-secret guard other
    // `/api/internal/**` routes use (`authorizeBillingCronRequest`, for one).
    // Those routes are driven by a CronJob that holds the secret; this one is
    // invoked by a human operator and sends real mail, so it takes the
    // stricter, attributable check. `require-admin.ts` says "every route under
    // `/api/admin` must reach this guard" — that is a floor for `/api/admin`,
    // not a ceiling forbidding its use elsewhere.
    const auth = await requireAdmin(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (!(await isDigestsEnabled('digest-fanout'))) {
      return jsonError(503, 'Work Digests are disabled');
    }
    // Also gated on the CONSUMER, not just the producer. With generation
    // disabled the worker acks the job as `disabled` and re-marks the row for
    // requeue, so publishing here would report `202 enqueued` for a guaranteed
    // no-op. `runDigestFanout` skips its own sweep for the same reason.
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
      // `publishing_disabled` is a 200, not a 202: the row exists but nothing
      // was queued, so promising "accepted for processing" would misreport it.
      // The sweep picks the row up once DIGEST_PUBLISH_ENABLED is on.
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
      // 409 rather than 404: the subject exists, it just does not qualify for a
      // digest. Collapsing the two would tell an operator a real account is
      // missing.
      if (error instanceof DigestSubjectIneligibleError) {
        return jsonError(409, error.message);
      }
      // The route wrapper logs the cause once, on the terminal request line.
      annotateRequestError(error);
      return jsonError(500, 'Digest enqueue failed');
    }
  },
);
