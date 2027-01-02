import type { CanopyDispatcher } from '@canopy/core-runtime';
import { unusableMcpServerReason } from '@canopy/core-runtime/node/agent/deferred-tools';
import { deferredToolsCatalogEntry } from '@canopy/core-runtime/node/agent/deferred-tools/catalog-logic';
import type { DeferredToolsHostPort } from '@canopy/core-runtime/node/agent/deferred-tools/module';
import { invalidCanopyToolArguments } from '@canopy/execution-engine/node/canopy-tools/execute';
import type {
  CanopyToolHostFamilies,
  CanopyToolTextResult,
} from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import type { CanopyToolCallerHost } from '@canopy/execution-engine/node/canopy-tools/session-operations';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import {
  CATALOG_GRANTS,
  CORE_AGENT_DEFERRED_TOOLS_GRANTS,
  DeferredToolsJsonObjectSchema,
  DeferredToolsProviderSchema,
  mcpServerEntryId,
  type CanopyCallerDescriptor,
  type CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS,
  type CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
  type CORE_CATALOG_QUERY_DEFINITIONS,
  type CanopyInstructionDefinitionMap,
  type DeferredToolsPlainMcpServerRef,
  type DeferredToolsReport,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { CATALOG_READ_SELECTION_PEER_GRANT } from './catalog-selection';
import {
  limitedToolOperations,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';
import type { DaemonChatToolReloads } from './agent-turn-tool-reload';

const LOAD_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.agent.deferredTools.search': [
    CORE_AGENT_DEFERRED_TOOLS_GRANTS.search,
    CORE_AGENT_DEFERRED_TOOLS_GRANTS.host,
  ],
  'core.agent.deferredTools.load': [
    CORE_AGENT_DEFERRED_TOOLS_GRANTS.load,
    CORE_AGENT_DEFERRED_TOOLS_GRANTS.host,
  ],
};
const CATALOG_READ = [CATALOG_GRANTS.read, CATALOG_READ_SELECTION_PEER_GRANT];
const CATALOG_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.catalog.snapshot.get': CATALOG_READ,
  'core.catalog.selection.get': CATALOG_READ,
};

const PROVIDERS = DeferredToolsProviderSchema.options;

export const DAEMON_TURN_DEFERRED_TOOL_KEYS: readonly CanopyToolKey[] = [
  'search_deferred_tools',
  'load_deferred_tools',
];

export const DAEMON_TURN_DEFERRED_TOOLS_OFF =
  'Loading more tools is turned off for this chat. Tell the person they can turn it on, or pick the tools themselves, in the plugin picker of the chat composer.';

export interface DaemonTurnDeferredToolPorts {
  readonly dispatcher: () => CanopyDispatcher;
  readonly reloads: Pick<DaemonChatToolReloads, 'provider'>;
}

const callerOf = (
  host: CanopyToolCallerHost,
  grants: Readonly<CanopyCallerDescriptor['grants']>,
): CanopyCallerDescriptor => ({
  principalId: 'desktop-agent-deferred-tools',
  clientInstanceId: host.clientInstanceId,
  authorityId: host.authorityId,
  interfaceKind: 'mcp',
  grants: [...grants],
});

const textOf = (report: DeferredToolsReport): CanopyToolTextResult => ({
  text: report.report,
  ...(!report.accepted && { isError: true }),
});

export function createDaemonTurnDeferredTools(
  ports: DaemonTurnDeferredToolPorts,
  host: CanopyToolCallerHost,
): (session: DaemonTurnToolSession) => CanopyToolHostFamilies {
  const operations = limitedToolOperations<
    typeof CORE_AGENT_DEFERRED_TOOLS_QUERY_DEFINITIONS,
    typeof CORE_AGENT_DEFERRED_TOOLS_INSTRUCTION_DEFINITIONS
  >(LOAD_ROW, ports.dispatcher);
  const { search, load, host: hosts } = CORE_AGENT_DEFERRED_TOOLS_GRANTS;
  const caller = callerOf(host, [search, load, hosts]);
  return ({ projectId, worktreeId, chatId }) => {
    const recipient = { workspaceId: projectId, worktreeId, chatId };
    return {
      execute(
        key,
        rawArgs,
        context,
      ): Promise<CanopyToolTextResult> | undefined {
        if (key !== 'search_deferred_tools' && key !== 'load_deferred_tools')
          return undefined;
        const providerType = PROVIDERS.find(
          (known) => known === ports.reloads.provider(recipient),
        );
        if (providerType === undefined)
          return Promise.resolve({
            text: DAEMON_TURN_DEFERRED_TOOLS_OFF,
            isError: true,
          });
        const session = { providerType };
        const input = DeferredToolsJsonObjectSchema.safeParse(rawArgs);
        if (!input.success)
          return Promise.resolve(
            invalidCanopyToolArguments(
              key === 'search_deferred_tools'
                ? 'SearchDeferredTools'
                : 'LoadDeferredTools',
            ),
          );
        const signal = context?.signal && { signal: context.signal };
        if (key === 'search_deferred_tools')
          return operations
            .query(
              'core.agent.deferredTools.search',
              { recipient, session, input: input.data },
              { caller, ...signal },
            )
            .then(textOf);
        const toolCallId = context?.toolUseId;
        const idempotencyKey = `agent-deferred-load:${chatId}:${context?.invocationId ?? ''}:${toolCallId ?? ''}`;
        return operations
          .instruction(
            'core.agent.deferredTools.load',
            {
              recipient,
              session,
              input: input.data,
              ...(toolCallId !== undefined && { toolCallId }),
              _meta: { idempotencyKey },
            },
            { caller, metadata: { idempotencyKey }, ...signal },
          )
          .then(textOf);
      },
    };
  };
}

