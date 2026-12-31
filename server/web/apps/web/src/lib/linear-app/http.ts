import 'server-only';
import { settingsRouteToPath } from '@canopy/protocol/settings/route-paths';
import { isBotTriggersEnabledFor } from '@/lib/feature-flags/bot-triggers';
import { getCurrentSessionUser } from '@/lib/session-user';
import {
  LINEAR_INSTALL_CALLBACK_PATH,
  linearAppWebOrigin,
  linearInstallRedirectUri,
  readLinearAppConfig,
} from './config';
import { PRISMA_LINEAR_INSTALL_ATTEMPT_STORE } from './install-attempts';
import {
  completeLinearInstall,
  continueToLinearInstall,
  type LinearInstallStep,
} from './install-flow';
import { PRISMA_LINEAR_APP_INSTALL_STORE } from './installs';

const CONNECTIONS_PATH = settingsRouteToPath({
  scope: 'account',
  page: 'integrations',
});

export function continueToLinearInstallAfterLink(input: {
  readonly userId: number;
  readonly organizationId: string;
  readonly viewerAdmin: boolean;
}): Promise<LinearInstallStep> {
  return continueToLinearInstall(input, {
    attempts: PRISMA_LINEAR_INSTALL_ATTEMPT_STORE,
    installs: PRISMA_LINEAR_APP_INSTALL_STORE,
    config: () => readLinearAppConfig(),
    redirectUri: () => linearInstallRedirectUri(),
  });
}

function seeOther(location: string): Response {
  return new Response(null, {
    status: 303,
    headers: {
      Location: location,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

export async function handleLinearInstallCallback(
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const origin = linearAppWebOrigin() ?? '';
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) {
    const back = `${LINEAR_INSTALL_CALLBACK_PATH}${url.search}`;
    return seeOther(`${origin}/login?callbackURL=${encodeURIComponent(back)}`);
  }
  const user = auth.user;
  const outcome = await completeLinearInstall(
    { params: url.searchParams, sessionUserId: user.id },
    {
      attempts: PRISMA_LINEAR_INSTALL_ATTEMPT_STORE,
      installs: PRISMA_LINEAR_APP_INSTALL_STORE,
      config: () => readLinearAppConfig(),
      fetch: (input, init) => fetch(input, init),
      gateEnabled: () => isBotTriggersEnabledFor(user),
    },
  );
  return seeOther(
    `${origin}${CONNECTIONS_PATH}?linear=${encodeURIComponent(outcome)}`,
  );
}
