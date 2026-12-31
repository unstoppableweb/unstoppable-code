import { z } from 'zod';

import { CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT } from '../canopy-core/core/catalog/capability-setup';

/**
 * The organization's suggested Bots that the member has neither hidden nor
 * added on the paired computer, for the web Bots list (CAN-9877). Served on
 * `organization-suggested-bots:list` to a browser the computer announced
 * `features.suggestedBots` to. `organization-suggested-bots:changed` is its
 * cue to read again and carries nothing.
 *
 * The browser keeps its own organization selection, so it names the
 * organization and the account it shows. The computer answers no Bots for
 * any other account, and none when it can't tell.
 */
export const RemoteSuggestedBotsRequestSchema = z.strictObject({
  organizationId: z.string().min(1).max(128),
  /** The browser account's external id, as the computer's account names it. */
  expectedAccountId: z.string().min(1).max(256),
});
export type RemoteSuggestedBotsRequest = z.output<
  typeof RemoteSuggestedBotsRequestSchema
>;

/** Only what a row shows and acts on; unknown keys are dropped. */
export const RemoteSuggestedBotsReplySchema = z.object({
  bots: z
    .array(
      z.object({ botId: z.string().uuid(), name: z.string().min(1).max(200) }),
    )
    .max(CAPABILITY_SETUP_SUGGESTED_BOT_LIMIT),
});
export type RemoteSuggestedBotsReply = z.output<
  typeof RemoteSuggestedBotsReplySchema
>;
