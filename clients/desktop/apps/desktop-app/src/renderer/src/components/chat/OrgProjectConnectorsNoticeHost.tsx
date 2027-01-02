import { useCallback, useMemo, type JSX } from 'react';
import {
  accountMcpAccountName,
  type McpServerRef,
} from '@canopy/protocol/mcp-servers';
import { flattenMcpServerRows } from '@canopy/desktop-shared/lib/mcp-server-rows';
import {
  OrgProjectConnectorsNotice,
  type OrgProjectConnector,
} from '@canopy/ui-app/capability';
import { useMcpServerList } from '@/hooks/useMcpServerList';
import { addMcpServerToWorkspaceDefaults } from '@/lib/workspaceDefaultMcp';

function refKey(ref: McpServerRef): string {
  return JSON.stringify([ref.serverId, ref.configId]);
}

export function OrgProjectConnectorsNoticeHost({
  workspaceId,
  refs,
}: {
  workspaceId: string;
  refs: readonly McpServerRef[];
}): JSX.Element {
  const { servers } = useMcpServerList();
  const connectors = useMemo((): OrgProjectConnector[] => {
    const rows = flattenMcpServerRows(servers);
    const accounts = rows.flatMap((row) =>
      row.scope === 'account' && row.accountConnection
        ? [row.accountConnection]
        : [],
    );
    return refs.map((ref): OrgProjectConnector => {
      const account = accounts.find(
        (connection) =>
          connection.serverKey === ref.serverId &&
          connection.configId === ref.configId,
      );
      if (account) {
        const several =
          accounts.filter((row) => row.serverKey === account.serverKey).length >
          1;
        return {
          key: refKey(ref),
          connector: account.displayName,
          ...(several ? { account: accountMcpAccountName(account) } : {}),
        };
      }
      const device = rows.find(
        (row) => row.scope !== 'account' && row.id === ref.serverId,
      );
      return { key: refKey(ref), connector: device?.name ?? ref.serverId };
    });
  }, [refs, servers]);
  const onAdd = useCallback(
    async (key: string): Promise<void> => {
      const ref = refs.find((candidate) => refKey(candidate) === key);
      if (ref) await addMcpServerToWorkspaceDefaults(workspaceId, ref);
    },
    [refs, workspaceId],
  );
  return <OrgProjectConnectorsNotice connectors={connectors} onAdd={onAdd} />;
}
