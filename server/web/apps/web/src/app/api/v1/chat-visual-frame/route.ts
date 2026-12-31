import {
  buildAgentVisualShellDocument,
  buildAgentVisualShellHeaders,
} from '@canopy/ui-shared/lib/agent-visual-html';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SHELL_DOCUMENT = buildAgentVisualShellDocument();

export const GET = v1Route('chat-visual-frame', async (): Promise<Response> =>
  Promise.resolve(
    new Response(SHELL_DOCUMENT, { headers: buildAgentVisualShellHeaders() }),
  ),
);
