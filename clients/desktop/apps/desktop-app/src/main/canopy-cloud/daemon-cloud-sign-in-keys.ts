import { BRAND } from '@canopy/brand/current';
import { runCloudSignInStepInDaemon } from './daemon-cloud-sign-in-route';

/*
 * The sign-in's two keyed Cloud requests around the login itself (CAN-9905),
 * taken by core-daemon like every other sign-in request.
 */

/**
 * CAN-934's single-use guest link ticket, minted on core-daemon with the
 * guest credential the app's account record holds. Rejects on any failure;
 * the caller signs in without a merge.
 */
export async function requestGuestLinkTicketInDaemon(
  guestApiKey: string,
): Promise<string> {
  const result = await runCloudSignInStepInDaemon({
    action: 'guest-link-ticket',
    guestApiKey,
  });
  if (result.outcome === 'ticket') return result.ticket;
  throw new Error(
    result.outcome === 'request_failed'
      ? result.message
      : 'Guest link ticket request failed.',
  );
}

/**
 * Revokes, on core-daemon, the browser key a sign-in replaced. Best effort:
 * a failure is logged without the key and never fails the sign-in.
 */
export async function revokeReplacedDesktopKeyInDaemon(
  entry: { readonly apiKey: string; readonly credentialSource?: string } | null,
  reason: string,
): Promise<void> {
  if (entry?.credentialSource !== 'oauth_desktop' || !entry.apiKey) return;
  try {
    const result = await runCloudSignInStepInDaemon({
      action: 'revoke-key',
      apiKey: entry.apiKey,
    });
    if (result.outcome !== 'revoked')
      throw new Error(
        result.outcome === 'request_failed'
          ? result.message
          : 'Key revoke failed.',
      );
  } catch (error) {
    process.stderr.write(
      `[settings] Failed to revoke ${BRAND.displayName} Cloud OAuth key during ${reason}: ${error instanceof Error ? error.message : 'unknown error'}\n`,
    );
  }
}
