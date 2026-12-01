import {
  MCP_CONNECTIONS_CHANNEL,
  mcpConnectionCompletionMessage,
  type McpConnectionCompletion,
} from './completion-message';

/** Id of the page's JSON data block, which the inline script reads. */
export const MCP_COMPLETION_DATA_ID = 'mcp-connection-completion';

/**
 * How long the page waits for its own `window.close()` before treating the
 * window as one it may not close (a tab the user opened, or the same-tab
 * fallback after a blocked popup) and going back instead.
 */
const RETURN_DELAY_MS = 400;

/**
 * The page's only script. It reads its data from the inert JSON block, so no
 * value is ever spliced into executable code. It posts the outcome to every
 * tab on the channel (unless the page has none to post), closes the window, and goes back to where sign-in
 * started if the window is still open shortly after.
 */
const COMPLETION_SCRIPT = `(function () {
  var element = document.getElementById(${JSON.stringify(MCP_COMPLETION_DATA_ID)});
  var data;
  try {
    data = JSON.parse((element && element.textContent) || '');
  } catch (error) {
    return;
  }
  try {
    if (data.message && window.BroadcastChannel) {
      new window.BroadcastChannel(data.channel).postMessage(data.message);
    }
  } catch (error) {}
  if (data.stay) return;
  try {
    window.close();
  } catch (error) {}
  window.setTimeout(function () {
    if (!window.closed) window.location.replace(data.next);
  }, ${String(RETURN_DELAY_MS)});
})();`;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON that cannot close the `<script>` element it sits in. */
function inertJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

function sentence(
  completion: McpConnectionCompletion,
  serverName: string | undefined,
): string {
  const name = serverName?.trim() ? serverName.trim() : undefined;
  if (completion.outcome === 'connected')
    return `Signed in${name === undefined ? '' : ` to ${name}`}. Close this tab.`;
  return `Couldn’t finish signing in${name === undefined ? '' : ` to ${name}`}. Close this tab.`;
}

export interface McpConnectionCompletionPageInput {
  /**
   * Where sign-in started, with the outcome params (`mcp_connected` or
   * `mcp_error`), already validated as same-origin. The page goes there when
   * it cannot close itself.
   */
  readonly next: string;
  readonly completion: McpConnectionCompletion;
  /** The connection's name, when the flow was verified. */
  readonly serverName?: string;
  /**
   * False for an outcome no attempt can be tied to that must not reach the
   * tabs waiting on a sign-in of their own: the page still shows it and
   * closes, but posts nothing.
   */
  readonly broadcast?: boolean;
  /**
   * A sentence under the outcome that only this page shows, such as why this
   * browser couldn't sign in. A page with one stays open on it, with its
   * Back link, rather than closing or going back on its own.
   */
  readonly detail?: string;
}

/**
 * The OAuth callback's answer (REG-3030): a small page that reports the
 * outcome to the tab that started sign-in over a `BroadcastChannel`, then
 * closes the sign-in popup. A window it may not close goes back to `next`,
 * which keeps the same-tab and signed-out flows working. Without script it
 * reads "Signed in to {server}. Close this tab." with a link back.
 * The only script is inline and reads inert JSON; the app sends no CSP today.
 */
export function mcpConnectionCompletionResponse({
  next,
  completion,
  serverName,
  broadcast = true,
  detail,
}: McpConnectionCompletionPageInput): Response {
  const message = sentence(completion, serverName);
  const data = {
    channel: MCP_CONNECTIONS_CHANNEL,
    message: broadcast ? mcpConnectionCompletionMessage(completion) : null,
    next,
    stay: detail !== undefined,
  };
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(completion.outcome === 'connected' ? 'Signed in' : 'Couldn’t finish signing in')}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;display:grid;min-height:100vh;place-items:center}main{max-width:32rem;padding:1.5rem;text-align:center;line-height:1.5}</style>
</head>
<body>
<main>
<p>${escapeHtml(message)}</p>${detail === undefined ? '' : `\n<p>${escapeHtml(detail)}</p>`}
<p><a href="${escapeHtml(next)}">Back</a></p>
</main>
<script type="application/json" id="${MCP_COMPLETION_DATA_ID}">${inertJson(data)}</script>
<script>${COMPLETION_SCRIPT}</script>
</body>
</html>
`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
