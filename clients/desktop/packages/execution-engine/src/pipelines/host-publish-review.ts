import {
  REVIEW_PUBLISH_PAYLOAD_MAX_BYTES,
  type ReviewPublishApprovalFacts,
  type ReviewPublishPayload,
} from '@canopy/protocol/canopy-core';
import { presentInput, type HostInputParse } from './host-actions';

export const PUBLISH_REVIEW_JSON_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const PUBLISH_REVIEW_DIFF_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const PUBLISH_REVIEW_PAYLOAD_MAX_BYTES =
  REVIEW_PUBLISH_PAYLOAD_MAX_BYTES;

export interface PublishReviewPullRequest {
  owner: string;
  repo: string;
  number: number;
}

export interface PublishReviewParsedInputs {
  pr: PublishReviewPullRequest;
  reviewJsonFile: string;
  diffFile?: string;
  reviewedHead: string;
  reviewedUncommitted: boolean;
  approvalFacts: ReviewPublishApprovalFacts;
}

export interface PublishReviewRequestInputs {
  pr: PublishReviewPullRequest;
  reviewedHead: string;
  reviewedUncommitted: boolean;
  payload: ReviewPublishPayload;
  approvalFacts: ReviewPublishApprovalFacts;
}

export {
  emptyPublishReviewOutputs,
  PUBLISH_REVIEW_OUTPUTS,
  publishReviewOutputs,
} from '@canopy/pipeline-interop/github-publish-review-outputs';

const PR_URL_PATTERNS = [
  /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/,
  /^([^/]+)\/([^/]+)\/pull\/(\d+)$/,
  /^([^/]+)\/([^/]+)\/(\d+)$/,
  /^([^/]+)\/([^/#]+)#(\d+)$/,
  /^([^/]+)\/([^\s]+)\s+(\d+)$/,
];

const GITHUB_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export function parsePublishReviewPrUrl(
  raw: string,
): PublishReviewPullRequest | null {
  const input = raw.trim();
  for (const pattern of PR_URL_PATTERNS) {
    const match = input.match(pattern);
    if (match) {
      const number = Number.parseInt(match[3], 10);
      if (
        !GITHUB_NAME.test(match[1]) ||
        !GITHUB_NAME.test(match[2]) ||
        !Number.isSafeInteger(number) ||
        number <= 0 ||
        number > 2_147_483_647
      )
        return null;
      return { owner: match[1], repo: match[2], number };
    }
  }
  return null;
}

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function reviewedHeadOf(raw: string | undefined): string {
  const value = raw?.trim().toLowerCase() ?? '';
  return FULL_SHA.test(value) ? value : '';
}

function scoreOf(raw: string | undefined): number | null {
  const value = raw?.trim() ?? '';
  if (value === '') return null;
  const score = Number(value);
  return Number.isFinite(score) ? score : null;
}

export function parsePublishReviewInputs(
  inputs: Record<string, string | undefined>,
): HostInputParse<PublishReviewParsedInputs> {
  const prUrl = presentInput(inputs, 'pr_url');
  if (prUrl === undefined)
    return { ok: false, message: 'github-publish-review requires "pr_url"' };
  const pr = parsePublishReviewPrUrl(prUrl);
  if (pr === null)
    return {
      ok: false,
      message:
        'github-publish-review "pr_url" must be a GitHub pull request URL or owner/repo#123',
    };
  const reviewJsonFile = presentInput(inputs, 'review_json_file');
  if (reviewJsonFile === undefined)
    return {
      ok: false,
      message: 'github-publish-review requires "review_json_file"',
    };
  const diffFile = presentInput(inputs, 'diff_file');
  const uncommitted = presentInput(inputs, 'reviewed_uncommitted');
  return {
    ok: true,
    value: {
      pr,
      reviewJsonFile,
      ...(diffFile !== undefined ? { diffFile } : {}),
      reviewedHead: reviewedHeadOf(inputs.reviewed_head),
      reviewedUncommitted: uncommitted?.toLowerCase() !== 'false',
      approvalFacts: {
        verdict: (presentInput(inputs, 'verdict') ?? '').slice(0, 64),
        score: scoreOf(inputs.score),
        complete:
          presentInput(inputs, 'completeness_complete')?.toLowerCase() ===
          'true',
      },
    },
  };
}
