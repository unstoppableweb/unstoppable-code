import { redactSecrets } from '../../../secret-redaction';
import { redactValues } from '../../../value-redaction';
import { LEDGER_LIMITS } from './limits';
import {
  LedgerContentSchema,
  LedgerFileRefSchema,
  LedgerHighlightSchema,
  LedgerTitleSchema,
  type LedgerFileRef,
} from './schemas';

export interface LedgerRedactableText {
  readonly title?: string;
  readonly content: string;
  readonly highlights?: readonly string[];
  readonly referenceFiles?: readonly LedgerFileRef[];
}

export type LedgerRedaction<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly field: string; readonly limit?: number };

class RedactionRefused extends Error {
  constructor(
    readonly field: string,
    readonly limit?: number,
  ) {
    super(field);
  }
}

function maskText(
  value: string,
  schema: typeof LedgerTitleSchema,
  field: string,
  limit: number,
  secretValues: readonly string[],
  redact: (text: string) => string,
): string {
  const masked =
    secretValues.length === 0 ? value : redactValues(value, secretValues);
  const parsed = schema.safeParse(redact(masked));
  if (!parsed.success) throw new RedactionRefused(field, limit);
  return parsed.data;
}

function maskFileRefs(
  refs: readonly LedgerFileRef[],
  secretValues: readonly string[],
): LedgerFileRef[] {
  if (secretValues.length === 0) return [...refs];
  return refs.map((ref, index): LedgerFileRef => {
    const parsed = LedgerFileRefSchema.safeParse({
      ...ref,
      rootId: redactValues(ref.rootId, secretValues),
      path: redactValues(ref.path, secretValues),
    });
    if (!parsed.success)
      throw new RedactionRefused(`referenceFiles.${String(index)}`);
    return parsed.data;
  });
}

export function redactLedgerEntryText<Entry extends LedgerRedactableText>(
  entry: Entry,
  secretValues: readonly string[] = [],
  redact: (text: string) => string = redactSecrets,
): LedgerRedaction<Entry> {
  try {
    return {
      ok: true,
      value: {
        ...entry,
        ...(entry.title === undefined
          ? {}
          : {
              title: maskText(
                entry.title,
                LedgerTitleSchema,
                'title',
                LEDGER_LIMITS.titleMaxCodePoints,
                secretValues,
                redact,
              ),
            }),
        content: maskText(
          entry.content,
          LedgerContentSchema,
          'content',
          LEDGER_LIMITS.contentMaxCodePoints,
          secretValues,
          redact,
        ),
        ...(entry.highlights === undefined
          ? {}
          : {
              highlights: entry.highlights.map((highlight, index) =>
                maskText(
                  highlight,
                  LedgerHighlightSchema,
                  `highlights.${String(index)}`,
                  LEDGER_LIMITS.highlightMaxCodePoints,
                  secretValues,
                  redact,
                ),
              ),
            }),
        ...(entry.referenceFiles === undefined
          ? {}
          : {
              referenceFiles: maskFileRefs(entry.referenceFiles, secretValues),
            }),
      },
    };
  } catch (error) {
    if (!(error instanceof RedactionRefused)) throw error;
    return {
      ok: false,
      field: error.field,
      ...(error.limit === undefined ? {} : { limit: error.limit }),
    };
  }
}
