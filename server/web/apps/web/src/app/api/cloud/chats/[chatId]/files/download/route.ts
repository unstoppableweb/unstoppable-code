import { cloudRoute } from '@/lib/observability/api-route';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import {
  downloadCloudSessionFile,
  parseCloudSessionFileDownloadQuery,
} from '@/lib/cloud/cloud-session-files';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
} from '@canopy/protocol/cloud-session';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  params: Promise<{ chatId: string }>;
}

const FORWARDED_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
] as const;

export const GET = cloudRoute(
  'chats/[chatId]/files/download',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const parsed = parseCloudSessionFileDownloadQuery(new URL(request.url));
    if (!parsed.ok) {
      return Response.json(parsed.body, { status: parsed.status });
    }
    if (
      parsed.value.wake === true &&
      request.headers.get(CLOUD_SESSION_WAKE_HEADER) !==
        CLOUD_SESSION_WAKE_HEADER_VALUE
    ) {
      return jsonError(403, 'wake requires same-origin request proof');
    }
    const result = await downloadCloudSessionFile({
      userId: auth.user.id,
      chatId,
      query: parsed.value,
      signal: request.signal,
    });
    if (!result.ok) {
      return Response.json(result.body, { status: result.status });
    }
    const upstream = result.value;
    const headers = new Headers({ 'cache-control': 'private, no-store' });
    for (const name of FORWARDED_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    return new Response(upstream.body, { status: 200, headers });
  },
);
