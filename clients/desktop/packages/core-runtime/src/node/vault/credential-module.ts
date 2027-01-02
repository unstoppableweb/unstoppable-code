import {
  CORE_INTEGRATION_CREDENTIAL_INSTRUCTIONS,
  CORE_INTEGRATION_LINEAR_CREDENTIAL_SAVE_INSTRUCTIONS,
  LINEAR_CREDENTIAL_WRITE_GRANT,
  issueTrackerCredentialWriteOf,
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

export function credentialStorageRefused(
  code: 'storageUnavailable' | 'writeFailed' | 'removeFailed',
  storage?: { readonly step: VaultMutationStep; readonly io: VaultIoClass },
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: `core.integration.credential.${code}`,
    message: 'Credential storage could not complete the request.',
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
export function credentialMutationSettled(
  outcome: GitHubCredentialMutation,
  configured: boolean,
): void {
  if (
    outcome.kind === 'committed' ||
    outcome.kind === 'unchanged' ||
    (!configured && outcome.kind === 'absent')
  )
    return;
  if (
    outcome.kind === 'blocked' &&
    ['locked', 'key_missing', 'unavailable'].includes(outcome.reason)
  )
    throw credentialStorageRefused('storageUnavailable', outcome.storage);
  throw credentialStorageRefused(configured ? 'writeFailed' : 'removeFailed');
}

function result(
  credentialKind: VaultCredentialKind,
  outcome: GitHubCredentialMutation,
  configured: boolean,
): CoreIntegrationCredentialResult {
  credentialMutationSettled(outcome, configured);
  return { credentialKind, configured };
}

function seedOnly(row: DaemonVaultFamilyRow): boolean {
  return row.family === LINEAR_TOKEN_OWNED_FAMILY_ROW.family;
}

export type VaultFamilySeedSkipReason = 'cleared' | 'notNewer';

export type VaultFamilyMergeSeedResult =
  | {
      readonly kind: 'merged';
      readonly outcome: 'committed' | 'unchanged';
      readonly imported: readonly string[];
      readonly skipped: readonly {
        readonly key: string;
        readonly reason: VaultFamilySeedSkipReason;
      }[];
    }
  | { readonly kind: 'staleGeneration' }
  | Exclude<
      GitHubCredentialMutation,
      | { readonly kind: 'committed' }
      | { readonly kind: 'unchanged' }
      | { readonly kind: 'absent' }
    >;

export interface IntegrationCredentialFamily {
  readonly row: DaemonVaultFamilyRow;
  readonly mergeSeed?: (
    input: GitHubCredentialWrite,
  ) => Promise<VaultFamilyMergeSeedResult>;
  readonly afterImport?: (generation: string) => Promise<void>;
  readonly authority: VaultFamilyAuthority;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
}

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
          const seed = servedVaultFamilySeed(family.row);
          if (ifAbsent && (seed === null || seed === 'newest-wins'))
            return unsupported();
          if (
            seedOnly(family.row) &&
            (!ifAbsent ||
              !context.caller.grants.includes(LINEAR_CREDENTIAL_WRITE_GRANT))
          )
            return unsupported();
          if (!expectedLegacyGeneration)
            throw credentialStorageRefused('writeFailed');
          let generation: string | null;
          try {
            generation = await family.legacyGeneration(identity);
          } catch {
            throw credentialStorageRefused('storageUnavailable');
          }
          if (generation === null || generation !== expectedLegacyGeneration)
            throw credentialStorageRefused('writeFailed');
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

function outcomeOf(outcome: GitHubCredentialMutation): string {
  return 'reason' in outcome
    ? `${outcome.kind}:${outcome.reason}`
    : outcome.kind;
}

export type OwnedLinearCleanupStep = 'mirror' | 'legacy';

export interface IssueTrackerCredentialSaver {
  readonly set: (secret: string) => Promise<void>;
  readonly clear: () => Promise<void>;
}

export async function saveIssueTrackerCredential(
  saver: IssueTrackerCredentialSaver,
  input: string,
): Promise<{ readonly configured: boolean }> {
  const write = issueTrackerCredentialWriteOf(input);
  if (write.kind === 'clear') {
    await saver.clear();
    return { configured: false };
  }
  await saver.set(write.secret);
  return { configured: true };
}

export function createOwnedLinearCredentialSaver(options: {
  readonly identity: GitHubCredentialIdentity;
  readonly authority: VaultFamilyAuthority;
  readonly mirror: Pick<VaultFamilyAuthority, 'clear'>;
  readonly deletion?: LegacyCredentialDeletion;
  readonly onCleanupIncomplete?: (
    step: OwnedLinearCleanupStep,
    outcome: string,
  ) => void;
}): IssueTrackerCredentialSaver {
  const report = (step: OwnedLinearCleanupStep, outcome: string): void => {
    try {
      options.onCleanupIncomplete?.(step, outcome);
    } catch {}
  };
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
  return {
    set: async (secret) => {
      const material = Buffer.from(secret, 'utf8');
      try {
        const outcome = await options.authority.set({
          source: options.identity,
          legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
          material,
        });
        result('linear.apiToken', outcome, true);
      } finally {
        material.fill(0);
      }
      void cleanup();
    },
    clear: async () => {
      result('linear.apiToken', await options.authority.clear(), false);
      void cleanup();
    },
  };
}

export function createOwnedLinearCredentialModule(
  saver: IssueTrackerCredentialSaver,
): RuntimeModule {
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
        'core.integration.linear.credential.save': ({ secret }) =>
          saveIssueTrackerCredential(saver, secret),
      },
    },
  });
}
