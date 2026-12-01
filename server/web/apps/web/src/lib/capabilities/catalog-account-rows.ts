import {
  accountMcpAccountName,
  resolveAccountMcpRef,
  type AccountMcpConnection,
} from '@canopy/protocol/mcp-servers';

/** The fields of a hosted connection the plan reads. */
export type CatalogAccountConnection = Pick<
  AccountMcpConnection,
  'id' | 'serverKey' | 'configId' | 'label' | 'isDefault'
> & {
  /** Desktop reach-back rows are never accounts of a curated connector. */
  readonly kind: string;
};

/** One curated catalog row before account rows are added. */
export interface CatalogAccountBase {
  readonly serverId: string;
  readonly configId: string;
  /** The entry's display name, such as `Slack`. */
  readonly entryName: string;
}

/** How one curated row changes once the person holds several accounts. */
export interface CatalogAccountRowPlan {
  /** The base row's new account name and entry name. */
  readonly renames: readonly {
    readonly index: number;
    readonly configName: string;
    readonly entryName: string;
  }[];
  /** Rows to add, each copying the base row at `index`. */
  readonly added: readonly {
    readonly index: number;
    readonly configId: string;
    readonly configName: string;
    readonly entryName: string;
  }[];
}

/**
 * The catalog rows for several accounts of one curated connector (CAN-6226):
 * the connector's row names the account it reaches, and every other account
 * lists as its own row, picked by its exact config (an `acct-*` ref reaches
 * only it). When the row's own config is gone and the default account
 * answers for it, the row is an alias: it reads "default account", and that
 * account also lists under its exact config so a ref naming it resolves. A
 * connector with one account is left as it is.
 */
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
