import { z } from 'zod';
import type {
  ExplorerFact,
  ExplorerFactDetail,
  ExplorerRankedFact,
} from '@/lib/memory-explorer/types';
import { canonicalUuidSchema, organizationIdSchema } from '../org/common';

const dateTimeSchema = z.iso.datetime().max(40);

export const MEMORY_FACTS_LIST_DEFAULT_LIMIT = 6;
export const MEMORY_FACTS_LIST_MAX_LIMIT = 6;

// These character caps are sized against worst-case JSON escaping (six bytes
// per UTF-16 code unit), not only the UTF-8 size of ordinary text.
const MAX_FACT_TEXT = 512;
const MAX_EVIDENCE_QUOTE = 256;
const MAX_ENTITY_NAME = 64;
const MAX_ENTITIES = 5;
const MAX_FACT_SOURCES = 10;
const MAX_CHAIN_FACTS = 20;
const MAX_SOURCE_ACTOR_NAME = 64;
const MAX_SOURCE_ACTOR_EMAIL = 128;
const MAX_CHAIN_FACT_TEXT = 128;
const MAX_OMITTED_COUNT = 1_000_000;

const evidenceTypeSchema = z.enum(['OBSERVED', 'ASSERTED', 'INFERRED']);
const livenessSchema = z.enum(['live', 'superseded']);

export const memoryFactsListInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  query: z.string().max(512).optional(),
  evidenceType: evidenceTypeSchema.optional(),
  liveness: z.enum(['live', 'superseded', 'all']).optional(),
  actorExternalId: canonicalUuidSchema.optional(),
  from: dateTimeSchema.optional(),
  to: dateTimeSchema.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MEMORY_FACTS_LIST_MAX_LIMIT)
    .default(MEMORY_FACTS_LIST_DEFAULT_LIMIT),
  cursor: canonicalUuidSchema.optional(),
});

const entitySchema = z.strictObject({
  id: canonicalUuidSchema,
  canonicalName: z.string().max(MAX_ENTITY_NAME),
  canonicalNameTruncated: z
    .boolean()
    .describe('True when canonicalName was shortened to fit the result bound.'),
  entityType: z.enum(['SERVICE', 'CODE', 'TOOL']),
});

const memoryExplorerFactSchema = z.strictObject({
  id: canonicalUuidSchema,
  factText: z.string().max(MAX_FACT_TEXT),
  factTextTruncated: z
    .boolean()
    .describe('True when factText was shortened to fit the result bound.'),
  evidenceType: evidenceTypeSchema,
  evidenceQuote: z.string().max(MAX_EVIDENCE_QUOTE).nullable(),
  evidenceQuoteTruncated: z
    .boolean()
    .describe('True when evidenceQuote was shortened to fit the result bound.'),
  validAt: dateTimeSchema.nullable(),
  invalidAt: dateTimeSchema.nullable(),
  createdAt: dateTimeSchema,
  expiredAt: dateTimeSchema.nullable(),
  invalidatedById: canonicalUuidSchema.nullable(),
  liveness: livenessSchema,
  entities: z.array(entitySchema).max(MAX_ENTITIES),
  entitiesTruncated: z
    .boolean()
    .describe('True when one or more entities were omitted or shortened.'),
  omittedEntityCount: z
    .number()
    .int()
    .min(0)
    .max(MAX_OMITTED_COUNT)
    .describe('Number of entities omitted after the per-fact entity limit.'),
  score: z.number().finite().min(-1_000_000).max(1_000_000).nullable(),
  rrfScore: z.number().finite().min(-1_000_000).max(1_000_000).nullable(),
  vectorCosine: z.number().finite().min(-1_000_000).max(1_000_000).nullable(),
  rerankScore: z.number().finite().min(-1_000_000).max(1_000_000).nullable(),
});

