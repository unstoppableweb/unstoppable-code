import {
  CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
  vaultError,
  type VaultErrorCode,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import { servedVaultFamilySeed, type DaemonVaultFamilyRow } from './families';
import type {
  IntegrationCredentialFamily,
  VaultFamilyMergeSeedResult,
} from './credential-module';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
} from './github-credential-authority';

/**
 * Whether `core.vault.family.seed` serves a row: active, written by the
 * family operation, labeled (the generic authority never writes an unlabeled
 * row), and with a seed mode its custody serves (`converge`, `create-only`,
 * `install-once` or `newest-wins`). A `newest-wins` family is served only
 * with its own merge (`IntegrationCredentialFamily.mergeSeed`).
 */
export function vaultFamilySeedServed(row: DaemonVaultFamilyRow): boolean {
  return (
    row.state === 'active' &&
    row.wire.op === 'family' &&
    row.label !== null &&
    servedVaultFamilySeed(row) !== null
  );
}

function refused(
  code: Extract<VaultErrorCode, `core.vault.family.${string}`>,
): never {
  // Codes only: never the family's material, generation or a storage path.
  throw new CanopyOperationError(vaultError(code));
}

async function outcomeOf(
  mutation: GitHubCredentialMutation | VaultFamilyMergeSeedResult,
  generationMoved: () => Promise<boolean>,
): Promise<'committed' | 'unchanged'> {
  if (mutation.kind === 'merged') return mutation.outcome;
  // The merge saw the move itself; a re-read could see main restore the file.
  if (mutation.kind === 'staleGeneration')
    refused('core.vault.family.staleGeneration');
  if (mutation.kind === 'committed' || mutation.kind === 'unchanged')
    return mutation.kind;
  if (mutation.kind === 'conflict') refused('core.vault.family.conflict');
  if (
    mutation.kind === 'blocked' &&
    ['locked', 'key_missing', 'unavailable'].includes(mutation.reason)
  )
    refused('core.vault.family.storageUnavailable');
  // The authority answers `stale` both for a legacy copy that changed after
  // the module's check and for a cleared create-only or install-once family;
  // only a re-read tells them apart.
  if (
    mutation.kind === 'absent' &&
    mutation.reason === 'stale' &&
    (await generationMoved())
  )
    refused('core.vault.family.staleGeneration');
  refused('core.vault.family.seedRefused');
}

/**
 * `core.vault.family.seed` (CAN-10293, plan 2b): a generic, peer-only seed
 * for a family `credential.set` can't carry. The family names one row that
 * {@link vaultFamilySeedServed} admits; anything else is `notServed`. It
 * checks the row's `maxBytes` and the legacy generation, then writes through
 * the family's authority with the row's seed meaning. Trusted composition
 * passes the families: `user-environment-secrets` (CAN-10295),
 * `workflow-vault-keys` (CAN-10549) and, on Windows, the device key's mirror
 * (CAN-5865).
 */
export function createVaultFamilySeedModule(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly families: readonly IntegrationCredentialFamily[];
}): RuntimeModule {
  const identity = { ...options.identity };
  const served = new Map<string, IntegrationCredentialFamily>();
  for (const family of options.families) {
    if (!vaultFamilySeedServed(family.row)) continue;
    if (
      servedVaultFamilySeed(family.row) === 'newest-wins' &&
      !family.mergeSeed
    )
      continue;
    if (served.has(family.row.family))
      throw new Error('Two seed families claim one family.');
    served.set(family.row.family, family);
  }
  return defineRuntimeModule({
    name: 'core.vault.familySeed',
    plane: 'core',
    services: [],
    definitions: {
      queries: {},
      instructions: CORE_VAULT_FAMILY_SEED_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.vault.family.seed': async ({
          family: name,
          generation,
          material,
        }) => {
          const family = served.get(name);
          if (!family) return refused('core.vault.family.notServed');
          if (Buffer.byteLength(material, 'utf8') > family.row.maxBytes)
            return refused('core.vault.family.tooLarge');
          let current: string | null;
          try {
            current = await family.legacyGeneration(identity);
          } catch {
            return refused('core.vault.family.storageUnavailable');
          }
          if (current === null || current !== generation)
            return refused('core.vault.family.staleGeneration');
          const bytes = Buffer.from(material, 'utf8');
          const merge =
            servedVaultFamilySeed(family.row) === 'newest-wins'
              ? family.mergeSeed
              : undefined;
          const input = {
            source: identity,
            legacyGeneration: generation,
            material: bytes,
          };
          let mutation: GitHubCredentialMutation | VaultFamilyMergeSeedResult;
          try {
            mutation = await (merge
              ? merge(input)
              : family.authority.importIfAbsent(input));
          } finally {
            bytes.fill(0);
          }
          const outcome = await outcomeOf(mutation, () =>
            family.legacyGeneration(identity).then(
              (now) => now !== generation,
              () => refused('core.vault.family.storageUnavailable'),
            ),
          );
          // Keys only, never an entry's fields.
          return mutation.kind === 'merged'
            ? {
                family: family.row.family,
                outcome,
                imported: [...mutation.imported],
                skipped: mutation.skipped.map(({ key, reason }) => ({
                  key,
                  reason,
                })),
              }
            : { family: family.row.family, outcome };
        },
      },
    },
  });
}
