import { getOpenCodeMcpBaseEnv, type OpenCodeMcpLaunch } from './mcp-servers';
import { openCodeHostPort } from '@canopy/core-runtime/node/agent/providers/opencode';
import type { ProviderStdioMcpBroker } from '@canopy/core-runtime/node/agent/providers/shared';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { readOpenCodeMcpSnapshot } from '@canopy/desktop-shared/node/opencode/mcp-snapshot';
import type { OpenCodeCapabilitySnapshot } from '@canopy/desktop-shared/node/opencode/capability-snapshot';

/** Discovery uses the existing process broker so cancellation owns descendants too. */
export async function snapshotOpenCodeMcpTools(
  servers: readonly OpenCodeMcpLaunch[],
  identities: Readonly<Record<string, unknown>>,
  cwd: string,
  signal: AbortSignal,
  alreadyBrokered = false,
  baseEnv: NodeJS.ProcessEnv = getOpenCodeMcpBaseEnv(),
): Promise<OpenCodeCapabilitySnapshot['mcp']> {
  const ownerId = `opencode-snapshot:${randomUUID()}`;
  let broker: ProviderStdioMcpBroker | undefined;
  try {
    return await readOpenCodeMcpSnapshot(
      servers,
      identities,
      signal,
      async (server) => {
        const launcherEnv = ['TMPDIR', 'TMP', 'TEMP'].map((name) => ({
          name,
          value: tmpdir(),
        }));
        if (alreadyBrokered)
          return { ...server, env: [...server.env, ...launcherEnv] };
        broker ??= await openCodeHostPort().mcp.getStdioMcpBroker();
        const route = await broker.registerStdioMcpRoute(
          {
            ownerId,
            routeKey: server.name,
            cwd:
              servers.find((launch) => launch.name === server.name)?.cwd ?? cwd,
            command: server.command,
            args: server.args,
            baseEnv: Object.fromEntries(
              Object.entries(baseEnv).filter(
                (entry): entry is [string, string] =>
                  typeof entry[1] === 'string',
              ),
            ),
            env: Object.fromEntries(
              server.env.map((entry) => [entry.name, entry.value]),
            ),
          },
          { signal, toolCallGate: () => Promise.resolve(false) },
        );
        return {
          name: server.name,
          command: route.command,
          args: route.args,
          // Only the launcher needs the host rendezvous directory. The selected
          // server's environment and credentials remain owned by the broker.
          env: launcherEnv,
        };
      },
    );
  } finally {
    await broker?.revokeStdioMcpRoutes(ownerId);
  }
}
