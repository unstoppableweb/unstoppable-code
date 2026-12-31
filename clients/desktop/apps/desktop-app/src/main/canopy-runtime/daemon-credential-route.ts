import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  CoreIntegrationCredentialSetParams,
  CoreIntegrationCredentialClearParams,
  CoreIntegrationCredentialResult,
  VaultFamilySeedParams,
  VaultFamilySeedResult,
} from '@canopy/protocol/canopy-core';
import {
  CanopyClientError,
  type CanopyClientInstructionOptions,
} from '@canopy/core-client';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  readAccountProxyKeysSeed,
  type AccountProxyKeysSeedRead,
} from '../lib/account-proxy-credentials-persisted';
import { readGitHubPatSeed } from '../lib/github-pat-seed';
import { readLinearTokenSeed } from '../lib/linear-token-seed';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  readAccountModelGatewaySeed,
  readDeviceModelGatewaySeed,
  type ModelGatewaySeedRead,
} from '../lib/model-gateway-seed';
import { readWorkflowVaultKeySeed } from '../lib/workflow-vault-key-seed';
import {
  readUserEnvironmentSeed,
  type UserEnvironmentSeedRead,
} from '../lib/user-environment-persisted';
import { getDataDir } from '../lib/paths';
import {
  readMcpOAuthTokenSeed,
  type McpOAuthTokenSeedRead,
} from '../mcp/oauth-token-seed';
import {
  expectFirstMcpOAuthSeedAttempt,
  noteMcpOAuthSeedAttempted,
} from '../mcp/oauth-seed-attempt';
import { getSecretStoragePolicy } from '../lib/secure-storage-policy';
import {
  ACCOUNT_PROXY_KEYS_FAMILY_ROW,
  LOCAL_MODEL_GATEWAY_FAMILY_ROW,
  MCP_OAUTH_TOKENS_FAMILY_ROW,
  MODEL_GATEWAY_FAMILY_ROW,
  REMOTE_CONTROL_DEVICE_ID_FILE,
  REMOTE_CONTROL_DEVICE_KEY_FILE,
  REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW,
  WORKFLOW_VAULT_KEYS_FAMILY_ROW,
} from '@canopy/core-runtime/node/vault';
import {
  createDeviceKeySeedSource,
  REMOTE_CONTROL_DEVICE_ID_RECORD,
  WINDOWS_DEVICE_KEY_SEED,
  type DeviceKeySeedRead,
} from '../remote-control/remote-access-store';
import { asksSpawnServerProof } from './spawn-seed-server-proof';

interface DaemonCredentialSeed {
  readonly secret: string;
  readonly generation: string;
}

export type DesktopCredentialSeeds = readonly {
  readonly credentialKind: CoreIntegrationCredentialSetParams['credentialKind'];
  readonly read: () => Promise<DaemonCredentialSeed | null>;
}[];

const DESKTOP_CREDENTIAL_SEEDS: DesktopCredentialSeeds = Object.freeze([
  Object.freeze({ credentialKind: 'github.pat', read: readGitHubPatSeed }),
  Object.freeze({
    credentialKind: 'linear.apiToken',
    read: readLinearTokenSeed,
  }),
]);

export type SealedFamilySeedRead =
  | {
      readonly kind: 'seed';
      readonly generation: string;
      readonly key: Uint8Array;
    }
  | { readonly kind: 'none' };

type UnsealedFamilySeedRead =
  | UserEnvironmentSeedRead
  | ModelGatewaySeedRead
  | AccountProxyKeysSeedRead
  | McpOAuthTokenSeedRead;

const FAMILY_SEED_TIMEOUT_MS = 2000;

export interface FamilySeedBackoff {
  readonly firstMs: number;
  readonly maxMs: number;
  readonly attempts: number;
}

export interface UnsealedFamilySeed {
  readonly family: string;
  readonly sealed?: false;
  readonly read: () => Promise<UnsealedFamilySeedRead>;
  readonly timeoutMs?: number;
  readonly backoff?: FamilySeedBackoff;
}

export type DesktopVaultFamilySeeds = readonly (
  | UnsealedFamilySeed
  | {
      readonly family: string;
      readonly sealed: true;
      readonly read: () => Promise<SealedFamilySeedRead>;
    }
)[];

