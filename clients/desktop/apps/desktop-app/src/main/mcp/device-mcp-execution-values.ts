import {
  normalizeMcpServerFile,
  type McpServerFile,
} from '@canopy/execution-engine/types/mcp-servers';
import type {
  StandaloneMcpSlotRead,
  StandaloneMcpValuesAnswer,
  StandaloneMcpValuesRequest,
} from '@canopy/execution-engine/node/plugins/standalone-mcp-values';
import {
  readDeviceMcpServerSecretsOnDaemon,
  type DeviceMcpServerSecrets,
  type DeviceMcpServerSecretsPurpose,
  type DeviceMcpServerSecretsRequest,
} from '../canopy-runtime/daemon-mcp-server-secrets-route';
import { daemonOutageError } from '../lib/daemon-mcp-curated-route';
import { isDaemonReadableServerId } from '../lib/daemon-mcp-server-route';
import { safeReadJsonAsync } from '../lib/fs-utils';
import { getMcpServerFilePath } from '../lib/paths';
import {
  isMcpServerVaultSlot,
  NO_MCP_SERVER_VAULT_SLOTS,
  type McpServerData,
  type McpServerVaultSlots,
} from '@canopy/protocol/mcp-servers';
import {
  MCP_OAUTH_CLIENT_SECRET_SLOT,
  mapMcpServerStoredSecretValues,
  mcpServerStoredSecretSlots,
} from '@canopy/core-runtime/node/catalog/mcp-server-security';
import { serverConfigRevision } from './cloud-reach-back/http-forwarder';
import { MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR } from '@canopy/core-runtime/node/execution-secrets';
import {
  deviceMcpExecutionSlots,
  deviceMcpExecutionSlotsAmbiguous,
  mcpServerValuesRefusal,
  requireMcpServerFileValues,
  withDeviceMcpExecutionValues,
  type DeviceMcpExecutionUse,
} from './server-secret-view';

export const DEVICE_MCP_SETTINGS_DAMAGED =
  "This server's saved settings are damaged.";
export const DEVICE_MCP_VALUE_TOO_LONG =
  "One of this server's saved values is too long to use. Shorten it in the server's settings.";
export const DEVICE_MCP_SETTINGS_CHANGED =
  "This server's settings changed while it was starting. Try again.";

export interface DeviceMcpExecutionTarget {
  readonly serverId: string;
  readonly file: McpServerFile;
  readonly configId: string;
  readonly vaultSlots?: McpServerVaultSlots;
}

export type DeviceMcpExecutionFill =
  | { readonly kind: 'filled'; readonly file: McpServerFile }
  | { readonly kind: 'skipped'; readonly message: string }
  | { readonly kind: 'changed' };

export type DeviceMcpServerSecretsReader = (
  requests: readonly DeviceMcpServerSecretsRequest[],
  purpose: DeviceMcpServerSecretsPurpose,
  cancel?: AbortSignal,
) => Promise<DeviceMcpServerSecrets>;

const readOnDaemon: DeviceMcpServerSecretsReader = (
  requests,
  purpose,
  cancel,
) => readDeviceMcpServerSecretsOnDaemon(requests, purpose, {}, cancel);

type DeviceMcpServerFileReader = (
  serverId: string,
) => Promise<McpServerFile | undefined>;

async function readServerFileAgain(
  serverId: string,
): Promise<McpServerFile | undefined> {
  try {
    return normalizeMcpServerFile(
      await safeReadJsonAsync<unknown>(getMcpServerFilePath(serverId)),
      serverId,
    );
  } catch {
    return undefined;
  }
}

export function deviceMcpExecutionSkipMessage(
  fill: Exclude<DeviceMcpExecutionFill, { kind: 'filled' }>,
): string {
  return fill.kind === 'changed' ? DEVICE_MCP_SETTINGS_CHANGED : fill.message;
}

