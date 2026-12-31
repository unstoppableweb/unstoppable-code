import {
  buildAgentVisualShellDocument,
  buildAgentVisualShellHeaders,
  type AgentVisualDocumentOptions,
} from '@canopy/ui-shared/lib/agent-visual-html';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SHELL_OPTIONS: AgentVisualDocumentOptions = { network: 'web' };

const SHELL_DOCUMENT = buildAgentVisualShellDocument(SHELL_OPTIONS);

export const GET = v1Route(
  'shared-artifact-frame',
  async (): Promise<Response> =>
    Promise.resolve(
      new Response(SHELL_DOCUMENT, {
        headers: buildAgentVisualShellHeaders(SHELL_OPTIONS),
      }),
    ),
);
