import {
  VAULT_FAMILY_EXECUTION_PURPOSE,
  type DaemonVaultFamilyRow,
} from './families';
import {
  createVaultFamilyAuthority,
  type GitHubCredentialIdentity,
  type VaultFamilyAuthorityOptions,
} from './github-credential-authority';
import {
  decodeMcpServerSecretsDocument,
  encodeMcpServerSecretsDocument,
  type McpServerSecretsDocument,
  type McpServerSecretsStore,
} from './mcp-server-secrets-document';
import { VAULT_FAMILY_OWNED_PUT_GENERATION } from './repository/family-custody';

/** A document over the row's bound: nothing is written, and the plaintext stays. */
export class McpServerSecretsOverflowError extends Error {
  constructor() {
    super('MCP server secrets exceed the vault document bound.');
    this.name = 'McpServerSecretsOverflowError';
  }
}

export type McpServerSecretsVaultOptions = Pick<
  VaultFamilyAuthorityOptions,
  'repository' | 'probeKeyIfDue' | 'writer'
> &
  Required<Pick<VaultFamilyAuthorityOptions, 'journal'>> & {
    readonly row: DaemonVaultFamilyRow;
    readonly identity: GitHubCredentialIdentity;
  };

/**
 * CAN-10581 M-1b: the `mcp-server` owned family's document over its family
 * authority. No legacy file binds it: every write is the daemon's own save,
 * bound with the owned-put generation, as the gateway custody's put is
 * (CAN-10610), and its custody journal commits with the put. A document over
 * `row.maxBytes` is refused before the vault is touched (fail closed), its
 * encoding stopped at the bound.
 * Failures carry fixed messages only, never a value.
 */
export function createMcpServerSecretsVault(
  options: McpServerSecretsVaultOptions,
): McpServerSecretsStore {
  const { row } = options;
  const identity = Object.freeze({
    brandId: options.identity.brandId,
    build: options.identity.build,
  });
  const authority = createVaultFamilyAuthority({
    row,
    identity,
    repository: options.repository,
    probeKeyIfDue: options.probeKeyIfDue,
    writer: options.writer,
    journal: options.journal,
    legacyGeneration: () => Promise.resolve(VAULT_FAMILY_OWNED_PUT_GENERATION),
  });
  return {
    maxBytes: row.maxBytes,
    read: async (): Promise<McpServerSecretsDocument | null> => {
      const resolved = await authority.resolve(VAULT_FAMILY_EXECUTION_PURPOSE);
      if (resolved.kind === 'absent') return null;
      if (resolved.kind === 'blocked')
        throw new Error('MCP server secrets are unavailable.');
      try {
        return decodeMcpServerSecretsDocument(resolved.material);
      } finally {
        resolved.material.fill(0);
      }
    },
    write: async (document): Promise<void> => {
      const material = encodeMcpServerSecretsDocument(document, row.maxBytes);
      if (material === undefined) throw new McpServerSecretsOverflowError();
      try {
        const result = await authority.set({
          source: identity,
          legacyGeneration: VAULT_FAMILY_OWNED_PUT_GENERATION,
          material,
        });
        if (result.kind !== 'committed' && result.kind !== 'unchanged')
          throw new Error('MCP server secrets could not be written.');
      } finally {
        material.fill(0);
      }
    },
  };
}
