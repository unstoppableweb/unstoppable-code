import type { CandidateEntity, EntityRow, EntityType } from '../types';

export interface EntityResolveResponse {
  verdict: 'SAME' | 'NEW';
  targetIndex: number | null;
}

export interface EntityExtractResponse {
  mentions: Array<{
    factIndex: number;
    entities: Array<{ name: string; entityType: EntityType }>;
  }>;
}

export const ENTITY_RESOLVE_SYSTEM_PROMPT = `You resolve a candidate engineering entity against existing canonical entities.
Return SAME only when the candidate and one existing entity name the same concrete
thing. Different services, repos, components, tools, APIs, config keys, and
environments remain distinct even when their names are similar. For SAME, set
targetIndex to the matching list index. For NEW, set targetIndex to null.
Respond with JSON matching the schema.`;

export function buildEntityResolvePrompt(
  candidate: CandidateEntity,
  existing: EntityRow[],
): string {
  const rendered = existing
    .map((entity, index) => {
      const aliases =
        entity.aliases.length === 0 ? 'none' : entity.aliases.join(', ');
      return `[${index}] ${entity.canonicalName} (${entity.entityType}; aliases: ${aliases})`;
    })
    .join('\n');
  return `Candidate: ${candidate.name} (${candidate.entityType})

Existing entities:
${rendered}`;
}

export const ENTITY_EXTRACT_SYSTEM_PROMPT = `You extract concrete named entities from durable engineering facts.
For each input fact, return its factIndex and 0–5 entities. Use SERVICE for
deployed services, systems, infrastructure, and environments; CODE for repos,
packages, components, classes, and files; and TOOL for CLIs, models, external
products, APIs, config keys, and environment variables. Canonicalize aggressively:
"backend-api pods" becomes "backend-api". For repositories, use the fullest name
present in the fact text — prefer "owner/repo" over a bare or colloquial name.
Never emit generic concepts such as "the code", "a bug", or "the user". Respond
with JSON matching the schema.`;

export function buildEntityExtractPrompt(
  facts: Array<{ index: number; factText: string }>,
): string {
  return facts.map((fact) => `${fact.index}: ${fact.factText}`).join('\n');
}
