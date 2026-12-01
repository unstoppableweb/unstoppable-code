import {
  buildAgentVisualShellDocument,
  buildAgentVisualShellHeaders,
} from '@canopy/ui-shared/lib/agent-visual-html';
import { v1Route } from '@/lib/observability/api-route';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

// The same for every visual and every visitor: it holds the relay and no data.
const SHELL_DOCUMENT = buildAgentVisualShellDocument();

/**
 * The document a chat visual's frame loads in the web app.
 *
 * A `srcdoc` frame inherits the content security policy of the page that
 * holds it, and the page's nonce-based policy blocks the scripts a visual
 * runs. A document served from here carries the visual's own policy instead:
 * API paths get none of the page's. The page frames it sandboxed, and the
 * response sandboxes it again, so it has an opaque origin wherever it is
 * opened and only this origin can frame it. It needs no sign-in: the visual's
 * content arrives later, by message from the page that frames it.
 */
export const GET = v1Route(
  'chat-visual-frame',
  async (): Promise<Response> =>
    Promise.resolve(
      new Response(SHELL_DOCUMENT, { headers: buildAgentVisualShellHeaders() }),
    ),
);
