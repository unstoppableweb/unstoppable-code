import 'server-only';
import {
  accountDiscordLinkMoveInputSchema,
  accountDiscordLinkPauseInputSchema,
  accountDiscordLinkStartInputSchema,
  DISCORD_LINK_CALLBACK_PATH,
} from '@canopy/protocol/settings/account-discord-link';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { configuredBackendApiBase } from '@/lib/backend-api/config';
import {
  isSharedBackendApiRequest,
  requestHost,
} from '@/lib/backend-api/shared-host';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { isAgentConnectionBrand } from '@/lib/oauth-server/contract';
import { oauthServerIdentityFor } from '@/lib/oauth-server/issuer';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { readDiscordConfig } from '../config';
import { discordOffered } from '../offered';
import { DISCORD_BOT_BRAND_ID, resolveDiscordBotCopyContext } from '../workers';
import { completeDiscordLink, startDiscordLink } from './link-service';
import { PRISMA_DISCORD_LINK_STORE } from './link-store';
import {
  moveAccountDiscordLink,
  readAccountDiscordLinks,
  removeAccountDiscordLink,
  setAccountDiscordLinkPaused,
  type DiscordLinkWriteResult,
} from './settings';

const NO_STORE = { 'cache-control': 'private, no-store' } as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

const DISCORD_LINK_CALLBACK_ROUTE_SUFFIX = '/v1/discord/link/callback';
const DISCORD_CALLBACK_PARAMS = ['code', 'state', 'error'] as const;

export function discordLinkRedirectUri(): string | null {
  const copy = resolveDiscordBotCopyContext();
  if (copy === null) return null;
  const gateway = configuredBackendApiBase();
  return gateway === undefined
    ? `${copy.origin}${DISCORD_LINK_CALLBACK_PATH}`
    : `${gateway}${DISCORD_LINK_CALLBACK_ROUTE_SUFFIX}`;
}

function webOriginCallbackHop(
  origin: string,
  params: URLSearchParams,
): Response {
  const target = new URL(DISCORD_LINK_CALLBACK_PATH, origin);
  for (const name of DISCORD_CALLBACK_PARAMS) {
    const value = params.get(name);
    if (value !== null) target.searchParams.set(name, value);
  }
  return new Response(null, {
    status: 303,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleDiscordLinksRead(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await discordOffered(auth.user))) return jsonError(404, 'Not found');
  return Response.json(await readAccountDiscordLinks(auth.user.id), {
    headers: NO_STORE,
  });
}

export async function handleDiscordLinkStart(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await discordOffered(auth.user))) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountDiscordLinkStartInputSchema.safeParse(body.body);
  if (!input.success) return jsonError(400, 'Send the computer to connect.');
  const started = await startDiscordLink(
    { userId: auth.user.id, remoteId: input.data.remoteId },
    {
      store: PRISMA_DISCORD_LINK_STORE,
      config: () => readDiscordConfig(),
      redirectUri: discordLinkRedirectUri,
    },
  );
  if (started === null) return jsonError(404, 'Not found');
  return Response.json(started, { headers: NO_STORE });
}

function writeResponse(result: DiscordLinkWriteResult): Response {
  if (result.ok) return Response.json({ ok: true }, { headers: NO_STORE });
  switch (result.error) {
    case 'not_found':
      return jsonError(404, 'Not found');
    case 'ended':
      return jsonError(
        422,
        'This Discord link has ended. Disconnect it, then connect Discord again.',
      );
    case 'conflict':
      return jsonError(
        409,
        'This Discord link changed. Refresh and try again.',
      );
  }
}

export async function handleDiscordLinkRemove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  return writeResponse(await removeAccountDiscordLink(auth.user.id, linkId));
}

export async function handleDiscordLinkPause(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountDiscordLinkPauseInputSchema.safeParse({
    ...(typeof body.body === 'object' && body.body !== null ? body.body : {}),
    linkId,
  });
  if (!input.success) return jsonError(400, 'Send whether to pause.');
  if (!input.data.paused && !(await discordOffered(auth.user)))
    return jsonError(404, 'Not found');
  return writeResponse(
    await setAccountDiscordLinkPaused(
      auth.user.id,
      input.data.linkId,
      input.data.paused,
    ),
  );
}

export async function handleDiscordLinkMove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await discordOffered(auth.user))) return jsonError(404, 'Not found');
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountDiscordLinkMoveInputSchema.safeParse({
    ...(typeof body.body === 'object' && body.body !== null ? body.body : {}),
    linkId,
  });
  if (!input.success) return jsonError(400, 'Send the computer to move to.');
  const moved = await moveAccountDiscordLink(
    auth.user.id,
    input.data.linkId,
    input.data.remoteId,
  );
  if (!moved.ok && moved.reason === 'not_found')
    return jsonError(404, 'Not found');
  return Response.json(moved, { headers: NO_STORE });
}

export async function handleDiscordLinkCallback(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const copy = resolveDiscordBotCopyContext();
  if (isSharedBackendApiRequest(request.headers, requestHost(request.headers)))
    return copy === null
      ? jsonError(404, 'Not found')
      : webOriginCallbackHop(copy.origin, url.searchParams);
  const origin = copy?.origin ?? '';
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) {
    const back = `${DISCORD_LINK_CALLBACK_PATH}${url.search}`;
    return new Response(null, {
      status: 303,
      headers: {
        Location: `${origin}/login?callbackURL=${encodeURIComponent(back)}`,
        'Cache-Control': 'no-store',
      },
    });
  }
  const user = auth.user;
  const outcome = await completeDiscordLink(
    {
      params: url.searchParams,
      session: { userId: user.id, userExternalId: user.externalId },
    },
    {
      store: PRISMA_DISCORD_LINK_STORE,
      config: () => readDiscordConfig(),
      redirectUri: discordLinkRedirectUri,
      fetch: (input, init) => fetch(input, init),
      gateEnabled: () => discordOffered(user),
      identity: () =>
        isAgentConnectionBrand(DISCORD_BOT_BRAND_ID)
          ? oauthServerIdentityFor(DISCORD_BOT_BRAND_ID)
          : null,
      catalog: MCP_POLICY_CATALOG,
    },
  );
  const query = new URLSearchParams({ discord: outcome }).toString();
  return new Response(null, {
    status: 303,
    headers: {
      Location: `${origin}${CONNECTIONS_PATH}?${query}`,
      'Cache-Control': 'no-store',
    },
  });
}
