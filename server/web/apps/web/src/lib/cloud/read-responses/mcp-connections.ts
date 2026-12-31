import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

export const respondCloudMcpConnections = connectionRoute('list', false);
