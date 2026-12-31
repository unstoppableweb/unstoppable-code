import 'server-only';
import {
  accountLinearLabelEnsureInputSchema,
  accountLinearLinkStartInputSchema,
  LINEAR_LINK_CALLBACK_PATH,
} from '@canopy/protocol/settings/account-linear-link';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
import { MCP_POLICY_CATALOG } from '@/lib/mcp-server/catalog';
import { oauthServerIdentityFor } from '@/lib/oauth-server/issuer';
import { loggerFor } from '@/lib/logger';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { getLinearAppToken } from '../app-token';
import { linearAppWebOrigin, readLinearAppConfig } from '../config';
import { continueToLinearInstallAfterLink } from '../http';
import {
  createLinearLabelCreateCap,
  createLinearLabelRateLimit,
  ensureLinearTriggerLabel,
  listLinearTriggerLabels,
  type LinearLabelDeps,
} from '../labels';
import { completeLinearLink, startLinearLink } from './link-service';
import {
  linkedLinearWorkspaces,
  PRISMA_LINEAR_LINK_STORE,
  readAccountLinearLinks,
  removeAccountLinearLink,
} from './settings';

const log = loggerFor('linear-app/link');

const NO_STORE = { 'cache-control': 'private, no-store' } as const;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINEAR_LINK_BRAND_ID = 'unstoppable-code';

const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

export function linearLinkRedirectUri(): string | null {
  const identity = oauthServerIdentityFor(LINEAR_LINK_BRAND_ID);
  return identity === null
    ? null
    : `${identity.origin}${LINEAR_LINK_CALLBACK_PATH}`;
}

async function linearLinkOffered(
  user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
): Promise<boolean> {
  if (readLinearAppConfig() === null || linearLinkRedirectUri() === null)
    return false;
  return isBotTriggersEnabledFor(user);
}

export async function handleLinearLinksRead(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  const offered = await linearLinkOffered(auth.user);
  return Response.json(await readAccountLinearLinks(auth.user.id, offered), {
    headers: NO_STORE,
  });
}

export async function handleLinearLinkStart(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await linearLinkOffered(auth.user))) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountLinearLinkStartInputSchema.safeParse(body.body);
  if (!input.success) return jsonError(400, 'Send the computer to connect.');
  const started = await startLinearLink(
    { userId: auth.user.id, remoteId: input.data.remoteId },
    {
      store: PRISMA_LINEAR_LINK_STORE,
      config: () => readLinearAppConfig(),
      redirectUri: linearLinkRedirectUri,
    },
  );
  if (started === null) return jsonError(404, 'Not found');
  return Response.json(started, { headers: NO_STORE });
}

const LABEL_DEPS: LinearLabelDeps = {
  linkedWorkspaces: linkedLinearWorkspaces,
  token: (organizationId) => getLinearAppToken(organizationId),
  fetch: (input, init) => fetch(input, init),
  creates: createLinearLabelCreateCap(),
};

const labelCallAllowed = createLinearLabelRateLimit();

export async function handleLinearLabelsRead(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await linearLinkOffered(auth.user))) return jsonError(404, 'Not found');
  if (!labelCallAllowed(auth.user.id))
    return jsonError(429, 'Too many requests. Try again in a minute.');
  return Response.json(
    await listLinearTriggerLabels(auth.user.id, LABEL_DEPS),
    {
      headers: NO_STORE,
    },
  );
}

export async function handleLinearLabelEnsure(
  request: Request,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!(await linearLinkOffered(auth.user))) return jsonError(404, 'Not found');
  const body = await parseJsonBody(request, { maxBytes: 1024 });
  if (!body.ok) return body.response;
  const input = accountLinearLabelEnsureInputSchema.safeParse(body.body);
  if (!input.success) return jsonError(400, 'Send a Bot’s default label.');
  if (!labelCallAllowed(auth.user.id))
    return Response.json(
      { ok: false, reason: 'too_many_requests' },
      { headers: NO_STORE },
    );
  return Response.json(
    await ensureLinearTriggerLabel(auth.user.id, input.data.name, LABEL_DEPS),
    { headers: NO_STORE },
  );
}

export async function handleLinearLinkRemove(
  request: Request,
  linkId: string,
): Promise<Response> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return auth.response;
  if (!UUID_PATTERN.test(linkId)) return jsonError(404, 'Not found');
  return (await removeAccountLinearLink(auth.user.id, linkId))
    ? Response.json({ ok: true }, { headers: NO_STORE })
    : jsonError(404, 'Not found');
}

export async function installAfterLink(
  userId: number,
  linked: { organizationId: string; viewerAdmin: boolean } | null,
  start: typeof continueToLinearInstallAfterLink = continueToLinearInstallAfterLink,
): Promise<string | null> {
  if (linked === null || !linked.viewerAdmin) return null;
  try {
    const step = await start({ userId, ...linked });
    return step.kind === 'install' ? step.authorizeUrl : null;
  } catch (error) {
    log.warn('linear.link.install_continue_failed', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

function seeOtherTo(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleLinearLinkCallback(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const origin = linearAppWebOrigin() ?? '';
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) {
    const back = `${LINEAR_LINK_CALLBACK_PATH}${url.search}`;
    return new Response(null, {
      status: 303,
      headers: {
        Location: `${origin}/login?callbackURL=${encodeURIComponent(back)}`,
        'Cache-Control': 'no-store',
      },
    });
  }
  const user = auth.user;
  let linked: { organizationId: string; viewerAdmin: boolean } | null = null;
  const outcome = await completeLinearLink(
    {
      params: url.searchParams,
      session: { userId: user.id, userExternalId: user.externalId },
    },
    {
      store: PRISMA_LINEAR_LINK_STORE,
      config: () => readLinearAppConfig(),
      redirectUri: linearLinkRedirectUri,
      fetch: (input, init) => fetch(input, init),
      gateEnabled: () => linearLinkOffered(user),
      identity: () => oauthServerIdentityFor(LINEAR_LINK_BRAND_ID),
      catalog: MCP_POLICY_CATALOG,
      onLinked: (link) => {
        linked = link;
      },
    },
  );
  const install = await installAfterLink(user.id, linked);
  if (install !== null) return seeOtherTo(install);
  const query = new URLSearchParams({ linear: outcome }).toString();
  return new Response(null, {
    status: 303,
    headers: {
      Location: `${origin}${CONNECTIONS_PATH}?${query}`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
