import { z } from 'zod';
import rawProductCopy from './unstoppable-product-copy.json';

export type CopyValue = string | CopyRecord;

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

const MAX_REPORTED_ISSUES = 10;

type CopyIssue = z.ZodError['issues'][number];

interface FlatIssue {
  path: string;
  message: string;
}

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

export function copyGroup(value: CopyValue | undefined): CopyRecord {
  return typeof value === 'object' ? value : {};
}

export const UNSTOPPABLE_PRODUCT_COPY: Readonly<Record<string, CopyRecord>> =
  parseUnstoppableProductCopy(rawProductCopy);
