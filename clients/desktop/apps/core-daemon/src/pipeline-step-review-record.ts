import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import {
  ReviewPublishResultSchema,
  type ReviewPublishResult,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonReviewPublication,
  DaemonReviewPublisher,
} from './pipeline-review-publisher';

const PUBLISH_DEADLINE_MS = 390_000;

const OUTCOME_UNKNOWN: ReviewPublishResult = {
  status: 'failed',
  reason: 'outcome_unknown',
};

export interface PipelineReviewStep {
  readonly reviewStep: string;
  readonly agentSessionId: string;
}

interface ReviewRecord {
  readonly step: string;
  readonly agentSessionId: string;
  readonly head: string;
  readonly review: string;
  readonly result: ReviewPublishResult | null;
}

type Records = Readonly<Record<string, ReviewRecord | undefined>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digest(...parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function parseRecord(value: unknown): ReviewRecord {
  if (
    !isRecord(value) ||
    typeof value.step !== 'string' ||
    typeof value.agentSessionId !== 'string' ||
    typeof value.head !== 'string' ||
    typeof value.review !== 'string'
  )
    throw new Error('A saved review record is damaged.');
  const { step, agentSessionId, head, review } = value;
  return {
    step,
    agentSessionId,
    head,
    review,
    result:
      value.result === null
        ? null
        : ReviewPublishResultSchema.parse(value.result),
  };
}

async function writeDurably(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const staged = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(staged, 'wx', 0o600);
    try {
      await file.writeFile(content, 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await renameWithRetry(staged, path);
  } catch (error) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
  await flushDirectory(dirname(path)).catch(() => undefined);
}

export interface PipelineStepReviewRecord {
  mayHavePosted(reviewStep: string): Promise<boolean>;
  publish(
    by: PipelineReviewStep,
    review: DaemonReviewPublication['review'],
    publisher: Pick<DaemonReviewPublisher, 'publish'>,
  ): Promise<ReviewPublishResult | { readonly refusal: string }>;
}

export function createPipelineStepReviewRecord(options: {
  readonly dataRoot: string;
  readonly executionId: string;
  readonly accountId: string;
}): PipelineStepReviewRecord {
  const { executionId, accountId } = options;
  const path = join(
    options.dataRoot,
    'pipeline-executions',
    executionId,
    'step-reviews.json',
  );

  async function read(): Promise<Records> {
    let text: string;
    try {
      text = await readFile(path, 'utf8');
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return {};
      throw error;
    }
    const saved: unknown = JSON.parse(text);
    if (!isRecord(saved) || saved.version !== 1 || !isRecord(saved.reviews))
      throw new Error('The saved review records are damaged.');
    return Object.fromEntries(
      Object.entries(saved.reviews).map(([key, value]) => [
        key,
        parseRecord(value),
      ]),
    );
  }

  const write = (reviews: Records): Promise<void> =>
    writeDurably(path, `${JSON.stringify({ version: 1, reviews })}\n`);

  return {
    mayHavePosted: async (reviewStep) => {
      try {
        return Object.values(await read()).some(
          (saved) => saved?.step === reviewStep && saved.result === null,
        );
      } catch {
        return true;
      }
    },
    publish: async (
      { reviewStep: step, agentSessionId },
      review,
      publisher,
    ) => {
      const { owner, repo, number } = review.pr;
      const target = digest(
        step,
        owner.toLowerCase(),
        repo.toLowerCase(),
        number,
      );
      const head = review.reviewedHead.toLowerCase();
      const content = digest(accountId, review);
      let records: Records;
      try {
        records = await read();
      } catch {
        return OUTCOME_UNKNOWN;
      }
      const last = records[target];
      const repeated = last?.review === content;
      if (last?.result === null && !repeated) return OUTCOME_UNKNOWN;
      const mayHavePosted = repeated && last.result === null;
      if (
        last?.result?.status === 'published' &&
        (repeated ||
          (last.agentSessionId !== agentSessionId && last.head === head))
      )
        return last.result;
      const save = (result: ReviewPublishResult | null): Promise<void> =>
        write({
          ...records,
          [target]: { step, agentSessionId, head, review: content, result },
        });
      try {
        await save(null);
      } catch {
        return {
          refusal:
            'This review could not be recorded before posting it, so nothing was posted.',
        };
      }
      const answer = await publisher
        .publish(
          {
            review,
            owner: 'personal',
            executionRef: executionId,
            idempotencyKey: `pipeline-agent-review:${executionId}:${digest(target, content)}`,
            deadline: Date.now() + PUBLISH_DEADLINE_MS,
            mayHavePosted,
          },
          AbortSignal.timeout(PUBLISH_DEADLINE_MS),
        )
        .catch(() => OUTCOME_UNKNOWN);
      const result: ReviewPublishResult =
        answer ??
        (mayHavePosted
          ? OUTCOME_UNKNOWN
          : { status: 'unavailable', reason: 'not_signed_in' });
      if (result.status === 'failed' && result.reason === 'outcome_unknown')
        return result;
      await (
        result.status === 'unavailable' ? write(records) : save(result)
      ).catch(() => undefined);
      return result;
    },
  };
}
