export class NoAgentSessionInMainError extends Error {
  constructor(member: string) {
    super(
      `Electron main runs no agent session, so it does not serve ${member}.`,
    );
    this.name = 'NoAgentSessionInMainError';
  }
}

export function sessionOnly(member: string): never {
  throw new NoAgentSessionInMainError(member);
}
