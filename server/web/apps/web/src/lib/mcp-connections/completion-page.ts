import {
  MCP_CONNECTIONS_CHANNEL,
  mcpConnectionCompletionMessage,
  type McpConnectionCompletion,
} from './completion-message';

export const MCP_COMPLETION_DATA_ID = 'mcp-connection-completion';

const RETURN_DELAY_MS = 400;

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
  return `Couldn’t finish logging in${name === undefined ? '' : ` to ${name}`}. Close this tab.`;
}

export interface McpConnectionCompletionPageInput {
  readonly next: string;
  readonly completion: McpConnectionCompletion;
  readonly serverName?: string;
  readonly broadcast?: boolean;
  readonly detail?: string;
}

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
<title>${escapeHtml(completion.outcome === 'connected' ? 'Signed in' : 'Couldn’t finish logging in')}</title>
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
