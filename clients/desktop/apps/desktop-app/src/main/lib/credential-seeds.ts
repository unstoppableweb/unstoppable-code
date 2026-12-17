import type { CoreIntegrationCredentialSetParams } from '@canopy/protocol/canopy-core';
import { readGitHubPatSeed } from './github-pat-seed';
import { readLinearTokenSeed } from './linear-token-seed';

/** A stored credential and the generation of the exact ciphertext it was decrypted from. */
export interface DaemonCredentialSeed {
  readonly secret: string;
  readonly generation: string;
}

export type DesktopCredentialSeeds = readonly {
  readonly credentialKind: CoreIntegrationCredentialSetParams['credentialKind'];
  /** Read-only; null when there is none or it can't be read. */
  readonly read: () => Promise<DaemonCredentialSeed | null>;
}[];

/**
 * CAN-10238: main's seed readers, one entry per `credential.set` kind whose
 * vault row is active. The daemon row's `seed` decides what `ifAbsent` means;
 * a kind whose row is reserved would only be refused, so it has no entry.
 */
export const DESKTOP_CREDENTIAL_SEEDS: DesktopCredentialSeeds = Object.freeze([
  Object.freeze({ credentialKind: 'github.pat', read: readGitHubPatSeed }),
  Object.freeze({
    credentialKind: 'linear.apiToken',
    read: readLinearTokenSeed,
  }),
]);
