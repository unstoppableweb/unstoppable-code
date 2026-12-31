import type { McpConnectionStatusRow } from '@/lib/mcp-connections/service';

export function curatedMcpServerTurnedOff(
  rows: readonly Pick<
    McpConnectionStatusRow,
    'kind' | 'serverKey' | 'enabled'
  >[],
  key: string,
): boolean {
  return rows.some(
    (row) =>
      row.kind === 'CURATED' && row.serverKey === key && row.enabled === false,
  );
}
