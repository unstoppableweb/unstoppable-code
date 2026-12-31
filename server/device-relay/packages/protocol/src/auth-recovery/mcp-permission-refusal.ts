const REFUSED =
  " refused this request. Its connection lacks a permission, and reconnecting won't add it.";
const NAME_MAX = 200;

function nameOf(displayName: string): string {
  return displayName.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

export function mcpPermissionRefusalText(displayName: string): string {
  return `${nameOf(displayName) || 'The MCP server'}${REFUSED}`;
}

export function readMcpPermissionRefusal(text: string): string | undefined {
  const [line = ''] = text.split('\n', 1);
  if (!line.endsWith(REFUSED)) return undefined;
  const name = line.slice(0, -REFUSED.length);
  return name.length > 0 && name === nameOf(name) ? name : undefined;
}
