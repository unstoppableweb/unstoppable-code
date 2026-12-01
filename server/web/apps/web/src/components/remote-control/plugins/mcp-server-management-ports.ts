import { isLoopbackMcpHost } from '@canopy/ui-app/capability';
import type { RemoteControlMcpServerDetail } from '@canopy/protocol/remote-control/shell';
import type {
  McpAccountActionPort,
  McpAction,
  McpTestConnectionOutcome,
} from '@canopy/ui-app/capability';
import {
  MCP_MANAGEMENT_REASONS,
  type McpServerPlacement,
} from '@canopy/ui-shared/lib/mcp-card-display';

/** Session state that decides whether the Portal can run MCP management. */
export interface RemoteControlMcpManagementGate {
  commandsDisabled: boolean;
  /** `plugin_mutations` session capability. */
  mutationsAvailable: boolean;
  /** `mcp_management` session capability. */
  managementAvailable: boolean;
}

export const REMOTE_CONTROL_MCP_REASONS = MCP_MANAGEMENT_REASONS;

/** The first missing requirement, each with its own reason; none when ready. */
export function remoteControlMcpGateReason(
  gate: RemoteControlMcpManagementGate,
): string | undefined {
  if (gate.commandsDisabled) return REMOTE_CONTROL_MCP_REASONS.disconnected;
  if (!gate.mutationsAvailable) return REMOTE_CONTROL_MCP_REASONS.noMutations;
  if (!gate.managementAvailable) return REMOTE_CONTROL_MCP_REASONS.olderDesktop;
  return undefined;
}

export function remoteControlMcpPlacement(
  server: RemoteControlMcpServerDetail,
): McpServerPlacement {
  if ((server.status?.handler ?? server.httpAuthHandler) === 'provider')
    return 'provider';
  return server.scope === 'account' ||
    (server.status?.handler ?? server.httpAuthHandler) === 'account'
    ? 'cloud'
    : 'device';
}

function remoteControlMcpCloudMoveApplies(
  server: RemoteControlMcpServerDetail,
): boolean {
  if (
    server.type !== 'http' ||
    (server.status?.handler ?? server.httpAuthHandler) === 'account' ||
    !server.url
  )
    return false;
  try {
    const url = new URL(server.url);
    return url.protocol === 'https:' && !isLoopbackMcpHost(url.hostname);
  } catch {
    return false;
  }
}

export interface RemoteControlMcpManagementHandlers {
  testConnection: (configId: string) => Promise<McpTestConnectionOutcome>;
  deleteServer: () => Promise<void>;
}

export interface RemoteControlMcpManagementPorts {
  testConnection?: McpAction<
    (configId: string) => Promise<McpTestConnectionOutcome>
  >;
  testableConfigIds: readonly string[];
  account?: McpAccountActionPort;
  moveToCloud?: McpAction<() => Promise<void>>;
  moveToDevice?: McpAction<() => Promise<void>>;
  deleteServer?: McpAction<() => Promise<void>>;
}

function unavailable(reason: string): { available: false; reason: string } {
  return { available: false, reason };
}

/**
 * Ports for the shared health and management sections. Test and Delete run
 * only against the desktop's positive `managementTarget` projection, never a
 * guess from scope; account and move actions are desktop-only on the web.
 */
export function remoteControlMcpManagementPorts(
  server: RemoteControlMcpServerDetail,
  gate: RemoteControlMcpManagementGate,
  handlers: RemoteControlMcpManagementHandlers,
): RemoteControlMcpManagementPorts {
  const placement = remoteControlMcpPlacement(server);
  const gateReason = remoteControlMcpGateReason(gate);
  const target =
    server.managementTarget?.serverId === server.id
      ? server.managementTarget
      : undefined;
  const custom = server.curated === undefined;

  if (placement === 'provider') {
    // The provider owns these; Canopy neither tests nor deletes them.
    return {
      testableConfigIds: [],
      testConnection: unavailable(REMOTE_CONTROL_MCP_REASONS.provider),
    };
  }

  if (server.scope === 'account') {
    return {
      testConnection: unavailable(REMOTE_CONTROL_MCP_REASONS.noTarget),
      testableConfigIds: [],
      account: {
        label: 'Manage cloud connection',
        action: unavailable(REMOTE_CONTROL_MCP_REASONS.desktopOnly),
      },
      ...(custom
        ? { moveToDevice: unavailable(REMOTE_CONTROL_MCP_REASONS.desktopOnly) }
        : {}),
      deleteServer: unavailable(REMOTE_CONTROL_MCP_REASONS.desktopOnly),
    };
  }

  // A desktop that passes the gate omits the projection only for targets its
  // service will not test or delete; that is not an older-desktop case.
  const testReason =
    gateReason ??
    (target === undefined ? REMOTE_CONTROL_MCP_REASONS.noTarget : undefined);
  const deleteReason =
    gateReason ??
    (target === undefined ? REMOTE_CONTROL_MCP_REASONS.desktopOnly : undefined);
  return {
    ...((server.status?.handler ?? server.httpAuthHandler) === 'account'
      ? {
          account: {
            label: 'Manage cloud connection',
            action: unavailable(REMOTE_CONTROL_MCP_REASONS.desktopOnly),
          },
          ...(custom
            ? {
                moveToDevice: unavailable(
                  REMOTE_CONTROL_MCP_REASONS.desktopOnly,
                ),
              }
            : {}),
        }
      : {}),
    testConnection:
      testReason === undefined
        ? { available: true, run: handlers.testConnection }
        : unavailable(testReason),
    testableConfigIds: target?.testConfigIds ?? [],
    ...(custom && remoteControlMcpCloudMoveApplies(server)
      ? { moveToCloud: unavailable(REMOTE_CONTROL_MCP_REASONS.desktopOnly) }
      : {}),
    deleteServer:
      deleteReason === undefined
        ? { available: true, run: handlers.deleteServer }
        : unavailable(deleteReason),
  };
}