export const memoryFactsListOutputSchema = z.strictObject({
  facts: z.array(memoryExplorerFactSchema).max(MEMORY_FACTS_LIST_MAX_LIMIT),
  nextCursor: canonicalUuidSchema.nullable(),
  truncated: z
    .boolean()
    .describe(
      'True when any returned fact text or entity data was shortened or omitted.',
    ),
});

const factSourceActorSchema = z.strictObject({
  id: canonicalUuidSchema,
  name: z.string().max(MAX_SOURCE_ACTOR_NAME).nullable(),
  nameTruncated: z
    .boolean()
    .describe(
      'True when the actor name was shortened to fit the result bound.',
    ),
  email: z.string().max(MAX_SOURCE_ACTOR_EMAIL),
  emailTruncated: z
    .boolean()
    .describe(
      'True when the actor email was shortened to fit the result bound.',
    ),
});

const factSourceSchema = z.strictObject({
  id: canonicalUuidSchema,
  transcriptTurnId: canonicalUuidSchema.nullable(),
  referenceTime: dateTimeSchema,
  actor: factSourceActorSchema.nullable(),
});

const supersessionFactSchema = z.strictObject({
  id: canonicalUuidSchema,
  factText: z.string().max(MAX_CHAIN_FACT_TEXT),
  factTextTruncated: z
    .boolean()
    .describe('True when this supersession fact text was shortened.'),
  createdAt: dateTimeSchema,
  liveness: livenessSchema,
});

export const memoryFactGetInputSchema = z.strictObject({
  organizationId: organizationIdSchema,
  factId: canonicalUuidSchema,
});

export const memoryFactGetOutputSchema = z.strictObject({
  fact: memoryExplorerFactSchema,
  sources: z.array(factSourceSchema).max(MAX_FACT_SOURCES),
  sourcesTruncated: z
    .boolean()
    .describe(
      'True when sources were omitted or an actor field was shortened.',
    ),
  omittedSourceCount: z
    .number()
    .int()
    .min(0)
    .max(MAX_OMITTED_COUNT)
    .describe('Number of sources omitted after the per-fact source limit.'),
  supersessionChain: z.array(supersessionFactSchema).max(MAX_CHAIN_FACTS),
  supersessionChainTruncated: z
    .boolean()
    .describe(
      'True when a chain fact was shortened or chain entries were omitted.',
    ),
  omittedSupersessionFactCount: z
    .number()
    .int()
    .min(0)
    .max(MAX_OMITTED_COUNT)
    .describe('Number of chain entries omitted after the chain limit.'),
  truncated: z
    .boolean()
    .describe(
      'True when any fact, source, or supersession-chain data was shortened or omitted.',
    ),
});

export type MemoryFactsListInput = z.infer<typeof memoryFactsListInputSchema>;
export type MemoryFactsListOutput = z.infer<typeof memoryFactsListOutputSchema>;
export type MemoryFactGetInput = z.infer<typeof memoryFactGetInputSchema>;
export type MemoryFactGetOutput = z.infer<typeof memoryFactGetOutputSchema>;
export type MemoryExplorerFactOutput = z.infer<typeof memoryExplorerFactSchema>;

type FactWithOptionalScores = ExplorerFact &
  Partial<
    Pick<
      ExplorerRankedFact,
      'score' | 'rrfScore' | 'vectorCosine' | 'rerankScore'
    >
  >;

function boundedText(
  value: string,
  maximum: number,
): {
  value: string;
  truncated: boolean;
} {
  return {
    value: value.slice(0, maximum),
    truncated: value.length > maximum,
  };
}

