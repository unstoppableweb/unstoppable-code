import { HostUnsupportedError } from '@canopy/remote-session';
import type { HostedFirstPartyClient } from '@canopy/protocol/remote-control';

/**
 * An older computer's refusal of a messaging channel it doesn't know
 * (CAN-9004). A desktop validates the hosted delegation's `firstPartyClient`
 * against the channels it shipped with, so one released before a channel
 * aborts that channel's handshake with its schema error, which names the
 * field. That is "update your app", not "unreachable": the computer answered.
 * Slack is known to every desktop that takes first-party sessions, so its
 * refusals keep their own meaning, and every other error passes through.
 */
export function olderComputerRefusal(
  error: unknown,
  client: HostedFirstPartyClient | undefined,
): unknown {
  if (client === undefined || client === 'slack') return error;
  if (error instanceof HostUnsupportedError) return error;
  if (error instanceof Error && error.message.includes('firstPartyClient'))
    return new HostUnsupportedError(
      ['hostedDelegation'],
      'The computer needs an update before it can take messages from this app.',
    );
  return error;
}
