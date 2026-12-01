import { after } from 'next/server';
import {
  agentActionMcpMethodNotAllowed,
  handleAgentActionMcpRequest,
} from '@/lib/agent-actions/mcp-endpoint';
import { v1Route } from '@/lib/observability/api-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ROUTE = 'agent-actions/mcp';

export const POST = v1Route(
  ROUTE,
  (request: Request): Promise<Response> =>
    handleAgentActionMcpRequest(request, { after }),
);
export const GET = v1Route(
  ROUTE,
  async (): Promise<Response> => agentActionMcpMethodNotAllowed(),
);
export const DELETE = v1Route(
  ROUTE,
  async (): Promise<Response> => agentActionMcpMethodNotAllowed(),
);
