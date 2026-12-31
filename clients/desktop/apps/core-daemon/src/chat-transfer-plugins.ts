import type { AgentSharingHostPort } from '@canopy/core-runtime/node/agent/sharing';
import type { TransferTab } from '@canopy/core-runtime/node/chat/session-transfer';
import { AGENT_DEFAULT_BASE_MODEL } from '@canopy/protocol/agents';
import {
  CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS,
  CoreAgentSharingPluginSelectionsSchema,
  type CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { transferRefusal } from './chat-transfer-archive';

type Portable = NonNullable<TransferTab['portablePluginSelections']>;
type Inspection = ReturnType<
  (typeof CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS)['core.chat.transfer.import.inspect']['result']['parse']
>;
type Readiness = NonNullable<Inspection['capabilityReadiness']>;

export class SessionCapabilities {
  constructor(
    private readonly host: AgentSharingHostPort,
    private readonly index: () => Promise<unknown>,
    private readonly signal: AbortSignal,
  ) {}
  private async servers(): Promise<
    ReturnType<
      (typeof CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS)['core.catalog.mcpServer.index.list']['result']['parse']
    >['servers']
  > {
    const result = CORE_CATALOG_MCP_SERVER_QUERY_DEFINITIONS[
      'core.catalog.mcpServer.index.list'
    ].result.parse(await this.index());
    if (result.state === 'unusable' || result.state === 'presentation')
      throw transferRefusal('The local server list could not be read.');
    return result.servers;
  }
  async capture(source: TransferTab): Promise<Portable | undefined> {
    if (!source.pluginSelections) return undefined;
    const selection = CoreAgentSharingPluginSelectionsSchema.parse(
      source.pluginSelections,
    );
    const refs = selection.mcpServerRefs ?? [];
    const servers = refs.length ? await this.servers() : [];
    const mcpServers: Portable['mcpServers'] = [];
    for (const ref of refs) {
      const server = servers.find((s) => s.id === ref.serverId);
      if (server)
        mcpServers.push({
          name: server.name,
          ...(server.curatedKey && { catalogId: server.curatedKey }),
        });
    }
    const mapped =
      selection.pluginRefs.length ||
      selection.skillRefs.length ||
      selection.collectionIds.length ||
      selection.bundleIds?.length
        ? await this.host.mapPortablePlugins(selection, this.signal)
        : { refs: [], unresolved: [] };
    if (!mapped.refs.length && !mapped.unresolved.length && !mcpServers.length)
      return undefined;
    return { ...mapped, mcpServers };
  }
  async resolve(
    portable: Portable,
    mode: 'preview' | 'install' | 'select',
  ): Promise<{
    readiness: Readiness;
    selections: NonNullable<TransferTab['pluginSelections']>;
  }> {
    const readiness: Readiness = [];
    const servers = portable.mcpServers.length ? await this.servers() : [];
    const mcpServerRefs: { serverId: string; configId: string }[] = [];
    for (const { name, catalogId } of portable.mcpServers) {
      const matches = servers.filter((server) =>
        catalogId ? server.curatedKey === catalogId : server.name === name,
      );
      const server = matches.length === 1 ? matches[0] : undefined;
      const config = server?.configs.find((c) => c.enabled);
      if (server && config)
        mcpServerRefs.push({ serverId: server.id, configId: config.id });
      readiness.push({
        kind: 'mcp',
        name,
        installable: false,
        status: config ? 'available' : 'missing',
        ...(!config && { setupHint: 'Set up this server in Settings.' }),
      });
    }
    const matches = portable.refs.length
      ? await this.host.resolvePluginRefs(
          {
            refs: portable.refs,
            baseModel: AGENT_DEFAULT_BASE_MODEL,
            forImport: mode !== 'preview',
            installMissing: mode === 'install',
          },
          this.signal,
        )
      : undefined;
    for (const name of matches?.matchedRefs ?? [])
      readiness.push({
        name,
        kind: 'plugin',
        status: 'available',
        installable: true,
      });
    for (const name of matches?.unmatchedRefs ?? [])
      readiness.push({
        name,
        kind: 'plugin',
        status: 'missing',
        installable: true,
      });
    for (const name of portable.unresolved)
      readiness.push({
        name,
        kind: 'plugin',
        status: 'missing',
        installable: false,
      });
    return {
      readiness,
      selections: {
        collectionIds: [],
        skillRefs: matches?.selections.skillRefs ?? [],
        pluginRefs: matches?.selections.pluginRefs ?? [],
        mcpServerRefs,
      },
    };
  }
}
