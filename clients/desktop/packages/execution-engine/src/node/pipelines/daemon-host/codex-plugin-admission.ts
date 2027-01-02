import type { McpHttpAuthHandler } from '../../../types/mcp-servers';

export interface CodexPluginAdmissionServer {
  readonly target: string;
  readonly identity: string;
}

export interface CodexPluginSourceFacts {
  readonly servable: boolean;
  readonly httpServers: readonly CodexPluginAdmissionServer[];
  readonly overrides: readonly {
    readonly target: string;
    readonly handler: McpHttpAuthHandler;
  }[];
}

export interface CodexPluginAdmissionAlias {
  readonly plugins: boolean;
  readonly source?:
    | { readonly kind: 'agent'; readonly facts: CodexPluginSourceFacts }
    | { readonly kind: 'collection'; readonly collectionId: string };
}

export interface CodexPluginAdmissionInput {
  readonly collections: Readonly<Record<string, CodexPluginSourceFacts>>;
  readonly aliases: Readonly<Record<string, CodexPluginAdmissionAlias>>;
  readonly defaultHandler: McpHttpAuthHandler | null;
  readonly routesMax: number;
}

export type CodexPluginAdmissionRefusal =
  | 'unknown_source'
  | 'unservable_source'
  | 'auth_default'
  | 'auth_override'
  | 'route_cap';

export interface CodexPluginAdmission {
  decide(
    collectionId: string | undefined,
    aliasId: string | undefined,
  ): 'daemon' | CodexPluginAdmissionRefusal;
  readonly routes: number;
  readonly routeCapExceeded: boolean;
}

const pairKey = (
  collectionId: string | undefined,
  aliasId: string | undefined,
): string => JSON.stringify([collectionId ?? null, aliasId ?? null]);

function decidePair(
  input: CodexPluginAdmissionInput,
  collectionId: string | undefined,
  aliasId: string | undefined,
):
  | { readonly kind: 'refused'; readonly why: CodexPluginAdmissionRefusal }
  | { readonly kind: 'admitted'; readonly servers: readonly string[] } {
  const sources: CodexPluginSourceFacts[] = [];
  if (collectionId !== undefined) {
    const facts = input.collections[collectionId];
    if (!facts) return { kind: 'refused', why: 'unknown_source' };
    sources.push(facts);
  }
  if (aliasId !== undefined) {
    const alias = input.aliases[aliasId];
    if (!alias) return { kind: 'refused', why: 'unknown_source' };
    const source = alias.source;
    if (source?.kind === 'agent') sources.push(source.facts);
    else if (source?.kind === 'collection') {
      const facts = input.collections[source.collectionId];
      if (!facts) return { kind: 'refused', why: 'unknown_source' };
      sources.push(facts);
    } else if (alias.plugins) return { kind: 'refused', why: 'unknown_source' };
  }
  if (sources.some((facts) => !facts.servable))
    return { kind: 'refused', why: 'unservable_source' };
  const servers = sources.flatMap((facts) => facts.httpServers);
  if (servers.length === 0) return { kind: 'admitted', servers: [] };
  if (input.defaultHandler !== 'canopy')
    return { kind: 'refused', why: 'auth_default' };
  const elsewhere = new Set(
    sources.flatMap((facts) =>
      facts.overrides
        .filter((override) => override.handler !== 'canopy')
        .map((override) => override.target),
    ),
  );
  if (servers.some((server) => elsewhere.has(server.target)))
    return { kind: 'refused', why: 'auth_override' };
  return {
    kind: 'admitted',
    servers: servers.map((server) => server.identity),
  };
}

export function admitCodexPluginSteps(
  input: CodexPluginAdmissionInput,
): CodexPluginAdmission {
  const collectionIds = [undefined, ...Object.keys(input.collections)];
  const aliasIds = [undefined, ...Object.keys(input.aliases)];
  const decisions = new Map<string, ReturnType<typeof decidePair>>();
  const routes = new Set<string>();
  for (const collectionId of collectionIds)
    for (const aliasId of aliasIds) {
      const decision = decidePair(input, collectionId, aliasId);
      decisions.set(pairKey(collectionId, aliasId), decision);
      if (decision.kind === 'admitted')
        for (const server of decision.servers) routes.add(server);
    }
  const routeCapExceeded = routes.size > input.routesMax;
  return {
    routes: routes.size,
    routeCapExceeded,
    decide(collectionId, aliasId) {
      const decision = decisions.get(pairKey(collectionId, aliasId)) ?? {
        kind: 'refused' as const,
        why: 'unknown_source' as const,
      };
      if (decision.kind === 'refused') return decision.why;
      const plugins =
        collectionId !== undefined ||
        (aliasId !== undefined && input.aliases[aliasId]?.plugins === true);
      if (routeCapExceeded && plugins) return 'route_cap';
      return 'daemon';
    },
  };
}
