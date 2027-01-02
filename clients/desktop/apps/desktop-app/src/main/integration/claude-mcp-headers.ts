import type { ResolvedMcpServerBinding } from '../plugins/plugin-resolver';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readBackClaudeMcpHeaders(
  mcpServers: Readonly<Record<string, unknown>>,
  bindings: Readonly<Record<string, ResolvedMcpServerBinding>>,
  hostServers: Readonly<Record<string, unknown>> | undefined,
): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  for (const [name, server] of Object.entries(mcpServers)) {
    const readBack =
      (hostServers !== undefined &&
        Object.prototype.hasOwnProperty.call(hostServers, name)) ||
      (Object.prototype.hasOwnProperty.call(bindings, name) &&
        bindings[name]?.binding.kind === 'device');
    if (
      !readBack ||
      !isRecord(server) ||
      server.type !== 'http' ||
      typeof server.url !== 'string' ||
      server.headersHelper !== undefined ||
      !isRecord(server.headers)
    )
      continue;
    const entries = Object.entries(server.headers);
    const strings = entries.filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    );
    if (strings.length > 0 && strings.length === entries.length)
      result.set(name, Object.fromEntries(strings));
  }
  return result;
}
