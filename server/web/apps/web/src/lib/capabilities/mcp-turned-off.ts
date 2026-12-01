import type { McpConnectionStatusRow } from '@/lib/mcp-connections/service';

/**
 * Whether the account explicitly turned off a curated server, by any of its
 * stored connections. That is the user's intent, so it outranks the rollout
 * flag: no bundle reaches the server, through a connection's proxy route or
 * at its own URL. The bundle producer and the pre-turn reconcile share this
 * rule, so a rebuild never re-emits what the reconcile dropped.
 */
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
