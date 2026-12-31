import { z } from 'zod';
import { jsonError } from '@/lib/session-user';
import {
  requireBillingAdmin,
  type BillingAdminPrincipal,
} from './require-billing-admin';
import { BillingAdminServiceError, serializeBillingAdminError } from './errors';

export type RequireBillingAdminApiResult =
  | { ok: true; principal: BillingAdminPrincipal }
  | { ok: false; response: Response };

export async function requireBillingAdminApi(
  request: Request,
): Promise<RequireBillingAdminApiResult> {
  const auth = await requireBillingAdmin(request);
  if (!auth.ok) {
    return {
      ok: false,
      response: jsonError(auth.status, auth.error),
    };
  }
  if (!auth.billingEnabled) {
    return { ok: false, response: jsonError(404, 'Not found') };
  }
  return { ok: true, principal: auth.principal };
}

export type ParsedBillingAdminBody<T> =
  | { ok: true; data: T }
  | { ok: false; response: Response };

function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join('.') || '(root)';
      return `${path}: ${issue.message}`;
    })
    .join('; ');
}

export async function parseBillingAdminBody<Schema extends z.ZodTypeAny>(
  request: Request,
  schema: Schema,
): Promise<ParsedBillingAdminBody<z.infer<Schema>>> {
  let raw: unknown;
  try {
    const text = await request.text();
    raw = text ? JSON.parse(text) : {};
  } catch {
    return {
      ok: false,
      response: jsonError(400, 'Request body must be valid JSON'),
    };
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    return {
      ok: false,
      response: jsonError(
        400,
        `Invalid request: ${formatZodError(result.error)}`,
      ),
    };
  }
  return { ok: true, data: result.data };
}

export function readOptionalAdminLimitQuery(
  request: Request,
): number | undefined {
  const limitParam = new URL(request.url).searchParams.get('limit');
  if (limitParam === null) {
    return undefined;
  }
  const trimmed = limitParam.trim();
  const parsed = Number(trimmed);
  if (trimmed === '' || !Number.isFinite(parsed)) {
    throw new BillingAdminServiceError(400, 'limit must be a number');
  }
  return parsed;
}

export function billingAdminErrorResponse(error: unknown): Response {
  const { status, error: message } = serializeBillingAdminError(error);
  return jsonError(status, message);
}
