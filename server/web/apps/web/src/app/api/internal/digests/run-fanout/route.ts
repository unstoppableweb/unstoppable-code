import { annotateRequestError } from '@/lib/observability/request-context';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { runDigestFanout } from '@/lib/digests/fanout-service';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveInteger(value: unknown, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.min(Math.trunc(value), max)
    : undefined;
}

export const POST = internalRoute(
  'digests/run-fanout',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    let body: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text) {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) body = parsed;
      }
    } catch {
      /* defaults */
    }
    try {
      return Response.json(
        await runDigestFanout({
          batchSize: positiveInteger(body.batchSize, 500),
          budgetMs: positiveInteger(body.budgetMs, 270_000),
        }),
      );
    } catch (error) {
      // The CronJob's `curl --fail` only surfaces an exit code, so without this
      // the precise cause (e.g. `Digest job publish disabled`) never reaches a
      // log and the operator has nothing to act on. The route wrapper logs it
      // once, on the terminal request line.
      annotateRequestError(error);
      return jsonError(500, 'digest fan-out failed');
    }
  },
);
