import { Buffer } from 'node:buffer';
import type {
  ExecutionSecretRead,
  ExecutionSecretReader,
} from '../execution-secrets/types';
import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type DaemonVaultFamily,
  type DaemonVaultFamilyRow,
} from './families';
import type { VaultFamilyAuthority } from './github-credential-authority';

/** Which family holds each integration token. */
const INTEGRATION_TOKEN_FAMILIES = Object.freeze({
  'github-pat': 'github-pat',
  linear: 'linear-token',
} as const satisfies Record<string, DaemonVaultFamily>);

export interface VaultFamilyExecutionSource {
  readonly row: DaemonVaultFamilyRow;
  readonly authority: VaultFamilyAuthority;
}

/**
 * The daemon's in-process `ExecutionSecretReader` over vault family copies
 * (CAN-10238, r6 §7.1 part 1), for consumers Lane 3 or Lane 5 hosts in the
 * daemon. Nothing crosses the wire. Every read goes through the family's
 * authority, so a mirror copy is fence- and generation-checked per read, as
 * the PAT's resolve is. A family serves only while its row is active and
 * lists {@link VAULT_FAMILY_EXECUTION_PURPOSE}; any other source, and every
 * `agent.chat` secret (q-7), is `unsupported`. A blocked copy throws, which
 * the grants report as unavailable; values are never cached across reads.
 */
export function createVaultFamilyExecutionSecretReader(options: {
  readonly families: readonly VaultFamilyExecutionSource[];
}): ExecutionSecretReader {
  const families = new Map<DaemonVaultFamily, VaultFamilyAuthority>();
  for (const { row, authority } of options.families)
    if (
      row.state === 'active' &&
      row.readPurposes.includes(VAULT_FAMILY_EXECUTION_PURPOSE)
    )
      families.set(row.family, authority);
  async function readFamily(
    authority: VaultFamilyAuthority,
  ): Promise<ExecutionSecretRead> {
    const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
    if (resolved.kind === 'absent') return { status: 'missing' };
    if (resolved.kind === 'blocked')
      throw new Error('Execution secret unavailable.');
    try {
      return {
        status: 'ok',
        value: Buffer.from(resolved.material).toString('utf8'),
      };
    } finally {
      resolved.material.fill(0);
    }
  }
  return {
    read: async (bindings, signal): Promise<readonly ExecutionSecretRead[]> => {
      // One resolve per family per read, like main's reader; never kept after.
      const reads = new Map<DaemonVaultFamily, Promise<ExecutionSecretRead>>();
      const results: ExecutionSecretRead[] = [];
      for (const { source } of bindings) {
        signal.throwIfAborted();
        if (source.kind !== 'integration-token') {
          results.push({ status: 'unsupported' });
          continue;
        }
        const family = INTEGRATION_TOKEN_FAMILIES[source.provider];
        const authority = families.get(family);
        if (!authority) {
          results.push({ status: 'unsupported' });
          continue;
        }
        let read = reads.get(family);
        if (!read) {
          read = readFamily(authority);
          reads.set(family, read);
        }
        results.push(await read);
      }
      return results;
    },
  };
}
