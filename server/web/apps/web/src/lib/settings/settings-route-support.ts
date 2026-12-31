import 'server-only';
import { getDefaultBrand, requireBrandForRequest } from '@/lib/brand';
import { isMobileUserAgent } from '@/lib/mobile-user-agent';
import { getCurrentSessionUser } from '@/lib/session-user';
import type { SettingsReadOutcome } from './page-data-outcome';
import type { SettingsPageRequestContext } from './page-data-service';
import type { CurrentAccountUser } from '@/lib/account/auth-gate-service';

const NO_STORE = 'no-store';

export function settingsJson(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': NO_STORE },
  });
}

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
