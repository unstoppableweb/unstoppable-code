import type { CommandMap, QueryMap } from '@canopy/app-core';
import { extractIpcErrorMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import {
  InstalledItemMutationResultSchema,
  InstalledItemSnapshotSchema,
} from '@canopy/protocol/installed-items';
import {
  CLAUDE_FACET_UNAVAILABLE_MESSAGE,
  CODEX_FACET_UNAVAILABLE_MESSAGE,
  REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
  RemoteBuiltInPluginInstallResultSchema,
  RemotePluginInstallResultSchema,
} from '@canopy/protocol/plugins/remote-install';
import { isChannelUnavailableRejection } from '@canopy/protocol/remote-control';
import {
  REMOTE_IPC_CHANNELS as C,
  type RemoteIpcChannel,
} from '@canopy/protocol/remote-control/channels';
import {
  RemoteIpcMalformedReplyError,
  type ChannelClient,
} from './channel-client';
import { anyReply } from './decoders';

export const REMOTE_HOST_OUTDATED_CODE = 'remote_host_outdated';

export class RemoteHostOutdatedError extends Error {
  readonly code = REMOTE_HOST_OUTDATED_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'RemoteHostOutdatedError';
  }
}

export const INSTALLED_ITEM_STATUS_HOST_OUTDATED =
  'Update the desktop app to see installed items from here.';
export const INSTALLED_ITEM_CHANGE_HOST_OUTDATED =
  'Update the desktop app to change installed items from here.';
export const PLUGIN_INSTALL_HOST_OUTDATED =
  'Update the desktop app to install plugins from here.';

async function invokeRaw(
  channels: ChannelClient,
  channel: RemoteIpcChannel,
  outdated: string,
  args: readonly unknown[],
  installRefreshToken?: string,
): Promise<unknown> {
  try {
    if (channel === C.pluginsInstallPlugin && installRefreshToken !== undefined)
      return await channels.invokeWithInstallRefreshToken(
        channel,
        args,
        installRefreshToken,
      );
    return await channels.invoke(channel, anyReply<unknown>(), ...args);
  } catch (error) {
    if (isChannelUnavailableRejection(error, channel))
      throw new RemoteHostOutdatedError(outdated);
    throw new Error(extractIpcErrorMessage(error));
  }
}

async function readInstalledItems(
  channels: ChannelClient,
  { context }: QueryMap['installedItems.listStatus']['args'],
): Promise<QueryMap['installedItems.listStatus']['result']> {
  const parsed = InstalledItemSnapshotSchema.safeParse(
    await invokeRaw(
      channels,
      C.installedItemsListStatus,
      INSTALLED_ITEM_STATUS_HOST_OUTDATED,
      context === undefined ? [] : [{ context }],
    ),
  );
  if (!parsed.success)
    throw new RemoteIpcMalformedReplyError(C.installedItemsListStatus);
  return parsed.data;
}

async function changeInstalledItem(
  channels: ChannelClient,
  channel: RemoteIpcChannel,
  request: unknown,
): Promise<CommandMap['installedItems.setStatus']['result']> {
  const parsed = InstalledItemMutationResultSchema.safeParse(
    await invokeRaw(channels, channel, INSTALLED_ITEM_CHANGE_HOST_OUTDATED, [
      request,
    ]),
  );
  if (!parsed.success) throw new RemoteIpcMalformedReplyError(channel);
  return parsed.data;
}

async function installPlugin(
  channels: ChannelClient,
  args: CommandMap['plugins.install']['args'],
): Promise<CommandMap['plugins.install']['result']> {
  const parsed = RemotePluginInstallResultSchema.safeParse(
    await invokeRaw(
      channels,
      C.pluginsInstallPlugin,
      PLUGIN_INSTALL_HOST_OUTDATED,
      [args.marketplaceId, args.pluginName, ''],
      args.installRefreshToken,
    ),
  );
  if (!parsed.success)
    throw new RemoteIpcMalformedReplyError(C.pluginsInstallPlugin);
  const result = parsed.data;
  if (!result.success)
    throw new Error(result.error ?? REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE);
  if (result.data === undefined)
    throw new RemoteIpcMalformedReplyError(C.pluginsInstallPlugin);
  return result.data;
}

