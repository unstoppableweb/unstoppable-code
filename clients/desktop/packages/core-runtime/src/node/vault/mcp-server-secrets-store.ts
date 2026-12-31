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
