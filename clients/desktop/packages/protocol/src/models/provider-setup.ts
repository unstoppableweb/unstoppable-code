export interface ProviderSetupFacts {
  supported?: boolean;
  installed?: boolean;
  enabled?: boolean | 'unreadable';
}

export function deriveProviderSetupState(input: {
  available: boolean | undefined;
  signInRequired?: boolean;
  facts: ProviderSetupFacts | undefined;
}):
  | 'unsupported_host'
  | 'unavailable'
  | 'ready'
  | 'not_installed'
  | 'disabled'
  | 'signed_out'
  | undefined {
  if (input.facts?.supported === false) return 'unsupported_host';
  if (input.facts?.enabled === 'unreadable') return 'unavailable';
  if (input.available === true) return 'ready';
  if (input.facts?.installed === false) return 'not_installed';
  if (input.facts?.enabled === false) return 'disabled';
  if (input.signInRequired) return 'signed_out';
  if (input.available === false) return 'unavailable';
  return undefined;
}
