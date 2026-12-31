import { realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mcpTransportDigest } from '@canopy/core-runtime/node/catalog/mcp-transport-digest';

export { mcpTransportDigest };

export function accountMcpTransportDigest(connection: {
  id: string;
  serverKey: string;
  configId: string;
}): string {
  return mcpTransportDigest(
    { kind: 'account', connectionId: connection.id },
    { serverId: connection.serverKey, configId: connection.configId },
  );
}

export function inheritedPluginMcpTransportDigest(
  raw: unknown,
  identity: Readonly<Record<string, string>>,
): string {
  const credentialKey = (key: string): boolean =>
    /(?:^|[_-])(?:auth(?:orization)?|token|secret|password|credentials?|api[_-]?key|private[_-]?key)$/i.test(
      key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'),
    );
  const redactUrl = (value: string): string => {
    if (!/^https?:\/\//i.test(value)) return value;
    try {
      const url = new URL(value);
      if (url.username) url.username = '<credential>';
      if (url.password) url.password = '<credential>';
      for (const key of Array.from(new Set(url.searchParams.keys()))) {
        if (credentialKey(key)) url.searchParams.set(key, '<credential>');
      }
      return url.toString();
    } catch {
      return value;
    }
  };
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') return redactUrl(value);
    if (Array.isArray(value)) return value.map(redact);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        if (key === 'env_http_headers') return [key, entry];
        if (credentialKey(key)) return [key, '<credential>'];
        if (key === 'args' && Array.isArray(entry)) {
          return [
            key,
            entry.map((argument: unknown, index: number) => {
              const previous: unknown = entry[index - 1];
              if (
                typeof previous === 'string' &&
                /^--?[^=]+$/.test(previous) &&
                credentialKey(previous)
              )
                return '<credential>';
              if (typeof argument !== 'string') return redact(argument);
              const assignment = /^(--?[^=]+)=/.exec(argument);
              if (assignment && credentialKey(assignment[1]))
                return `${assignment[1]}=<credential>`;
              return redact(argument);
            }),
          ];
        }
        return [key, redact(entry)];
      }),
    );
  };
  return mcpTransportDigest(redact(raw), identity);
}

export function inheritedPluginInstallDigest(root: string): string {
  return createHash('sha256').update(realpathSync(root)).digest('hex');
}
