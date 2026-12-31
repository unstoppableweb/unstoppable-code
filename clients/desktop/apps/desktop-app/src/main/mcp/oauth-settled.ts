export interface McpOAuthSettledEvent {
  success: boolean;
  serverId?: string;
  configId?: string;
}

let oauthSettledListener: ((event: McpOAuthSettledEvent) => void) | null = null;

export function setMcpOAuthSettledListener(
  listener: ((event: McpOAuthSettledEvent) => void) | null,
): void {
  oauthSettledListener = listener;
}

export function notifyMcpOAuthSettled(event: McpOAuthSettledEvent): void {
  oauthSettledListener?.(event);
}
