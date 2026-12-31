export type RemoteSessionErrorCode =
  | 'host_unsupported'
  | 'relay_unsupported'
  | 'runtime_unsupported'
  | 'not_connected'
  | 'handshake_timeout'
  | 'admission_refused'
  | 'queue_full'
  | 'shut_down'
  | 'delegation_expired'
  | 'session_ended'
  | 'cancelled'
  | 'invalid_request';

export class RemoteSessionError extends Error {
  constructor(
    readonly code: RemoteSessionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteSessionError';
  }
}

export type HostSecurityFeature =
  | 'controllerProfiles'
  | 'pairingProof'
  | 'hostedDelegation'
  | 'pairRevoke'
  | 'secretRequestSettle'
  | 'protocolVersion';

export class HostUnsupportedError extends RemoteSessionError {
  constructor(
    readonly missing: ReadonlyArray<HostSecurityFeature>,
    message = 'The other computer needs an update before it can be controlled from here.',
  ) {
    super('host_unsupported', message);
    this.name = 'HostUnsupportedError';
  }
}

export class RelayUnsupportedError extends RemoteSessionError {
  constructor(readonly missingFeature: string) {
    super('relay_unsupported', 'The device relay is out of date.');
    this.name = 'RelayUnsupportedError';
  }
}

export const PEER_REFUSAL_MESSAGES = {
  hello1: 'This computer has not allowed that device.',
  hello3: 'This computer is not allowed to connect.',
} as const;
