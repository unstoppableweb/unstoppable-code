export class CostServiceError extends Error {
  public constructor() {
    super('runtime_unavailable');
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'CostServiceError';
  }
}
