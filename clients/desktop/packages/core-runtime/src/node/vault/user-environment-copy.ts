import {
  legacySecretNeedsAppMessage,
  type ExecutionSecretBinding,
} from '@canopy/protocol/canopy-core';
import {
  createDefaultEnvironmentConfig,
  resolveEnvironmentForRuntime,
  type DefaultEnvironmentNames,
  type EnvironmentConfigData,
  type EnvironmentRuntime,
  type ResolveEnvironmentRequest,
} from '../../user-environment';
import type { IntegrationCredentialFamily } from './credential-module';
import {
  USER_ENVIRONMENT_SECRETS_FAMILY_ROW,
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type DaemonVaultFamilyRow,
} from './families';
import type {
  GitHubCredentialIdentity,
  GitHubCredentialMutation,
  VaultFamilyAuthority,
} from './github-credential-authority';
import {
  decodeUserEnvironmentDocument,
  userEnvironmentForInjection,
  userEnvironmentSavedSecrets,
  userEnvironmentSecretBindings,
  userEnvironmentSecretValues,
  type SavedSecret,
} from './user-environment-document';

export type UserEnvironmentRuntime = EnvironmentRuntime;
export type UserEnvironmentRequest = Readonly<ResolveEnvironmentRequest>;
export interface UserEnvironmentResolution {
  readonly environmentId: string | null;
  readonly applied: Readonly<Record<string, string>>;
  readonly publicApplied: Readonly<Record<string, string>>;
  readonly secretApplied: Readonly<Record<string, string>>;
}

export type UserEnvironmentNotReadyReason = 'priming' | 'unavailable' | 'stale';

export class UserEnvironmentNotReadyError extends Error {
  readonly reason: UserEnvironmentNotReadyReason;
  constructor(reason: UserEnvironmentNotReadyReason) {
    super(
      reason === 'stale'
        ? legacySecretNeedsAppMessage('user-environment-secrets')
        : 'The environments are not ready.',
    );
    this.name = 'UserEnvironmentNotReadyError';
    this.reason = reason;
  }
}

export interface UserEnvironmentInjectorPort {
  prime(signal?: AbortSignal): Promise<void>;
  inject(request?: UserEnvironmentRequest): Record<string, string>;
  resolve(request: UserEnvironmentRequest): UserEnvironmentResolution;
  secretBindings(
    request: UserEnvironmentRequest,
  ): readonly ExecutionSecretBinding[];
}

export interface UserEnvironmentSavedSecretsPort {
  savedSecrets(): readonly SavedSecret[];
}

