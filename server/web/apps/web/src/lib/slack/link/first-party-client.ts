// ---------------------------------------------------------------------------
// The first-party `canopy:slack` OAuth client row (CAN-7606).
//
// The Slack connection needs an `oauth_clients` row to hang off, but no one
// may ever get a token for it:
// - its kind is FIRST_PARTY, which `resolveOAuthClient` never returns (the id
//   isn't pre-registered or a metadata document URL), so authorize and token
//   requests fail with `invalid_client`;
// - `resolveMcpBearer` refuses a FIRST_PARTY connection (`client_disabled`);
// - `persistMetadataClient` never overwrites a non-CIMD row, and the
//   pre-registered registry may not claim a `canopy:` id.
//
// The row is created here, never through `ensurePreRegisteredClient` (which
// forces PRE_REGISTERED). The insert ignores a conflict and never touches
// `isEnabled`, which acts as the global kill switch for Slack links.
// ---------------------------------------------------------------------------

import { OAuthClientKind } from '../../../../generated/client';
import type { OAuthDb } from '@/lib/oauth-server/contract';

export const SLACK_FIRST_PARTY_CLIENT_ID = 'canopy:slack';
export const SLACK_FIRST_PARTY_CLIENT_NAME = 'Slack';

/**
 * Makes sure the `canopy:slack` row exists. Runs outside the link transaction:
 * an insert that ignores a conflict, so two first-ever links at once can't
 * collide and an operator's `isEnabled = false` is never undone.
 */
export async function ensureSlackFirstPartyClient(db: OAuthDb): Promise<void> {
  await db.oAuthClient.createMany({
    data: [
      {
        clientId: SLACK_FIRST_PARTY_CLIENT_ID,
        kind: OAuthClientKind.FIRST_PARTY,
        displayName: SLACK_FIRST_PARTY_CLIENT_NAME,
        redirectUris: [],
      },
    ],
    skipDuplicates: true,
  });
}

/** Whether a client row is the first-party Slack client. */
export function isSlackFirstPartyClient(client: {
  readonly clientId: string;
  readonly kind: OAuthClientKind;
}): boolean {
  return (
    client.kind === OAuthClientKind.FIRST_PARTY &&
    client.clientId === SLACK_FIRST_PARTY_CLIENT_ID
  );
}
