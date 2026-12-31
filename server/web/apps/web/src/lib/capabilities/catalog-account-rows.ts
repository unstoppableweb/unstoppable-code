import {
  accountMcpAccountName,
  resolveAccountMcpRef,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';

export type CatalogAccountConnection = Pick<
  AccountMcpConnection,
  'id' | 'serverKey' | 'configId' | 'label' | 'isDefault'
> & {
  readonly kind: string;
};

export interface CatalogAccountBase {
  readonly serverId: string;
  readonly configId: string;
  readonly entryName: string;
}

export interface CatalogAccountRowPlan {
  readonly renames: readonly {
    readonly index: number;
    readonly configName: string;
    readonly entryName: string;
  }[];
  readonly added: readonly {
    readonly index: number;
    readonly configId: string;
    readonly configName: string;
    readonly entryName: string;
  }[];
}

export function planCatalogAccountRows(
  bases: readonly CatalogAccountBase[],
  connections: readonly CatalogAccountConnection[],
): CatalogAccountRowPlan {
  const curated = connections.filter((row) => row.kind === 'CURATED');
  const renames: CatalogAccountRowPlan['renames'][number][] = [];
  const added: CatalogAccountRowPlan['added'][number][] = [];
  bases.forEach((base, index) => {
    const accounts = curated.filter((row) => row.serverKey === base.serverId);
    if (accounts.length < 2) return;
    const reached = resolveAccountMcpRef(accounts, {
      serverId: base.serverId,
      configId: base.configId,
    });
    const aliased = reached !== undefined && reached.configId !== base.configId;
    if (reached) {
      const accountName = accountMcpAccountName(reached);
      renames.push({
        index,
        configName: accountName,
        entryName: aliased
          ? `${base.entryName} (default account)`
          : `${base.entryName} (${accountName})`,
      });
    }
    for (const account of accounts) {
      if (account.id === reached?.id && !aliased) continue;
      const accountName = accountMcpAccountName(account);
      added.push({
        index,
        configId: account.configId,
        configName: accountName,
        entryName: `${base.entryName} (${accountName})`,
      });
    }
  });
  return { renames, added };
}
