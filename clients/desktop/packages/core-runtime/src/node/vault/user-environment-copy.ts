import type { ExecutionSecretBinding } from '@canopy/protocol/canopy-core';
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
  userEnvironmentSecretBindings,
  userEnvironmentSecretValues,
} from './user-environment-document';

export type UserEnvironmentRuntime = EnvironmentRuntime;
export type UserEnvironmentRequest = Readonly<ResolveEnvironmentRequest>;
export interface UserEnvironmentResolution {
  readonly environmentId: string | null;
  readonly applied: Readonly<Record<string, string>>;
  readonly publicApplied: Readonly<Record<string, string>>;
  readonly secretApplied: Readonly<Record<string, string>>;
}

/**
 * `priming`: no verified copy yet; `stale`: main's file moved past the held
 * copy and its write-through hasn't committed; `unavailable`: the file or
 * the vault copy can't be read.
 */
export type UserEnvironmentNotReadyReason = 'priming' | 'unavailable' | 'stale';

/** Fixed message and a reason code; never a value, key, path or generation. */
export class UserEnvironmentNotReadyError extends Error {
  readonly reason: UserEnvironmentNotReadyReason;
  constructor(reason: UserEnvironmentNotReadyReason) {
    super('The environments are not ready.');
    this.name = 'UserEnvironmentNotReadyError';
    this.reason = reason;
  }
}

/**
 * The user's environments for daemon-composed launches (CAN-10295), served
 * from the vault family's decoded copy. A separate layer from core-platform's
 * `UserEnvironmentPort` (the login shell's PATH and locale): a child starts
 * from that child environment, and these per-launch values go on top.
 *
 * The sync calls read memory only: they serve the copy whose generation
 * equals the file's last reading, else throw
 * {@link UserEnvironmentNotReadyError}, never an empty environment. Only
 * `prime()` reads the file, so callers await it before each launch.
 */
export interface UserEnvironmentInjectorPort {
  /** Reads the file's generation once; resolves once the copy matches it, after at most one refresh (always one without a file); else rejects NotReady. */
  prime(signal?: AbortSignal): Promise<void>;
  /** Main's `getUserEnvironmentForInjection` (default `{runtime:'canopy'}`). */
  inject(request?: UserEnvironmentRequest): Record<string, string>;
  /** The resolved environment, for the Codex profile. */
  resolve(request: UserEnvironmentRequest): UserEnvironmentResolution;
  /** Main's environment bindings: stored-secret references only, never values. */
  secretBindings(
    request: UserEnvironmentRequest,
  ): readonly ExecutionSecretBinding[];
}

/** The `stored-secret` `environment` source of the daemon's execution reader. */
export interface UserEnvironmentExecutionSource {
  readonly row: DaemonVaultFamilyRow;
  /** Every secret value by reference, read per call and never cached. */
  values(signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
}

export interface UserEnvironmentVault {
  /** The seed family; its authority starts a refresh after each committed write. */
  readonly family: IntegrationCredentialFamily;
  readonly injector: UserEnvironmentInjectorPort;
  readonly executionSource: UserEnvironmentExecutionSource;
}

/** The file's generation as last read (null: no file), or unreadable. */
type Observation = { readonly generation: string | null } | 'unreadable';

/**
 * Composes the `user-environment-secrets` family: the seed family, the
 * injector over a decoded copy held in memory, and the by-reference source.
 * Nothing here logs, and no value leaves except through the port's results.
 */
export function createUserEnvironmentVault(options: {
  readonly authority: VaultFamilyAuthority;
  readonly identity: GitHubCredentialIdentity;
  /** The generation of `<secure>/environments.json`; null without the file. */
  readonly legacyGeneration: (
    source: GitHubCredentialIdentity,
  ) => Promise<string | null>;
  /** Only ids and values are served, so these never leave the copy. */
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
  // Every file read and every change to `held` or `observed` runs as one step
  // of this queue, so readings apply in the order they happen and each prime
  // judges the state its own reads left.
  let tail: Promise<unknown> = Promise.resolve();
  let refreshQueued = false;

  /** Never rejects. */
  function step<T>(run: () => Promise<T>, fallback: T): Promise<T> {
    const next = tail.then(run).then(
      (value) => value,
      () => fallback,
    );
    tail = next;
    return next;
  }
  /** Records one reading; a copy of another generation is dropped so a rotated secret doesn't stay in memory. */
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

  /**
   * Reads the vault copy, then the file. The copy is labeled with the
   * generation the authority bound it to, never a reading here: the file can
   * go A→B→A around the resolve. The resolve runs without a file too, so the
   * authority deletes the copy it no longer binds.
   */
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
      // A reason code only: no cause is kept and nothing is rethrown.
      failure = 'unavailable';
    }
    const now = await read();
    if (now === 'unreadable') {
      lastFailure = 'unavailable';
    } else if (now.generation === null) {
      // No file: main serves its default config.
      held = { generation: null, config: defaultConfig() };
      lastFailure = null;
    } else if (fresh !== null && fresh.generation === now.generation) {
      held = fresh;
      lastFailure = null;
    } else {
      lastFailure = failure;
    }
  }

  /** Memory only: never reads the file and never starts a refresh. */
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

  /** Once primed, each commit refreshes; a refresh queued but not started already covers it. */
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
  /**
   * The family's one write admission: only a document the copy can decode
   * may claim a generation, else a later valid seed there is `unchanged`.
   */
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

  const injector: UserEnvironmentInjectorPort = {
    async prime(signal): Promise<void> {
      signal?.throwIfAborted();
      primed = true;
      const failure = await step(
        async (): Promise<UserEnvironmentNotReadyReason | null> => {
          if (signal?.aborted) return null;
          const now = await read();
          // Without a file nothing is converged: a deletion racing the last
          // check can leave a copy, and only the authority's resolve deletes it.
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
  };

  const executionSource: UserEnvironmentExecutionSource = {
    row,
    async values(signal): Promise<ReadonlyMap<string, string>> {
      signal.throwIfAborted();
      // Resolved without a file too, so the authority deletes the copy it no
      // longer binds.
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
      // No file: main serves its default config, so every reference is missing.
      if ((await generation()) === null) return new Map();
      // An unseeded or stale copy says nothing about whether a secret exists.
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
