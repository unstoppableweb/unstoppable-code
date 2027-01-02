import {
  accountMcpAccountName,
  isAccountMcpInstanceConfigId,
  pluginAccountMcpConfigId,
  resolvePluginAccountMcpServer,
  type AccountMcpConnection,
  type McpServerRef,
} from '@canopy/protocol/mcp-servers';
import {
  accountMcpConnectionForRef,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
  pinnedCuratedAccountConnections,
} from './effective-plugin-selections';

export type AutomationAccountProblemReason = 'choose' | 'gone' | 'disconnected';

export interface AutomationAccountProblem {
  readonly reason: AutomationAccountProblemReason;
  readonly serverKey: string;
  readonly connector: string;
  readonly account?: string;
}

export interface AutomationAccountCheckInput {
  readonly connections: readonly AccountMcpConnection[];
  readonly directRefs: readonly McpServerRef[];
  readonly pluginCuratedKeys: readonly string[];
  readonly isDeviceServer: (serverId: string) => boolean;
  readonly desktopOnlyKeys?: ReadonlySet<string>;
  readonly curatedConnectors?: ReadonlyMap<string, string>;
}

export function isAutomationAccountUsable(
  connection: Pick<AccountMcpConnection, 'status' | 'enabled'>,
): boolean {
  return connection.status === 'CONNECTED' && connection.enabled !== false;
}

function connectorName(
  rows: readonly AccountMcpConnection[],
  serverKey: string,
  curatedConnectors?: ReadonlyMap<string, string>,
): string {
  return (
    rows.find((row) => row.serverKey === serverKey)?.displayName ??
    curatedConnectors?.get(serverKey) ??
    serverKey
  );
}

function disconnected(
  connection: AccountMcpConnection,
): AutomationAccountProblem {
  return {
    reason: 'disconnected',
    serverKey: connection.serverKey,
    connector: connection.displayName,
    account: accountMcpAccountName(connection),
  };
}

export function automationAccountProblems(
  input: AutomationAccountCheckInput,
): AutomationAccountProblem[] {
  const problems = new Map<string, AutomationAccountProblem>();
  const add = (problem: AutomationAccountProblem): void => {
    const key = JSON.stringify([
      problem.serverKey,
      problem.reason,
      problem.account ?? '',
    ]);
    if (!problems.has(key)) problems.set(key, problem);
  };
  const curated = input.connections.filter((row) => row.kind === 'CURATED');

  for (const ref of input.directRefs) {
    const legacy = legacyAccountMcpConnectionId(ref.serverId) !== undefined;
    const custom = isCustomAccountMcpServerKey(ref.serverId);
    if (!legacy && !custom) {
      if (input.isDeviceServer(ref.serverId)) continue;
      if (input.desktopOnlyKeys?.has(ref.serverId)) continue;
    }
    const connection = accountMcpConnectionForRef(
      ref,
      input.connections,
      'unattended',
    );
    if (connection) {
      if (!isAutomationAccountUsable(connection)) add(disconnected(connection));
      continue;
    }
    const rows =
      legacy || custom
        ? []
        : curated.filter((row) => row.serverKey === ref.serverId);
    if (
      !legacy &&
      !custom &&
      rows.length === 0 &&
      !isAccountMcpInstanceConfigId(ref.configId) &&
      !input.curatedConnectors?.has(ref.serverId)
    )
      continue;
    const named = (): boolean =>
      input.directRefs.some(
        (other) =>
          other.serverId === ref.serverId &&
          rows.some((row) => row.configId === other.configId),
      );
    if (
      rows.length > 1 &&
      !isAccountMcpInstanceConfigId(ref.configId) &&
      named()
    )
      continue;
    add({
      reason:
        rows.length > 1 && !isAccountMcpInstanceConfigId(ref.configId)
          ? 'choose'
          : 'gone',
      serverKey: ref.serverId,
      connector: connectorName(
        input.connections,
        ref.serverId,
        input.curatedConnectors,
      ),
    });
  }

  for (const key of new Set(input.pluginCuratedKeys)) {
    if (input.desktopOnlyKeys?.has(key)) continue;
    const rows = curated.filter((row) => row.serverKey === key);
    if (rows.length === 0) continue;
    const pins = pinnedCuratedAccountConnections(input.directRefs, rows, key);
    const connection =
      pins.length > 0
        ? pins.length === 1
          ? pins[0]
          : undefined
        : resolvePluginAccountMcpServer(
            rows,
            key,
            input.directRefs,
            'unattended',
          );
    if (connection) {
      if (!isAutomationAccountUsable(connection)) add(disconnected(connection));
      continue;
    }
    add({
      reason:
        pluginAccountMcpConfigId(input.directRefs, key, rows) === undefined
          ? 'choose'
          : 'gone',
      serverKey: key,
      connector: connectorName(rows, key),
    });
  }
  return Array.from(problems.values());
}

export function workflowStepAccountProblems(
  input: Pick<
    AutomationAccountCheckInput,
    'connections' | 'directRefs' | 'isDeviceServer' | 'desktopOnlyKeys'
  >,
): AutomationAccountProblem[] {
  const problems = new Map<string, AutomationAccountProblem>();
  for (const ref of input.directRefs) {
    const curated =
      legacyAccountMcpConnectionId(ref.serverId) === undefined &&
      !isCustomAccountMcpServerKey(ref.serverId);
    if (
      curated &&
      (input.isDeviceServer(ref.serverId) ||
        input.desktopOnlyKeys?.has(ref.serverId))
    )
      continue;
    const connection = accountMcpConnectionForRef(ref, input.connections);
    let problem: AutomationAccountProblem | undefined;
    if (connection) {
      if (!isAutomationAccountUsable(connection))
        problem = disconnected(connection);
    } else if (legacyAccountMcpConnectionId(ref.serverId) !== undefined) {
      problem = {
        reason: 'gone',
        serverKey: ref.serverId,
        connector: connectorName(input.connections, ref.serverId),
      };
    } else if (
      curated &&
      (isAccountMcpInstanceConfigId(ref.configId) ||
        (ref.configId === 'default' &&
          input.connections.some(
            (row) => row.kind === 'CURATED' && row.serverKey === ref.serverId,
          )))
    ) {
      problem = {
        reason: 'gone',
        serverKey: ref.serverId,
        connector: connectorName(input.connections, ref.serverId),
      };
    }
    if (problem)
      problems.set(
        JSON.stringify([problem.serverKey, problem.reason, problem.account]),
        problem,
      );
  }
  return Array.from(problems.values());
}

export function choseOtherSignIn(server: {
  readonly authHandler?: string;
  readonly httpAuthHandlerSource?: 'default' | 'server' | 'override';
}): boolean {
  return (
    server.authHandler !== 'account' &&
    (server.httpAuthHandlerSource === 'server' ||
      server.httpAuthHandlerSource === 'override')
  );
}

export function automationAccountProblemText(
  problem: AutomationAccountProblem,
  subject: 'automation' | 'workflow' = 'automation',
): string {
  switch (problem.reason) {
    case 'choose':
      return `You have several ${problem.connector} accounts. Choose which one this ${subject} sends as.`;
    case 'gone':
      return problem.connector === problem.serverKey &&
        problem.serverKey.startsWith('account:')
        ? `An account this ${subject} sends as is gone. Choose another account.`
        : `The ${problem.connector} account this ${subject} sends as is gone. Choose another account.`;
    case 'disconnected':
      return `Reconnect ${problem.connector} (${problem.account ?? problem.connector}) to run this ${subject}.`;
  }
}
