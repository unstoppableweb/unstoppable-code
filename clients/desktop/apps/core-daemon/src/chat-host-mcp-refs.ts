import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  rewriteMcpSelections,
  rewriteMcpTombstones,
} from '@canopy/core-runtime/node/catalog/mcp-server-ref-matching';
import { validateChatScopeIds } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import {
  CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS,
  type CatalogMcpServerRefsRewriteParams,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { assertDerivedChatStorageConfined } from './chat-host-reads';
import { requireDaemonChatWriter } from './chat-host-scope';
import { daemonChatExecutionUncomposed } from './chat-host-sessions';

/**
 * One scope of a device move. The discovery index only selects scopes.
 * Decide against the latest live tabs inside the writer, including a chat
 * added since discovery. Never load or replace a transcript for this change.
 */
export function createMcpRefRewriteModule(options: {
  dataRoot: string;
  ownership: readonly StorageOwnershipRow[];
  getRepository: () => ChatStateV2Repository | undefined;
  /** The host's admission around the module (scope deletion fences). */
  admit?: (module: RuntimeModule) => RuntimeModule;
}): RuntimeModule {
  const rewrite = async (
    { scope, from, to }: CatalogMcpServerRefsRewriteParams,
    context: CanopyHandlerContext,
  ): Promise<{ chats: number }> => {
    requireDaemonChatWriter(options.ownership);
    if (context.caller.interfaceKind !== 'desktop')
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Only the desktop can move saved MCP references.',
        retry: { kind: 'never' },
      });
    const { workspaceId: projectId, worktreeId } = scope;
    try {
      validateChatScopeIds(projectId, worktreeId);
    } catch {
      throw canopyInvalidArgumentError('Invalid chat scope identifier.');
    }
    const kind = classifyChatScopeProject(projectId);
    if (kind !== 'workspace' && kind !== 'bot')
      throw canopyInvalidArgumentError('Invalid MCP reference scope.');
    const repository = options.getRepository();
    if (!repository)
      throw daemonChatExecutionUncomposed('The chat host is not composed.');
    const sources = from.filter(
      (ref) =>
        ref.serverId !== to.serverId ||
        (ref.configId !== undefined && ref.configId !== to.configId),
    );
    if (!sources.length) return { chats: 0 };
    let chats = 0;
    try {
      await assertDerivedChatStorageConfined(options.dataRoot, scope);
      await repository.transactWith(
        { projectId, worktreeId },
        ({ tabsFile }) => {
          context.signal.throwIfAborted();
          const patches = tabsFile.tabs.flatMap((tab) => {
            const selections =
              tab.pluginSelections &&
              rewriteMcpSelections(tab.pluginSelections, sources, to);
            const disabled =
              tab.disabledGlobalPluginSelections &&
              rewriteMcpTombstones(
                tab.disabledGlobalPluginSelections,
                sources,
                to,
              );
            if (!selections && !disabled) return [];
            return [
              {
                type: 'tab.metadata_patched' as const,
                tabId: tab.id,
                patch: {
                  ...(selections && { pluginSelections: selections }),
                  ...(disabled && { disabledGlobalPluginSelections: disabled }),
                },
              },
            ];
          });
          chats = patches.length;
          return patches;
        },
        { source: 'migration', chatIds: [] },
      );
      return { chats };
    } catch (error) {
      throw new CanopyOperationError(
        {
          kind: 'unavailable',
          code: 'core.catalog.mcpServer.rewriteFailed',
          message: 'MCP reference rewrite failed.',
          retry: { kind: 'never' },
        },
        error,
      );
    }
  };
  const built = defineRuntimeModule({
    name: 'core.catalog.mcpServer.refs',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: {
        'core.catalog.mcpServer.refs.rewriteScope':
          CORE_CATALOG_MCP_SERVER_REF_INSTRUCTION_DEFINITIONS[
            'core.catalog.mcpServer.refs.rewriteScope'
          ],
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: { 'core.catalog.mcpServer.refs.rewriteScope': rewrite },
      streams: {},
    },
  });
  return options.admit ? options.admit(built) : built;
}
