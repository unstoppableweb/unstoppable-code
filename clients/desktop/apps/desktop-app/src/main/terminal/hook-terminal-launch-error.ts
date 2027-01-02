export class HookTerminalLaunchSupersededError extends Error {
  public constructor() {
    super('The hook terminal launch was superseded.');
    this.name = 'HookTerminalLaunchSupersededError';
  }
}
