import { jsonError } from '@/lib/session-user';

type JsonObject = Record<string, unknown>;

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type JsonObjectBody =
  | { readonly ok: true; readonly body: JsonObject }
  | { readonly ok: false; readonly response: Response };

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
