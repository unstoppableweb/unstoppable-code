import type {
  SlackInterestAgent,
  SlackInterestListedTerm,
  SlackInterestTermRemoveReply,
} from '@canopy/protocol/remote-control/slack-interest-terms';

/**
 * One read of an agent's Slack interest terms (CAN-9847). `unsupported`: the
 * computer doesn't serve the read, so no Slack tab shows. `off`: Slack isn't
 * enabled there; with `offered`, only its listening setting is off, so the
 * tab shows how to connect, else no tab shows either. `unreadable`: its
 * block list can't be read. `failed`: this read failed; a later one may not.
 */
export type SlackInterestTermsRead =
  | {
      readonly kind: 'terms';
      readonly terms: readonly SlackInterestListedTerm[];
    }
  | { readonly kind: 'off'; readonly offered: boolean }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'failed' };

/** How a removal ended; `failed` when it couldn't be asked or answered. */
export type SlackInterestTermRemoveOutcome =
  | SlackInterestTermRemoveReply['outcome']
  | 'unsupported'
  | 'failed';

/**
 * The Slack interest terms an agent contributes on the computer it runs on
 * (CAN-9847): list them, and remove one so it never syncs again. Nothing
 * adds a term. Reads and removals resolve and never reject.
 */
export interface SlackInterestTermsClient {
  /** Whether the computer serves the terms, as it says now. */
  supports(): boolean;
  list(agent: SlackInterestAgent): Promise<SlackInterestTermsRead>;
  remove(
    agent: SlackInterestAgent,
    text: string,
  ): Promise<SlackInterestTermRemoveOutcome>;
}
