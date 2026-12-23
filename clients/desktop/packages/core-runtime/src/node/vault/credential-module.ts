import {
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  CORE_INTEGRATION_LINEAR_CREDENTIAL_SAVE_INSTRUCTIONS,
  LINEAR_CREDENTIAL_WRITE_GRANT,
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
  GitHubCredentialWrite,
  VaultFamilyAuthority,
} from './github-credential-authority';

import { VAULT_FAMILY_OWNED_PUT_GENERATION } from './repository/family-custody';
import type { LegacyCredentialDeletion } from './legacy-credential-deletion';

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
 * import of main's file. Its owned save is
 * `core.integration.linear.credential.save`, a peer-only instruction, so a
 * plain set or a clear is unsupported. Every other row, the PAT's owned row
 * included, keeps its writes.
 */
function seedOnly(row: DaemonVaultFamilyRow): boolean {
  return row.family === LINEAR_TOKEN_OWNED_FAMILY_ROW.family;
}

/** Why a `newest-wins` seed kept the vault's entry for a key. */
export type VaultFamilySeedSkipReason =
  /** The vault holds a clear at least as new as the seed's entry. */
  | 'cleared'
  /** The vault holds a record at least as new as the seed's entry. */
  | 'notNewer';

/** A `newest-wins` merge's result: what it wrote, per key, or why it wrote nothing. */
export type VaultFamilyMergeSeedResult =
  | {
      readonly kind: 'merged';
      /** `unchanged` when no key was imported, so nothing was written. */
      readonly outcome: 'committed' | 'unchanged';
      readonly imported: readonly string[];
      readonly skipped: readonly {
        readonly key: string;
        readonly reason: VaultFamilySeedSkipReason;
      }[];
    }
  /** The legacy generation moved before the put; nothing was written. */
  | { readonly kind: 'staleGeneration' }
  // No `absent`: its `stale` would be classified by a generation re-read.
  | Exclude<
      GitHubCredentialMutation,
      | { readonly kind: 'committed' }
      | { readonly kind: 'unchanged' }
      | { readonly kind: 'absent' }
    >;

/** One `credential.set` family a core serves: its row, authority and generation. */
export interface IntegrationCredentialFamily {
  readonly row: DaemonVaultFamilyRow;
  /**
   * A `newest-wins` row's own per-record merge of a seed (CAN-10239). The
   * family seed serves such a row only through it: the generic authority's
   * import refuses `newest-wins`.
   */
  readonly mergeSeed?: (
    input: GitHubCredentialWrite,
  ) => Promise<VaultFamilyMergeSeedResult>;
  /**
   * Runs after a committed or unchanged seed, never awaited by the reply.
   * It must check the held copy came from this generation before deleting.
   */
  readonly afterImport?: (generation: string) => Promise<void>;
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
        'core.integration.credential.set': async (
          { credentialKind, secret, expectedLegacyGeneration, ifAbsent },
          context,
        ) => {
          const family = served.get(credentialKind);
          if (!family) return unsupported();
          // A seed this core doesn't serve for the row is unavailable; a
          // newest-wins merge is the family seed's alone.
          const seed = servedVaultFamilySeed(family.row);
          if (ifAbsent && (seed === null || seed === 'newest-wins'))
            return unsupported();
          if (
            seedOnly(family.row) &&
            (!ifAbsent ||
              !context.caller.grants.includes(LINEAR_CREDENTIAL_WRITE_GRANT))
          )
            return unsupported();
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
            const outcome = await (ifAbsent
              ? family.authority.importIfAbsent(write)
              : family.authority.set(write));
            const reply = result(credentialKind, outcome, true);
            // Cleanup after an import runs off the reply path. An `unchanged`
            // seed retries it; `afterImport` checks the held copy is this
            // import before it deletes anything.
            if (ifAbsent && family.afterImport) {
              const after = family.afterImport;
              void Promise.resolve()
                .then(() => after(generation))
                .catch(() => undefined);
            }
            return reply;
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

/** A closed outcome kind and reason, never a path or a value. */
function outcomeOf(outcome: GitHubCredentialMutation): string {
  return 'reason' in outcome
    ? `${outcome.kind}:${outcome.reason}`
    : outcome.kind;
}

/** Which off-path cleanup step after an owned save did not finish. */
export type OwnedLinearCleanupStep = 'mirror' | 'legacy';

/** Trusted composition supplies both authorities and all legacy paths. */
export function createOwnedLinearCredentialModule(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly authority: VaultFamilyAuthority;
  readonly mirror: Pick<VaultFamilyAuthority, 'clear'>;
  readonly deletion?: LegacyCredentialDeletion;
  /** Content-free: a closed step and outcome kind, never a path or value. */
  readonly onCleanupIncomplete?: (
    step: OwnedLinearCleanupStep,
    outcome: string,
  ) => void;
}): RuntimeModule {
  const report = (step: OwnedLinearCleanupStep, outcome: string): void => {
    try {
      options.onCleanupIncomplete?.(step, outcome);
    } catch {
      // A reporting failure never reaches the save.
    }
  };
  /*
   * The owned journal already pins the replacement or the cleared marker, so
   * the save has landed. Mirror and legacy cleanup never decide its result:
   * a failed unlink would otherwise leave a `submitted` deletion record that
   * fails every later save. The deletion helper finishes an unfinished record
   * on the next remove and at startup reconcile, so retry stays automatic.
   */
  async function cleanup(): Promise<void> {
    try {
      const mirror = await options.mirror.clear();
      if (mirror.kind !== 'committed' && mirror.kind !== 'unchanged')
        report('mirror', outcomeOf(mirror));
    } catch {
      report('mirror', 'threw');
    }
    if (!options.deletion) return;
    try {
      const legacy = await options.deletion.remove({ kind: 'supersede' });
      if (legacy.kind !== 'completed' && legacy.kind !== 'absent')
        report('legacy', legacy.kind);
    } catch {
      report('legacy', 'threw');
    }
  }
  return defineRuntimeModule({
    name: 'core.integration.linear.credential.save',
    plane: 'core',
    services: [],
    definitions: {
      queries: {},
      streams: {},
      instructions: CORE_INTEGRATION_LINEAR_CREDENTIAL_SAVE_INSTRUCTIONS,
    },
    handlers: {
      queries: {},
      streams: {},
      instructions: {
        'core.integration.linear.credential.save': async ({ secret }) => {
          const material = Buffer.from(secret.trim(), 'utf8');
          const configured = material.length > 0;
          try {
            const outcome = configured
              ? await options.authority.set({
                  source: options.identity,
                  legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
                  material,
                })
              : await options.authority.clear();
            result('linear.apiToken', outcome, configured);
          } finally {
            material.fill(0);
          }
          void cleanup();
          return { configured };
        },
      },
    },
  });
}
