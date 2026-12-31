import { raiseActionFailure } from '@/stores/actionFailureStore';
import { requestMcpRemovalRepair } from '@canopy/ui-app/capability';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  AccountMcpConnection,
  AccountMcpConnectionSummary,
  McpServerDataView,
  McpServerConfigView,
  McpServerIndexEntry,
  SaveMcpServerRequest,
  RewriteMcpServerRefsRequest,
} from '@canopy/execution-engine/types/mcp-servers';
import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';
import {
  isStoredSecretValue,
  type SecretValueInput,
} from '@canopy/execution-engine/types/stored-secrets';
import type {
  InstalledItemMutationResult,
  InstalledItemUninstallTarget,
} from '@canopy/protocol/installed-items';
import {
  captureMcpDeleteCleanupReporter,
  deviceServerDeletedWithIncompleteCleanup,
} from '@canopy/ui-shared/lib';
import {
  MAX_MCP_EXTRA_HEADERS,
  mcpExtraHeadersProblem,
} from '@canopy/protocol/mcp-servers';
import { isLoopbackMcpHost } from '@canopy/ui-app/capability';
import {
  deleteDesktopMcpServer,
  saveDesktopMcpServer,
  uninstallDesktopInstalledItem,
} from '@/lib/desktopMcpSignIn';
import { pointRefsAt } from '@/lib/mcpServerRefs';
import type { AccountMcpActions } from '@/hooks/useAccountMcpActions';

export function getDefaultConfigId(configs: McpServerConfigView[]): string {
  return configs.find((config) => config.enabled)?.id ?? configs[0]?.id ?? '';
}

export const CLOUD_DISPLAY_NAME_MAX = 120;
export const CLOUD_LOOPBACK_UNSUPPORTED =
  "Desktop only. Local addresses can't be reached from the cloud.";
export const CLOUD_HTTPS_REQUIRED =
  'Use an HTTPS URL to add this server to your cloud account.';
export const CLOUD_SIGN_IN_REQUIRED =
  'Log in to add this server to your cloud account.';
export const CLOUD_CONNECT_FAILED =
  'Could not add this server to your cloud account. Try again.';
export const CLOUD_SINGLE_CONFIG_REQUIRED =
  'This server has more than one configuration. Only single-configuration servers can move to your cloud account.';
export const CLOUD_REGISTRATION_UNAVAILABLE =
  "This server doesn't support automatic client registration. Connect it with an access token instead.";

export function cloudMcpHeaders(
  headers: Record<string, SecretValueInput> | undefined,
  configs: McpServerConfigView[],
): Record<string, SecretValueInput> {
  const extra =
    configs.find((config) => config.id === getDefaultConfigId(configs))
      ?.extraHeaders ?? {};
  const overridden = new Set(
    Object.keys(extra).map((name): string => name.toLowerCase()),
  );
  return {
    ...Object.fromEntries(
      Object.entries(headers ?? {}).filter(
        ([name]): boolean => !overridden.has(name.toLowerCase()),
      ),
    ),
    ...extra,
  };
}

export function cloudHeadersProblem(
  headers: Record<string, SecretValueInput>,
): string | undefined {
  const problem = mcpExtraHeadersProblem(
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        isStoredSecretValue(value) ? 'saved' : value,
      ]),
    ),
  );
  if (!problem) return undefined;
  const stays = 'so this server stays on this device.';
  switch (problem.kind) {
    case 'blocked_name':
      return `The cloud sets ${problem.header} itself, ${stays}`;
    case 'too_many':
    case 'not_object':
      return `The cloud stores up to ${String(MAX_MCP_EXTRA_HEADERS)} headers, ${stays}`;
    default:
      return `The cloud can't store the ${problem.header || 'unnamed'} header, ${stays}`;
  }
}

export function cloudUrlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (isLoopbackMcpHost(parsed.hostname)) return CLOUD_LOOPBACK_UNSUPPORTED;
  return parsed.protocol === 'https:' ? undefined : CLOUD_HTTPS_REQUIRED;
}

export function isCloudReadyUrl(url: string): boolean {
  try {
    new URL(url.trim());
  } catch {
    return false;
  }
  return cloudUrlProblem(url) === undefined;
}