export type DaemonDeferredToolsCatalog = Awaited<
  ReturnType<DeferredToolsHostPort['readCatalog']>
> & {
  readonly mcpRefusals?: ReadonlyMap<string, string>;
};

interface DaemonCatalogPorts {
  readonly dispatcher: () => CanopyDispatcher;
  readonly host: CanopyToolCallerHost;
}

const catalogOperations = ({
  dispatcher,
}: Pick<DaemonCatalogPorts, 'dispatcher'>): ReturnType<
  typeof limitedToolOperations<
    typeof CORE_CATALOG_QUERY_DEFINITIONS,
    CanopyInstructionDefinitionMap
  >
> => limitedToolOperations(CATALOG_ROW, dispatcher);

export function createDaemonMcpServerRefusals(
  ports: DaemonCatalogPorts,
): (
  refs: readonly DeferredToolsPlainMcpServerRef[],
  signal: AbortSignal,
) => Promise<readonly string[]> {
  const catalog = catalogOperations(ports);
  const caller = callerOf(ports.host, CATALOG_READ);
  return async (refs, signal) => {
    const { entries } = await catalog.query(
      'core.catalog.snapshot.get',
      { scope: {}, kinds: ['mcp_server'], includeUnavailable: true },
      { caller, signal },
    );
    const asked = new Set(refs.map(mcpServerEntryId));
    return entries.flatMap((entry) => {
      const refusal = asked.has(entry.entryId)
        ? unusableMcpServerReason(entry)
        : undefined;
      return refusal === undefined ? [] : [refusal];
    });
  };
}

export function createDaemonDeferredToolsCatalog(
  ports: DaemonCatalogPorts,
): (
  scope: WorkerAgentTurnScope,
  input: Parameters<DeferredToolsHostPort['readCatalog']>[0],
  signal?: AbortSignal,
) => Promise<DaemonDeferredToolsCatalog> {
  const catalog = catalogOperations(ports);
  const caller = callerOf(ports.host, CATALOG_READ);
  return async (scope, { provider }, signal) => {
    const options = { caller, ...(signal && { signal }) };
    const { workspaceId, worktreeId, chatId } = scope;
    const [{ entries }, { selectedItemIds }] = await Promise.all([
      catalog.query(
        'core.catalog.snapshot.get',
        {
          scope: {},
          kinds: ['skill', 'plugin', 'mcp_server', 'collection'],
          includeUnavailable: true,
        },
        options,
      ),
      catalog.query(
        'core.catalog.selection.get',
        { scope: { workspaceId, worktreeId, chatId } },
        options,
      ),
    ]);
    const enabled = new Set(selectedItemIds);
    for (const { content, entryId, availability } of entries)
      if (
        content.kind === 'collection' &&
        availability === 'available' &&
        enabled.has(entryId)
      )
        for (const member of content.entryIds) enabled.add(member);
    const mcpRefusals = new Map<string, string>();
    const listed = entries.flatMap((entry) => {
      const refusal = unusableMcpServerReason(entry);
      if (refusal !== undefined) mcpRefusals.set(entry.entryId, refusal);
      const mapped = deferredToolsCatalogEntry(entry, provider);
      const on = enabled.has(entry.entryId) && !mcpRefusals.has(entry.entryId);
      return mapped ? [{ mapped, on }] : [];
    });
    const on = listed.filter((entry) => entry.on).map(({ mapped }) => mapped);
    return {
      entries: listed.map(({ mapped }) => mapped),
      mcpRefusals,
      effectiveSelections: {
        skillRefs: on.flatMap((entry) =>
          entry.kind === 'skill' ? [entry.selectionRef] : [],
        ),
        pluginRefs: on.flatMap((entry) =>
          entry.kind === 'plugin' ? [entry.selectionRef] : [],
        ),
        mcpServerRefs: on.flatMap((entry) =>
          entry.kind === 'mcp_server' ? [entry.selectionRef] : [],
        ),
      },
    };
  };
}
