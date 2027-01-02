import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import type { getCodexRuntimeService } from '../../codex/runtime-service';
import { deviceMcpExecutionFile } from '../device-mcp-execution-values';
import {
  serverConfigRevision,
  type ReachBackServerRead,
} from './http-forwarder';
import type { createReachBackStdioBridge } from './stdio-bridge';

type StdioBroker = Pick<
  ReturnType<typeof getCodexRuntimeService>,
  'registerStdioMcpRoute' | 'revokeStdioMcpRoutes'
>;

export function createReachBackStdioLaunch(deps: {
  readonly readServer: (serverId: string) => Promise<ReachBackServerRead>;
  readonly broker: () => StdioBroker;
}): Parameters<typeof createReachBackStdioBridge>[0]['resolveLaunch'] {
  return async (server, revision, signal) => {
    const { file, vaultSlots } = await deps.readServer(server.serverId);
    if (serverConfigRevision(file, server.configId) !== revision)
      return 'configChanged';
    const definition = file.server.definition;
    const config = file.server.configs.find(
      (candidate) => candidate.id === server.configId,
    );
    if (
      definition.type !== 'command' ||
      !definition.command ||
      !config?.enabled
    )
      return null;
    const filled = await deviceMcpExecutionFile(
      {
        serverId: server.serverId,
        file,
        configId: server.configId,
        vaultSlots,
      },
      'harness.spawnEnv',
      signal === undefined ? {} : { cancel: signal },
    );
    if (signal?.aborted) throw new Error('The request was withdrawn.');
    if (filled === 'changed') return 'configChanged';
    const filledEnv =
      filled.server.configs.find(
        (candidate) => candidate.id === server.configId,
      )?.envVars ?? {};
    const broker = deps.broker();
    const ownerId = `cloud-reach-back:${randomUUID()}`;
    const route = await broker.registerStdioMcpRoute({
      ownerId,
      routeKey: `${server.serverId}/${server.configId}`,
      command: definition.command,
      args: [...(definition.args ?? []), ...config.extraArgs],
      ...(Object.keys(config.envVars).length > 0
        ? { env: sanitizeEnvVars(filledEnv) }
        : {}),
    });
    return {
      command: route.command,
      args: route.args,
      ...(route.cwd === undefined ? {} : { cwd: route.cwd }),
      env: { TMPDIR: tmpdir(), TMP: tmpdir(), TEMP: tmpdir() },
      release: (): Promise<void> => broker.revokeStdioMcpRoutes(ownerId),
    };
  };
}
