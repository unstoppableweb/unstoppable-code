import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import { normalizeCapabilityName } from '@canopy/protocol/capability-name';
import type {
  ProviderConnectorListResult,
  ProviderConnectorProvider,
  ProviderConnectorRow,
} from '@canopy/protocol/mcp-servers';

export type ProviderConnectorInput = Omit<
  ProviderConnectorListResult,
  'connectors'
> & {
  connectors: Array<
    Pick<
      ProviderConnectorListResult['connectors'][number],
      'displayName' | 'connected' | 'installUrl'
    >
  >;
};

const PROVIDER_ORDER: readonly ProviderConnectorProvider[] = [
  'claude',
  'codex',
];

interface CatalogRow {
  displayName: string;
  providers: readonly ProviderConnectorProvider[];
  curatedKey?: string;
  claudeConnectorName?: string;
}

export function resolveProviderConnectorCatalog(
  entries: readonly CuratedMcpServerEntry[],
): CatalogRow[] {
  return entries
    .filter((entry) => entry.providerConnector)
    .map((entry) => {
      const connector = entry.providerConnector;
      return {
        displayName: entry.name,
        curatedKey: entry.key,
        providers: connector?.providers ?? [],
        ...(connector?.claudeConnectorName
          ? { claudeConnectorName: connector.claudeConnectorName }
          : {}),
      };
    });
}

export function buildProviderConnectorRows(
  results: readonly ProviderConnectorInput[],
  entries: readonly CuratedMcpServerEntry[] = [],
): ProviderConnectorRow[] {
  const byProvider = new Map<
    ProviderConnectorProvider,
    ProviderConnectorInput
  >();
  for (const result of results) byProvider.set(result.provider, result);

  const catalog = resolveProviderConnectorCatalog(entries);
  const rows: ProviderConnectorRow[] = catalog.map((row) => ({
    displayName: row.displayName,
    ...(row.curatedKey ? { curatedKey: row.curatedKey } : {}),
    providers: PROVIDER_ORDER.filter((provider) =>
      row.providers.includes(provider),
    ).map((provider) =>
      resolveProviderEntry(
        provider,
        byProvider.get(provider),
        provider === 'claude'
          ? (row.claudeConnectorName ?? row.displayName)
          : row.displayName,
      ),
    ),
  }));

  const advertised = new Set(
    catalog.flatMap((row) =>
      row.claudeConnectorName
        ? [row.displayName, row.claudeConnectorName]
        : [row.displayName],
    ),
  );
  const appended = new Map<string, ProviderConnectorRow>();
  for (const provider of PROVIDER_ORDER) {
    const result = byProvider.get(provider);
    if (result === undefined) continue;
    for (const connector of result.connectors) {
      if (advertised.has(connector.displayName)) continue;
      const entry = resolveProviderEntry(
        provider,
        result,
        connector.displayName,
      );
      const existing = appended.get(connector.displayName);
      if (existing) {
        if (!existing.providers.some((p) => p.provider === provider))
          existing.providers.push(entry);
        continue;
      }
      const row: ProviderConnectorRow = {
        displayName: connector.displayName,
        providers: [entry],
      };
      appended.set(connector.displayName, row);
      rows.push(row);
    }
  }
  return rows;
}

export function providerConnectorCatalogEntry(
  row: Pick<ProviderConnectorRow, 'displayName' | 'curatedKey'>,
  entries: readonly CuratedMcpServerEntry[],
): CuratedMcpServerEntry | undefined {
  return row.curatedKey
    ? entries.find((entry) => entry.key === row.curatedKey)
    : entries.find((entry) => entry.name === row.displayName);
}

function resolveProviderEntry(
  provider: ProviderConnectorProvider,
  result: ProviderConnectorInput | undefined,
  matchName: string,
): ProviderConnectorRow['providers'][number] {
  const match = result?.connectors.find(
    (connector) => connector.displayName === matchName,
  );
  const alternate = match?.connected
    ? undefined
    : result?.alternateRoutes?.find(
        (route) => route.normalizedName === normalizeCapabilityName(matchName),
      );
  const connected = match?.connected ?? false;
  const pending = result === undefined;
  return {
    provider,
    connected,
    ...(pending ? { pending: true } : {}),
    ...(!connected && result?.snapshotAt
      ? { staleSince: result.snapshotAt }
      : {}),
    ...(alternate ? { alternateRoute: alternate.serverName } : {}),
    ...(result?.unavailableReason
      ? { unavailable: result.detail ?? result.unavailableReason }
      : {}),
    ...(match?.installUrl ? { installUrl: match.installUrl } : {}),
  };
}
