import { headers } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { auth } from '@/lib/auth';
import { readViewerSession } from '@/lib/account/viewer-session';
import { loggerFor } from '@/lib/logger';
import { isAutoActivateSignupsEnabled } from '@/lib/feature-flags/auto-activate-signups';
import { isSignedOutComposerEnabledForAnonymous } from '@/lib/feature-flags/signed-out-composer';
import { AUTH_NAV_ROUTES, CHAT_PAGE } from '@/lib/account-api-contracts';
import { CALLBACK_URL_PARAM } from '@/lib/callback-url';

const log = loggerFor('marketing-chrome-flags');

export interface MarketingChromeFlags {
  autoActivateSignups: boolean;
  pendingSession: boolean;
  signedIn: boolean;
}

export type MarketingViewerSession = Awaited<
  ReturnType<typeof auth.api.getSession>
> | null;

export async function resolveMarketingChatHref(
  session: MarketingViewerSession,
): Promise<string> {
  if (session !== null) return CHAT_PAGE;
  try {
    if (await isSignedOutComposerEnabledForAnonymous()) return CHAT_PAGE;
  } catch (error) {
    unstable_rethrow(error);
    log.warn('Marketing guest entry unavailable; linking to sign in');
  }
  return `${AUTH_NAV_ROUTES.login}?${new URLSearchParams({ [CALLBACK_URL_PARAM]: CHAT_PAGE }).toString()}`;
}

export async function resolveMarketingViewerSession(
  currentHeaders: Headers,
): Promise<MarketingViewerSession> {
  return readViewerSession(currentHeaders);
}

export async function resolveMarketingChromeFlags(options?: {
  viewerSession: MarketingViewerSession;
}): Promise<MarketingChromeFlags> {
  try {
    const session = options
      ? options.viewerSession
      : await resolveMarketingViewerSession(await headers());
    const signedIn =
      session?.user.status === 'ACTIVE' && session.user.isAnonymous !== true;
    const autoActivateSignups = await isAutoActivateSignupsEnabled();
    return {
      autoActivateSignups,
      pendingSession: session?.user.status === 'PENDING',
      signedIn,
    };
  } catch (error) {
    unstable_rethrow(error);
    log.warn('Failed to resolve marketing chrome flags; rendering anonymous', {
      error,
    });
    return {
      autoActivateSignups: false,
      pendingSession: false,
      signedIn: false,
    };
  }
}
