// ---------------------------------------------------------------------------
// Pull request title and body for a cloud worktree (REG-3025). Server-only.
//
// The same content policy the desktop uses (`@canopy/protocol/pull-requests`)
// through the web model gateway: one bounded request, no retries. Any failure
// (gateway down, timeout, unusable answer) falls back to the branch title and
// the changed file list, so creating a PR never fails on content.
// ---------------------------------------------------------------------------

import {
  PR_CONTENT_RESPONSE_FORMAT_INSTRUCTIONS,
  PR_CONTENT_SCHEMA,
  PR_CONTENT_SYSTEM_PREAMBLE,
  formatBranchAsTitle,
  isPrContent,
  resolvePrContentInstructions,
  type PrContent,
} from '@canopy/protocol/pull-requests';
import { loggerFor } from '@/lib/logger';
import { GatewayLlmJson } from '@/lib/memory/llm';

const CONTENT_MODEL = 'anthropic/claude-haiku-4.5';
const CONTENT_MAX_TOKENS = 1_500;
const CONTENT_TIMEOUT_MS = 20_000;
/** GitHub accepts 256 characters in a title. */
const MAX_TITLE_CHARS = 256;
const MAX_BODY_CHARS = 60_000;
export const PR_CONTENT_MAX_DIFF_FILES = 20;
export const PR_CONTENT_MAX_DIFF_CHARS = 60_000;
const MAX_LISTED_FILES = 200;

export interface PullRequestContentInput {
  readonly branchName: string;
  readonly baseBranch: string;
  /** Committed changes against the base. */
  readonly files: readonly { readonly path: string; readonly status: string }[];
  /** Per-file patches; only the first files and characters are sent. */
  readonly diffs: readonly { readonly path: string; readonly patch: string }[];
}

/** One structured completion: resolves with the parsed JSON value. */
export type PullRequestContentCompletion = (
  system: string,
  user: string,
) => Promise<unknown>;

function boundedDiff(diffs: PullRequestContentInput['diffs']): string {
  let remaining = PR_CONTENT_MAX_DIFF_CHARS;
  const parts: string[] = [];
  let truncated = diffs.length > PR_CONTENT_MAX_DIFF_FILES;
  for (const diff of diffs.slice(0, PR_CONTENT_MAX_DIFF_FILES)) {
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const patch = diff.patch.slice(0, remaining);
    if (patch.length < diff.patch.length) truncated = true;
    remaining -= patch.length;
    parts.push(`### ${diff.path}\n${patch}`);
  }
  if (truncated) parts.push('(diff truncated)');
  return parts.join('\n\n');
}

function fileList(files: PullRequestContentInput['files']): string[] {
  return files
    .slice(0, MAX_LISTED_FILES)
    .map((file) => `${file.status} ${file.path}`);
}

function fallbackContent(input: PullRequestContentInput): PrContent {
  const lines = input.files
    .slice(0, MAX_LISTED_FILES)
    .map((file) => `- ${file.status} \`${file.path}\``);
  return {
    title: formatBranchAsTitle(input.branchName).slice(0, MAX_TITLE_CHARS),
    body: lines.length === 0 ? '' : `## Changes\n\n${lines.join('\n')}`,
  };
}

async function completeThroughGateway(
  system: string,
  user: string,
): Promise<unknown> {
  const llm = new GatewayLlmJson(
    {},
    {
      timeoutMs: CONTENT_TIMEOUT_MS,
      maxRetries: 0,
      budget: { maxRequests: 1, usedRequests: 0 },
      typedErrors: true,
    },
  );
  const completion = await llm.complete<unknown>({
    model: CONTENT_MODEL,
    system,
    user,
    schema: PR_CONTENT_SCHEMA,
    maxTokens: CONTENT_MAX_TOKENS,
  });
  return completion.value;
}

/** A PR title and body; never throws. */
export async function generatePullRequestContent(
  input: PullRequestContentInput,
  complete: PullRequestContentCompletion = completeThroughGateway,
): Promise<PrContent> {
  const system = [
    PR_CONTENT_SYSTEM_PREAMBLE,
    PR_CONTENT_RESPONSE_FORMAT_INSTRUCTIONS,
    resolvePrContentInstructions({ instructions: '', instructionMode: '' }),
  ].join('\n\n');
  const user = [
    `Branch: ${input.branchName} -> ${input.baseBranch}`,
    '',
    '## Changed files',
    ...fileList(input.files),
    '',
    '## Diff',
    boundedDiff(input.diffs) || '(no diff)',
  ].join('\n');
  try {
    const value = await complete(system, user);
    if (isPrContent(value)) {
      return {
        title: value.title.trim().slice(0, MAX_TITLE_CHARS),
        body: value.body.slice(0, MAX_BODY_CHARS),
      };
    }
  } catch (error) {
    loggerFor('cloud-pull-request-content').warn(
      'pull request content generation failed',
      { error: error instanceof Error ? error.message : String(error) },
    );
  }
  return fallbackContent(input);
}
