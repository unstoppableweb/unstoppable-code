import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  PLUGIN_MUTATION_TICKET_LOST,
  type PluginMutationRequest,
  type PluginMutationResult,
} from '@canopy/protocol/canopy-core';
import type { CodexInstallHost } from '../codex-install-host';
import type { PluginMutationQueue } from '../plugin-mutation';

// catalog.ts already lease-binds core.catalog.plugin.mutation. Use that
// exact admission and peer grant for the holder's provider subcommand.
export function catalogMutationRoute(
  queue: PluginMutationQueue,
  host: () => CodexInstallHost | undefined,
): (
  params: PluginMutationRequest,
  context: CanopyHandlerContext,
) => Promise<PluginMutationResult> {
  return async (params, { lease, signal }) => {
    if (!lease) throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
    const { leaseId } = lease;
    if (params.action !== 'codex') {
      const result = await queue.request(leaseId, params, signal);
      return result.held &&
        params.action === 'acquire' &&
        params.codexHost &&
        host()
        ? { held: true, codexHost: true }
        : result;
    }
    const writer = host();
    const owner = queue.current(leaseId, params.ticket);
    if (!writer || !owner || signal.aborted)
      throw new CanopyOperationError(PLUGIN_MUTATION_TICKET_LOST);
    const outcome = await writer.run(owner, params.command, signal);
    return { held: queue.current(leaseId, params.ticket) === owner, outcome };
  };
}
