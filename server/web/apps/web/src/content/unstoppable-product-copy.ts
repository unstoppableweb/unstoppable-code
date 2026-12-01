import { z } from 'zod';
import rawProductCopy from './unstoppable-product-copy.json';

// ---------------------------------------------------------------------------
// Typed reader for the marketing copy corpus.
//
// `unstoppable-product-copy.json` is an exported content file, not hand-written
// source, so its shape is whatever the export produced. It used to be imported
// straight into `unstoppable-product-pages.ts` and forced into shape with `as`
// casts, which asserted a structure nothing verified: a leaf that came back as
// a number, an array, or `null` type-checked fine and then surfaced as blank
// copy — or a render-time crash — on a live marketing page.
//
// The corpus is structurally uniform: every value is either a copy string or a
// nested group of copy entries. Validating exactly that at module load turns a
// malformed export into an immediate, path-naming failure instead of a silent
// content regression, and gives the accessors in `unstoppable-product-pages.ts`
// a verified type to narrow from without a single cast.
// ---------------------------------------------------------------------------

/** A leaf copy string, or a nested group of copy entries. */
export type CopyValue = string | CopyRecord;

/** A group of copy entries keyed by the identifier used in the copy file. */
export interface CopyRecord {
  readonly [key: string]: CopyValue;
}

const copyRecordSchema: z.ZodType<CopyRecord> = z.lazy(() =>
  z.record(z.string(), z.union([z.string(), copyRecordSchema])),
);

const productCopyFileSchema: z.ZodType<Record<string, CopyRecord>> = z.record(
  z.string(),
  copyRecordSchema,
);

/** Cap on reported issues so one bad export cannot produce a wall of text. */
const MAX_REPORTED_ISSUES = 10;

type CopyIssue = z.ZodError['issues'][number];

interface FlatIssue {
  path: string;
  message: string;
}

/**
 * Flatten Zod's nested union failures into concrete key paths.
 *
 * "string or nested group" is a union, and Zod reports a failed union at the
 * union node with the per-branch failures nested underneath at paths RELATIVE
 * to that node. Reported verbatim that yields `aiForms.faq: Invalid input` for
 * a leaf four levels down, which is not enough to find the bad entry. Splicing
 * the relative paths back onto the parent recovers the real key path.
 */
function flattenIssues(
  issues: readonly CopyIssue[],
  prefix: readonly PropertyKey[],
): FlatIssue[] {
  const flattened: FlatIssue[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_union') {
      for (const branch of issue.errors) {
        flattened.push(...flattenIssues(branch, path));
      }
      continue;
    }
    flattened.push({
      path: path.length > 0 ? path.join('.') : '<root>',
      message: issue.message,
    });
  }
  return flattened;
}

/**
 * One line per offending key path.
 *
 * Every union branch fails when a value is malformed, so the same entry
 * produces a shallow "expected string" issue alongside the deep one that names
 * the actual key, and both branches of one union report the same path twice.
 * Two filters remove exactly that noise and nothing else:
 *
 * 1. Deduplicate on the COMPLETE leaf path, not its first component. Keying on
 *    the root collapsed every malformed leaf under one product into a single
 *    line, so a maintainer fixed `aiForms.faq.q1`, re-ran, and only then
 *    learned about `aiForms.hero.title`.
 * 2. Drop any path that is a strict ANCESTOR of another reported path. That is
 *    the shallow union noise (`aiForms.faq: Invalid input` sitting above the
 *    leaf that actually names the bad entry). Sibling leaves are never
 *    ancestors of one another, so they all survive.
 */
function describeIssues(error: z.ZodError): string {
  const issueByPath = new Map<string, FlatIssue>();
  for (const issue of flattenIssues(error.issues, [])) {
    if (!issueByPath.has(issue.path)) issueByPath.set(issue.path, issue);
  }

  const paths = [...issueByPath.keys()];
  const reported = [...issueByPath.values()].filter(
    (issue) => !paths.some((other) => other.startsWith(`${issue.path}.`)),
  );
  const lines = reported
    .slice(0, MAX_REPORTED_ISSUES)
    .map((issue) => `  - ${issue.path}: ${issue.message}`)
    .join('\n');
  const overflow = reported.length - MAX_REPORTED_ISSUES;
  return overflow > 0 ? `${lines}\n  - …and ${overflow} more` : lines;
}

/**
 * Validate a marketing copy corpus and return it as a verified typed record.
 *
 * Throws with the offending key path when any entry is not a copy string or a
 * nested group of copy strings.
 */
export function parseUnstoppableProductCopy(
  value: unknown,
): Readonly<Record<string, CopyRecord>> {
  const result = productCopyFileSchema.safeParse(value);
  if (result.success) return result.data;
  throw new Error(
    'Malformed marketing copy in apps/web/src/content/unstoppable-product-copy.json.\n' +
      'Every entry must be a copy string or a nested group of copy strings.\n' +
      describeIssues(result.error),
  );
}

/**
 * Narrow a copy value to a nested group, yielding an empty group for a leaf
 * string or a missing key. Lets callers walk optional nested sections without
 * casting.
 */
export function copyGroup(value: CopyValue | undefined): CopyRecord {
  return typeof value === 'object' ? value : {};
}

/** The validated marketing copy corpus. */
export const UNSTOPPABLE_PRODUCT_COPY: Readonly<Record<string, CopyRecord>> =
  parseUnstoppableProductCopy(rawProductCopy);
