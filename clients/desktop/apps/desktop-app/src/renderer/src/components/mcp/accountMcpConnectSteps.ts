import type { AccountMcpClientSetup } from '@canopy/protocol/mcp-servers';
import {
  curatedMcpDesktopOnly,
  curatedMcpProviderOnly,
  curatedMcpSignsInOnDevice,
  type CuratedMcpServerEntry,
} from '@canopy/protocol/mcp-catalog';
import type { AccountMcpConnection } from '@canopy/execution-engine/types/mcp-servers';
import {
  mcpClientSetupCollectsClient,
  mcpClientSetupExplanation,
  mcpConnectErrorMessage,
} from '@canopy/ui-shared/lib';
import {
  MCP_PROVIDER_CONNECTOR_LABELS,
  mcpProviderOnlyGuidance,
} from '@canopy/ui-app/capability';

export type AccountMcpStepConnection = Pick<
  AccountMcpConnection,
  'id' | 'serverKey' | 'configId' | 'displayName' | 'kind' | 'authMode'
>;

export interface AccountMcpCredentialTarget {
  id: string;
  serverKey: string;
  configId: string;
  displayName: string;
}

export function accountMcpCredentialTarget(
  connection: AccountMcpStepConnection,
): AccountMcpCredentialTarget {
  return {
    id: connection.id,
    serverKey: connection.serverKey,
    configId: connection.configId,
    displayName: connection.displayName,
  };
}

interface AccountMcpSetupStep {
  kind: 'setup';
  entry: CuratedMcpServerEntry;
  configId: string;
}

interface AccountMcpStartStep {
  kind: 'connect';
  serverKey: string;
  configId: string;
}

export type AccountMcpConnectStep<C extends AccountMcpStepConnection> =
  | { kind: 'unavailable' }
  | AccountMcpSetupStep
  | { kind: 'credential'; connection: C }
  | AccountMcpStartStep;

export function accountMcpCatalogConnectStep(
  entry: CuratedMcpServerEntry,
  configId = 'default',
): AccountMcpSetupStep | AccountMcpStartStep {
  return entry.requiredConfigFields?.length || entry.urlOptions?.length
    ? { kind: 'setup', entry, configId }
    : { kind: 'connect', serverKey: entry.key, configId };
}

export function accountMcpConnectStep<C extends AccountMcpStepConnection>({
  entry,
  connection,
  curatedKey,
  configId: selectedConfigId,
}: {
  entry?: CuratedMcpServerEntry;
  connection?: C;
  curatedKey?: string;
  configId?: string;
}): AccountMcpConnectStep<C> {
  const configId = connection?.configId ?? selectedConfigId ?? 'default';
  if (
    entry &&
    (curatedMcpDesktopOnly(entry) ||
      (!connection && curatedMcpSignsInOnDevice(entry)))
  )
    return { kind: 'unavailable' };
  if (
    entry &&
    (entry.requiredConfigFields?.length || (entry.urlOptions?.length ?? 0) > 1)
  )
    return { kind: 'setup', entry, configId };
  if (entry && !connection)
    return accountMcpCatalogConnectStep(entry, configId);
  if (connection?.kind === 'CUSTOM' && connection.authMode === 'BEARER')
    return { kind: 'credential', connection };
  const serverKey = connection?.serverKey ?? curatedKey;
  if (!serverKey) return { kind: 'unavailable' };
  return { kind: 'connect', serverKey, configId };
}

export async function accountMcpEndpointEntry(
  serverKey: string,
  entries: readonly CuratedMcpServerEntry[],
  refreshCatalog: () => Promise<readonly CuratedMcpServerEntry[]>,
): Promise<CuratedMcpServerEntry | undefined> {
  const endpointsOf = (
    list: readonly CuratedMcpServerEntry[],
    minimum: number,
  ): CuratedMcpServerEntry | undefined =>
    list.find(
      (entry): boolean =>
        entry.key === serverKey && (entry.urlOptions?.length ?? 0) >= minimum,
    );
  return endpointsOf(entries, 2) ?? endpointsOf(await refreshCatalog(), 1);
}

export function accountMcpUnavailableMessage(
  entry: CuratedMcpServerEntry | undefined,
): string {
  if (
    entry &&
    !curatedMcpProviderOnly(entry) &&
    (entry.availability === 'desktop' || curatedMcpSignsInOnDevice(entry))
  )
    return `Add ${entry.name} as a server on this device to connect it.`;
  if (!entry) return "This server can't be connected from here.";
  return mcpProviderOnlyGuidance(
    entry.name,
    (entry.providerConnector?.providers ?? []).map(
      (provider): string => MCP_PROVIDER_CONNECTOR_LABELS[provider],
    ),
  );
}

export function mcpAlreadyConnectedMessage(serverName: string): string {
  return `${serverName} is already connected.`;
}

export function mcpNoSignInNeededMessage(serverName: string): string {
  return `${serverName} doesn't need login.`;
}

export type AccountMcpClientPromptStep<C extends AccountMcpStepConnection> =
  | { kind: 'error'; message: string }
  | { kind: 'token'; target: AccountMcpCredentialTarget; intro: string }
  | {
      kind: 'setup';
      entry: CuratedMcpServerEntry;
      configId: string;
      clientSetup?: AccountMcpClientSetup;
      endpointUrl?: string;
    }
  | { kind: 'client'; connection: C; clientSetup?: AccountMcpClientSetup };

export function accountMcpClientPromptStep<C extends AccountMcpStepConnection>({
  entry,
  connection,
  configId,
  clientSetup,
  endpointUrl,
}: {
  entry?: CuratedMcpServerEntry;
  connection?: C;
  configId: string;
  clientSetup?: AccountMcpClientSetup;
  endpointUrl?: string;
}): AccountMcpClientPromptStep<C> {
  const target: AccountMcpCredentialTarget | undefined = connection
    ? accountMcpCredentialTarget(connection)
    : entry
      ? {
          id: `curated:${entry.key}`,
          serverKey: entry.key,
          configId,
          displayName: entry.name,
        }
      : undefined;
  if (!target)
    return {
      kind: 'error',
      message: mcpConnectErrorMessage('client_credentials_required'),
    };
  if (clientSetup && !mcpClientSetupCollectsClient(clientSetup))
    return {
      kind: 'token',
      target,
      intro: mcpClientSetupExplanation(
        entry?.name ?? target.displayName,
        clientSetup,
      ),
    };
  if (entry && connection?.kind !== 'CUSTOM')
    return {
      kind: 'setup',
      entry,
      configId,
      ...(clientSetup ? { clientSetup } : {}),
      ...(endpointUrl ? { endpointUrl } : {}),
    };
  if (connection)
    return {
      kind: 'client',
      connection,
      ...(clientSetup ? { clientSetup } : {}),
    };
  return {
    kind: 'error',
    message: mcpConnectErrorMessage('client_credentials_required'),
  };
}
