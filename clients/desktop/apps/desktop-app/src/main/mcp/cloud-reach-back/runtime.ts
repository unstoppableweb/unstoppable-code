import { app } from 'electron';
import {
  createReachBackReachability,
  createReachBackServer,
  type ReachBackAdmission,
  type ReachBackForwarder,
  type ReachBackReachability,
} from '@canopy/core-runtime/node/mcp-host-requests';
import { normalizeMcpServerFile } from '@canopy/execution-engine/types/mcp-servers';
import { readMcpServerVaultSlots } from '@canopy/protocol/mcp-servers';
import { createApprovalSession } from '../../approvals/approval-service';
import { requestCanopyCloudJson } from '../../canopy-cloud/client';
import { removeAccountMcpConnection } from '../../canopy-cloud/mcp-connections';
import { getFeatureFlagService } from '../../feature-flags';
import { desktopWebCoreBindingOptions } from '../../ipc/cloud-chats';
import {
  peekCanopyCloudAccountId,
  subscribeCanopyCloudAccountChanges,
} from '../../lib/canopy-cloud-account-store';
import { safeReadJsonAsync } from '../../lib/fs-utils';
import { logMainProcessWarn } from '../../lib/main-process-logging';
import { getMainWindow } from '../../lib/main-window-focus';
import {
  getCloudReachBackActivityFilePath,
  getCloudReachBackFilePath,
  getMcpServerFilePath,
} from '../../lib/paths';
import { registerDeviceHttpMcpRoute } from '../../plugins/plugin-resolver';
import { getMcpHttpProxyService } from '../http-proxy-service';
import { readPreferencesFile } from '../../lib/preferences-store';
import { readFileSync } from 'node:fs';
import { openStdioJsonRpcSession } from '@canopy/desktop-shared/node/mcp/stdio-json-rpc-session';
import { getCodexRuntimeService } from '../../codex/runtime-service';
import {
  createReachBackActivityLog,
  type ReachBackActivityLog,
} from './activity-log';
import {
  createReachBackAllowList,
  forgetSignedOutAccounts,
  type ReachBackAllowList,
} from './allow-list';
import { createReachBackApprover } from './approval';
import { createReachBackController } from './controller';
import {
  createReachBackHttpForwarder,
  serverConfigRevision,
  type ReachBackServerRead,
} from './http-forwarder';
import {
  createReachBackStdioBridge,
  onMcpServerSettingsChange,
  type ReachBackStdioTicket,
} from './stdio-bridge';
import { createReachBackService } from './service';
import { createReachBackStdioLaunch } from './stdio-launch';
import { servingReport } from './serving-report';
import { createReachBackSessionOpener } from '../../canopy-cloud/reach-back-web-core-session';

const DESKTOP_CONNECTION_PATH = '/api/v1/mcp-connections/desktop';

export interface CloudReachBack {
  readonly allowList: ReachBackAllowList;
  readonly log: ReachBackActivityLog;
  readonly reachability: ReachBackReachability;
  readonly controller: ReturnType<typeof createReachBackController>;
}

function connectionIdOf(payload: unknown): string {
  const connection =
    typeof payload === 'object' && payload !== null && 'connection' in payload
      ? payload.connection
      : null;
  const id =
    typeof connection === 'object' && connection !== null && 'id' in connection
      ? connection.id
      : null;
  if (typeof id !== 'string' || id.length === 0)
    throw new Error('Invalid desktop connection response.');
  return id;
}

