import {
  classifyHarnessCompatibility,
  COMPATIBILITY_RULES_VERSION,
  COMPATIBILITY_WIRE_VERSION,
  PLUGIN_HARNESSES,
  type HarnessCompatibilityEvidence,
  type CompatibilityFacetEvidence,
} from '@canopy/plugin-interop';
import { isCuratedMcpProviderConnector } from '@canopy/protocol/mcp-catalog';
import {
  parseHarnessCompatibility,
  type HarnessCompatibility,
} from '@canopy/protocol/plugins';

const MAX_CACHED_ITEMS = 1024;
const derived = new Map<
  string,
  {
    fingerprint: string;
    value: HarnessCompatibility | undefined;
  }
>();

/** File metadata is already validated and revisioned by curated ingestion. */
export function catalogSkillCompatibilityEvidence(source: {
  files: readonly {
    path: string;
    size: number | null;
    referenceFile: { size: number } | null;
  }[];
}): Extract<HarnessCompatibilityEvidence, { kind: 'skill' }> {
  const definition = source.files.find((file) => file.path === 'SKILL.md');
  const size = definition?.referenceFile?.size ?? definition?.size;
  return {
    kind: 'skill',
    complete: typeof size === 'number' && Number.isInteger(size) && size >= 0,
    hasContent: typeof size === 'number' && size > 0,
  };
}

/** Both curated APIs use the same original skill and linked-server evidence. */
export function catalogPluginCompatibilityEvidence(source: {
  skills: readonly {
    curatedSkill: Parameters<typeof catalogSkillCompatibilityEvidence>[0];
  }[];
  mcpServers: readonly {
    curatedMcpServer: Parameters<typeof catalogMcpCompatibilityEvidence>[0];
  }[];
}): HarnessCompatibilityEvidence {
  const skills = source.skills.map((link) =>
    catalogSkillCompatibilityEvidence(link.curatedSkill),
  );
  const mcp = source.mcpServers.map((link) =>
    catalogMcpCompatibilityEvidence(link.curatedMcpServer),
  );
  const facet: CompatibilityFacetEvidence = {
    complete: skills.every((skill) => skill.complete && skill.hasContent),
    rootApp: false,
    inventory: {
      skills,
      commands: [],
      agents: [],
      apps: [],
      hooks: [],
      mods: [],
      mcpServers: mcp,
      lspServers: [],
    },
    mcpHarnesses: mcp.map((server) =>
      server.complete ? server.supportedHarnesses : undefined,
    ),
    mcpAccountOnly: mcp.map((server) => server.providerAccountOnly),
  };
  return { kind: 'plugin', publisherManifests: [], facets: { claude: facet } };
}

/**
 * Curated catalogs have no repository ingest. Their database snapshot refresh
 * is the derivation boundary: projectors only consume these cached results.
 * Identity, revision, normalized evidence and rule version fence every reuse,
 * including linked MCP changes that do not change a plugin's content hash.
 */
export function refreshCatalogHarnessCompatibility(
  identity: string,
  revision: string,
  evidence: HarnessCompatibilityEvidence,
): HarnessCompatibility | undefined {
  const fingerprint = JSON.stringify([
    COMPATIBILITY_WIRE_VERSION,
    COMPATIBILITY_RULES_VERSION,
    revision,
    evidence,
  ]);
  const previous = derived.get(identity);
  if (previous?.fingerprint === fingerprint) {
    // Reinsert so eviction drops the least recently read item.
    derived.delete(identity);
    derived.set(identity, previous);
    return parseHarnessCompatibility(previous.value);
  }
  let value: HarnessCompatibility | undefined;
  try {
    value = classifyHarnessCompatibility(evidence);
  } catch {
    value = undefined;
  }
  derived.delete(identity);
  if (derived.size >= MAX_CACHED_ITEMS) {
    const oldest = derived.keys().next();
    if (!oldest.done) derived.delete(oldest.value);
  }
  derived.set(identity, { fingerprint, value });
  return parseHarnessCompatibility(value);
}

/** Catalog connection policy, independent of credentials and connection state. */
export function catalogMcpCompatibilityEvidence(source: {
  transport: string;
  url: string;
  providerConnector: unknown;
}): Extract<HarnessCompatibilityEvidence, { kind: 'mcp' }> {
  const connector = source.providerConnector;
  const accountOnly = connector !== undefined && connector !== null;
  const validConnector = isCuratedMcpProviderConnector(connector);
  const url = typeof source.url === 'string' ? source.url.trim() : undefined;
  let endpointKnown = url === '';
  if (url) {
    try {
      const endpoint = new URL(url);
      endpointKnown =
        endpoint.protocol === 'https:' || endpoint.protocol === 'http:';
    } catch {
      endpointKnown = false;
    }
  }
  return {
    kind: 'mcp',
    complete: accountOnly
      ? validConnector
      : typeof source.transport === 'string' &&
        source.transport.toLowerCase() === 'http' &&
        endpointKnown,
    hasContent: accountOnly || (url !== undefined && url.length > 0),
    supportedHarnesses: accountOnly
      ? validConnector
        ? connector.providers
        : []
      : PLUGIN_HARNESSES.filter((id) => id !== 'antigravity'),
    providerAccountOnly: accountOnly,
  };
}
