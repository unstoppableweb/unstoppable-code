// What the account proxy's config and credential lists say about model
// prefixes (CAN-10365), read by the account-proxy service with each refresh.
// The rest of the pin logic (pin-routes.ts, chat-pins.ts) is built as its own
// file, loaded on first use, so it stays out of main's bundle.

/** What the server config says about one API-key account's routes. */
export interface AccountProxyConfigRoute {
  /** The key's own prefix, or its group's; null for none. */
  readonly prefix: string | null;
  /** The model names it publishes; null when its config lists none. */
  readonly models: readonly string[] | null;
}

/** The routing facts the server config reports. */
export interface AccountProxyRouteFacts {
  /**
   * `routing.force-model-prefix`, false when the routing section leaves it
   * out; null when the config has no routing section or a non-boolean value
   * (including null).
   */
  readonly forceModelPrefix: boolean | null;
  /** API-key accounts by `auth_index`. */
  readonly configRoutes: ReadonlyMap<string, AccountProxyConfigRoute>;
}

const AUTH_INDEX_PATTERN = /^[0-9a-f]{8,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** CLIProxyAPI trims a prefix of spaces and slashes and refuses one with a slash. */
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
    // A model's alias is the name clients ask for; without one, its name.
    const alias = typeof entry.alias === 'string' ? entry.alias.trim() : '';
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (alias || name) names.push(alias || name);
  }
  return names.length > 0 ? names : null;
}

/**
 * The routes `GET /v8/management/config` reports. A key's own `prefix`
 * overrides its group's; `null` or none inherits it. Key values in the same
 * objects are never read.
 */
export function parseAccountProxyRouteFacts(
  body: unknown,
): AccountProxyRouteFacts {
  const configRoutes = new Map<string, AccountProxyConfigRoute>();
  const routing =
    isRecord(body) && isRecord(body.routing) ? body.routing : null;
  // CLIProxyAPI (checked on 8.1.22) leaves an unset key out of its routing
  // section, and unset means off, its default. Without a routing section the
  // setting is unknown. Should an older proxy without prefixes be read as
  // off, provisioning a pin fails its route check instead of pinning.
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
        // A keyless group (openai-compatibility) is one credential, with its
        // id on the group; a keyed group's keys are one credential each.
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

/** Model ids from `GET /v8/management/credentials/models`. */
export function parseCredentialModelIds(body: unknown): string[] {
  if (!isRecord(body) || !Array.isArray(body.models)) return [];
  return body.models.flatMap((model) =>
    isRecord(model) && typeof model.id === 'string' && model.id.trim()
      ? [model.id.trim()]
      : [],
  );
}
