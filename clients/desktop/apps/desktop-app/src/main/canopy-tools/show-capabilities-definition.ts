import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { z } from 'zod';

export const SHOW_CAPABILITIES_DESCRIPTION =
  'Show capability recommendation tiles in this chat when recommending skills, pipelines, automations, agents, plugins, MCP servers or collections. Supply a source-qualified id (such as local:<id> or shared:<id>) or an unambiguous name. For installed skills use builtin:app/canopy-pipeline-writing (also accepted: builtin:app:canopy-pipeline-writing); for plugin skills use superpowers:writing-plans or the full plugin:<marketplaceId>/<pluginName>:<skillName> ID. IDs are case-sensitive, never fall back to names, and fail on misses or observed collisions; partial inventories cannot prove global uniqueness of short locators, so prefer full IDs for disambiguation. Names are case-insensitive, with exact matches before prefixes and installed entries preferred within that pool; same-tier duplicates are ambiguous. Installed exact names require a complete installed tier; available exact names and all prefixes require both tiers complete. HTTPS URLs are labelled External and are not fetched or verified. Returns partial success and unresolved items when relevant inventories are incomplete.';
export const capabilityItemKinds = [
  'skill',
  'pipeline',
  'automation',
  'agent',
  'plugin',
  'mcp-server',
  'collection',
] as const;
const itemSchema = z
  .object({
    kind: z.enum(capabilityItemKinds),
    id: z.string().trim().min(1).max(512).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    url: z.string().trim().min(1).max(512).optional(),
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();
export const showCapabilitiesSchema = z
  .object({ items: z.array(itemSchema).min(1).max(8) })
  .strict();
export const showCapabilitiesJsonSchema = z.toJSONSchema(
  showCapabilitiesSchema,
) as unknown as JsonValue;
