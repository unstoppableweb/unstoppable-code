import {
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  type CoreIntegrationCredentialResult,
} from '@canopy/protocol/canopy-core';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import { CanopyOperationError } from '../../runtime/errors';
import type { VaultIoClass, VaultMutationStep } from '../../vault/contracts';
import {
  GITHUB_PAT_FAMILY_ROW,
  LINEAR_TOKEN_OWNED_FAMILY_ROW,
  servedVaultFamilySeed,
  type DaemonVaultFamilyRow,
  type VaultCredentialKind,
} from './families';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';

function refused(
  code: 'storageUnavailable' | 'writeFailed' | 'removeFailed',
  storage?: { readonly step: VaultMutationStep; readonly io: VaultIoClass },
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: `core.integration.credential.${code}`,
    message: 'Credential storage could not complete the request.',
    // Closed vault enums only; never a path, errno text or message.
    ...(storage && { details: { step: storage.step, io: storage.io } }),
    retry: { kind: 'never' },
  });
}
function unsupported(): never {
  throw new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This credential kind is not served by this core.',
    retry: { kind: 'never' },
  });
}
function result(
  credentialKind: VaultCredentialKind,
  outcome: GitHubCredentialMutation,
  configured: boolean,
): CoreIntegrationCredentialResult {
  if (
    outcome.kind === 'committed' ||
    outcome.kind === 'unchanged' ||
    (!configured && outcome.kind === 'absent')
  )
    return { credentialKind, configured };
  if (
    outcome.kind === 'blocked' &&
    ['locked', 'key_missing', 'unavailable'].includes(outcome.reason)
  )
    throw refused('storageUnavailable', outcome.storage);
  throw refused(configured ? 'writeFailed' : 'removeFailed');
}

/**
 * CAN-10593: the owned Linear row serves only its fenced seed here, the
 * import of main's file. Its owned save is L-3b's own peer-only instruction,
 * so a plain set or a clear is unsupported. Every other row, the PAT's owned
 * row included, keeps its writes.
 */
function seedOnly(row: DaemonVaultFamilyRow): boolean {
  return row.family === LINEAR_TOKEN_OWNED_FAMILY_ROW.family;
}

/** One `credential.set` family a core serves: its row, authority and generation. */
export interface IntegrationCredentialFamily {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}

/** The PAT alone (CAN-4415); see {@link createIntegrationCredentialFamiliesModule}. */
export function createIntegrationCredentialModule(options: {
  readonly authority: VaultFamilyAuthority;
  readonly identity: GitHubCredentialIdentity;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}): RuntimeModule {
  return createIntegrationCredentialFamiliesModule({
    identity: options.identity,
    families: [
      {
        row: GITHUB_PAT_FAMILY_ROW,
        authority: options.authority,
        legacyGeneration: options.legacyGeneration,
      },
    ],
  });
}

/**
 * `credential.set` / `clear` by kind (CAN-10238): the kind names one active
 * row's family; a reserved, unserved or unknown kind is
 * `capability_unavailable`. The result echoes the kind.
 */
export function createIntegrationCredentialFamiliesModule(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly families: readonly IntegrationCredentialFamily[];
}): RuntimeModule {
  const identity = { ...options.identity };
  const served = new Map<VaultCredentialKind, IntegrationCredentialFamily>();
  for (const family of options.families) {
    const { wire } = family.row;
    if (family.row.state !== 'active' || wire.op !== 'credential.set') continue;
    if (served.has(wire.kind))
      throw new Error('Two credential families claim one kind.');
    served.set(wire.kind, family);
  }
  return defineRuntimeModule({
    name: 'core.integration.credentials',
    plane: 'core',
    services: [],
    definitions: {
      queries: {},
      instructions: CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.integration.credential.set': async ({
          credentialKind,
          secret,
          expectedLegacyGeneration,
          ifAbsent,
        }) => {
          const family = served.get(credentialKind);
          if (!family) return unsupported();
          // A seed this core doesn't serve for the row is unavailable.
          if (ifAbsent && servedVaultFamilySeed(family.row) === null)
            return unsupported();
          if (!ifAbsent && seedOnly(family.row)) return unsupported();
          if (!expectedLegacyGeneration) throw refused('writeFailed');
          let generation: string | null;
          try {
            generation = await family.legacyGeneration(identity);
          } catch {
            throw refused('storageUnavailable');
          }
          if (generation === null || generation !== expectedLegacyGeneration)
            throw refused('writeFailed');
          const material = Buffer.from(secret, 'utf8');
          const write = {
            source: identity,
            legacyGeneration: generation,
            material,
          };
          try {
            return result(
              credentialKind,
              await (ifAbsent
                ? family.authority.importIfAbsent(write)
                : family.authority.set(write)),
              true,
            );
          } finally {
            material.fill(0);
          }
        },
        'core.integration.credential.clear': async ({ credentialKind }) => {
          const family = served.get(credentialKind);
          if (!family || seedOnly(family.row)) return unsupported();
          return result(credentialKind, await family.authority.clear(), false);
        },
      },
    },
  });
}
