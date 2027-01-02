export type McpRemovalRefusal =
  | 'server_malformed'
  | 'server_unsupported'
  | 'server_unreadable'
  | 'index_malformed'
  | 'index_unsupported'
  | 'index_unreadable'
  | 'index_missing'
  | 'identity_mismatch'
  | 'previous_removal_pending'
  | 'state_changed';

export class McpRemovalRefusedError extends Error {
  constructor(readonly code: McpRemovalRefusal) {
    super(
      "Couldn't delete this MCP server safely. Use repair to check it and remove it.",
    );
    this.name = 'McpRemovalRefusedError';
  }
}

export function validateMcpRemovalId(id: string): void {
  if (!/^[a-f0-9-]{1,256}$/.test(id))
    throw new Error('Invalid device MCP server id.');
}
