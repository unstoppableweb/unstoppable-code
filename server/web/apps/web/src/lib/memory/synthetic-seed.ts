import { createHash } from 'node:crypto';
import { MEMORY_CONSTANTS } from '@canopy/memory-engine';
import { Prisma } from '../../../generated/client';
import { prisma } from '@/lib/prisma';

const SYNTHETIC_PREFIX = '[WP4 synthetic]';
const SENTENCE_TEMPLATES = [
  'Service {service} uses port {port} in the {region} environment.',
  'Repository {repo} keeps its deployment configuration under {path}.',
  'Team {team} owns component {service} and reviews changes every {days} days.',
  'The {region} database proxy is named {service} and listens on {port}.',
] as const;

function pseudoRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function randomEmbedding(seed: number): string {
  const random = pseudoRandom(seed);
  const values = Array.from(
    { length: MEMORY_CONSTANTS.EMBEDDING_DIMS },
    () => random() * 2 - 1,
  );
  const magnitude = Math.sqrt(
    values.reduce((sum, value) => sum + value * value, 0),
  );
  return `[${values.map((value) => (value / magnitude).toFixed(6)).join(',')}]`;
}

function syntheticSentence(index: number): string {
  const template = SENTENCE_TEMPLATES[index % SENTENCE_TEMPLATES.length];
  if (template === undefined) throw new Error('Missing synthetic template');
  return `${SYNTHETIC_PREFIX} ${template
    .replace('{service}', `service-${index % 137}`)
    .replace('{port}', String(3000 + (index % 1000)))
    .replace('{region}', `region-${index % 12}`)
    .replace('{repo}', `repo-${index % 83}`)
    .replace('{path}', `config/service-${index % 137}.yaml`)
    .replace('{team}', `team-${index % 29}`)
    .replace('{days}', String(1 + (index % 14)))}`;
}

export async function seedSyntheticMemoryFacts(
  organizationId: number,
  count = 5_000,
): Promise<void> {
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
    throw new Error('organizationId must be a positive integer');
  }
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error('count must be a positive integer');
  }

  await prisma.memoryFact.deleteMany({
    where: {
      organizationId,
      factText: { startsWith: SYNTHETIC_PREFIX },
    },
  });

  const batchSize = 100;
  for (let start = 0; start < count; start += batchSize) {
    const rows = Array.from(
      { length: Math.min(batchSize, count - start) },
      (_, offset) => {
        const index = start + offset;
        const factText = syntheticSentence(index);
        const contentHash = createHash('sha256')
          .update(`${organizationId}:${factText}`)
          .digest('hex');
        const embedding = randomEmbedding(index + 1);
        return Prisma.sql`(
          gen_random_uuid(), ${organizationId}, ${factText}, 'OBSERVED', ${embedding}::vector,
          ${MEMORY_CONSTANTS.EMBEDDING_MODEL_ID}, ${contentHash}
        )`;
      },
    );
    await prisma.$executeRaw(Prisma.sql`
      INSERT INTO memory_facts (
        id, organization_id, fact_text, evidence_type, embedding,
        embedding_model, content_hash
      ) VALUES ${Prisma.join(rows)}
    `);
  }
}

export async function deleteSyntheticMemoryFacts(
  organizationId: number,
): Promise<void> {
  await prisma.memoryFact.deleteMany({
    where: {
      organizationId,
      factText: { startsWith: SYNTHETIC_PREFIX },
    },
  });
}

// Named so `word_similarity(normalized_name, 'service N')` clears the graph
// lane's trigram floor, and embedded as the exact unit vector the latency
// harness's FixedEmbedder emits — the seeded hub must actually MATCH probe
// queries, otherwise the graph lane silently never executes and the latency
// gate covers nothing.
const SYNTHETIC_HUB_ENTITY = `${SYNTHETIC_PREFIX} service hub/repo`;

function unitEmbedding(): string {
  const values = Array.from(
    { length: MEMORY_CONSTANTS.EMBEDDING_DIMS },
    () => 0,
  );
  values[0] = 1;
  return `[${values.join(',')}]`;
}

// Seeds the hub-entity worst case for the graph retrieval lane: one CODE
// entity linked to EVERY synthetic fact (the shape a repository entity takes
// once distill names the repo on most facts), so latency runs exercise the
// bounded hop expansion rather than an empty entity table.
export async function seedSyntheticMemoryEntities(
  organizationId: number,
): Promise<void> {
  await deleteSyntheticMemoryEntities(organizationId);
  const embedding = unitEmbedding();
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO memory_entities (
      id, organization_id, canonical_name, normalized_name, entity_type,
      aliases, embedding, embedding_model, created_at, updated_at
    ) VALUES (
      gen_random_uuid(), ${organizationId}, ${SYNTHETIC_HUB_ENTITY},
      ${SYNTHETIC_HUB_ENTITY}, 'CODE', '{}', ${embedding}::vector,
      ${MEMORY_CONSTANTS.EMBEDDING_MODEL_ID}, now(), now()
    )
  `);
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO memory_fact_entities (fact_id, entity_id, created_at)
    SELECT f.id, e.id, now()
    FROM memory_facts f
    JOIN memory_entities e
      ON e.organization_id = f.organization_id
     AND e.normalized_name = ${SYNTHETIC_HUB_ENTITY}
    WHERE f.organization_id = ${organizationId}
      AND f.fact_text LIKE ${`${SYNTHETIC_PREFIX}%`}
    ON CONFLICT DO NOTHING
  `);
}

export async function deleteSyntheticMemoryEntities(
  organizationId: number,
): Promise<void> {
  // memory_fact_entities rows cascade with the entity delete.
  await prisma.memoryEntity.deleteMany({
    where: { organizationId, normalizedName: SYNTHETIC_HUB_ENTITY },
  });
}
