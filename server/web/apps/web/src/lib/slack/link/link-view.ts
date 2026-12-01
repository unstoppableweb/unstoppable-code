import type {
  SlackAccountLink,
  SlackLinkAttentionReason,
} from '@canopy/protocol/settings/account-slack-link';
import type { SlackLinkEvaluation } from './resolve';

export type SlackLinkView =
  | { readonly kind: 'hidden' }
  | {
      readonly kind: 'shown';
      readonly status: SlackAccountLink['status'];
      readonly attentionReason: SlackLinkAttentionReason | null;
    };

/**
 * How the panel shows one active link. A revoked or expired connection reads
 * as unlinked, so the link is hidden; a paused one is `paused`; any other
 * refusal needs attention with its reason.
 */
export function slackLinkViewOf(
  installEnabled: boolean,
  evaluation: SlackLinkEvaluation,
): SlackLinkView {
  if (evaluation.ok) {
    return installEnabled
      ? { kind: 'shown', status: 'active', attentionReason: null }
      : {
          kind: 'shown',
          status: 'needs_attention',
          attentionReason: 'not_installed',
        };
  }
  switch (evaluation.reason) {
    case 'connection_revoked':
    case 'connection_expired':
      return { kind: 'hidden' };
    case 'connection_paused':
      return { kind: 'shown', status: 'paused', attentionReason: null };
    case 'not_enabled':
    case 'account_inactive':
    case 'connection_invalid':
    case 'client_disabled':
    case 'desktop_unpaired':
      return {
        kind: 'shown',
        status: 'needs_attention',
        attentionReason: evaluation.reason,
      };
  }
}
