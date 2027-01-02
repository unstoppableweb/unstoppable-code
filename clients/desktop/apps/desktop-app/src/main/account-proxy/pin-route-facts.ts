export interface AccountProxyConfigRoute {
  readonly prefix: string | null;
  readonly models: readonly string[] | null;
}

export interface AccountProxyRouteFacts {
  readonly forceModelPrefix: boolean | null;
  readonly configRoutes: ReadonlyMap<string, AccountProxyConfigRoute>;
}

const AUTH_INDEX_PATTERN = /^[0-9a-f]{8,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeAccountProxyPrefix(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '');
  return trimmed && !trimmed.includes('/') ? trimmed : null;
}

function modelNames(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names: string[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const alias = typeof entry.alias === 'string' ? entry.alias.trim() : '';
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (alias || name) names.push(alias || name);
  }
  return names.length > 0 ? names : null;
}

export function parseAccountProxyRouteFacts(
  body: unknown,
): AccountProxyRouteFacts {
  const configRoutes = new Map<string, AccountProxyConfigRoute>();
  const routing =
    isRecord(body) && isRecord(body.routing) ? body.routing : null;
  const force =
    routing && !('force-model-prefix' in routing)
      ? false
      : routing?.['force-model-prefix'];
  const apiKeys = isRecord(body) ? body['api-keys'] : undefined;
  if (isRecord(apiKeys)) {
    for (const groups of Object.values(apiKeys)) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!isRecord(group)) continue;
        const groupPrefix = normalizeAccountProxyPrefix(group.prefix);
        const models = modelNames(group.models);
        const groupIndex =
          typeof group.auth_index === 'string'
            ? group.auth_index.toLowerCase()
            : '';
        if (AUTH_INDEX_PATTERN.test(groupIndex))
          configRoutes.set(groupIndex, { prefix: groupPrefix, models });
        const keys = Array.isArray(group.keys)
          ? group.keys
          : Array.isArray(group['api-key-entries'])
            ? group['api-key-entries']
            : [];
        for (const key of keys) {
          if (!isRecord(key)) continue;
          const authIndex =
            typeof key.auth_index === 'string'
              ? key.auth_index.toLowerCase()
              : '';
          if (!AUTH_INDEX_PATTERN.test(authIndex)) continue;
          const own =
            key.prefix === undefined || key.prefix === null
              ? groupPrefix
              : normalizeAccountProxyPrefix(key.prefix);
          configRoutes.set(authIndex, { prefix: own, models });
        }
      }
    }
  }
  return {
    forceModelPrefix: typeof force === 'boolean' ? force : null,
    configRoutes,
  };
}

export function parseCredentialModelIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.models)) return [];
  return body.models.flatMap((model) =>
    isRecord(model) && typeof model.id === 'string' && model.id.trim()
      ? [model.id.trim()]
      : [],
  );
}
