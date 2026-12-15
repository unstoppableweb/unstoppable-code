import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CanopyDispatcherHandlerMap,
  CanopyDispatcherInstructionHandlerMap,
} from '@canopy/core-runtime';
import type {
  CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS,
  McpProxyState,
} from '@canopy/protocol/canopy-core';

/*
 * `core.catalog.mcpServer.proxy.*` (CAN-9911 S14b), served in process by
 * Electron main. The MCP HTTP proxy is a loopback listener that agent sessions
 * in Electron main register routes and tokens on, so these ops cannot run in
 * core-daemon until that listener leaves Electron main. The protocol schemas
 * still validate params and results at the dispatcher boundary.
 */

/** What the proxy ops need from the running proxy and the preferences file. */
export interface DesktopMcpProxyHost {
  getState(): Promise<McpProxyState>;
  applyPort(port: number): Promise<McpProxyState>;
}

/** Lazy imports keep the proxy service startup independent of the catalog host. */
export function createDesktopMcpProxyHost(): DesktopMcpProxyHost {
  return {
    getState: async (): Promise<McpProxyState> => {
      const [{ readPreferencesFile }, { getMcpHttpProxyService }] =
        await Promise.all([
          import('../lib/preferences-store'),
          import('../mcp/http-proxy-service'),
        ]);
      const prefs = await readPreferencesFile();
      const proxy = getMcpHttpProxyService();
      proxy.setPreferredPort(prefs.mcpProxyPort);
      return proxy.getState();
    },

    applyPort: async (port: number): Promise<McpProxyState> => {
      const [
        { readPreferencesFile, writePreferencesFile },
        { getMcpHttpProxyService },
      ] = await Promise.all([
        import('../lib/preferences-store'),
        import('../mcp/http-proxy-service'),
      ]);
      const proxy = getMcpHttpProxyService();
      const previous = await readPreferencesFile();
      let persistedPort = false;
      try {
        await proxy.assertPortAvailable(port);
        await writePreferencesFile({ mcpProxyPort: port });
        persistedPort = true;
        if (proxy.isRunning()) {
          await proxy.updatePort(port);
        } else {
          proxy.setPreferredPort(port);
        }
      } catch (error: unknown) {
        if (persistedPort) {
          await writePreferencesFile({ mcpProxyPort: previous.mcpProxyPort });
        }
        if (!proxy.isRunning()) {
          proxy.setPreferredPort(previous.mcpProxyPort);
        }
        throw error instanceof Error
          ? error
          : new Error('Could not apply MCP proxy port.');
      }
      return proxy.getState();
    },
  };
}

/** The in-process handlers; a host failure becomes a typed operation error with its message. */
export function createDesktopMcpProxyHandlers(host: DesktopMcpProxyHost): {
  queries: CanopyDispatcherHandlerMap<
    typeof CORE_CATALOG_MCP_PROXY_QUERY_DEFINITIONS
  >;
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof CORE_CATALOG_MCP_PROXY_INSTRUCTION_DEFINITIONS
  >;
} {
  return {
    queries: {
      'core.catalog.mcpServer.proxy.getState': async () => {
        try {
          return await host.getState();
        } catch (error) {
          throw new CanopyOperationError(
            {
              kind: 'unavailable',
              code: 'core.catalog.mcpServer.proxy.unavailable',
              message: 'MCP proxy state is unavailable.',
              retry: { kind: 'same_request' },
            },
            error,
          );
        }
      },
    },
    instructions: {
      'core.catalog.mcpServer.proxy.applyPort': async (request) => {
        try {
          return await host.applyPort(request.port);
        } catch (error) {
          if (error instanceof CanopyOperationError) throw error;
          throw new CanopyOperationError(
            {
              kind: 'unavailable',
              code: 'core.catalog.mcpServer.proxy.portInUse',
              message:
                error instanceof Error
                  ? error.message
                  : 'Could not apply MCP proxy port.',
              retry: { kind: 'never' },
            },
            error,
          );
        }
      },
    },
  };
}
