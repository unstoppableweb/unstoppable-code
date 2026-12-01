import { connectionRoute } from '@/lib/mcp-connections/route-handlers';

/**
 * `GET /api/cloud/mcp-connections`. The route handler and the server-rendered
 * first screen share this responder, so the read has one authorization path
 * and one reader.
 */
export const respondCloudMcpConnections = connectionRoute('list', false);
