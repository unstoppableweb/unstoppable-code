export function mcpEndpointKey(server: {
  type: 'command' | 'http';
  url?: string;
  urlHost?: string;
}): string | null {
  if (server.type === 'command') return 'command';
  if (server.urlHost !== undefined && server.urlHost !== '') {
    return `http:${server.urlHost.toLowerCase()}`;
  }
  if (server.url === undefined || server.url === '') return null;
  try {
    const host = new URL(server.url).hostname;
    return host === '' ? null : `http:${host.toLowerCase()}`;
  } catch {
    return null;
  }
}
