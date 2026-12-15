import { randomUUID } from 'node:crypto';
import type {
  CoreIntegrationCredentialSetParams,
  CoreIntegrationCredentialClearParams,
  CoreIntegrationCredentialResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyClientInstructionOptions } from '@canopy/core-client';
import { readGitHubPatSeed } from '../lib/github-pat-seed';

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
/** The stored PAT and the generation of the exact ciphertext it was decrypted from. */
export interface DaemonCredentialSeed {
  readonly secret: string;
  readonly generation: string;
}

/** Observes established sessions only. Saving never attaches, reconnects or starts a daemon. */
export function createDaemonCredentialRoute(
  options: {
    /** CAN-10232: main's existing PAT, or null when there is none to copy. */
    readonly readSeed?: () => Promise<DaemonCredentialSeed | null>;
  } = {},
): {
  observe(session: DaemonCredentialSession): void;
  /** Copies main's PAT if the daemon has no current copy; never throws. */
  seed(): Promise<void>;
  writeThrough(
    secret: string,
    expectedLegacyGeneration?: string,
  ): Promise<void>;
} {
  const sessions = new Set<DaemonCredentialSession>();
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
  async function seedOnce(): Promise<void> {
    try {
      if (!options.readSeed || !activeClient()) return;
      const seed = await options.readSeed();
      const client = seed && activeClient();
      if (!seed || !client) return;
      // Create-if-absent and fenced to this ciphertext: a re-save or clear
      // since the read changed the generation, so the daemon refuses this.
      await client.instruction(
        'core.integration.credential.set',
        {
          credentialKind: 'github.pat',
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
    async writeThrough(secret, expectedLegacyGeneration): Promise<void> {
      try {
        const client = activeClient();
        if (!client) return;
        const options = { signal: AbortSignal.timeout(2000) };
        if (secret) {
          if (!expectedLegacyGeneration) return;
          await client.instruction(
            'core.integration.credential.set',
            {
              credentialKind: 'github.pat',
              secret,
              expectedLegacyGeneration,
            },
            { ...options, metadata: { idempotencyKey: randomUUID() } },
          );
        } else {
          await client.instruction(
            'core.integration.credential.clear',
            { credentialKind: 'github.pat' },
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
  readSeed: readGitHubPatSeed,
});