export function projectExplorerFact(
  fact: FactWithOptionalScores,
): MemoryExplorerFactOutput {
  const factText = boundedText(fact.factText, MAX_FACT_TEXT);
  const evidenceQuote =
    fact.evidenceQuote === null
      ? { value: null, truncated: false }
      : boundedText(fact.evidenceQuote, MAX_EVIDENCE_QUOTE);
  const selectedEntities = fact.entities.slice(0, MAX_ENTITIES);
  const entities = selectedEntities.map((entity) => {
    const canonicalName = boundedText(entity.canonicalName, MAX_ENTITY_NAME);
    return {
      id: entity.id,
      canonicalName: canonicalName.value,
      canonicalNameTruncated: canonicalName.truncated,
      entityType: entity.entityType,
    };
  });
  const omittedEntityCount = Math.min(
    Math.max(0, fact.entities.length - MAX_ENTITIES),
    MAX_OMITTED_COUNT,
  );

  return {
    id: fact.id,
    factText: factText.value,
    factTextTruncated: factText.truncated,
    evidenceType: fact.evidenceType,
    evidenceQuote: evidenceQuote.value,
    evidenceQuoteTruncated: evidenceQuote.truncated,
    validAt: fact.validAt,
    invalidAt: fact.invalidAt,
    createdAt: fact.createdAt,
    expiredAt: fact.expiredAt,
    invalidatedById: fact.invalidatedById,
    liveness: fact.liveness,
    entities,
    entitiesTruncated:
      omittedEntityCount > 0 ||
      entities.some((entity) => entity.canonicalNameTruncated),
    omittedEntityCount,
    score: fact.score ?? null,
    rrfScore: fact.rrfScore ?? null,
    vectorCosine: fact.vectorCosine ?? null,
    rerankScore: fact.rerankScore ?? null,
  };
}

export function projectExplorerFactDetail(
  detail: ExplorerFactDetail,
): MemoryFactGetOutput {
  const fact = projectExplorerFact(detail);
  const selectedSources = detail.sources.slice(0, MAX_FACT_SOURCES);
  const sources = selectedSources.map((source) => {
    if (source.actor === null) {
      return {
        id: source.id,
        transcriptTurnId: source.transcriptTurnId,
        referenceTime: source.referenceTime,
        actor: null,
      };
    }

    const name =
      source.actor.name === null
        ? { value: null, truncated: false }
        : boundedText(source.actor.name, MAX_SOURCE_ACTOR_NAME);
    const email = boundedText(source.actor.email, MAX_SOURCE_ACTOR_EMAIL);
    return {
      id: source.id,
      transcriptTurnId: source.transcriptTurnId,
      referenceTime: source.referenceTime,
      actor: {
        id: source.actor.id,
        name: name.value,
        nameTruncated: name.truncated,
        email: email.value,
        emailTruncated: email.truncated,
      },
    };
  });
  const omittedSourceCount = Math.min(
    Math.max(0, detail.sources.length - MAX_FACT_SOURCES),
    MAX_OMITTED_COUNT,
  );
  const sourcesTruncated =
    omittedSourceCount > 0 ||
    sources.some(
      (source) =>
        source.actor !== null &&
        (source.actor.nameTruncated || source.actor.emailTruncated),
    );

  const selectedChain = detail.supersessionChain.slice(0, MAX_CHAIN_FACTS);
  const supersessionChain = selectedChain.map((chainFact) => {
    const factText = boundedText(chainFact.factText, MAX_CHAIN_FACT_TEXT);
    return {
      id: chainFact.id,
      factText: factText.value,
      factTextTruncated: factText.truncated,
      createdAt: chainFact.createdAt,
      liveness: chainFact.liveness,
    };
  });
  const omittedSupersessionFactCount = Math.min(
    Math.max(0, detail.supersessionChain.length - MAX_CHAIN_FACTS),
    MAX_OMITTED_COUNT,
  );
  const supersessionChainTruncated =
    omittedSupersessionFactCount > 0 ||
    supersessionChain.some((chainFact) => chainFact.factTextTruncated);

  return {
    fact,
    sources,
    sourcesTruncated,
    omittedSourceCount,
    supersessionChain,
    supersessionChainTruncated,
    omittedSupersessionFactCount,
    truncated:
      fact.factTextTruncated ||
      fact.evidenceQuoteTruncated ||
      fact.entitiesTruncated ||
      sourcesTruncated ||
      supersessionChainTruncated,
  };
}