export function defaultConfigAuthToken(
  configs: McpServerConfigView[],
): SecretValueInput | undefined {
  const token = configs.find(
    (config) => config.id === getDefaultConfigId(configs),
  )?.authToken;
  if (token === undefined || isStoredSecretValue(token)) return token;
  return token.trim() ? token : undefined;
}

export function keepsStoredSecrets(
  values: ReadonlyArray<SecretValueInput | null | undefined>,
): boolean {
  return values.some((value) => isStoredSecretValue(value));
}

export async function copyMcpServerToCloud(input: {
  readonly serverId: string;
  readonly url: string;
  readonly displayName: string;
  readonly configId: string;
  readonly secretSlots: readonly string[];
  readonly expectedAccountId: string;
}): Promise<void> {
  const reply = await window.canopyCore.invoke({
    kind: 'request',
    method: 'core.integration.mcpAccount.connect',
    params: {
      customUrl: input.url,
      displayName: input.displayName.trim().slice(0, 120),
      configId: input.configId,
      fromDeviceServer: {
        serverId: input.serverId,
        configId: input.configId,
        secretSlots: [...input.secretSlots],
      },
      expectedAccountId: input.expectedAccountId,
      _meta: { idempotencyKey: crypto.randomUUID() },
    },
  });
  if (!reply.ok) throw new Error(reply.error.message);
}

export async function loadSignedInAccountId(): Promise<string | undefined> {
  try {
    return (await window.api?.loadCanopyCloudAccount?.())?.account?.id;
  } catch {
    return undefined;
  }
}

export function withoutAuthTokens(
  configs: McpServerConfigView[],
): McpServerConfigView[] {
  return configs.map((config): McpServerConfigView => {
    const next = { ...config };
    delete next.authToken;
    return next;
  });
}

export function sameHeaders(
  left: Record<string, SecretValueInput>,
  right: Record<string, SecretValueInput>,
): boolean {
  const entries = (headers: Record<string, SecretValueInput>): string =>
    JSON.stringify(
      Object.entries(headers).sort(([a], [b]): number => a.localeCompare(b)),
    );
  return entries(left) === entries(right);
}

export async function clearDeviceSignIns(
  server: McpServerDataView,
): Promise<void> {
  await Promise.all(
    server.configs.map(async (config): Promise<void> => {
      try {
        await window.mcpServers.clearOAuthToken({
          serverId: server.definition.id,
          configId: config.id,
        });
      } catch {}
    }),
  );
}

export function accountConnectionRefs(
  connection: Pick<AccountMcpConnection, 'id' | 'serverKey' | 'configId'>,
): RewriteMcpServerRefsRequest['from'] {
  return [
    { serverId: connection.serverKey, configId: connection.configId },
    { serverId: `account:${connection.id}`, configId: connection.configId },
  ];
}

export const MOVED_REMOVE_FAILED =
  "Moved to this device, but couldn't remove it from your cloud account. Delete it from the list.";
export const MOVED_REMOVE_UNSUPPORTED =
  "Moved to this device, but your cloud account can't remove servers yet. Delete it from the list after it updates.";
export const DELETE_REMOVE_UNSUPPORTED =
  "Your cloud account can't remove servers yet, so it was only signed out. Try again after it updates.";
export const DELETED_HERE_REMOVE_FAILED =
  "Deleted from this device, but couldn't remove it from your cloud account. Delete it from the list to try again.";
export const DELETED_HERE_REMOVE_UNSUPPORTED =
  "Deleted from this device. It's still in your cloud account, which can't remove servers yet. Delete it from the list after your cloud account updates.";

export function reportMcpFollowUpFailure(
  message: string,
  caught?: unknown,
): void {
  raiseActionFailure('page:customize', {
    source: 'mcp-follow-up',
    message,
    caught,
  });
}

export const REFS_TO_ACCOUNT_INCOMPLETE =
  "Couldn't move every project and chat to the new MCP server. Some may still use the old one.";
export const REFS_TO_DEVICE_INCOMPLETE =
  "Couldn't move every project and chat back to this device's MCP server. Some may still use the account connection.";
export const REFS_MOVE_OUTDATED =
  'This MCP server has changed since then. Check which one your projects and chats use.';

