export class GuestModelUnavailableError extends Error {
  constructor() {
    super('No guest-allowed cloud model is available.');
    this.name = 'GuestModelUnavailableError';
  }
}
