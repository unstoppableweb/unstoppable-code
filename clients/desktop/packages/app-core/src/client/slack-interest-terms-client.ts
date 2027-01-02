import type {
  SlackInterestAgent,
  SlackInterestListedTerm,
  SlackInterestTermRemoveReply,
} from '@canopy/protocol/remote-control/slack-interest-terms';

export type SlackInterestTermsRead =
  | {
      readonly kind: 'terms';
      readonly terms: readonly SlackInterestListedTerm[];
    }
  | { readonly kind: 'off'; readonly offered: boolean }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'failed' };

export type SlackInterestTermRemoveOutcome =
  | SlackInterestTermRemoveReply['outcome']
  | 'unsupported'
  | 'failed';

export interface SlackInterestTermsClient {
  supports(): boolean;
  list(agent: SlackInterestAgent): Promise<SlackInterestTermsRead>;
  remove(
    agent: SlackInterestAgent,
    text: string,
  ): Promise<SlackInterestTermRemoveOutcome>;
}
