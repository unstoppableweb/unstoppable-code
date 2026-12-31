import { jsonError } from '@/lib/session-user';
import { loggerFor } from '@/lib/logger';
import { TeamServiceError } from './team-service';

const log = loggerFor('teams/route-support');

function readForeignKeyViolation(
  error: unknown,
): { field: string | null } | null {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('code' in error) ||
    error.code !== 'P2003'
  ) {
    return null;
  }
  const meta =
    'meta' in error && typeof error.meta === 'object' && error.meta !== null
      ? error.meta
      : null;
  const field =
    meta && 'field_name' in meta && typeof meta.field_name === 'string'
      ? meta.field_name
      : null;
  return { field };
}

export type ParsedBody =
  | { ok: true; body: unknown }
  | { ok: false; response: Response };

export async function parseJsonBody(
  request: Request,
  options: { maxBytes?: number } = {},
): Promise<ParsedBody> {
  try {
    const maxBytes = options.maxBytes;
    if (maxBytes !== undefined) {
      const contentLength = request.headers.get('content-length');
      if (
        contentLength !== null &&
        /^\d+$/.test(contentLength) &&
        Number(contentLength) > maxBytes
      ) {
        return {
          ok: false,
          response: jsonError(413, 'Request body is too large'),
        };
      }
    }

    let text: string;
    if (maxBytes === undefined || request.body === null) {
      text = await request.text();
    } else {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          return {
            ok: false,
            response: jsonError(413, 'Request body is too large'),
          };
        }
        chunks.push(value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      text = new TextDecoder().decode(bytes);
    }
    return { ok: true, body: text ? JSON.parse(text) : null };
  } catch {
    return {
      ok: false,
      response: jsonError(400, 'Request body must be valid JSON'),
    };
  }
}

export function teamErrorResponse(
  error: unknown,
  context?: { organizationId?: string },
): Response {
  if (error instanceof TeamServiceError) {
    if (error.details) {
      return Response.json(
        { error: error.message, ...error.details },
        { status: error.status },
      );
    }
    return jsonError(error.status, error.message);
  }
  const foreignKeyViolation = readForeignKeyViolation(error);
  if (foreignKeyViolation && context?.organizationId !== undefined) {
    log.error('Team route blocked by a foreign-key constraint', {
      organizationId: context.organizationId,
      blockingRelation: foreignKeyViolation.field,
    });
    return jsonError(
      409,
      'This organization still has linked records that must be removed first.',
    );
  }
  throw error;
}

export function readString(
  body: unknown,
  field: string,
): string | null | undefined {
  if (typeof body !== 'object' || body === null || !(field in body)) {
    return undefined;
  }
  const value = Object.entries(body).find(([key]) => key === field)?.[1];
  if (value === null || value === undefined) {
    return undefined;
  }
  return typeof value === 'string' ? value : null;
}
