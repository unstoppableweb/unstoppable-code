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
import { readGitHubPatSeed } from '../lib/github-pat-seed';
import { readLinearTokenSeed } from '../lib/linear-token-seed';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MODEL_GATEWAY_OWNED_CUSTODY } from '../lib/model-gateway-owned-custody';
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
import { getSecretStoragePolicy } from '../lib/secure-storage-policy';
import {
  LOCAL_MODEL_GATEWAY_FAMILY_ROW,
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

/** A stored credential and the generation of the exact ciphertext it was decrypted from. */
interface DaemonCredentialSeed {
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
const DESKTOP_CREDENTIAL_SEEDS: DesktopCredentialSeeds = Object.freeze([
  Object.freeze({ credentialKind: 'github.pat', read: readGitHubPatSeed }),
  Object.freeze({
    credentialKind: 'linear.apiToken',
    read: readLinearTokenSeed,
  }),
]);

/** A sealed family's read: its plaintext `key` and the generation of the bytes read. */
export type SealedFamilySeedRead =
  | {
      readonly kind: 'seed';
      readonly generation: string;
      /** The caller zeroes it. */
      readonly key: Uint8Array;
    }
  | { readonly kind: 'none' };

/** An unsealed family's read: the environments' or a gateway family's. */
type UnsealedFamilySeedRead = UserEnvironmentSeedRead | ModelGatewaySeedRead;

export type DesktopVaultFamilySeeds = readonly (
  | {
      readonly family: string;
      readonly sealed?: false;
      /** Read-only; sends only a `seed`, so a refusal keeps the legacy file authoritative. */
      readonly read: () => Promise<UnsealedFamilySeedRead>;
    }
  | {
      readonly family: string;
      /**
       * CAN-5865: sent only to a daemon that proved the spawn secret, and
       * only sealed to it; the plaintext key never reaches the wire.
       */
      readonly sealed: true;
      /** Read-only; the route zeroes `key`. */
      readonly read: () => Promise<SealedFamilySeedRead>;
    }
)[];

/** CAN-5865 q-11 route B: the Windows device key, read from Remote Control's files. */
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

/**
 * CAN-10549: sealed like the device key, so it joins only where main asks
 * a spawned daemon for its server proof: on Windows with the device key's
 * sender, on macOS and Linux with the workflow data keys' own (CAN-10604).
 */
const WORKFLOW_VAULT_KEY_SEED_ENABLED = asksSpawnServerProof(
  hostOperatingSystem(),
);

/**
 * CAN-10295: main's readers for families `core.vault.family.seed` serves,
 * one entry per active `wire.op: 'family'` row. The device key's mirror
 * joins only on Windows builds whose sender is on (CAN-5865); the workflow
 * data keys as {@link WORKFLOW_VAULT_KEY_SEED_ENABLED} says (CAN-10549).
 */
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
  // CAN-10598 (G-2b): unsealed, as G-1's generic seed takes them; only once
  // the daemon holds both families.
  ...(MODEL_GATEWAY_OWNED_CUSTODY
    ? [
        Object.freeze({
          family: MODEL_GATEWAY_FAMILY_ROW.family,
          read: readAccountModelGatewaySeed,
        }),
        Object.freeze({
          family: LOCAL_MODEL_GATEWAY_FAMILY_ROW.family,
          read: readDeviceModelGatewaySeed,
        }),
      ]
    : []),
]);

