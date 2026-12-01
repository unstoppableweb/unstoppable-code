export class CloudModelLockedError extends Error {
  readonly status = 403;
  readonly code = 'model_locked';
  readonly recovery = 'add_credits';
  constructor() {
    super('This model needs an AI Credit purchase.');
    this.name = 'CloudModelLockedError';
  }
}
export class CloudGuestModelSelectionError extends Error {
  readonly status = 401;
  readonly code = 'unauthorized';
  readonly recovery = 'sign_in';
  constructor() {
    super('Sign in to unlock advanced models.');
    this.name = 'CloudGuestModelSelectionError';
  }
}
