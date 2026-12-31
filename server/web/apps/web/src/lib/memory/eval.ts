import { tokenJaccard } from '@canopy/memory-engine';

export { normalizedTokens, tokenJaccard } from '@canopy/memory-engine';

export function passesLeakageGuard(query: string, factText: string): boolean {
  return tokenJaccard(query, factText) < 0.6;
}
