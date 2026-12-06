// ---------------------------------------------------------------------------
// Route bodies for Discord linking (CAN-9007):
// - `/api/v1/settings/discord-links/**`: the read, Connect (start), Change
//   computer and Resume answer not found unless Discord is offered to the
//   person (its flag and this deployment's bot). Disconnect and Pause act on
//   the caller's own active link and stay available with the flag off, so a
//   person can always stop or end a link.
// - `/api/v1/discord/link/callback`: Discord's redirect. Registered on the
//   API gateway path (`<BACKEND_API_URL_PREFIX>/v1/discord/link/callback`,
//   CAN-9244) when the prefix is configured, else on the web origin. On the
//   gateway host it only hands Discord's answer to the web origin's copy of
//   the route, because the web session cookie is host-only there. On the web
//   origin: signed out, it sends the browser to sign in and back, spending
//   nothing; otherwise it finishes the link and returns to Connections with
//   `?discord=<outcome>`.
// An agent never calls these: an agent never grants its own access
// (agent-actions allowlist).
// ---------------------------------------------------------------------------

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
import { isDiscordRequestsEnabledFor } from '@/lib/feature-flags/discord-requests';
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

/** The callback after the backend API base (`/api` or the gateway prefix). */
const DISCORD_LINK_CALLBACK_ROUTE_SUFFIX = '/v1/discord/link/callback';
/** Discord's answer, the only query the gateway hop passes on. */
const DISCORD_CALLBACK_PARAMS = ['code', 'state', 'error'] as const;

/**
 * The deployment's one registered Discord callback, or null when Discord has
 * no web origin to return to. With a valid `BACKEND_API_URL_PREFIX` it is the
 * gateway path (`https://api.unstoppable.ai/agent/v1/discord/link/callback`),
 * whatever `BACKEND_API_URL_PREFIX_ENABLED` says: that is what the Discord
 * applications register. Without one (local development, self-host) it is
 * the web origin's `/api/v1/discord/link/callback`.
 */
export function discordLinkRedirectUri(): string | null {
  const copy = resolveDiscordBotCopyContext();
  if (copy === null) return null;
  const gateway = configuredBackendApiBase();
  return gateway === undefined
    ? `${copy.origin}${DISCORD_LINK_CALLBACK_PATH}`
    : `${gateway}${DISCORD_LINK_CALLBACK_ROUTE_SUFFIX}`;
}

/**
 * The 303 from the gateway host to the web origin's callback, carrying only
 * Discord's `code`, `state` and `error`. The target is configuration, never
 * the request, and nothing is read or spent here: the web origin checks the
 * state against the signed-in account that started the link.
 */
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

/** `account.discord.link.start`: a refusal is a 200 result the row shows. */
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

/** `account.discord.link.remove`: Disconnect. */
export async function handleDiscordLinkRemove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  return writeResponse(await removeAccountDiscordLink(auth.user.id, linkId));
}

/** `account.discord.link.pause`: Pause always; Resume only while offered. */
export async function handleDiscordLinkPause(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  // The path names the link; the body can't.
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

/** `account.discord.link.move`: Change computer. */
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

/** `GET /api/v1/discord/link/callback`. */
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
    // Sign in, then come back here with Discord's code and state unspent.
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
      gateEnabled: () => isDiscordRequestsEnabledFor(user),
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
