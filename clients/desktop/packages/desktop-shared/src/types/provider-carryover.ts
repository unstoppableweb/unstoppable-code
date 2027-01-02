export type ProviderCarryoverProvider = 'claude' | 'codex' | 'cursor';

export interface ProviderCarryoverSummary {
  provider: ProviderCarryoverProvider;
  skills: number;
  commands: number;
  plugins: number;
  attention: string[];
}

export function isProviderCarryoverProvider(
  value: unknown,
): value is ProviderCarryoverProvider {
  return value === 'claude' || value === 'codex' || value === 'cursor';
}
