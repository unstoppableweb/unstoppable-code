export type AcpErrorCode =
  | 'closed'
  | 'timeout'
  | 'cancelled'
  | 'unsupported'
  | 'busy'
  | 'invalid-session'
  | 'invalid-input'
  | 'stale-generation'
  | 'protocol'
  | 'provider'
  | 'handler-failed';

export class AcpClientError extends Error {
  readonly method?: string;
  readonly rpcCode?: number;
  readonly providerDetails?: string;
  declare readonly runtimeCause: unknown;

  constructor(
    readonly code: AcpErrorCode,
    message: string,
    details: {
      method?: string;
      rpcCode?: number;
      providerDetails?: string;
      runtimeCause?: unknown;
    } = {},
  ) {
    super(message);
    this.name = 'AcpClientError';
    if (details.method !== undefined) this.method = details.method;
    if (details.rpcCode !== undefined) this.rpcCode = details.rpcCode;
    if (details.providerDetails !== undefined)
      this.providerDetails = details.providerDetails;
    Object.defineProperty(this, 'runtimeCause', {
      configurable: false,
      enumerable: false,
      writable: false,
      value: details.runtimeCause,
    });
  }
}
