import { randomUUID } from 'node:crypto';
import type {
  CoreIntegrationCredentialSetParams,
  CoreIntegrationCredentialClearParams,
  CoreIntegrationCredentialResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyClientInstructionOptions } from '@canopy/core-client';
import {
  DESKTOP_CREDENTIAL_SEEDS,
  type DaemonCredentialSeed,
  type DesktopCredentialSeeds,
} from '../lib/credential-seeds';

export interface DaemonCredentialClient {
  readonly signal: AbortSignal;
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
}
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
  } = {},
): {
  observe(session: DaemonCredentialSession): void;
  /** Seeds each kind in the seed table into the daemon; never throws. */
  seed(): Promise<void>;
  /** An empty secret clears the kind's copy; never throws. */
  writeThrough(
    credentialKind: CoreIntegrationCredentialSetParams['credentialKind'],
    secret: string,
    expectedLegacyGeneration?: string,
  ): Promise<void>;
} {
  const sessions = new Set<DaemonCredentialSession>();
  const seeds = options.seeds ?? [];
  function activeClient(): DaemonCredentialClient | null {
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
      try {
        // A lease replaces its client in place; its getter can refuse during recovery.
        client = session.client;
      } catch {
        continue;
      }
      if (!client.signal.aborted) return client;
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
      if (!activeClient()) return;
      const seed = await readSeed();
      const client = seed && activeClient();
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
  async function seedOnce(): Promise<void> {
    // Kinds seed one at a time and independently: one failure skips no other.
    for (const { credentialKind, read } of seeds)
      await seedKind(credentialKind, read);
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
});
