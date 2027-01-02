export class OAuthLoginEndedError extends Error {
  readonly reason: 'cancelled' | 'replaced';

  constructor(reason: 'cancelled' | 'replaced') {
    super(`OAuth login ${reason}.`);
    this.name = 'AbortError';
    this.reason = reason;
  }
}
