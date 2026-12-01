import { z } from 'zod';
import { jsonError } from '@/lib/session-user';
import {
  requireCatalogAdmin,
  type CatalogAdminPrincipal,
} from './require-catalog-admin';
import { serializeCatalogAdminError } from './errors';

export async function requireCatalogAdminApi(
  request: Request,
): Promise<
  | { ok: true; principal: CatalogAdminPrincipal }
  | { ok: false; response: Response }
> {
  const auth = await requireCatalogAdmin(request);
  return auth.ok
    ? auth
    : { ok: false, response: jsonError(auth.status, auth.error) };
}

export async function parseCatalogAdminBody<Schema extends z.ZodTypeAny>(
  request: Request,
  schema: Schema,
): Promise<
  { ok: true; data: z.infer<Schema> } | { ok: false; response: Response }
> {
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
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      response: jsonError(400, `Invalid request: ${detail}`),
    };
  }
  return { ok: true, data: result.data };
}

export function catalogAdminErrorResponse(error: unknown): Response {
  const serialized = serializeCatalogAdminError(error);
  return jsonError(serialized.status, serialized.error);
}
