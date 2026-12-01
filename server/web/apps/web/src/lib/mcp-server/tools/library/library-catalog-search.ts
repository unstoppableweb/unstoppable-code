import { z } from 'zod';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { listCuratedAutomations } from '@/lib/curated-automations/catalog-service';
import { listActiveCuratedPlugins } from '@/lib/curated-plugins/catalog-service';
import { listCuratedPipelines } from '@/lib/curated-pipelines/catalog-service';
import { isCuratedPluginCatalogEnabled } from '@/lib/feature-flags/curated-plugins';
import { listMarketplaceSkills } from '@/lib/plugin-marketplaces/marketplace-skills';
import { listSystemMarketplaceCatalog } from '@/lib/plugin-marketplaces/marketplace-catalog';
import { defineTool } from '../../define-tool';
import { toolError } from '../../tool-errors';

const SEARCH_LANES = [
  'curated_pipeline',
  'curated_plugin',
  'curated_automation',
  'marketplace_skill',
  'system_marketplace_plugin',
] as const;

const DEFAULT_LIMIT = 8;
const MAX_LIMIT = 8;
const SERVICE_LIMIT = 100;
const MAX_OUTPUT_BYTES = 30 * 1024;

const inputSchema = z.strictObject({
  query: z.string().trim().min(1).max(120),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
  lanes: z
    .array(z.enum(SEARCH_LANES))
    .min(1)
    .max(SEARCH_LANES.length)
    .optional(),
});

const searchResultSchema = z.strictObject({
  lane: z.enum(SEARCH_LANES),
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(96),
  description: z.string().max(200),
  categories: z.array(z.string().max(40)).max(4),
  version: z.string().max(32).nullable(),
  authorName: z.string().max(48).nullable(),
  sourceName: z.string().max(48).nullable(),
  truncated: z.boolean(),
});

const outputSchema = z.strictObject({
  query: z.string().max(120),
  results: z.array(searchResultSchema).max(MAX_LIMIT),
  truncated: z.boolean(),
});

type SearchLane = (typeof SEARCH_LANES)[number];
type SearchResult = z.infer<typeof searchResultSchema>;
type SearchInput = z.infer<typeof inputSchema>;

type CatalogEntry = {
  id: string;
  lane: SearchLane;
  name: string;
  description: string;
  categories: readonly string[];
  version: string | null;
  authorName: string | null;
  sourceName: string | null;
};

function safeText(
  value: unknown,
  maxLength: number,
): { value: string; truncated: boolean } {
  if (typeof value !== 'string') return { value: '', truncated: value != null };
  const normalized = value
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const text = normalized.slice(0, maxLength);
  return { value: text, truncated: text !== value };
}

function safeNullableText(
  value: unknown,
  maxLength: number,
): { value: string | null; truncated: boolean } {
  const safe = safeText(value, maxLength);
  return {
    value: safe.value.length > 0 ? safe.value : null,
    truncated: safe.truncated,
  };
}

function safeCategories(value: unknown): {
  values: string[];
  truncated: boolean;
} {
  if (!Array.isArray(value)) return { values: [], truncated: value != null };
  const values: string[] = [];
  let truncated = value.length > 4;
  for (const category of value.slice(0, 4)) {
    const safe = safeText(category, 40);
    truncated ||= safe.truncated;
    if (safe.value) values.push(safe.value);
  }
  return { values, truncated };
}

function matchesQuery(entry: CatalogEntry, query: string): boolean {
  const normalized = query.toLocaleLowerCase();
  return [entry.id, entry.name, entry.description, ...entry.categories].some(
    (value) => value.toLocaleLowerCase().includes(normalized),
  );
}

function projectEntry(entry: CatalogEntry): SearchResult | null {
  const id = safeText(entry.id, 128);
  const name = safeText(entry.name, 96);
  if (!id.value || !name.value) return null;
  const description = safeText(entry.description, 200);
  const categories = safeCategories(entry.categories);
  const version = safeNullableText(entry.version, 32);
  const authorName = safeNullableText(entry.authorName, 48);
  const sourceName = safeNullableText(entry.sourceName, 48);
  return {
    lane: entry.lane,
    id: id.value,
    name: name.value,
    description: description.value,
    categories: categories.values,
    version: version.value,
    authorName: authorName.value,
    sourceName: sourceName.value,
    truncated:
      id.truncated ||
      name.truncated ||
      description.truncated ||
      categories.truncated ||
      version.truncated ||
      authorName.truncated ||
      sourceName.truncated,
  };
}

function interleave(
  lanes: readonly SearchResult[][],
  limit: number,
): SearchResult[] {
  const results: SearchResult[] = [];
  for (let index = 0; results.length < limit; index += 1) {
    let added = false;
    for (const lane of lanes) {
      const entry = lane[index];
      if (entry) {
        results.push(entry);
        added = true;
        if (results.length === limit) break;
      }
    }
    if (!added) break;
  }
  return results;
}

function requestedLanes(input: SearchInput): ReadonlySet<SearchLane> {
  return new Set(input.lanes ?? SEARCH_LANES);
}

function makeSearchParams(query: string): URLSearchParams {
  return new URLSearchParams({ limit: String(SERVICE_LIMIT), q: query });
}

/**
 * Searches only public, reviewed, brand-visible catalog lanes. This deliberately
 * does not reuse the Portal Marketplace aggregator, which requires a browser
 * session, and never searches private Library, template, blueprint, or MCP data.
 */
