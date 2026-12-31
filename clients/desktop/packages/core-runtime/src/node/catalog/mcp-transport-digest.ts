import { createHash } from 'node:crypto';

function canonical(value: unknown, collation: string | undefined): unknown {
  if (Array.isArray(value))
    return value.map((entry: unknown) => canonical(entry, collation));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter((entry) => entry[1] !== undefined)
        .sort(([left], [right]) => left.localeCompare(right, collation))
        .map(([key, entry]) => [key, canonical(entry, collation)]),
    );
  }
  return value;
}

export function mcpTransportDigest(
  raw: unknown,
  identity: Readonly<Record<string, string>>,
  collation?: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical({ identity, raw }, collation)))
    .digest('hex');
}

export function mcpServerFileRevision(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function standaloneMcpTransportDigest(
  serverId: string,
  configId: string,
  definition: unknown,
  config: unknown,
  collation: string,
): string {
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value))
      : {};
  const source = record(definition);
  const variant = record(config);
  const credentialAware = (value: unknown): Record<string, unknown> => {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return {};
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        /(?:^|[_-])(?:auth(?:orization)?|token|secret|password|credential|api[_-]?key|private[_-]?key)(?:$|[_-])/i.test(
          key,
        )
          ? '<credential>'
          : entry,
      ]),
    );
  };
  const oauth = Object.fromEntries(
    Object.entries(record(source.oauth)).filter(
      ([key]) => key !== 'clientSecret',
    ),
  );
  return mcpTransportDigest(
    {
      definition: {
        type: source.type,
        command: source.command,
        args: source.args,
        url: source.url,
        headers: credentialAware(source.headers),
        oauth,
        httpAuthHandler: source.httpAuthHandler,
      },
      config: {
        enabled: variant.enabled,
        extraArgs: variant.extraArgs,
        envVars: credentialAware(variant.envVars),
        extraHeaders: credentialAware(variant.extraHeaders),
      },
    },
    { serverId, configId },
    collation,
  );
}
