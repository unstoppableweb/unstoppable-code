// ---------------------------------------------------------------------------
// Billing admin REST route support (CAN-1029).
//
// Shared transport helpers for the `/api/admin/billing/*` REST endpoints. MCP
// was moved out of the Canopy API to an outer microservice, so these routes are
// the sole surface for the billing-admin service layer. Each route is a thin
// adapter: authenticate + flag-gate via `requireBillingAdminApi`, strict-parse
// the body via `parseBillingAdminBody`, call the service, and map thrown
// `BillingAdminServiceError`s onto HTTP responses via `billingAdminErrorResponse`.
// ---------------------------------------------------------------------------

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

/**
 * Authenticate the caller as a billing admin and enforce the
 * `canopy-billing-enabled` flag. Mirrors `requireBillingApiEnabled`: a caller
 * who is not billing-enabled gets a 404 so the surface's existence is not
 * leaked while billing is dark (the MCP host hid its tools for the same case).
 * Auth failures keep their 401/403 status.
 */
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

/**
 * Read and strict-parse the JSON request body against `schema`. A body that is
 * not valid JSON, or that fails the schema (including unknown keys), becomes a
 * `400` response the caller returns directly.
 */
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

/**
 * Read the optional `?limit=` query param for the cursor-paged admin reads.
 *
 * The admin analogue of `external/route-support.ts`'s `readOptionalLimitQuery`,
 * so the two privileged ledger reads added in CAN-2300 validate the same
 * parameter the same way. It differs only in the contract each surface already
 * uses for validation failures: `400` here, `422` on the external boundary.
 *
 * Absent returns `undefined`, leaving the service default; the service clamps a
 * numeric value to its own range. A present-but-non-numeric `limit` **throws**
 * `BillingAdminServiceError(400, …)`, and a blank/whitespace `?limit=` counts as
 * non-numeric rather than silently coercing through `Number('') === 0` into a
 * `limit: 0` (which clamps to a single row and looks like a real, empty-ish
 * result instead of the input error it is).
 */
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

/**
 * Map a thrown service error onto an HTTP response. A `BillingAdminServiceError`
 * keeps its status/message; anything else is normalized to a generic 500 by
 * `serializeBillingAdminError` (the raw message is never leaked).
 */
export function billingAdminErrorResponse(error: unknown): Response {
  const { status, error: message } = serializeBillingAdminError(error);
  return jsonError(status, message);
}