export const libraryCatalogSearch = defineTool({
  name: 'library_catalog_search',
  server: 'account',
  title: 'Search the Library catalog',
  description:
    'Searches a bounded set of curated and reviewed, brand-visible Library catalog entries. Results are discovery metadata only and never include private Library items or item content. Truncation flags identify shortened metadata or omitted matching results.',
  group: 'library',
  access: 'read',
  requiredScope: 'library:read',
  minOrganizationRole: null,
  lapsedOrganization: 'allowed',
  backingStatus: 'new',
  featureGates: [],
  hostSupport: null,
  hostFeatureGates: null,
  requiredHostCapability: null,
  paging: null,
  confirmation: null,
  markers: {
    defaultOff: false,
    spendsCredits: false,
    sendsEmail: false,
    publicEffect: false,
    actsOnRemote: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  idempotency: 'inherent',
  parityTestReference: {
    status: 'wired',
    path: 'apps/web/src/lib/mcp-server/tools/__tests__/library/catalog.test.ts',
    testCase:
      'searches only the allowlisted brand-visible catalog lanes and returns summary metadata',
  },
  shippingPreconditions: [],
  shippingSlice: 'S7',
  input: inputSchema,
  output: outputSchema,
  run: async (input) => {
    try {
      const brand = await getBrandForCurrentRequest();
      const selectedLanes = requestedLanes(input);
      const params = makeSearchParams(input.query);
      const laneResults: SearchResult[][] = [];
      let sourceTruncated = false;

      if (selectedLanes.has('curated_pipeline')) {
        const pipelines = await listCuratedPipelines(brand.id, params);
        sourceTruncated ||= typeof pipelines.nextCursor === 'string';
        laneResults.push(
          pipelines.data
            .map((pipeline) =>
              projectEntry({
                lane: 'curated_pipeline',
                id: pipeline.key,
                name: pipeline.name,
                description: pipeline.shortDescription,
                categories: pipeline.categories,
                version: pipeline.version,
                authorName: pipeline.authorName,
                sourceName: null,
              }),
            )
            .filter((entry): entry is SearchResult => entry !== null),
        );
      }

      if (selectedLanes.has('curated_plugin')) {
        const pluginsEnabled = await isCuratedPluginCatalogEnabled();
        if (pluginsEnabled) {
          const plugins = await listActiveCuratedPlugins(brand.id);
          laneResults.push(
            plugins
              .map((plugin) => ({
                lane: 'curated_plugin' as const,
                id: plugin.key,
                name: plugin.name,
                description: plugin.shortDescription,
                categories: plugin.categories,
                version: plugin.version ?? null,
                authorName: plugin.authorName ?? null,
                sourceName: null,
              }))
              .filter((plugin) => matchesQuery(plugin, input.query))
              .map(projectEntry)
              .filter((entry): entry is SearchResult => entry !== null),
          );
        }
      }

      if (selectedLanes.has('curated_automation')) {
        const automations = await listCuratedAutomations(brand.id, params);
        sourceTruncated ||= typeof automations.nextCursor === 'string';
        laneResults.push(
          automations.data
            .map((automation) =>
              projectEntry({
                lane: 'curated_automation',
                id: automation.key,
                name: automation.name,
                description: automation.shortDescription,
                categories: automation.categories,
                version: null,
                authorName: automation.authorName,
                sourceName: null,
              }),
            )
            .filter((entry): entry is SearchResult => entry !== null),
        );
      }

      if (selectedLanes.has('marketplace_skill')) {
        const skills = await listMarketplaceSkills(brand.id, input.query);
        laneResults.push(
          skills
            .map((skill) => ({
              lane: 'marketplace_skill' as const,
              id: skill.externalId ?? skill.sharePath,
              name: skill.name,
              description: skill.description,
              categories: [],
              version: null,
              authorName: null,
              sourceName: skill.sourceLabel ?? null,
            }))
            .map(projectEntry)
            .filter((entry): entry is SearchResult => entry !== null),
        );
      }

      if (selectedLanes.has('system_marketplace_plugin')) {
        const catalogs = await listSystemMarketplaceCatalog(brand.id);
        const plugins = catalogs.flatMap((catalog) =>
          catalog.plugins.map((plugin) => ({
            lane: 'system_marketplace_plugin' as const,
            id: `${catalog.id}/${plugin.pluginKey}`,
            name: plugin.name,
            description: plugin.description,
            categories: plugin.categories,
            version: plugin.version,
            authorName: plugin.authorName ?? null,
            sourceName: catalog.name,
          })),
        );
        laneResults.push(
          plugins
            .filter((plugin) => matchesQuery(plugin, input.query))
            .map(projectEntry)
            .filter((entry): entry is SearchResult => entry !== null),
        );
      }

      const resultLimit = input.limit ?? DEFAULT_LIMIT;
      const totalMatched = laneResults.reduce(
        (total, lane) => total + lane.length,
        0,
      );
      const results = interleave(laneResults, resultLimit);
      let truncated = sourceTruncated || totalMatched > results.length;
      let output = { query: input.query, results, truncated };
      while (
        Buffer.byteLength(JSON.stringify(output), 'utf8') > MAX_OUTPUT_BYTES &&
        output.results.length > 0
      ) {
        output = {
          query: input.query,
          results: output.results.slice(0, -1),
          truncated: true,
        };
        truncated = true;
      }
      if (output.truncated !== truncated) output = { ...output, truncated };
      return {
        ok: true,
        output,
        text: `Found ${output.results.length} Library catalog ${output.results.length === 1 ? 'entry' : 'entries'}${output.truncated ? ' (some results were truncated)' : ''}.`,
      };
    } catch {
      return {
        ok: false,
        error: toolError(
          'internal_error',
          'The Library catalog could not be searched.',
        ),
      };
    }
  },
});
