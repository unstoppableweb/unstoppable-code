import { z } from 'zod';
import {
  canonicalChatWatcherEntrySchema,
  isCanonicalChatWatcherTrigger,
  type CanonicalChatWatcherEntry,
} from '@canopy/protocol/app-advisor-watchers/chat-watchers';
import type { AgentJson } from '../response';
import type { AgentJsonSchema } from '../tools/definition';

/**
 * Canonical project and bot chat watcher setup contracts: the triggers, the
 * strict entry schemas, mixed-batch parsing and their JSON schema.
 */

export {
  CANONICAL_CHAT_WATCHER_TRIGGERS,
  LEGACY_CHAT_WATCHER_TRIGGERS,
  botChatWatcherAddressSchema,
  botChatWatcherScopeSchema,
  botNewChatStartedWatcherSchema,
  botTaskChatCompletionWatcherSchema,
  canonicalChatWatcherEntrySchema,
  canonicalChatWatcherEnvelopeSchema,
  isCanonicalChatWatcherTrigger,
  isLegacyChatWatcherTrigger,
  projectChatWatcherAddressSchema,
  projectChatWatcherScopeSchema,
  projectNewChatStartedWatcherSchema,
  projectTaskChatCompletionWatcherSchema,
  type CanonicalChatWatcherEntry,
  type CanonicalChatWatcherTrigger,
} from '@canopy/protocol/app-advisor-watchers/chat-watchers';

/**
 * Whether watcher tools offering `triggers` offer canonical project and bot
 * chat watchers, which also page active watchers by canonical target.
 * Without a trigger list, as desktop's static tool definitions build them,
 * they do.
 */
export function offersCanonicalChatWatchers(
  triggers: readonly string[] | undefined,
): boolean {
  return triggers?.some(isCanonicalChatWatcherTrigger) ?? true;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Detection only: parsing aliases here never grants them acceptance. */
export function containsCanonicalChatWatcher(value: unknown): boolean {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed !== 'string' && containsCanonicalChatWatcher(parsed);
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) return value.some(containsCanonicalChatWatcher);
  if (!isRecord(value)) return false;
  return (
    isCanonicalChatWatcherTrigger(value.trigger) ||
    (value.watchers !== undefined &&
      containsCanonicalChatWatcher(value.watchers))
  );
}

/**
 * Canonical-bearing batches have a real strict envelope. The legacy-only path
 * deliberately retains its pre-phase stripping, limits and normalization.
 * The optional normalizer is invoked only on legacy entries of mixed batches.
 */
export function chatWatcherSetupSchema<T extends z.ZodType>(
  legacyEntry: T,
  normalizeLegacyEntry: (entry: unknown) => unknown = (entry) => entry,
): z.ZodType<{ watchers: Array<z.output<T> | CanonicalChatWatcherEntry> }> {
  const legacyEnvelope = z.object({ watchers: z.array(legacyEntry).min(1) });
  const mixedEntry = z.unknown().transform((value, context) => {
    if (containsCanonicalChatWatcher(value)) {
      const parsed = canonicalChatWatcherEntrySchema.safeParse(value);
      if (parsed.success) return parsed.data;
      for (const issue of parsed.error.issues)
        context.addIssue({
          code: 'custom',
          message: issue.message,
          path: issue.path,
        });
      return z.NEVER;
    }
    const parsed = legacyEntry.safeParse(normalizeLegacyEntry(value));
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues)
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    return z.NEVER;
  });
  const mixedEnvelope = z
    .object({ watchers: z.array(mixedEntry).min(1).max(10) })
    .strict();
  const rawMixedEnvelope = z
    .object({ watchers: z.array(z.unknown()).min(1).max(10) })
    .strict();
  return z.unknown().transform((value, context) => {
    const canonicalBatch = containsCanonicalChatWatcher(value);
    if (canonicalBatch) {
      const raw = rawMixedEnvelope.safeParse(value);
      if (!raw.success) {
        for (const issue of raw.error.issues)
          context.addIssue({
            code: 'custom',
            message: issue.message,
            path: issue.path,
          });
        return z.NEVER;
      }
      // Validate every canonical entry before normalizing even the first legacy
      // entry. A malformed canonical batch must never use the alias repair path.
      let invalid = false;
      for (const [index, entry] of Array.from(raw.data.watchers.entries())) {
        if (!containsCanonicalChatWatcher(entry)) continue;
        const parsed = canonicalChatWatcherEntrySchema.safeParse(entry);
        if (parsed.success) continue;
        invalid = true;
        for (const issue of parsed.error.issues)
          context.addIssue({
            code: 'custom',
            message: issue.message,
            path: ['watchers', index, ...issue.path],
          });
      }
      if (invalid) return z.NEVER;
    }
    const parsed = (canonicalBatch ? mixedEnvelope : legacyEnvelope).safeParse(
      value,
    );
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues)
      context.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    return z.NEVER;
  });
}

/** JSON is generated from the very same strict schemas, not a second contract. */
function schemaJson(value: unknown): AgentJson {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  if (Array.isArray(value)) return value.map(schemaJson);
  if (isRecord(value)) {
    return schemaJsonObject(value);
  }
  throw new Error('Non-JSON schema value');
}
const { $schema: _schema, ...entryJsonSchema } = z.toJSONSchema(
  canonicalChatWatcherEntrySchema,
  { target: 'draft-7' },
);
void _schema;
export const canonicalChatWatcherEntryJsonSchema = schemaJson(entryJsonSchema);

/** Preserve the legacy JSON branch byte-for-byte; add only strict mixed batches. */
export function extendChatWatcherSetupJsonSchema(
  legacy: unknown,
): AgentJsonSchema {
  if (
    !isRecord(legacy) ||
    !isRecord(legacy.properties) ||
    !isRecord(legacy.properties.watchers)
  )
    throw new Error('Missing legacy watcher items');
  const legacyItems = schemaJson(legacy.properties.watchers.items);
  return {
    ...schemaJsonObject(legacy),
    properties: {
      ...schemaJsonObject(legacy.properties),
      watchers: {
        anyOf: [
          schemaJson(legacy.properties.watchers),
          {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            contains: canonicalChatWatcherEntryJsonSchema,
            items: {
              anyOf: [legacyItems, canonicalChatWatcherEntryJsonSchema],
            },
          },
        ],
      },
    },
  };
}
function schemaJsonObject(value: Record<string, unknown>): AgentJsonSchema {
  const result: AgentJsonSchema = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) result[key] = schemaJson(item);
  }
  return result;
}
