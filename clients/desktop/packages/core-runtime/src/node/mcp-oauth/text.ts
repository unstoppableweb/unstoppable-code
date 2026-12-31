export const MCP_OAUTH_TEXT_MAX = 4096;

export function truncateMcpOAuthText(
  text: string,
  max: number = MCP_OAUTH_TEXT_MAX,
): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
