import 'server-only';
import { getDefaultBrand, requireBrandForRequest } from '@/lib/brand';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { getCurrentSessionUser } from '@/lib/session-user';
import type { SettingsReadOutcome } from './page-data-outcome';
import type { SettingsPageRequestContext } from './page-data-service';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';

/** Settings responses are per-viewer and never cacheable. */
const NO_STORE = 'no-store';

export function settingsJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': NO_STORE },
  });
}

/** The repository's standard `{ error }` JSON failure, uncacheable. */
export function settingsJsonError(status: number, error: string): Response {
  return settingsJson({ error }, status);
}

function withNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', NO_STORE);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export type SettingsViewerResult =
  | { ok: true; user: CurrentAccountUser }
  | { ok: false; response: Response };

/**
 * The hosted settings endpoints' session gate: the same resolver the
 * Organizations page uses. No session, a browser guest, and a service account
 * are 401; an inactive account or an unmet two-factor requirement is 403.
 * Identity comes only from the session, never from the request body.
 */
export async function requireSettingsViewer(
  request: Request,
): Promise<SettingsViewerResult> {
  const result = await getCurrentSessionUser(request);
  return result.ok
    ? { ok: true, user: result.user }
    : { ok: false, response: withNoStore(result.response) };
}

export function settingsOutcomeResponse<T>(
  outcome: SettingsReadOutcome<T>,
): Response {
  switch (outcome.status) {
    case 'ok':
      return settingsJson(outcome.data);
    case 'not_found':
      return settingsJsonError(404, 'Not found');
    case 'forbidden':
      return settingsJsonError(403, 'Forbidden');
  }
}

/**
 * Request facts for a page read. The brand falls back to the deployment
 * default when the request names no served brand (a desktop calling the
 * backend host without an `Origin`), since the brand only labels copy.
 */
export function settingsPageRequestContext(
  request: Request,
): SettingsPageRequestContext {
  return {
    mobileBrowser: isMobileUserAgent(request.headers.get('user-agent')),
    brandDisplayName: async (): Promise<string> => {
      const brand = await requireBrandForRequest(request);
      return brand instanceof Response
        ? getDefaultBrand().displayName
        : brand.displayName;
    },
  };
}
