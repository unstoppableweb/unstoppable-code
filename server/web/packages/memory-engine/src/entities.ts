import { MEMORY_CONSTANTS } from './constants';
import type { Embedder, LlmJson, MemoryStore } from './ports';
import {
  ENTITY_RESOLVE_SYSTEM_PROMPT,
  buildEntityResolvePrompt,
  type EntityResolveResponse,
} from './prompts/entities';
import { ENTITY_RESOLVE_RESPONSE_SCHEMA } from './prompts/schemas';
import type {
  CandidateEntity,
  EntityRow,
  MemoryConfigSnapshot,
  RankedEntity,
} from './types';

export interface EntityDependencies {
  signal?: AbortSignal;
  store: MemoryStore;
  embedder: Embedder;
  llm: LlmJson;
  config: MemoryConfigSnapshot;
  log: (event: object) => void;
}

export interface EntityLinkStats {
  linked: number;
  created: number;
  aliased: number;
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function canonicalSurface(name: string): string {
  return name.replace(/\s+/g, ' ').trim();
}

function bestCosine(matches: RankedEntity[]): RankedEntity | null {
  return matches.reduce<RankedEntity | null>((best, match) => {
    if (match.cosine === null) return best;
    if (best === null || best.cosine === null || match.cosine > best.cosine) {
      return match;
    }
    return best;
  }, null);
}

function needsTieBreak(matches: RankedEntity[]): boolean {
  return matches.some(
    (match) =>
      (match.cosine !== null &&
        match.cosine >= MEMORY_CONSTANTS.ENTITY_TIEBREAK_COSINE) ||
      (match.trigram !== null &&
        match.trigram >= MEMORY_CONSTANTS.ENTITY_TIEBREAK_TRIGRAM),
  );
}

async function noteSameEntity(
  deps: EntityDependencies,
  candidate: CandidateEntity,
  normalizedName: string,
  entity: EntityRow,
): Promise<number> {
  if (candidate.entityType !== entity.entityType) {
    deps.log({
      event: 'entity_type_mismatch',
      candidateType: candidate.entityType,
      existingType: entity.entityType,
    });
  }
  if (
    normalizedName === entity.normalizedName ||
    entity.aliases.includes(normalizedName)
  ) {
    return 0;
  }
  deps.signal?.throwIfAborted();
  await deps.store.addEntityAlias(entity.id, normalizedName);
  entity.aliases.push(normalizedName);
  return 1;
}

async function resolveEntity(
  deps: EntityDependencies,
  organizationId: number,
  candidate: CandidateEntity,
  normalizedName: string,
): Promise<{
  entity: EntityRow;
  created: number;
  aliased: number;
}> {
  const exact = await deps.store.findEntityByName(
    organizationId,
    normalizedName,
  );
  if (exact !== null) {
    return {
      entity: exact,
      created: 0,
      aliased: await noteSameEntity(deps, candidate, normalizedName, exact),
    };
  }

  const surface = canonicalSurface(candidate.name);
  const [candidateEmbedding] = await deps.embedder.embed(
    [surface],
    deps.config.embedderId,
    { signal: deps.signal },
  );
  const embedding = candidateEmbedding ?? [];
  const matches = await deps.store.searchEntities({
    organizationId,
    embedding,
    name: normalizedName,
    limit: MEMORY_CONSTANTS.ENTITY_RESOLVE_CANDIDATES,
  });
  const strongest = bestCosine(matches);
  let same: EntityRow | null = null;
  if (
    strongest !== null &&
    strongest.cosine !== null &&
    strongest.cosine >= MEMORY_CONSTANTS.ENTITY_AUTO_MATCH_COSINE
  ) {
    same = strongest.entity;
  } else if (needsTieBreak(matches)) {
    const judgment = await deps.llm.complete<EntityResolveResponse>({
      signal: deps.signal,
      model: deps.config.judgeModel,
      system: ENTITY_RESOLVE_SYSTEM_PROMPT,
      user: buildEntityResolvePrompt(
        candidate,
        matches.map((match) => match.entity),
      ),
      schema: ENTITY_RESOLVE_RESPONSE_SCHEMA,
    });
    if (judgment.value.verdict === 'SAME') {
      const target =
        judgment.value.targetIndex === null
          ? undefined
          : matches[judgment.value.targetIndex];
      if (target === undefined) {
        deps.log({ event: 'entity_invalid_target' });
      } else {
        same = target.entity;
      }
    }
  }

  if (same !== null) {
    return {
      entity: same,
      created: 0,
      aliased: await noteSameEntity(deps, candidate, normalizedName, same),
    };
  }

  deps.signal?.throwIfAborted();
  const id = await deps.store.insertEntity({
    organizationId,
    canonicalName: surface,
    normalizedName,
    entityType: candidate.entityType,
    aliases: [],
    embedding,
    embeddingModel: deps.config.embedderId,
  });
  return {
    entity: {
      id,
      organizationId,
      canonicalName: surface,
      normalizedName,
      entityType: candidate.entityType,
      aliases: [],
      embedding,
      embeddingModel: deps.config.embedderId,
      createdAt: new Date(),
    },
    created: 1,
    aliased: 0,
  };
}

export async function resolveAndLinkEntities(
  deps: EntityDependencies,
  organizationId: number,
  factIdToCandidates: Map<string, CandidateEntity[]>,
): Promise<EntityLinkStats> {
  deps.signal?.throwIfAborted();
  const stats: EntityLinkStats = { linked: 0, created: 0, aliased: 0 };
  const resolved = new Map<string, EntityRow>();

  for (const [factId, candidates] of Array.from(factIdToCandidates.entries())) {
    const valid: Array<{
      candidate: CandidateEntity;
      normalizedName: string;
    }> = [];
    const factNames = new Set<string>();
    for (const candidate of candidates) {
      const normalizedName = normalizeName(candidate.name);
      if (
        normalizedName.length === 0 ||
        normalizedName.length > 200 ||
        factNames.has(normalizedName)
      ) {
        continue;
      }
      factNames.add(normalizedName);
      valid.push({ candidate, normalizedName });
      if (valid.length >= MEMORY_CONSTANTS.MAX_ENTITIES_PER_FACT) break;
    }

    const entityIds: string[] = [];
    for (const item of valid) {
      deps.signal?.throwIfAborted();
      let entity = resolved.get(item.normalizedName);
      if (entity === undefined) {
        const resolution = await resolveEntity(
          deps,
          organizationId,
          item.candidate,
          item.normalizedName,
        );
        entity = resolution.entity;
        resolved.set(item.normalizedName, entity);
        stats.created += resolution.created;
        stats.aliased += resolution.aliased;
      } else if (entity.entityType !== item.candidate.entityType) {
        deps.log({
          event: 'entity_type_mismatch',
          candidateType: item.candidate.entityType,
          existingType: entity.entityType,
        });
      }
      entityIds.push(entity.id);
    }
    if (entityIds.length === 0) continue;
    deps.signal?.throwIfAborted();
    await deps.store.linkFactEntities(factId, entityIds);
    stats.linked += entityIds.length;
  }
  return stats;
}
