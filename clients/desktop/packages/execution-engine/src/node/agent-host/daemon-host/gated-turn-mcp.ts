import { TURN_MCP_GRANT_HEADER } from '@canopy/protocol/canopy-core';
import { randomUUID } from 'node:crypto';
import type {
  ProviderMcpHttpProxyService,
  ProviderStdioMcpBroker,
} from '@canopy/core-runtime/node/agent/providers/shared';
import { claudeTurnMcpServers, type TurnMcpServers } from './turn-mcp-servers';
import { CodexHttpMcpProxyService } from '../../codex-runtime/http-mcp-proxy';
import { getCodexMcpBrokerRuntimeDir } from '../../codex-runtime/mcp-runtime-dir';
import { CodexMcpSecretBroker } from '../../codex-runtime/mcp-secret-broker';

type ToolCallGate = Parameters<
  ProviderMcpHttpProxyService['setSessionToolCallGate']
>[1];
type ToolCallTransform = Parameters<
  ProviderMcpHttpProxyService['setSessionToolCallTransform']
>[1];
type ToolListTransform = Parameters<
  ProviderMcpHttpProxyService['setSessionToolListTransform']
>[1];

async function readTurnGrant(
  url: string,
  signal: AbortSignal,
): Promise<number> {
  const response = await fetch(url, {
    method: 'HEAD',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  const value = response.headers.get(TURN_MCP_GRANT_HEADER);
  const grant = Number(value);
  if (
    response.status !== 204 ||
    value !== String(grant) ||
    !Number.isSafeInteger(grant) ||
    grant < -1
  )
    throw new Error('The MCP server authorization could not be checked.');
  return grant;
}

export interface GatedTurnMcpServers {
  readonly mcpServers: Record<string, unknown>;
  readonly mcpServerBindings: Record<string, { readonly displayName: string }>;
}

export interface GatedTurnMcp {
  readonly refs: readonly {
    readonly serverId: string;
    readonly configId: string;
  }[];
  readonly broker: ProviderStdioMcpBroker;
  gateWith(gate: ToolCallGate): void;
  rewriteWith(rewrite: {
    readonly call?: ToolCallTransform;
    readonly list?: ToolListTransform;
  }): void;
  open(): Promise<GatedTurnMcpServers>;
  close(): Promise<void>;
}

export function createGatedTurnMcp(
  { servers }: TurnMcpServers,
  launcher: { readonly command: string; readonly args: readonly string[] } = {
    command: process.execPath,
    args: [],
  },
): GatedTurnMcp {
  const ownerId = `gated-turn:${randomUUID()}`;
  const proxy = new CodexHttpMcpProxyService();
  const broker = new CodexMcpSecretBroker(
    getCodexMcpBrokerRuntimeDir(),
    launcher.command,
    [...launcher.args],
  );
  let gate: ToolCallGate | undefined;
  let rewrites: Parameters<GatedTurnMcp['rewriteWith']>[0] = {};
  let closed = false;

  const gated = async (
    upstreamUrl: string,
  ): Promise<{ readonly type: 'http'; readonly url: string }> => {
    const { call, list } = rewrites;
    const route = await proxy.registerRoute({
      ownerId,
      upstreamUrl,
      toolCallGate: async ({ toolName, arguments: args, signal }) =>
        !closed &&
        ((await gate?.({
          proxyUrl: route.url,
          tool: toolName,
          args,
          signal,
        })) ??
          false),
      ...(call && {
        readTurnGrant: (signal): Promise<number> =>
          readTurnGrant(upstreamUrl, signal),
        toolCallTransform: ({
          toolName,
          arguments: args,
          grant,
        }): ReturnType<ToolCallTransform> =>
          call({ proxyUrl: route.url, tool: toolName, args, grant }),
      }),
      ...(list && {
        toolListTransform: (page): ReturnType<ToolListTransform> =>
          list({ ...page, proxyUrl: route.url }),
      }),
    });
    if (closed) {
      await proxy.shutdown();
      throw new Error('The turn is over.');
    }
    return { type: 'http', url: route.url };
  };

  return {
    refs: servers.map(({ name, contentId }) => ({
      serverId: name,
      configId: contentId,
    })),
    broker: {
      registerStdioMcpRoute: (input, options) => {
        if (closed) throw new Error('The turn is over.');
        return broker.registerRoute(input, options);
      },
      revokeStdioMcpRoutes: (owner) => broker.revokeOwner(owner),
    },
    gateWith: (given) => {
      gate = given;
    },
    rewriteWith: (given) => {
      rewrites = { ...rewrites, ...given };
    },
    open: async () => {
      const addresses = claudeTurnMcpServers({ servers, digest: '' });
      const mcpServers: Record<string, unknown> = {};
      const mcpServerBindings: GatedTurnMcpServers['mcpServerBindings'] = {};
      for (const { name, contentId, policy } of servers) {
        const address = addresses[name];
        if (!address || closed) throw new Error('The turn is over.');
        mcpServers[name] = {
          ...(address.type === 'http'
            ? await gated(address.url)
            : {
                ...address,
                command: launcher.command,
                args: [...launcher.args, ...address.args],
              }),
          ...policy,
        };
        mcpServerBindings[name] = Object.freeze({
          displayName: name,
          contentId,
        });
      }
      return { mcpServers, mcpServerBindings };
    },
    close: async () => {
      closed = true;
      await Promise.all([proxy.shutdown(), broker.shutdown()]);
    },
  };
}