function readDeviceKeySeed(): Promise<DeviceKeySeedRead> {
  const dataDir = getDataDir();
  return createDeviceKeySeedSource({
    identityPath: join(dataDir, REMOTE_CONTROL_DEVICE_KEY_FILE),
    secretStorage: getSecretStoragePolicy(),
    deviceIdRecord: {
      enabled: REMOTE_CONTROL_DEVICE_ID_RECORD.enabled,
      path: join(dataDir, REMOTE_CONTROL_DEVICE_ID_FILE),
    },
  }).read();
}

const WORKFLOW_VAULT_KEY_SEED_ENABLED = asksSpawnServerProof(
  hostOperatingSystem(),
);

export const MCP_OAUTH_TOKENS_FAMILY_SEED: UnsealedFamilySeed = Object.freeze({
  family: MCP_OAUTH_TOKENS_FAMILY_ROW.family,
  read: (): Promise<McpOAuthTokenSeedRead> => readMcpOAuthTokenSeed(),
  timeoutMs: 10_000,
  backoff: Object.freeze({ firstMs: 2000, maxMs: 60_000, attempts: 8 }),
});

const DESKTOP_VAULT_FAMILY_SEEDS: DesktopVaultFamilySeeds = Object.freeze([
  Object.freeze({
    family: 'user-environment-secrets',
    read: readUserEnvironmentSeed,
  }),
  ...(WINDOWS_DEVICE_KEY_SEED.enabled
    ? [
        Object.freeze({
          family: REMOTE_CONTROL_DEVICE_KEY_MIRROR_FAMILY_ROW.family,
          sealed: true as const,
          read: readDeviceKeySeed,
        }),
      ]
    : []),
  ...(WORKFLOW_VAULT_KEY_SEED_ENABLED
    ? [
        Object.freeze({
          family: WORKFLOW_VAULT_KEYS_FAMILY_ROW.family,
          sealed: true as const,
          read: readWorkflowVaultKeySeed,
        }),
      ]
    : []),
  Object.freeze({
    family: MODEL_GATEWAY_FAMILY_ROW.family,
    read: readAccountModelGatewaySeed,
  }),
  Object.freeze({
    family: LOCAL_MODEL_GATEWAY_FAMILY_ROW.family,
    read: readDeviceModelGatewaySeed,
  }),
  MCP_OAUTH_TOKENS_FAMILY_SEED,
  Object.freeze({
    family: ACCOUNT_PROXY_KEYS_FAMILY_ROW.family,
    read: () => readAccountProxyKeysSeed(),
    backoff: Object.freeze({ firstMs: 2000, maxMs: 60_000, attempts: 8 }),
  }),
]);

