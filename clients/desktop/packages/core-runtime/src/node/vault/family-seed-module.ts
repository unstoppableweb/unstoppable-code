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
  throw new CanopyOperationError(vaultError(code));
}

async function outcomeOf(
  mutation: GitHubCredentialMutation | VaultFamilyMergeSeedResult,
  generationMoved: () => Promise<boolean>,
): Promise<'committed' | 'unchanged'> {
  if (mutation.kind === 'merged') return mutation.outcome;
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
  if (
    mutation.kind === 'absent' &&
    mutation.reason === 'stale' &&
    (await generationMoved())
  )
    refused('core.vault.family.staleGeneration');
  refused('core.vault.family.seedRefused');
}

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
          if (family.afterImport) {
            const after = family.afterImport;
            void Promise.resolve()
              .then(() => after(generation))
              .catch(() => undefined);
          }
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
