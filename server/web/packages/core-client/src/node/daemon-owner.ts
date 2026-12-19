import type { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import {
  canopyOwnerProofMatches,
  createCanopyDaemonServerProof,
  createCanopyDesktopPeerProof,
  createCanopyOwnerProof,
  deriveVaultSeedKey,
  sealVaultFamilySeed,
} from '@canopy/core-transport';
import type { CanopyServerIdentity } from '../types';

/** Where the current secret came from: a spawn's handoff or a CAN-6986 takeover. */
export type DaemonOwnerOrigin = 'spawn' | 'handover';

/**
 * The daemon owner credential a launcher holds (CAN-5771): one fresh secret
 * per spawn, handed to that daemon on stdin, never stored or sent. Only
 * Electron main creates one.
 */
export interface DaemonOwnerCredential {
  /** A new secret for the next spawn, as 64 lowercase hex; the previous one is zero-filled. */
  rotate(): string;
  /** The spawn the current secret went to. */
  recordSpawn(daemon: { readonly pid: number }): void;
  /**
   * CAN-6986: a takeover's secret, as 64 lowercase hex, kept apart from the
   * current one until `adoptCandidate`. Repeated calls return the same
   * candidate until it is adopted or discarded, so a claim whose reply was
   * lost is retried with the secret the daemon may already hold.
   */
  candidate(): string;
  /** The candidate becomes the current secret for `daemon`; the previous one is zero-filled. */
  adoptCandidate(daemon: { readonly pid: number }): void;
  /** Zero-fills a candidate the daemon refused; the current secret is kept. */
  discardCandidate(): void;
  /** The pid of the last recorded spawn, or null. */
  spawnedPid(): number | null;
  /**
   * CAN-5865 L10: `spawn` after `rotate`, `handover` after `adoptCandidate`,
   * null before either. `spawnedPid` can't tell them apart: an adopted
   * daemon's pid is recorded too.
   */
  origin(): DaemonOwnerOrigin | null;
  /** `createCanopyOwnerProof` with the current secret; throws when there is none. */
  prove(connectionId: string, dataRootHash: string): string;
  /** `createCanopyDesktopPeerProof` with the current secret; throws when there is none. */
  provePeer(connectionId: string, dataRootHash: string): string;
  /**
   * The desktop peer proof for this launch's ordinary connections, only once
   * a spawn was recorded: a launch that attached sends none.
   */
  peerProof(
    dataRootHash: string,
  ): ((connectionId: string) => string) | undefined;
  /**
   * CAN-5865 L10: the spawn secret's server identity for this launch's
   * ordinary connections, only while the secret is a recorded spawn's: none
   * after a takeover, so a reopened desktop never seals. Its members throw
   * once the secret rotates, is replaced or is gone.
   */
  spawnServerIdentity(dataRootHash: string): CanopyServerIdentity | undefined;
}

const OWNER_SECRET_BYTES = 32;
const SERVER_CHALLENGE_BYTES = 32;

export function createDaemonOwnerCredential(): DaemonOwnerCredential {
  let secret: Buffer | null = null;
  let pid: number | null = null;
  let pending: Buffer | null = null;
  let origin: DaemonOwnerOrigin | null = null;
  // Moves whenever the current secret is replaced, retiring captured identities.
  let token = 0;
  const credential = {
    rotate(): string {
      pending?.fill(0);
      pending = null;
      secret?.fill(0);
      secret = randomBytes(OWNER_SECRET_BYTES);
      pid = null;
      origin = 'spawn';
      token += 1;
      return secret.toString('hex');
    },
    recordSpawn(daemon: { readonly pid: number }): void {
      pid = daemon.pid;
    },
    spawnedPid(): number | null {
      return pid;
    },
    origin(): DaemonOwnerOrigin | null {
      return origin;
    },
    candidate(): string {
      pending ??= randomBytes(OWNER_SECRET_BYTES);
      return pending.toString('hex');
    },
    adoptCandidate(daemon: { readonly pid: number }): void {
      if (!pending) throw new Error('No daemon owner candidate was created.');
      secret?.fill(0);
      secret = pending;
      pending = null;
      pid = daemon.pid;
      origin = 'handover';
      token += 1;
    },
    discardCandidate(): void {
      pending?.fill(0);
      pending = null;
    },
    prove(connectionId: string, dataRootHash: string): string {
      if (!secret) throw new Error('No daemon owner secret was created.');
      return createCanopyOwnerProof(secret, connectionId, dataRootHash);
    },
    provePeer(connectionId: string, dataRootHash: string): string {
      if (!secret) throw new Error('No daemon owner secret was created.');
      return createCanopyDesktopPeerProof(secret, connectionId, dataRootHash);
    },
    peerProof(
      dataRootHash: string,
    ): ((connectionId: string) => string) | undefined {
      return pid === null
        ? undefined
        : (connectionId): string => {
            if (!secret) throw new Error('No daemon owner secret was created.');
            return createCanopyDesktopPeerProof(
              secret,
              connectionId,
              dataRootHash,
            );
          };
    },
    spawnServerIdentity(
      dataRootHash: string,
    ): CanopyServerIdentity | undefined {
      if (origin !== 'spawn' || pid === null) return undefined;
      const issued = token;
      const spawnSecret = (): Buffer => {
        if (token !== issued || !secret)
          throw new Error('The daemon spawn secret is no longer current.');
        return secret;
      };
      return {
        challenge(): string {
          spawnSecret();
          return randomBytes(SERVER_CHALLENGE_BYTES).toString('base64url');
        },
        verify(
          connectionId: string,
          challenge: string,
          proof: string,
        ): boolean {
          return canopyOwnerProofMatches(
            createCanopyDaemonServerProof(
              spawnSecret(),
              connectionId,
              dataRootHash,
              challenge,
            ),
            proof,
          );
        },
        async seal(
          family: string,
          generation: string,
          material: Uint8Array,
        ): Promise<string> {
          const key = await deriveVaultSeedKey(
            spawnSecret(),
            dataRootHash,
            family,
          );
          try {
            // A rotation or takeover during the derivation retires this seal too.
            spawnSecret();
            return sealVaultFamilySeed({ key, family, generation, material });
          } finally {
            key.fill(0);
          }
        },
      };
    },
    toJSON(): never {
      throw new Error('A daemon owner credential is not serializable.');
    },
    [Symbol.for('nodejs.util.inspect.custom')](): string {
      return '[DaemonOwnerCredential]';
    },
  };
  return credential;
}