function daemonReadable(
  { serverId, file, configId, vaultSlots }: DeviceMcpExecutionTarget,
  use: DeviceMcpExecutionUse,
): boolean {
  const ids = file.server.configs.map((config) => config.id);
  return (
    isDaemonReadableServerId(serverId) &&
    file.server.definition.id === serverId &&
    new Set(ids).size === ids.length &&
    !deviceMcpExecutionSlotsAmbiguous(file.server, configId, use, vaultSlots)
  );
}

function useOf(purpose: DeviceMcpServerSecretsPurpose): DeviceMcpExecutionUse {
  return purpose === 'harness.spawnEnv' ? 'command' : 'http';
}

export async function fillDeviceMcpExecutionValues(
  targets: readonly DeviceMcpExecutionTarget[],
  purpose: DeviceMcpServerSecretsPurpose,
  read: DeviceMcpServerSecretsReader = readOnDaemon,
  readAgain: DeviceMcpServerFileReader = (serverId) =>
    readServerFileAgain(serverId),
): Promise<DeviceMcpExecutionFill[]> {
  const use = useOf(purpose);
  const slotsOf = targets.map(({ file, configId, vaultSlots }) =>
    deviceMcpExecutionSlots(file.server, configId, use, vaultSlots),
  );
  const requests: DeviceMcpServerSecretsRequest[] = [];
  for (const [index, target] of targets.entries()) {
    const slots = slotsOf[index] ?? [];
    if (slots.length > 0 && daemonReadable(target, use))
      requests.push({ serverId: target.serverId, slots });
  }
  let secrets: DeviceMcpServerSecrets | undefined;
  let readError: Error | undefined;
  if (requests.length > 0) {
    try {
      secrets = await read(requests, purpose);
    } catch {
      readError = daemonOutageError();
    }
  }
  const tooLongAt = new Set<number>();
  const fills = targets.map((target, index): DeviceMcpExecutionFill => {
    if ((slotsOf[index] ?? []).length === 0)
      return { kind: 'filled', file: target.file };
    if (!daemonReadable(target, use))
      return { kind: 'skipped', message: DEVICE_MCP_SETTINGS_DAMAGED };
    const failure = readError ?? secrets?.failed.get(target.serverId);
    if (failure)
      return {
        kind: 'skipped',
        message:
          mcpServerValuesRefusal(
            target.file,
            target.vaultSlots ?? NO_MCP_SERVER_VAULT_SLOTS,
          ) ?? failure.message,
      };
    const tooLong = secrets?.unsupported.get(target.serverId);
    if ((slotsOf[index] ?? []).some((slot) => tooLong?.has(slot))) {
      tooLongAt.add(index);
      return { kind: 'skipped', message: DEVICE_MCP_VALUE_TOO_LONG };
    }
    return {
      kind: 'filled',
      file: withDeviceMcpExecutionValues(
        target.file,
        target.configId,
        use,
        secrets?.values.get(target.serverId) ?? new Map<string, string>(),
        target.vaultSlots,
      ),
    };
  });
  const reread = new Map<string, Promise<McpServerFile | undefined>>();
  return Promise.all(
    fills.map(async (fill, index): Promise<DeviceMcpExecutionFill> => {
      const target = targets[index];
      const readsDaemon =
        fill.kind === 'filled'
          ? (slotsOf[index] ?? []).length > 0
          : tooLongAt.has(index);
      if (!readsDaemon || target === undefined) return fill;
      let current = reread.get(target.serverId);
      if (current === undefined) {
        current = readAgain(target.serverId).catch(() => undefined);
        reread.set(target.serverId, current);
      }
      const file = await current;
      return file !== undefined &&
        serverConfigRevision(file, target.configId) ===
          serverConfigRevision(target.file, target.configId) &&
        !deviceMcpExecutionSlotsAmbiguous(
          file.server,
          target.configId,
          use,
          target.vaultSlots,
        )
        ? fill
        : { kind: 'changed' };
    }),
  );
}