export interface DaemonCredentialClient {
  readonly signal: AbortSignal;
  readonly manifest: { has(kind: 'operations', name: string): boolean };
  /** CAN-5865: the daemon proved this launch's spawn secret; read as `=== true`. */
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

export interface DaemonCredentialSession {
  readonly signal: AbortSignal;
  readonly client: DaemonCredentialClient;
  readonly lease: { readonly state: string };
}
/** Observes established sessions only. Saving never attaches, reconnects or starts a daemon. */
export function createDaemonCredentialRoute(
  options: {
    /**
     * CAN-10232 / CAN-10238: main's existing credential per kind, or null
     * when there is none to copy. The row's `seed` decides what `ifAbsent` means.
     */
    readonly seeds?: DesktopCredentialSeeds;
    /** CAN-10295: main's copy per `core.vault.family.seed` family. */
    readonly familySeeds?: DesktopVaultFamilySeeds;
  } = {},
): {
  observe(session: DaemonCredentialSession): void;
  /** Seeds each kind, then each family, in the seed tables; never throws. */
  seed(): Promise<void>;
  /**
   * Re-seeds one family after main wrote its legacy file; never throws. A
   * write during an in-flight seed re-reads once afterwards. Other families
   * and kinds are not re-sent.
   */
  seedFamily(family: string): Promise<void>;
  /** An empty secret clears the kind's copy; never throws. */
  writeThrough(
    credentialKind: CoreIntegrationCredentialSetParams['credentialKind'],
    secret: string,
    expectedLegacyGeneration?: string,
  ): Promise<void>;
} {
  const sessions = new Set<DaemonCredentialSession>();
  const seeds = options.seeds ?? [];
  const familySeeds = options.familySeeds ?? [];
  /**
   * The first live session's client, or with `operation`, the first one
   * offered it: the family seed is the proven peer's only, and an ordinary
   * session stays active beside that peer after a handover. With `proven`,
   * only a client whose daemon proved the spawn secret (CAN-5865).
   */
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
        // A lease replaces its client in place; its getter can refuse during recovery.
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
      // A token-only connection cannot seed owned custody. Wait for the
      // proven peer that advertises the owned write before reading the file.
      const offer =
        credentialKind === 'linear.apiToken'
          ? 'core.integration.linear.credential.save'
          : undefined;
      if (!activeClient(offer)) return;
      const seed = await readSeed();
      const client = seed && activeClient(offer);
      if (!seed || !client) return;
      // Create-if-absent and fenced to this ciphertext: a re-save or clear
      // since the read changed the generation, so the daemon refuses this.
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
    } catch {
      // Best effort, like write-through; the next attach or reconnect retries.
    }
  }
  /**
   * CAN-5865: the client is re-read after the key is, and the key goes only
   * sealed to a daemon that proved the spawn secret. A relay can pass that
   * proof through, but it only ever carries the seal.
   */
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
      // Best effort; nothing is sent unsealed. The next attach retries. A
      // conflict never resolves by retrying, so it alone is logged: by code,
      // never the material or generation. It never blocks main.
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
    family: string,
    read: () => Promise<UnsealedFamilySeedRead>,
  ): Promise<void> {
    try {
      if (!activeClient(FAMILY_SEED)) return;
      const seed = await read();
      const client = seed.kind === 'seed' && activeClient(FAMILY_SEED);
      if (seed.kind !== 'seed' || !client) return;
      // Fenced to the bytes read: a save since then moved the generation,
      // so the daemon refuses this and that save's own seed follows.
      await client.instruction(
        FAMILY_SEED,
        {
          family,
          generation: seed.generation,
          material: seed.material,
          ifAbsent: true,
        },
        { signal: AbortSignal.timeout(2000) },
      );
    } catch {
      // Best effort; the next write, attach or reconnect retries.
    }
  }
  const familyRuns = new Map<string, { run: Promise<void>; again: boolean }>();
  function seedFamily(family: string): Promise<void> {
    const entry = familySeeds.find((candidate) => candidate.family === family);
    if (!entry) return Promise.resolve();
    const running = familyRuns.get(family);
    if (running) {
      running.again = true;
      return running.run;
    }
    const state = { run: Promise.resolve(), again: false };
    state.run = (async (): Promise<void> => {
      do {
        state.again = false;
        if (entry.sealed === true)
          await sendSealedFamily(entry.family, entry.read);
        else await sendFamily(entry.family, entry.read);
      } while (state.again);
    })().finally(() => {
      familyRuns.delete(family);
    });
    familyRuns.set(family, state);
    return state.run;
  }
  async function seedOnce(): Promise<void> {
    // Kinds seed one at a time and independently: one failure skips no other.
    for (const { credentialKind, read } of seeds)
      await seedKind(credentialKind, read);
    for (const { family } of familySeeds) await seedFamily(family);
  }
  function seed(): Promise<void> {
    if (seeding) {
      // An attach during a seed may be a different daemon: seed it too.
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
      // Deferred: the seed never runs inside, delays or fails session observation.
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
      } catch {
        // The legacy save already committed; generation fencing invalidates stale copies.
      }
    },
  };
}

export const daemonCredentialRoute = createDaemonCredentialRoute({
  seeds: DESKTOP_CREDENTIAL_SEEDS,
  familySeeds: DESKTOP_VAULT_FAMILY_SEEDS,
});
