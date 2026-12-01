import { jsonError } from '@/lib/session-user';

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type JsonObjectBody =
  | { readonly ok: true; readonly body: JsonObject }
  | { readonly ok: false; readonly response: Response };

/**
 * Read a JSON **object** request body.
 *
 * Three cases the cloud routes all got wrong on their own:
 * - absent/empty body → `{}`, so routes whose fields are optional still work;
 * - malformed JSON → 400, instead of being swallowed and provisioning Core and
 *   database resources for a request whose fields never arrived;
 * - a valid but non-object body (`null`, an array, a scalar) → 400. This is the
 *   sharp one: `await request.json()` returns `null` for a literal `null` body,
 *   and the property read that follows threw a TypeError, surfacing as a 500.
 */
export async function readJsonObjectBody(
  request: Request,
): Promise<JsonObjectBody> {
  let raw: string;
  try {
    raw = await request.text();
  } catch {
    return { ok: false, response: jsonError(400, 'invalid JSON body') };
  }
  if (raw.trim().length === 0) return { ok: true, body: {} };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, response: jsonError(400, 'invalid JSON body') };
  }
  if (!isJsonObject(parsed)) {
    return { ok: false, response: jsonError(400, 'invalid JSON body') };
  }
  return { ok: true, body: parsed };
}
