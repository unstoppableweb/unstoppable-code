import {
  IPC_CHANNELS,
  type ApplyRecommendedPluginsRequest,
  type ApplyRecommendedPluginsResponse,
  type InspectRecommendedPluginsRequest,
  type InspectRecommendedPluginsResponse,
} from '@canopy/desktop-shared/types';
import {
  applyRecommendedPlugins,
  inspectRecommendedPlugins,
} from '../lib/recommended-plugins';
import { inspectRecommendedPluginsInDaemon } from '../lib/daemon-plugin-read-route';
import { failClosedReadFallback } from '../lib/daemon-mcp-curated-route';
import { afterSave } from '../canopy-runtime/electron-daemon-worktree-settings-access';
import { accountMcpRefsSaveAccount } from '../lib/daemon-account-mcp-refs';
import { prepareDaemonPluginDefaultsSave } from '../lib/workspace-persistence';
import { assertWritableScope } from '../lib/read-only-scope';
import { pluginWriteOutageError } from '../plugins/plugin-write-outage';
import { refreshInvocableInventoryAfterMutation } from '../plugins/invocable-inventory-service';
import {
  releasePluginCompanionLinks,
  resyncHarnessInstallsAfterUpdate,
} from '../plugins/harness-install-runtime';
import { daemonPluginWriteRoute } from '../lib/daemon-plugin-write-route';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { normalizeDefaultPluginSelections } from '../lib/workspace-plugin-defaults';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { projectedWorkspaceGuardedCommands } from '../canopy-runtime/workspace-guarded-dispatch';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

export function registerRecommendedPluginHandlers(runtime: {
  dispatcher: Pick<DesktopCanopyDispatcher, 'instruction'>;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  registerIpcHandler(
    IPC_CHANNELS.recommendedPluginsInspect,
    async (
      event,
      request: InspectRecommendedPluginsRequest,
    ): Promise<InspectRecommendedPluginsResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.worktreeId, 'worktreeId');
      validateOptionalRepoId(request.repoId, 'repoId');
      return inspectRecommendedPluginsInDaemon(
        {
          workspaceId: request.workspaceId,
          worktreeId: request.worktreeId,
          ...(request.repoId !== undefined ? { repoId: request.repoId } : {}),
        },
        // This computer's own windows fail closed on a daemon outage; Remote
        // Control keeps its path (CAN-9913 PR 7.11v).
        failClosedReadFallback(event.sender, () =>
          inspectRecommendedPlugins(request),
        ),
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.recommendedPluginsApply,
    async (
      event,
      request: ApplyRecommendedPluginsRequest,
    ): Promise<ApplyRecommendedPluginsResponse> => {
      validateId(request.workspaceId, 'workspaceId');
      validateId(request.worktreeId, 'worktreeId');
      validateOptionalRepoId(request.repoId, 'repoId');
      // The window or paired device asking, from main's checked IPC caller:
      // the daemon attributes the apply to it, not to main (CAN-9911).
      const caller = runtime.resolveCaller(event);
      const bridge = remoteBridgeOfCaller(caller);
      const inProcess = (): Promise<ApplyRecommendedPluginsResponse> => {
        // The selection write projects core.workspace.plugins.update (W7b-1c).
        const commands = projectedWorkspaceGuardedCommands({
          dispatcher: runtime.dispatcher,
          caller,
        });
        return applyRecommendedPlugins(request, (update) =>
          commands.updatePlugins(update),
        );
      };
      const selectedKeys = wireRecommendationKeys(request.selectedKeys) ?? [];
      const optOutKeys = wireRecommendationKeys(request.optOutKeys);
      const clearOptOutKeys = wireRecommendationKeys(request.clearOptOutKeys);
      // Lists past the wire limits stay in process, which skips nothing.
      if (
        ![selectedKeys, optOutKeys, clearOptOutKeys].every(
          withinWireRecommendationLimits,
        )
      ) {
        return inProcess();
      }
      assertWritableScope(request.workspaceId);
      const account = accountMcpRefsSaveAccount();
      // The daemon derives the defaults. Normalize inherited chats against
      // the exact manifest it will guard, including on an opt-out-only save.
      const pluginDefaultsPreimage = await prepareDaemonPluginDefaultsSave(
        request.workspaceId,
        null,
      );
      const outcome = await daemonPluginWriteRoute
        .applyRecommendedPlugins(
          {
            pluginDefaultsPreimage,
            ...(account && { expectedCloudAccountId: account }),
            workspaceId: request.workspaceId,
            worktreeId: request.worktreeId,
            ...(request.repoId !== undefined ? { repoId: request.repoId } : {}),
            selectedKeys,
            ...(optOutKeys !== undefined ? { optOutKeys } : {}),
            ...(clearOptOutKeys !== undefined ? { clearOptOutKeys } : {}),
            origin: bridge
              ? {
                  kind: 'remoteDevice',
                  deviceId: bridge.controllerDeviceId,
                  clientInstanceId: caller.clientInstanceId,
                }
              : { kind: 'window', clientInstanceId: caller.clientInstanceId },
          },
          (fallback): Promise<never> =>
            Promise.reject(
              pluginWriteOutageError(fallback?.outage ?? 'host_unavailable'),
            ),
        )
        .finally(() =>
          afterSave({
            operation: 'core.workspace.plugins.update',
            workspaceId: request.workspaceId,
          }),
        );
      if (!outcome.routed) return outcome.result;
      const installed = outcome.result.results.flatMap((item) =>
        item.status === 'installed-and-selected' && item.installedItem
          ? [item.installedItem]
          : [],
      );
      if (installed.length) {
        refreshInvocableInventoryAfterMutation('recommended-plugins:apply');
        for (const item of installed) {
          if (item.kind === 'plugin') {
            await releasePluginCompanionLinks(item);
            await resyncHarnessInstallsAfterUpdate({
              plugins: {
                marketplaceId: item.marketplaceId,
                name: item.pluginName,
              },
            });
          } else {
            await resyncHarnessInstallsAfterUpdate({ skills: [item] });
          }
        }
      }
      return {
        workspaceId: outcome.result.workspaceId,
        ...(outcome.result.worktreeId !== undefined
          ? { worktreeId: outcome.result.worktreeId }
          : {}),
        ...(outcome.result.repoId !== undefined
          ? { repoId: outcome.result.repoId }
          : {}),
        results: outcome.result.results.map((entry) => ({
          key: entry.key,
          status: entry.status,
          ...(entry.message !== undefined ? { message: entry.message } : {}),
        })),
        defaultPluginSelections: normalizeDefaultPluginSelections(
          outcome.result.defaultPluginSelections,
        ),
        recommendedPluginOptOutKeys: outcome.result.recommendedPluginOptOutKeys,
      };
    },
  );
}

/**
 * Trimmed, non-empty, de-duplicated keys: what both the in-process and the
 * daemon appliers read, so empty or repeated keys are skipped on either path
 * instead of failing the wire schema.
 */
function wireRecommendationKeys(
  keys: readonly string[] | undefined,
): string[] | undefined {
  if (keys === undefined) return undefined;
  return [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
}

function withinWireRecommendationLimits(
  keys: readonly string[] | undefined,
): boolean {
  return (
    keys === undefined ||
    (keys.length <= 256 && keys.every((key) => key.length <= 512))
  );
}
