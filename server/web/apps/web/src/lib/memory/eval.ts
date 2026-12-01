import { tokenJaccard } from '@canopy/memory-engine';

// The token-similarity implementation moved into the engine package so the
// ingestion near-duplicate gate and this eval leakage guard share one source.
export { normalizedTokens, tokenJaccard } from '@canopy/memory-engine';

export function passesLeakageGuard(query: string, factText: string): boolean {
  return tokenJaccard(query, factText) < 0.6;
}