export interface UserEnvironmentExecutionSource {
  readonly row: DaemonVaultFamilyRow;
  values(signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
}

export interface UserEnvironmentVault {
  readonly family: IntegrationCredentialFamily;
  readonly injector: UserEnvironmentInjectorPort &
    UserEnvironmentSavedSecretsPort;
  readonly executionSource: UserEnvironmentExecutionSource;
}

type Observation = { readonly generation: string | null } | 'unreadable';

export function createUserEnvironmentVault(options: {
  readonly authority: VaultFamilyAuthority;
  readonly identity: GitHubCredentialIdentity;
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  readonly names: DefaultEnvironmentNames;
}): UserEnvironmentVault {
  const row = USER_ENVIRONMENT_SECRETS_FAMILY_ROW;
  const { authority, names } = options;
  const identity = { ...options.identity };
  const stamp = (): string => new Date().toISOString();
  const generation = (): Promise<string | null> =>
    options.legacyGeneration(identity);
  const defaultConfig = (): EnvironmentConfigData =>
    createDefaultEnvironmentConfig(stamp(), names);

  let held: {
    readonly generation: string | null;
    readonly config: EnvironmentConfigData;
  } | null = null;
  let observed: Observation | null = null;
  let primed = false;
  let lastFailure: UserEnvironmentNotReadyReason | null = null;
  let tail: Promise<unknown> = Promise.resolve();
  let refreshQueued = false;

  function step<T>(run: () => Promise<T>, fallback: T): Promise<T> {
    const next = tail.then(run).then(
      (value) => value,
      () => fallback,
    );
    tail = next;
    return next;
  }
  async function read(): Promise<Observation> {
    let reading: string | null;
    try {
      reading = await generation();
    } catch {
      observed = 'unreadable';
      return observed;
    }
    observed = { generation: reading };
    if (held !== null && held.generation !== reading) {
      held = null;
      lastFailure = 'stale';
    }
    return observed;
  }
  function servable(): boolean {
    return (
      held !== null &&
      observed !== null &&
      observed !== 'unreadable' &&
      held.generation === observed.generation
    );
  }
  function reason(): UserEnvironmentNotReadyReason {
    if (observed === 'unreadable') return 'unavailable';
    return lastFailure ?? 'priming';
  }

  async function refresh(): Promise<void> {
    let fresh: typeof held = null;
    let failure: UserEnvironmentNotReadyReason = 'stale';
    try {
      const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
      if (resolved.kind === 'blocked') failure = 'unavailable';
      if (resolved.kind === 'available') {
        try {
          const bound = resolved.legacyGeneration;
          if (bound === undefined) failure = 'unavailable';
          else
            fresh = {
              generation: bound,
              config: decodeUserEnvironmentDocument(
                resolved.material,
                stamp(),
                names,
              ),
            };
        } finally {
          resolved.material.fill(0);
        }
      }
    } catch {
      failure = 'unavailable';
    }
    const now = await read();
    if (now === 'unreadable') {
      lastFailure = 'unavailable';
    } else if (now.generation === null) {
      held = { generation: null, config: defaultConfig() };
      lastFailure = null;
    } else if (fresh !== null && fresh.generation === now.generation) {
      held = fresh;
      lastFailure = null;
    } else {
      lastFailure = failure;
    }
  }

  function current(): EnvironmentConfigData {
    if (!primed) throw new UserEnvironmentNotReadyError('priming');
    if (held !== null && servable()) return held.config;
    throw new UserEnvironmentNotReadyError(reason());
  }
  function serve<T>(use: (config: EnvironmentConfigData) => T): T {
    const config = current();
    try {
      return use(config);
    } catch {
      throw new UserEnvironmentNotReadyError('unavailable');
    }
  }

  function afterWrite(
    mutation: GitHubCredentialMutation,
  ): GitHubCredentialMutation {
    if (mutation.kind === 'committed' && primed && !refreshQueued) {
      refreshQueued = true;
      void step(async () => {
        refreshQueued = false;
        await refresh();
      }, undefined);
    }
    return mutation;
  }
  function decodable(material: Uint8Array): boolean {
    try {
      decodeUserEnvironmentDocument(material, stamp(), names);
      return true;
    } catch {
      return false;
    }
  }
  const undecodable: GitHubCredentialMutation = {
    kind: 'blocked',
    reason: 'denied',
  };
  const familyAuthority: VaultFamilyAuthority = {
    resolve: (purpose) => authority.resolve(purpose),
    clear: () => authority.clear(),
    set: async (input) =>
      decodable(input.material)
        ? afterWrite(await authority.set(input))
        : undecodable,
    importIfAbsent: async (input) =>
      decodable(input.material)
        ? afterWrite(await authority.importIfAbsent(input))
        : undecodable,
  };

  const injector: UserEnvironmentVault['injector'] = {
    async prime(signal): Promise<void> {
      signal?.throwIfAborted();
      primed = true;
      const failure = await step(
        async (): Promise<UserEnvironmentNotReadyReason | null> => {
          if (signal?.aborted) return null;
          const now = await read();
          if (servable() && now !== 'unreadable' && now.generation !== null)
            return null;
          await refresh();
          return servable() ? null : reason();
        },
        'unavailable',
      );
      signal?.throwIfAborted();
      if (failure !== null) throw new UserEnvironmentNotReadyError(failure);
    },
    inject: (request) =>
      serve((config) => userEnvironmentForInjection(config, request)),
    resolve: (request) =>
      serve((config): UserEnvironmentResolution => {
        const resolved = resolveEnvironmentForRuntime(config, request);
        return {
          environmentId: resolved.environmentId,
          applied: resolved.applied,
          publicApplied: resolved.publicApplied,
          secretApplied: resolved.secretApplied,
        };
      }),
    secretBindings: (request) =>
      serve((config) => userEnvironmentSecretBindings(config, request)),
    savedSecrets: () => serve(userEnvironmentSavedSecrets),
  };

  const executionSource: UserEnvironmentExecutionSource = {
    row,
    async values(signal): Promise<ReadonlyMap<string, string>> {
      signal.throwIfAborted();
      const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
      if (resolved.kind === 'available') {
        try {
          return userEnvironmentSecretValues(
            decodeUserEnvironmentDocument(resolved.material, stamp(), names),
          );
        } finally {
          resolved.material.fill(0);
        }
      }
      if ((await generation()) === null) return new Map();
      throw new Error('Environment secrets unavailable.');
    },
  };

  return {
    family: {
      row,
      authority: familyAuthority,
      legacyGeneration: options.legacyGeneration,
    },
    injector,
    executionSource,
  };
}
