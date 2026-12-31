import { HostUnsupportedError } from '@canopy/remote-session';
import type { HostedFirstPartyClient } from '@canopy/protocol/remote-control';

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
