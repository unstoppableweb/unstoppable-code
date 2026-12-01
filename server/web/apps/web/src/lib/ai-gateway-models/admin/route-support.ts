import { parseAdminBody } from '@/lib/admin/route-support';
import { jsonError } from '@/lib/session-user';
import { z } from 'zod';
import {
  AiGatewayCatalogAdminError,
  serializeAiGatewayCatalogAdminError,
} from './errors';

export const parseAiGatewayAdminBody = parseAdminBody;

export function aiGatewayAdminErrorResponse(error: unknown): Response {
  const serialized = serializeAiGatewayCatalogAdminError(error);
  return jsonError(serialized.status, serialized.error);
}

export function readRequiredRevision(request: Request): number {
  const value = request.headers.get('if-match');
  if (value === null) {
    throw new AiGatewayCatalogAdminError(428, 'If-Match header is required');
  }
  const result = z
    .string()
    .regex(/^(?:"[1-9]\d*"|[1-9]\d*)$/)
    .transform((revision) => Number(revision.replaceAll('"', '')))
    .pipe(z.number().int().positive().max(2_147_483_647))
    .safeParse(value.trim());
  if (!result.success) {
    throw new AiGatewayCatalogAdminError(
      400,
      'If-Match must contain a positive revision',
    );
  }
  return result.data;
}