export interface DaemonCredentialClient {
  readonly signal: AbortSignal;
  readonly manifest: { has(kind: 'operations', name: string): boolean };
  readonly serverProven?: boolean;
  sealForProvenServer?(
    family: string,
    generation: string,
    material: Uint8Array,
  ): Promise<string>;
  instruction(
    name: 'core.integration.credential.set',
    params: CoreIntegrationCredentialSetParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreIntegrationCredentialResult>;
  instruction(
    name: 'core.integration.credential.clear',
    params: CoreIntegrationCredentialClearParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<CoreIntegrationCredentialResult>;
  instruction(
    name: 'core.vault.family.seed',
    params: VaultFamilySeedParams,
    options?: CanopyClientInstructionOptions,
  ): Promise<VaultFamilySeedResult>;
}
const FAMILY_SEED = 'core.vault.family.seed';
const FAMILY_CONFLICT = 'core.vault.family.conflict';
const FAMILY_STORAGE_UNAVAILABLE = 'core.vault.family.storageUnavailable';

export interface DaemonCredentialSession {
  readonly signal: AbortSignal;
  readonly client: DaemonCredentialClient;
  readonly lease: { readonly state: string };
}
export function createDaemonCredentialRoute(
  options: {
    readonly seeds?: DesktopCredentialSeeds;
    readonly familySeeds?: DesktopVaultFamilySeeds;
    readonly onFamilyAttempted?: (family: string) => void;
  } = {},
): {
  observe(session: DaemonCredentialSession): void;
  seed(): Promise<void>;
  seedFamily(family: string): Promise<void>;
  writeThrough(
    credentialKind: CoreIntegrationCredentialSetParams['credentialKind'],
    secret: string,
    expectedLegacyGeneration?: string,
  ): Promise<void>;
} {
  const sessions = new Set<DaemonCredentialSession>();
  const seeds = options.seeds ?? [];
  const familySeeds = options.familySeeds ?? [];
  function activeClient(
    operation?: string,
    proven = false,
  ): DaemonCredentialClient | null {
    for (const session of sessions) {
      const state = session.lease.state;
      if (
        session.signal.aborted ||
        state === 'released' ||
        state === 'failed'
      ) {
        sessions.delete(session);
        continue;
      }
      if (state !== 'active') continue;
      let client: DaemonCredentialClient;
      let offered = true;
      try {
        client = session.client;
        if (operation) offered = client.manifest.has('operations', operation);
        if (proven) offered &&= client.serverProven === true;
      } catch {
        continue;
      }
      if (offered && !client.signal.aborted) return client;
    }
    return null;
  }
  let seeding: Promise<void> | null = null;
  let seedAgain = false;
  async function seedKind(
    credentialKind: CoreIntegrationCredentialSetParams['credentialKind'],
    readSeed: () => Promise<DaemonCredentialSeed | null>,
  ): Promise<void> {
    try {
      const offer =
        credentialKind === 'linear.apiToken'
          ? 'core.integration.linear.credential.save'
          : undefined;
      if (!activeClient(offer)) return;
      const seed = await readSeed();
      const client = seed && activeClient(offer);
      if (!seed || !client) return;
      await client.instruction(
        'core.integration.credential.set',
        {
          credentialKind,
          secret: seed.secret,
          expectedLegacyGeneration: seed.generation,
          ifAbsent: true,
        },
        {
          signal: AbortSignal.timeout(2000),
          metadata: { idempotencyKey: randomUUID() },
        },
      );
    } catch {}
  }
  async function sendSealedFamily(
    family: string,
    read: () => Promise<SealedFamilySeedRead>,
  ): Promise<void> {
    let key: Uint8Array | null = null;
    try {
      if (!activeClient(FAMILY_SEED, true)) return;
      const seed = await read();
      if (seed.kind !== 'seed') return;
      key = seed.key;
      const client = activeClient(FAMILY_SEED, true);
      if (!client?.sealForProvenServer) return;
      const material = await client.sealForProvenServer(
        family,
        seed.generation,
        key,
      );
      await client.instruction(
        FAMILY_SEED,
        { family, generation: seed.generation, material, ifAbsent: true },
        { signal: AbortSignal.timeout(2000) },
      );
    } catch (error) {
      if (
        error instanceof CanopyClientError &&
        error.payload.code === FAMILY_CONFLICT
      )
        logMainProcessWarn('[daemon-credential-route] family seed conflict', {
          family,
          code: FAMILY_CONFLICT,
        });
    } finally {
      key?.fill(0);
    }
  }
  async function sendFamily(
    entry: UnsealedFamilySeed,
    attempted: { value: boolean },
  ): Promise<boolean> {
    try {
      if (!activeClient(FAMILY_SEED)) return false;
      attempted.value = true;
      const seed = await entry.read();
      if (seed.kind === 'refused') {
        if (seed.reason === 'retryable') return true;
        logMainProcessWarn('[daemon-credential-route] family seed not read', {
          family: entry.family,
          reason: seed.reason,
        });
        return false;
      }
      const client = seed.kind === 'seed' && activeClient(FAMILY_SEED);
      if (seed.kind !== 'seed' || !client) return false;
      await client.instruction(
        FAMILY_SEED,
        {
          family: entry.family,
          generation: seed.generation,
          material: seed.material,
          ifAbsent: true,
        },
        {
          signal: AbortSignal.timeout(
            entry.timeoutMs ?? FAMILY_SEED_TIMEOUT_MS,
          ),
        },
      );
    } catch (error) {
      return (
        error instanceof CanopyClientError &&
        error.payload.code === FAMILY_STORAGE_UNAVAILABLE
      );
    }
    return false;
  }
  const familyRuns = new Map<string, { run: Promise<void>; again: boolean }>();
  const backoffs = new Map<
    string,
    { attempt: number; timer: ReturnType<typeof setTimeout> | undefined }
  >();
  function stopBackoff(family: string): void {
    clearTimeout(backoffs.get(family)?.timer);
    backoffs.delete(family);
  }
  function scheduleBackoff(family: string, backoff: FamilySeedBackoff): void {
    const state = backoffs.get(family) ?? { attempt: 0, timer: undefined };
    if (state.attempt >= backoff.attempts) {
      stopBackoff(family);
      return;
    }
    const delay = Math.min(backoff.firstMs * 2 ** state.attempt, backoff.maxMs);
    state.attempt += 1;
    const timer = setTimeout(() => {
      state.timer = undefined;
      void runFamily(family, true);
    }, delay);
    timer.unref?.();
    state.timer = timer;
    backoffs.set(family, state);
  }
  function runFamily(family: string, retry: boolean): Promise<void> {
    const entry = familySeeds.find((candidate) => candidate.family === family);
    if (!entry) return Promise.resolve();
    if (!retry) stopBackoff(family);
    const running = familyRuns.get(family);
    if (running) {
      running.again = true;
      return running.run;
    }
    const state = { run: Promise.resolve(), again: false };
    state.run = (async (): Promise<void> => {
      let retryable = false;
      const attempted = { value: false };
      try {
        do {
          state.again = false;
          if (entry.sealed === true)
            await sendSealedFamily(entry.family, entry.read);
          else retryable = await sendFamily(entry, attempted);
        } while (state.again);
      } finally {
        familyRuns.delete(family);
      }
      if (attempted.value) options.onFamilyAttempted?.(family);
      if (entry.sealed !== true && entry.backoff && retryable)
        scheduleBackoff(family, entry.backoff);
      else stopBackoff(family);
    })();
    familyRuns.set(family, state);
    return state.run;
  }
  function seedFamily(family: string): Promise<void> {
    return runFamily(family, false);
  }
  async function seedOnce(): Promise<void> {
    for (const { credentialKind, read } of seeds)
      await seedKind(credentialKind, read);
    for (const { family } of familySeeds) await seedFamily(family);
  }
  function seed(): Promise<void> {
    if (seeding) {
      seedAgain = true;
      return seeding;
    }
    const run = (async (): Promise<void> => {
      do {
        seedAgain = false;
        await seedOnce();
      } while (seedAgain);
    })().finally(() => {
      seeding = null;
    });
    seeding = run;
    return run;
  }
  return {
    observe(session): void {
      if (sessions.has(session) || session.signal.aborted) return;
      sessions.add(session);
      session.signal.addEventListener('abort', () => sessions.delete(session), {
        once: true,
      });
      queueMicrotask(() => void seed());
    },
    seed,
    seedFamily,
    async writeThrough(
      credentialKind,
      secret,
      expectedLegacyGeneration,
    ): Promise<void> {
      try {
        const client = activeClient();
        if (!client) return;
        const options = { signal: AbortSignal.timeout(2000) };
        if (secret) {
          if (!expectedLegacyGeneration) return;
          await client.instruction(
            'core.integration.credential.set',
            { credentialKind, secret, expectedLegacyGeneration },
            { ...options, metadata: { idempotencyKey: randomUUID() } },
          );
        } else {
          await client.instruction(
            'core.integration.credential.clear',
            { credentialKind },
            options,
          );
        }
      } catch {}
    },
  };
}

expectFirstMcpOAuthSeedAttempt();

export const daemonCredentialRoute = createDaemonCredentialRoute({
  seeds: DESKTOP_CREDENTIAL_SEEDS,
  familySeeds: DESKTOP_VAULT_FAMILY_SEEDS,
  onFamilyAttempted: (family) => {
    if (family === MCP_OAUTH_TOKENS_FAMILY_SEED.family)
      noteMcpOAuthSeedAttempted();
  },
});
