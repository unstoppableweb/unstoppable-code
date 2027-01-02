import { BRAND } from '@canopy/brand/current';
import { runCloudSignInStepInDaemon } from './daemon-cloud-sign-in-route';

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
