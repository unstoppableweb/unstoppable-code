import { type EgressAllowedOrigin, egressOriginFromUrl } from './egress-policy';
import { isLoopbackHost } from './loopback';
import { isSelfHostBuild } from './profile';

export type RelayEgressCaller = 'relay-client' | 'install';

const relayOrigins = new Map<RelayEgressCaller, EgressAllowedOrigin>();

export class RelayEgressOriginError extends Error {
  constructor(detail: string) {
    super(
      `The server returned a relay address this build can't use (${detail}). ` +
        'The relay must use wss://, or ws:// on this computer only.',
    );
    this.name = 'RelayEgressOriginError';
  }
}

export function noteRelayEgressOrigin(
  relayUrl: string,
  caller: RelayEgressCaller,
): void {
  if (!isSelfHostBuild()) return;
  let url: URL;
  try {
    url = new URL(relayUrl);
  } catch {
    throw new RelayEgressOriginError('not a valid URL');
  }
  const allowed =
    url.protocol === 'wss:' ||
    (url.protocol === 'ws:' && isLoopbackHost(url.hostname));
  if (!allowed) {
    throw new RelayEgressOriginError(`${url.protocol}//${url.host}`);
  }
  const origin = egressOriginFromUrl(relayUrl);
  if (!origin) {
    throw new RelayEgressOriginError('no host');
  }
  relayOrigins.set(caller, origin);
}

export function getNotedRelayEgressOrigins(): readonly EgressAllowedOrigin[] {
  return [...relayOrigins.values()];
}
