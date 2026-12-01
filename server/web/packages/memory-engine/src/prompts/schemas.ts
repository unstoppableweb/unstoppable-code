const DRAFT_07 = 'http://json-schema.org/draft-07/schema#';

export const TRIAGE_RESPONSE_SCHEMA = {
  $schema: DRAFT_07,
  type: 'object',
  additionalProperties: false,
  required: ['worthDistilling', 'reason'],
  properties: {
    worthDistilling: { type: 'boolean' },
    reason: { type: 'string' },
  },
} as const;

export const DISTILL_RESPONSE_SCHEMA = {
  $schema: DRAFT_07,
  type: 'object',
  additionalProperties: false,
  required: ['facts'],
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'factText',
          'evidenceType',
          'evidenceQuote',
          'validAt',
          'sourceTurnIndices',
          // `entities` must stay in `required`: OpenAI-family strict
          // structured outputs reject any schema whose `required` omits a
          // declared property (HTTP 400 at the gateway). Optionality is
          // expressed as the nullable type below instead, and ingest treats
          // null the same as a missing/empty list.
          'entities',
        ],
        properties: {
          factText: { type: 'string' },
          evidenceType: {
            type: 'string',
            enum: ['OBSERVED', 'ASSERTED', 'INFERRED'],
          },
          evidenceQuote: { type: 'string' },
          validAt: { type: ['string', 'null'] },
          sourceTurnIndices: {
            type: 'array',
            items: { type: 'integer' },
          },
          entities: {
            type: ['array', 'null'],
            maxItems: 5,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'entityType'],
              properties: {
                name: { type: 'string' },
                entityType: {
                  type: 'string',
                  enum: ['SERVICE', 'CODE', 'TOOL'],
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

export const ENTITY_RESOLVE_RESPONSE_SCHEMA = {
  $schema: DRAFT_07,
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'targetIndex'],
  properties: {
    verdict: { type: 'string', enum: ['SAME', 'NEW'] },
    targetIndex: { type: ['integer', 'null'] },
  },
} as const;

export const ENTITY_EXTRACT_RESPONSE_SCHEMA = {
  $schema: DRAFT_07,
  type: 'object',
  additionalProperties: false,
  required: ['mentions'],
  properties: {
    mentions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['factIndex', 'entities'],
        properties: {
          factIndex: { type: 'integer' },
          entities: {
            type: 'array',
            maxItems: 5,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'entityType'],
              properties: {
                name: { type: 'string' },
                entityType: {
                  type: 'string',
                  enum: ['SERVICE', 'CODE', 'TOOL'],
                },
              },
            },
          },
        },
      },
    },
  },
} as const;

export const JUDGE_RESPONSE_SCHEMA = {
  $schema: DRAFT_07,
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'targetIndex'],
  properties: {
    verdict: {
      type: 'string',
      enum: ['DUPLICATE', 'UPDATES', 'CONTRADICTS', 'NEW'],
    },
    targetIndex: { type: ['integer', 'null'] },
  },
} as const;
