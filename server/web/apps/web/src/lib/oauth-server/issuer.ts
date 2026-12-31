import {
  HOSTED_MCP_SERVERS,
  isAgentConnectionBrand,
  MCP_SERVER_RESOURCE_PATHS,
  OAUTH_ISSUER_PATH,
  type AgentConnectionBrand,
  type HostedMcpServer,
  type OAuthIssuerBinding,
} from './contract';

export const MCP_CANONICAL_ORIGINS_ENV = 'CANOPY_WEB_MCP_CANONICAL_ORIGINS';

export const LOCAL_MCP_ORIGIN = 'http://localhost:3000';

export type OAuthServerIdentity = {
  brand: AgentConnectionBrand;
  origin: string;
  issuer: OAuthIssuerBinding;
  resources: Readonly<Record<HostedMcpServer, string>>;
};

function canonicalOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    return null;
  }
  return url.origin === value ? value : null;
}

export function parseCanonicalOrigins(
  value: string | undefined,
): ReadonlyMap<AgentConnectionBrand, string> | null {
  const origins = new Map<AgentConnectionBrand, string>();
  if (value === undefined || value.trim() === '') return origins;
  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    if (separator < 0) return null;
    const brand = entry.slice(0, separator).trim();
    const origin = canonicalOrigin(entry.slice(separator + 1).trim());
    if (!isAgentConnectionBrand(brand) || origin === null) return null;
    if (origins.has(brand)) return null;
    origins.set(brand, origin);
  }
  return origins;
}

function defaultBrand(env: NodeJS.ProcessEnv): AgentConnectionBrand {
  const requested = env.CANOPY_WEB_DEFAULT_BRAND;
  return requested !== undefined && isAgentConnectionBrand(requested)
    ? requested
    : 'canopy';
}

export function canonicalOriginFor(
  brand: AgentConnectionBrand,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const configured = env[MCP_CANONICAL_ORIGINS_ENV];
  if (configured !== undefined && configured.trim() !== '') {
    return parseCanonicalOrigins(configured)?.get(brand) ?? null;
  }
  if (env.NODE_ENV === 'production') return null;
  return brand === defaultBrand(env) ? LOCAL_MCP_ORIGIN : null;
}

export function oauthServerIdentityFor(
  brand: AgentConnectionBrand,
  env: NodeJS.ProcessEnv = process.env,
): OAuthServerIdentity | null {
  const origin = canonicalOriginFor(brand, env);
  if (origin === null) return null;
  return {
    brand,
    origin,
    issuer: { brand, issuerUrl: `${origin}${OAUTH_ISSUER_PATH}` },
    resources: {
      account: `${origin}${MCP_SERVER_RESOURCE_PATHS.account}`,
      tasks: `${origin}${MCP_SERVER_RESOURCE_PATHS.tasks}`,
    },
  };
}

export function serverForIdentityResource(
  identity: OAuthServerIdentity,
  resource: string,
): HostedMcpServer | null {
  return (
    HOSTED_MCP_SERVERS.find(
      (server) => identity.resources[server] === resource,
    ) ?? null
  );
}
