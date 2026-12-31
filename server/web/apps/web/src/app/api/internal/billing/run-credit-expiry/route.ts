import { isCreditExpiryDisabled } from '@/lib/billing/config';
import {
  runCreditExpirySweep,
  type CreditExpirySweepOptions,
} from '@/lib/billing/credit-expiry-service';
import { authorizeBillingCronRequest } from '@/lib/billing/cron-auth';
import { loggerFor } from '@/lib/logger';
import { internalRoute } from '@/lib/observability/api-route';
import { jsonError } from '@/lib/session-user';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const log = loggerFor('billing/run-credit-expiry');

const MAX_BATCH_SIZE = 100;
const MAX_BUDGET_MS = 270_000;

function clampedInteger(value: unknown, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }
  const truncated = Math.trunc(value);
  if (truncated < 1) {
    return undefined;
  }
  return Math.min(truncated, max);
}

async function parseSweepOptions(
  request: Request,
): Promise<CreditExpirySweepOptions> {
  let body: unknown = null;
  try {
    const text = await request.text();
    body = text ? JSON.parse(text) : null;
  } catch {
    return {};
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return {};
  }
  const record: Record<string, unknown> = { ...body };
  return {
    batchSize: clampedInteger(record.batchSize, MAX_BATCH_SIZE),
    budgetMs: clampedInteger(record.budgetMs, MAX_BUDGET_MS),
    dryRun: record.dryRun === true,
  };
}

export const POST = internalRoute(
  'billing/run-credit-expiry',
  async (request: Request): Promise<Response> => {
    const auth = await authorizeBillingCronRequest(request);
    if (!auth.ok) {
      return jsonError(auth.status, auth.error);
    }
    if (isCreditExpiryDisabled()) {
      return jsonError(503, 'credit expiry disabled');
    }

    if (auth.via === 'admin') {
      log.info('credit expiry sweep triggered manually by admin', {
        adminExternalId: auth.adminExternalId,
      });
    }

    const options = await parseSweepOptions(request);
    try {
      return Response.json(await runCreditExpirySweep(options));
    } catch (error) {
      log.error('credit expiry sweep failed', {
        error,
      });
      return jsonError(500, 'credit expiry sweep failed');
    }
  },
);