export function startCloudReachBackRuntime(): CloudReachBack & {
  stop(): Promise<void>;
} {
  const currentAccountId = (): string | null =>
    peekCanopyCloudAccountId() ?? null;
  const allowList = createReachBackAllowList({
    filePath: getCloudReachBackFilePath,
  });
  const log = createReachBackActivityLog({
    filePath: getCloudReachBackActivityFilePath,
    currentAccountId,
  });
  const stopForgetting = forgetSignedOutAccounts([allowList, log], {
    currentAccountId,
    onAccountChange: (listener) =>
      subscribeCanopyCloudAccountChanges((entry) =>
        listener(entry?.account?.id ?? null),
      ),
  });
  const proxy = getMcpHttpProxyService();
  const readServer = async (serverId: string): Promise<ReachBackServerRead> => {
    const parsed = await safeReadJsonAsync<unknown>(
      getMcpServerFilePath(serverId),
    );
    return {
      file: normalizeMcpServerFile(parsed, serverId),
      vaultSlots: readMcpServerVaultSlots(parsed),
    };
  };
  const stdio = createReachBackStdioBridge({
    onSettingsChange: onMcpServerSettingsChange,
    resolveLaunch: createReachBackStdioLaunch({
      readServer,
      broker: getCodexRuntimeService,
    }),
    openSession: (launch) => openStdioJsonRpcSession(launch),
    readSettings: (target) => {
      try {
        const parsed: unknown = JSON.parse(
          readFileSync(getMcpServerFilePath(target.serverId), 'utf8'),
        );
        const file = normalizeMcpServerFile(parsed, target.serverId);
        return {
          startsProcess: file.server.definition.type === 'command',
          configRevision: serverConfigRevision(file, target.configId),
        };
      } catch {
        return null;
      }
    },
  });
  const http = createReachBackHttpForwarder({
    accountId: currentAccountId,
    readServer,
    service: proxy,
    runningPort: () => proxy.getPort(),
    preferredPort: async () => (await readPreferencesFile()).mcpProxyPort,
    registerRoute: registerDeviceHttpMcpRoute,
  });
  const tickets = new WeakMap<ReachBackAdmission, ReachBackStdioTicket>();
  const commandOrHttp: ReachBackForwarder = {
    admit: (target) => {
      const ticket = stdio.admit(target);
      if (ticket !== null) tickets.set(ticket, ticket);
      return ticket;
    },
    forward: (server, request) => {
      const ticket =
        (request.admission === undefined
          ? undefined
          : tickets.get(request.admission)) ?? stdio.admit(server);
      if (ticket === null)
        return Promise.reject(new Error('The server settings are unreadable.'));
      return ticket.startsProcess
        ? stdio.forward(server, { ...request, admission: ticket })
        : http.forward(server, request);
    },
  };
  const approver = createReachBackApprover({
    getWindow: getMainWindow,
    createSession: createApprovalSession,
  });
  const reachability = createReachBackReachability();
  const server = createReachBackServer({
    allowList,
    log,
    approver,
    forwarder: commandOrHttp,
    reachability,
    warn: logMainProcessWarn,
  });
  const binding = desktopWebCoreBindingOptions();
  const service = createReachBackService({
    isEnabled: binding.isEnabled,
    onEnabledChange: (listener) =>
      getFeatureFlagService().onSnapshotChanged(() => listener()),
    currentAccountId,
    onAccountChange: (listener) =>
      subscribeCanopyCloudAccountChanges(() => listener()),
    allowList,
    open: createReachBackSessionOpener(binding, app.getVersion()),
    serve: (accountId, request, signal) =>
      server.serve(accountId, request, signal),
    closeRoutes: (accountId) => {
      stdio.close();
      http.close(accountId);
    },
    servingOf: async (accountId) =>
      servingReport(accountId, await allowList.list(accountId), {
        reachability,
        now: Date.now,
        unusable: async (allowed) => {
          try {
            const { file } = await readServer(allowed.serverId);
            const config = file.server.configs.find(
              (candidate) => candidate.id === allowed.configId,
            );
            return config?.enabled ? null : 'start_failed';
          } catch {
            return 'start_failed';
          }
        },
      }),
    onServingChange: (listener) => {
      const stopReachability = reachability.onChange(listener);
      const stopSettings = onMcpServerSettingsChange(() => listener());
      return (): void => {
        stopReachability();
        stopSettings();
      };
    },
  });
  const controller = createReachBackController({
    allowList,
    currentAccountId,
    recordDesktopConnection: async (input) => ({
      connectionId: connectionIdOf(
        await requestCanopyCloudJson<unknown>(DESKTOP_CONNECTION_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(input),
        }),
      ),
    }),
    removeConnection: async (connectionId) => {
      await removeAccountMcpConnection(connectionId);
    },
    onServerOff: (serverId, configId) => {
      stdio.forget(serverId, configId);
      http.forget(serverId, configId);
      reachability.forget(serverId, configId);
    },
  });
  service.start();
  return {
    allowList,
    log,
    reachability,
    controller,
    async stop() {
      stopForgetting();
      stdio.dispose();
      await service.stop();
      approver.dispose();
    },
  };
}