export async function moveMcpServerRefs({
  deviceServerId,
  from,
  to,
  toAccount,
}: {
  readonly deviceServerId: string;
  readonly from: RewriteMcpServerRefsRequest['from'];
  readonly to: RewriteMcpServerRefsRequest['to'];
  readonly toAccount: boolean;
}): Promise<void> {
  try {
    await pointRefsAt(from, to);
  } catch (caught) {
    reportClientAppError(caught);
    raiseActionFailure('page:customize', {
      source: 'mcp-refs-move',
      message: toAccount
        ? REFS_TO_ACCOUNT_INCOMPLETE
        : REFS_TO_DEVICE_INCOMPLETE,
      caught,
      retry: async (): Promise<void> => {
        const { server } = await window.mcpServers.loadServer(deviceServerId);
        if ((server.definition.httpAuthHandler === 'account') !== toAccount) {
          raiseActionFailure('page:customize', {
            source: 'mcp-refs-move',
            message: REFS_MOVE_OUTDATED,
          });
          return;
        }
        await pointRefsAt(from, to);
      },
    });
  }
}

export async function promoteCustomMcpServer(
  row: McpServerIndexEntry,
  credential: { bearerToken?: SecretValueInput; expectedAccountId: string },
  accountActions: AccountMcpActions,
  onOAuthClientRequired: () => void,
): Promise<void> {
  let server: McpServerDataView;
  try {
    server = (await window.mcpServers.loadServer(row.id)).server;
  } catch {
    throw new Error(CLOUD_CONNECT_FAILED);
  }
  const definition = server.definition;
  if (
    definition.type !== 'http' ||
    !definition.url ||
    definition.curated?.key ||
    definition.httpAuthHandler === 'provider'
  ) {
    throw new Error(CLOUD_CONNECT_FAILED);
  }
  if (!isCloudReadyUrl(definition.url)) {
    throw new Error(cloudUrlProblem(definition.url) ?? CLOUD_HTTPS_REQUIRED);
  }
  if (server.configs.length > 1) {
    throw new Error(CLOUD_SINGLE_CONFIG_REQUIRED);
  }
  const headers = cloudMcpHeaders(definition.headers, server.configs);
  const headersProblem = cloudHeadersProblem(headers);
  if (headersProblem) {
    throw new Error(headersProblem);
  }
  const { bearerToken, expectedAccountId } = credential;
  let bound = false;
  let cancelled = false;
  await accountActions.connect(undefined, 'default', {
    errorOperation: 'promote',
    customUrl: definition.url,
    displayName: definition.name.trim().slice(0, CLOUD_DISPLAY_NAME_MAX),
    pendingKey: row.id,
    expectedAccountId,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(bearerToken ? { bearerToken } : {}),
    ...(keepsStoredSecrets([...Object.values(headers), bearerToken])
      ? { secretSource: { serverId: row.id } }
      : {}),
    onOAuthClientRequired: (): void => onOAuthClientRequired(),
    onStarted: async (connection): Promise<void> => {
      await saveDesktopMcpServer({
        ...server,
        definition: {
          ...definition,
          httpAuthHandler: 'account',
          updatedAt: new Date().toISOString(),
        },
        accountConnectionId: connection.id,
      });
      bound = true;
      await moveMcpServerRefs({
        deviceServerId: row.id,
        from: [
          { serverId: row.id, configId: getDefaultConfigId(server.configs) },
        ],
        to: { serverId: connection.serverKey, configId: connection.configId },
        toAccount: true,
      });
    },
    onConnected: async (connection): Promise<void> => {
      const current = (await window.mcpServers.loadServer(row.id)).server;
      await saveDesktopMcpServer({
        ...current,
        configs: withoutAuthTokens(current.configs),
        accountConnectionId: connection.id,
      });
    },
    onCancelled: async (connection): Promise<void> => {
      cancelled = true;
      await saveDesktopMcpServer({
        ...server,
        definition: {
          ...definition,
          ...(!definition.httpAuthHandler && row.authHandler
            ? { httpAuthHandler: row.authHandler }
            : {}),
        },
        accountRouting: 'clear',
      });
      await moveMcpServerRefs({
        deviceServerId: row.id,
        from: accountConnectionRefs(connection),
        to: {
          serverId: row.id,
          configId: getDefaultConfigId(server.configs),
        },
        toAccount: false,
      });
    },
  });
  if (bound && !cancelled) await clearDeviceSignIns(server);
}

export async function requireCapturedMcpAccount(
  expectedAccountId: string,
): Promise<void> {
  if ((await loadSignedInAccountId()) !== expectedAccountId) {
    throw new AccountMcpConnectionError('account-changed');
  }
}

