import {
  buildAgentVisualShellDocument,
  buildAgentVisualShellHeaders,
  type AgentVisualDocumentOptions,
} from '@canopy/ui-shared/lib/agent-visual-html';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SHELL_OPTIONS: AgentVisualDocumentOptions = { network: 'web' };

// The same for every artifact and every visitor: it holds the relay and no data.
const SHELL_DOCUMENT = buildAgentVisualShellDocument(SHELL_OPTIONS);

/**
 * The document a shared artifact's frame loads in the viewer: the chat visual
 * shell (`/api/v1/chat-visual-frame`) with the `web` network access, so a
 * published page can load its own https images, fonts, scripts and requests.
 * Everything else matches the chat visual shell: sandboxed by the page and
 * again by the response, framed only by this origin, no sign-in, and the
 * artifact arrives later by message from the page that frames it.
 */
export const GET = v1Route(
  'shared-artifact-frame',
  async (): Promise<Response> =>
    Promise.resolve(
      new Response(SHELL_DOCUMENT, {
        headers: buildAgentVisualShellHeaders(SHELL_OPTIONS),
      }),
    ),
);
