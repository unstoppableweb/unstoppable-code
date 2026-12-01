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

/**
 * Headers copied from Core onto the browser response. An allowlist rather than
 * a pass-through: Core's response also carries auth/lease plumbing that has no
 * business reaching a browser, and `content-disposition` is the one header the
 * download's filename depends on.
 */
const FORWARDED_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
] as const;

/**
 * Whole-file byte download for one cloud session sandbox file (REG-2871).
 *
 * The bytes are never buffered on this hop: Core streams the sandbox read and
 * this route pipes `upstream.body` straight to the browser, so a 100 MiB file
 * costs a socket rather than a heap. `request.signal` is threaded through so a
 * cancelled download releases Core's read lease instead of stranding it.
 */
export const GET = cloudRoute(
  'chats/[chatId]/files/download',
  async (request: Request, context: RouteContext) => {
    const auth = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    if (!auth.ok) return auth.response;
    const { chatId } = await context.params;
    const parsed = parseCloudSessionFileDownloadQuery(new URL(request.url));
    if (!parsed.ok) {
      return Response.json(parsed.body, { status: parsed.status });
    }
    // Same paid-wake boundary as the read route: a plain `<a download>` cannot
    // set this header, so a cross-site navigation can never spend credits
    // resuming a dormant sandbox.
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