async function deleteDeviceMcpServer(
  serverId: string,
  isCurrent: () => boolean,
): Promise<void> {
  try {
    await deleteDesktopMcpServer(serverId);
  } catch (error) {
    if (isCurrent()) requestMcpRemovalRepair(serverId);
    throw error;
  }
}

async function uninstallDeviceMcpServer(
  serverId: string,
  serverName: string,
  isCurrent: () => boolean,
): Promise<void> {
  const reportCleanup = captureMcpDeleteCleanupReporter();
  const target: InstalledItemUninstallTarget = { kind: 'mcp-server', serverId };
  let result: InstalledItemMutationResult;
  try {
    result = await uninstallDesktopInstalledItem({ target });
  } catch (error) {
    reportClientAppError(error);
    await deleteDeviceMcpServer(serverId, isCurrent);
    return;
  }
  if (
    result.removed.some(
      (removed) =>
        removed.kind === 'mcp-server' && removed.serverId === serverId,
    )
  )
    return;
  if (!result.errors.some((error) => error.code === 'uninstall_incomplete')) {
    await deleteDeviceMcpServer(serverId, isCurrent);
    return;
  }
  if (
    reportCleanup &&
    deviceServerDeletedWithIncompleteCleanup(result, target)
  ) {
    reportCleanup({ serverId, serverName });
    return;
  }
  if (isCurrent()) requestMcpRemovalRepair(serverId);
  const message = result.errors
    .map((error) => error.message)
    .filter((text) => text.length > 0)
    .join(' ');
  throw new Error(
    message.length > 0 ? message : 'Could not delete this server. Try again.',
  );
}

export async function deleteDesktopMcpTarget({
  serverId,
  connection,
  expectedAccountId,
  uninstallDeviceServer,
  isCurrent = () => true,
}: {
  serverId?: string;
  connection?: AccountMcpConnectionSummary;
  expectedAccountId?: string;
  isCurrent?: () => boolean;
  uninstallDeviceServer?: { readonly serverName: string };
}): Promise<void> {
  if (!serverId && !connection)
    throw new Error('This server is no longer available.');
  if (connection && expectedAccountId)
    await requireCapturedMcpAccount(expectedAccountId);
  if (serverId && uninstallDeviceServer)
    await uninstallDeviceMcpServer(
      serverId,
      uninstallDeviceServer.serverName,
      isCurrent,
    );
  else if (serverId) await deleteDeviceMcpServer(serverId, isCurrent);
  if (!connection) return;
  if (!serverId) {
    const { removed } = await window.mcpServers.removeAccountConnection(
      connection.id,
    );
    if (!removed) throw new Error(DELETE_REMOVE_UNSUPPORTED);
    return;
  }
  try {
    if (expectedAccountId) await requireCapturedMcpAccount(expectedAccountId);
    const { removed } = await window.mcpServers.removeAccountConnection(
      connection.id,
    );
    if (!removed && isCurrent())
      reportMcpFollowUpFailure(DELETED_HERE_REMOVE_UNSUPPORTED);
  } catch (error) {
    if (isCurrent())
      reportMcpFollowUpFailure(DELETED_HERE_REMOVE_FAILED, error);
  }
}

export async function moveDesktopMcpTarget({
  data,
  connection,
  expectedAccountId,
  isCurrent = () => true,
}: {
  data: SaveMcpServerRequest;
  connection: AccountMcpConnectionSummary;
  expectedAccountId?: string;
  isCurrent?: () => boolean;
}): Promise<void> {
  if (expectedAccountId) await requireCapturedMcpAccount(expectedAccountId);
  await saveDesktopMcpServer(data);
  await pointRefsAt(accountConnectionRefs(connection), {
    serverId: data.definition.id,
    configId: getDefaultConfigId(data.configs),
  });
  try {
    if (expectedAccountId) await requireCapturedMcpAccount(expectedAccountId);
    const { removed } = await window.mcpServers.removeAccountConnection(
      connection.id,
    );
    if (!removed && isCurrent())
      reportMcpFollowUpFailure(MOVED_REMOVE_UNSUPPORTED);
  } catch (error) {
    if (isCurrent()) reportMcpFollowUpFailure(MOVED_REMOVE_FAILED, error);
  }
}
