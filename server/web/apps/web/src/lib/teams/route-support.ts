import { jsonError } from '@/lib/session-user';
import { loggerFor } from '@/lib/logger';
import { TeamServiceError } from './team-service';

const log = loggerFor('teams/route-support');

/**
 * Prisma foreign-key violation (P2003). Read structurally rather than with
 * `instanceof PrismaClientKnownRequestError` so this stays true for the mocked
 * client used in tests and does not drag the generated client into the
 * transport layer.
 */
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

/**
 * Map a thrown error onto an HTTP response. Known `TeamServiceError`s become
 * their `status`/`message`; anything else is rethrown so Next surfaces a 500.
 *
 * A Prisma FK violation (P2003) is mapped deliberately to 409 instead: this
 * domain deletes rows whose FKs are `onDelete: Restrict` on purpose (retained
 * financial history, collection membership), and an unhandled P2003 there used
 * to reach the client as a bare `Request failed (500)` (CAN-2220). The blocking
 * relation and the organization it fired for are logged, never returned — they
 * name internal columns and internal ids.
 *
 * `context.organizationId` is optional so the 100-plus existing call sites keep
 * compiling; the delete routes that can actually trip a `Restrict` FK pass it.
 *
 * That optionality is also what SCOPES the mapping. Only a caller that passes
 * `organizationId` opts into the 409, because only those routes delete rows
 * behind a retained-history `Restrict` FK. Applying it unconditionally would
 * hand the organization-specific copy to any unrelated FK trip elsewhere in
 * this domain, and would quietly downgrade a 500 that should page on-call into
 * a 4xx nobody looks at (CAN-2220).
 */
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