const FACET_UNAVAILABLE: ReadonlySet<string> = new Set([
  CLAUDE_FACET_UNAVAILABLE_MESSAGE,
  CODEX_FACET_UNAVAILABLE_MESSAGE,
]);

async function installBuiltInPlugin(
  channels: ChannelClient,
  args: CommandMap['plugins.installBuiltIn']['args'],
): Promise<CommandMap['plugins.installBuiltIn']['result']> {
  const parsed = RemoteBuiltInPluginInstallResultSchema.safeParse(
    await invokeRaw(
      channels,
      C.pluginsInstallBuiltInPlugin,
      PLUGIN_INSTALL_HOST_OUTDATED,
      [
        {
          marketplaceId: args.marketplaceId,
          pluginName: args.pluginName,
          providers: [...new Set(args.providers)],
        },
      ],
    ),
  );
  if (!parsed.success)
    throw new RemoteIpcMalformedReplyError(C.pluginsInstallBuiltInPlugin);
  const result = parsed.data;
  if (result.success && result.data === undefined)
    throw new RemoteIpcMalformedReplyError(C.pluginsInstallBuiltInPlugin);
  const outcomes = result.data?.providerOutcomes ?? {};
  if (!result.success || result.data === undefined) {
    const providerErrors = args.providers.flatMap((provider) => {
      const error = outcomes[provider]?.error;
      return error === undefined ? [] : [error];
    });
    const providerError =
      providerErrors.find((error) => !FACET_UNAVAILABLE.has(error)) ??
      providerErrors[0];
    throw new Error(
      providerError ?? result.error ?? REMOTE_PLUGIN_INSTALL_FAILED_MESSAGE,
    );
  }
  return { plugin: result.data.plugin, providerOutcomes: outcomes };
}

export function createMarketplaceMutationQueries(channels: ChannelClient): {
  'installedItems.listStatus': (
    args: QueryMap['installedItems.listStatus']['args'],
  ) => Promise<QueryMap['installedItems.listStatus']['result']>;
} {
  return {
    'installedItems.listStatus': (args) => readInstalledItems(channels, args),
  };
}

export function createMarketplaceMutationCommands(channels: ChannelClient): {
  [
    K in
      | 'installedItems.setStatus'
      | 'installedItems.uninstall'
      | 'plugins.install'
      | 'plugins.installBuiltIn'
  ]: (args: CommandMap[K]['args']) => Promise<CommandMap[K]['result']>;
} {
  return {
    'installedItems.setStatus': (args) =>
      changeInstalledItem(channels, C.installedItemsSetStatus, {
        target: args.target,
        status: args.status,
        ...(args.context === undefined ? {} : { context: args.context }),
        ...(args.expectedWorkspaceRevision === undefined
          ? {}
          : { expectedWorkspaceRevision: args.expectedWorkspaceRevision }),
        ...(args.expectedAccountEpoch === undefined
          ? {}
          : { expectedAccountEpoch: args.expectedAccountEpoch }),
      }),
    'installedItems.uninstall': (args) =>
      changeInstalledItem(channels, C.installedItemsUninstall, {
        target: args.target,
        ...(args.companions === undefined
          ? {}
          : { companions: args.companions }),
        ...(args.context === undefined ? {} : { context: args.context }),
        ...(args.expectedWorkspaceRevision === undefined
          ? {}
          : { expectedWorkspaceRevision: args.expectedWorkspaceRevision }),
        ...(args.expectedAccountEpoch === undefined
          ? {}
          : { expectedAccountEpoch: args.expectedAccountEpoch }),
      }),
    'plugins.install': (args) => installPlugin(channels, args),
    'plugins.installBuiltIn': (args) => installBuiltInPlugin(channels, args),
  };
}
