import { jsonError } from '@/lib/session-user';
import { serializeAbuseError } from './abuse-errors';

export function abuseErrorResponse(error: unknown): Response {
  const { status, error: message, ...details } = serializeAbuseError(error);
  const response = Object.keys(details).length
    ? Response.json({ error: message, ...details }, { status })
    : jsonError(status, message);
  response.headers.set('Cache-Control', 'no-store');
  return response;
}
