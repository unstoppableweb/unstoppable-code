import { AsyncLocalStorage } from 'node:async_hooks';
import type { PreferencesModelFacts } from '@canopy/protocol/preferences';

// Runtime projections may use newer discovery facts than the document codec.
// Keep those facts local to the read, including nested normalization calls.
const requestFacts = new AsyncLocalStorage<PreferencesModelFacts>();
export function withPreferencesModelFacts<T>(
  facts: PreferencesModelFacts,
  read: () => T,
): T {
  return requestFacts.run(facts, read);
}

let installedEnvironment: PreferencesModelFacts | undefined;

/** Replaces the process-wide model facts. Hosts call it before normalizing. */
export function installPreferencesNormalizationEnvironment(
  facts: PreferencesModelFacts,
): void {
  installedEnvironment = facts;
}

/**
 * The installed model facts. Throws
 * `Error('Preferences normalization has no host environment; call installPreferencesNormalizationEnvironment first.')`
 * when none is installed.
 */
export function preferencesNormalizationEnvironment(): PreferencesModelFacts {
  const scoped = requestFacts.getStore();
  if (scoped) return scoped;
  if (installedEnvironment === undefined) {
    throw new Error(
      'Preferences normalization has no host environment; call installPreferencesNormalizationEnvironment first.',
    );
  }
  return installedEnvironment;
}
