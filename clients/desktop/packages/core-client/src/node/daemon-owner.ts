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

export type DaemonOwnerOrigin = 'spawn' | 'handover';

export interface DaemonOwnerCredential {
  rotate(): string;
  recordSpawn(daemon: { readonly pid: number }): void;
  candidate(): string;
  adoptCandidate(daemon: { readonly pid: number }): void;
  discardCandidate(): void;
  spawnedPid(): number | null;
  origin(): DaemonOwnerOrigin | null;
  prove(connectionId: string, dataRootHash: string): string;
  provePeer(connectionId: string, dataRootHash: string): string;
  peerProof(
    dataRootHash: string,
  ): ((connectionId: string) => string) | undefined;
  spawnServerIdentity(dataRootHash: string): CanopyServerIdentity | undefined;
}

const OWNER_SECRET_BYTES = 32;
const SERVER_CHALLENGE_BYTES = 32;

export function createDaemonOwnerCredential(): DaemonOwnerCredential {
  let secret: Buffer | null = null;
  let pid: number | null = null;
  let pending: Buffer | null = null;
  let origin: DaemonOwnerOrigin | null = null;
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