export async function deviceMcpExecutionFile(
  target: DeviceMcpExecutionTarget,
  purpose: DeviceMcpServerSecretsPurpose,
  options: {
    readonly read?: DeviceMcpServerSecretsReader;
    readonly cancel?: AbortSignal;
  } = {},
): Promise<McpServerFile | 'changed'> {
  const { read = readOnDaemon, cancel } = options;
  const [fill] = await fillDeviceMcpExecutionValues(
    [target],
    purpose,
    (requests, asked) => read(requests, asked, cancel),
  );
  if (!fill) throw daemonOutageError();
  if (fill.kind === 'skipped') throw new Error(fill.message);
  return fill.kind === 'changed' ? 'changed' : fill.file;
}

export async function deviceMcpAccountMoveServer(
  serverId: string,
  file: McpServerFile,
  vaultSlots: McpServerVaultSlots,
  read: DeviceMcpServerSecretsReader = readOnDaemon,
): Promise<McpServerData> {
  const server = file.server;
  const slots = mcpServerStoredSecretSlots(server)
    .filter(
      ({ slot, value }) =>
        value.length === 0 &&
        slot !== MCP_OAUTH_CLIENT_SECRET_SLOT &&
        isMcpServerVaultSlot(vaultSlots, slot),
    )
    .map(({ slot }) => slot);
  if (slots.length === 0) return server;
  let secrets: DeviceMcpServerSecrets | undefined;
  try {
    secrets = await read([{ serverId, slots }], 'mcp.upstream.forward');
  } catch {
    secrets = undefined;
  }
  const failure =
    secrets === undefined ? daemonOutageError() : secrets.failed.get(serverId);
  if (secrets === undefined || failure) {
    requireMcpServerFileValues(file, vaultSlots);
    throw failure ?? daemonOutageError();
  }
  const tooLong = secrets.unsupported.get(serverId);
  if (slots.some((slot) => tooLong?.has(slot)))
    throw new Error(DEVICE_MCP_VALUE_TOO_LONG);
  const served = secrets.values.get(serverId);
  return mapMcpServerStoredSecretValues(server, ({ slot, value }) =>
    value.length > 0 ? value : (served?.get(slot) ?? value),
  );
}

const STANDALONE_MCP_PURPOSES: readonly DeviceMcpServerSecretsPurpose[] = [
  'mcp.upstream.forward',
  'harness.spawnEnv',
];

export async function readStandaloneMcpValuesOnDaemon(
  requests: readonly StandaloneMcpValuesRequest[],
  signal?: AbortSignal,
): Promise<StandaloneMcpValuesAnswer[]> {
  const answers = requests.map((): StandaloneMcpValuesAnswer => ({
    kind: 'failed',
    message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
  }));
  if (signal?.aborted) return answers;
  await Promise.all(
    STANDALONE_MCP_PURPOSES.map(async (purpose): Promise<void> => {
      const asked = [...requests.entries()].filter(
        ([, request]) => request.purpose === purpose,
      );
      if (asked.length === 0) return;
      let secrets: DeviceMcpServerSecrets;
      try {
        secrets = await readOnDaemon(
          asked.map(([, { serverId, slots }]) => ({ serverId, slots })),
          purpose,
          signal,
        );
      } catch {
        return;
      }
      for (const [index, { serverId, slots }] of asked) {
        if (secrets.failed.has(serverId)) continue;
        const values = secrets.values.get(serverId);
        const tooLong = secrets.unsupported.get(serverId);
        answers[index] = {
          kind: 'read',
          slots: new Map(
            slots.map((slot): [string, StandaloneMcpSlotRead] => {
              const value = values?.get(slot);
              if (value !== undefined) return [slot, { status: 'ok', value }];
              return [
                slot,
                tooLong?.has(slot)
                  ? { status: 'unsupported' }
                  : { status: 'missing' },
              ];
            }),
          ),
        };
      }
    }),
  );
  return answers;
}
