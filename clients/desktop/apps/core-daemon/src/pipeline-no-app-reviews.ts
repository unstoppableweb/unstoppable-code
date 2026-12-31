import { createHash } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  hasCloudAccountCredential,
  isGuestCloudAccount,
  type CloudAccountAuthority,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  pipelineLaunchRefusedError,
  pipelineReviewAccountRefusedError,
  type PipelineReviewAccountRefusal,
} from '@canopy/core-runtime/node/pipeline';
import type {
  PipelineHostLaunch,
  PipelineNoAppRun,
} from '@canopy/core-runtime/node/pipeline/host';
import {
  isErrnoException,
  isRecord,
} from '@canopy/core-runtime/node/type-guards';
import {
  ReviewPublishResultSchema,
  type ReviewPublishResult,
  type WorkerPipelineExecutionStartParams,
  type WorkerPipelineHostLaunch,
  type WorkerPipelineHostRequest,
} from '@canopy/protocol/canopy-core';
import { PipelineNoAppRefusal as Refusal } from './pipeline-no-app-refusal';
import type { BindDaemonReviewPublisher } from './pipeline-review-publisher';
import {
  atomicWriteFile,
  readConfinedFileUtf8,
} from './telemetry-sync/data-root-readers';

export const PUBLISH_REVIEW_STEP = 'builtin/github-publish-review';

const RECORD_FILE = 'review-step.json';
const RECORD_MAX_BYTES = 64 * 1024;
const ANSWER_MAX_BYTES = 16 * 1024;

const OUTCOME_UNKNOWN: ReviewPublishResult = {
  status: 'failed',
  reason: 'outcome_unknown',
};

interface Advice {
  readonly problem: string;
  readonly fix: string;
}
type Phase = 'start' | 'retained';
type PublishedReview = Extract<ReviewPublishResult, { status: 'published' }>;
type UnavailableReason = Extract<
  ReviewPublishResult,
  { status: 'unavailable' }
>['reason'];
type FailureReason = Extract<
  ReviewPublishResult,
  { status: 'failed' }
>['reason'];

const START_AGAIN = 'then start the workflow again.';
const RESUME = 'then resume the run.';
const LOOK_FIRST =
  'This run may already have posted a review, so look at the pull request first.';
const ACCOUNT_REFUSALS: Readonly<
  Record<Exclude<ReviewAccount['kind'], 'account'>, Advice>
> = {
  missing: {
    problem:
      "This workflow posts a GitHub review, and the background service isn't logged in to a cloud account.",
    fix: "Log in with the CLI's `account login` command,",
  },
  expired: {
    problem:
      "This workflow posts a GitHub review, and the background service's cloud login has expired or was rejected.",
    fix: "Log in again with the CLI's `account login --replace` command,",
  },
  unreadable: {
    problem:
      "This workflow posts a GitHub review, and the background service couldn't read its cloud account.",
    fix: "Check it with the CLI's `account status` command,",
  },
};
const LOGGED_OUT_RUN: Advice = {
  problem: ACCOUNT_REFUSALS.missing.problem,
  fix: "Log in with the account this run started with, with the CLI's `account login` command,",
};
const ACCOUNT_CHANGED: Readonly<Record<Phase, Advice>> = {
  start: {
    problem:
      'This workflow posts a GitHub review, and another cloud account logged in just before it started.',
    fix: "Check the account with the CLI's `account status` command,",
  },
  retained: {
    problem:
      'This workflow run posts a GitHub review and was started with another cloud account.',
    fix: "Log in with that account again, with the CLI's `account login --replace` command,",
  },
};
const ACCOUNT_LOST: Advice = {
  problem:
    "The review wasn't posted, because the background service couldn't use the cloud account this run started with.",
  fix: "Check it with the CLI's `account status` command,",
};
const NOT_REACHED: Advice = {
  problem:
    "The review wasn't posted, because the web app couldn't be reached in time.",
  fix: "Check the server's network connection,",
};
const NOT_RECORDED: Advice = {
  problem:
    "The review wasn't posted, because the background service couldn't save a record of it first.",
  fix: 'Check the disk,',
};
const TOO_MANY: Advice = {
  problem:
    "The review wasn't posted, because this step has posted too many different reviews in this run.",
  fix: 'Check why the review changes each time the step is tried again,',
};
const MAY_HAVE_POSTED =
  "The review may have been posted, but the background service couldn't confirm it. Look at the pull request before you start the workflow again.";
const FAILED: Readonly<
  Record<Exclude<FailureReason, 'outcome_unknown'>, Advice>
> = {
  github_error: {
    problem:
      "The review wasn't posted, because GitHub or the web app didn't accept it.",
    fix: 'Check that the pull request is still there and that GitHub works,',
  },
  payload_too_large: {
    problem: "The review wasn't posted, because it's too long.",
    fix: 'Make it shorter,',
  },
};
const NO_CONNECTION: Advice = {
  problem:
    "The review wasn't posted, because GitHub isn't connected to the cloud account of the background service.",
  fix: 'Connect GitHub to that account on the web,',
};
const UNAVAILABLE: Readonly<Record<UnavailableReason, Advice>> = {
  flag_off: {
    problem:
      "The review wasn't posted, because posting reviews isn't turned on for the cloud account of the background service.",
    fix: 'Log in with an account that has it, or take the review step out,',
  },
  no_personal_connection: NO_CONNECTION,
  no_org_connection: NO_CONNECTION,
  repo_not_installed: {
    problem:
      "The review wasn't posted, because the GitHub connection of the cloud account doesn't include this repository or pull request.",
    fix: 'Add the repository to the GitHub connection on the web,',
  },
  app_permissions_missing: {
    problem:
      "The review wasn't posted, because the GitHub App doesn't have the permissions it needs in this repository.",
    fix: "Approve the app's permissions on GitHub,",
  },
  not_signed_in: ACCOUNT_LOST,
  no_host: NOT_REACHED,
};

type PublishReview = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'github-publish-review' }
>;

export type ReviewAccount =
  | { readonly kind: 'account'; readonly accountId: string }
  | { readonly kind: 'missing' | 'expired' | 'unreadable' };

interface ReviewRecord {
  readonly open: {
    readonly requestId: string;
    readonly content: string;
  } | null;
  readonly published: ReadonlyMap<string, PublishedReview>;
}

const NO_RECORD: ReviewRecord = { open: null, published: new Map() };

export interface DaemonNoAppReviews {
  admits(
    params: Pick<WorkerPipelineExecutionStartParams, 'owner'>,
    launch: Pick<WorkerPipelineHostLaunch, 'initiator'>,
  ): boolean;
  admit(
    start: PipelineHostLaunch,
    phase: Phase,
  ): Promise<(admitted: PipelineHostLaunch) => PipelineHostLaunch>;
  requireAccount(executionId: string, phase: Phase): Promise<void>;
  forget(executionId: string): void;
  publish(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    action: PublishReview,
    signal: AbortSignal,
  ): Promise<ReviewPublishResult>;
}

function digest(...parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

const accountDigest = (accountId: string): string =>
  digest('workflow-review-account', accountId);

function isReviewStep(step: unknown): boolean {
  return (
    isRecord(step) &&
    typeof step.uses === 'string' &&
    step.uses.trim() === PUBLISH_REVIEW_STEP
  );
}

function mapReviewSteps<Pipeline extends object>(
  pipeline: Pipeline,
  replace: (step: unknown) => unknown,
): Pipeline {
  const jobs: unknown = Reflect.get(pipeline, 'jobs');
  if (!isRecord(jobs)) return pipeline;
  return {
    ...pipeline,
    jobs: Object.fromEntries(
      Object.entries(jobs).map(([id, job]) => [
        id,
        isRecord(job) && Array.isArray(job.steps)
          ? {
              ...job,
              steps: job.steps.map((step: unknown) =>
                isReviewStep(step) ? replace(step) : step,
              ),
            }
          : job,
      ]),
    ),
  };
}

export function hasReviewStep(pipeline: object): boolean {
  let found = false;
  mapReviewSteps(pipeline, (step) => {
    found = true;
    return step;
  });
  return found;
}

export function withoutReviewSteps<Pipeline extends object>(
  pipeline: Pipeline,
): Pipeline {
  return mapReviewSteps(pipeline, (step) => ({
    ...(isRecord(step) && step.id !== undefined && { id: step.id }),
    run: 'exit 0',
  }));
}

export async function readDaemonReviewAccount(
  authority: Pick<CloudAccountAuthority, 'read'>,
): Promise<ReviewAccount> {
  const read = await authority
    .read({ settleMutations: true })
    .catch(() => undefined);
  if (read?.kind === 'inactive') return { kind: 'missing' };
  if (read?.kind !== 'ok') return { kind: 'unreadable' };
  const { record } = read;
  if (!hasCloudAccountCredential(record) || isGuestCloudAccount(record))
    return { kind: 'missing' };
  if (read.sessionExpired || read.credentialRefused === true)
    return { kind: 'expired' };
  return record.accountId
    ? { kind: 'account', accountId: record.accountId }
    : { kind: 'unreadable' };
}

const serialized = ({ open, published }: ReviewRecord): string =>
  JSON.stringify({
    version: 1,
    open,
    published: Object.fromEntries(published),
  });

function parseRecord(text: string): ReviewRecord {
  const value: unknown = JSON.parse(text);
  const damaged = (): Error =>
    new Error('The saved record of this review is damaged.');
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.published))
    throw damaged();
  const published = new Map<string, PublishedReview>();
  for (const [content, saved] of Object.entries(value.published)) {
    const result = ReviewPublishResultSchema.parse(saved);
    if (result.status !== 'published') throw damaged();
    published.set(content, result);
  }
  const { open } = value;
  if (open === null) return { open, published };
  if (
    !isRecord(open) ||
    typeof open.requestId !== 'string' ||
    typeof open.content !== 'string'
  )
    throw damaged();
  return {
    open: { requestId: open.requestId, content: open.content },
    published,
  };
}

export function createDaemonNoAppReviews(options: {
  readonly dataRoot: string;
  readonly readAccount: () => Promise<ReviewAccount>;
  readonly bind: BindDaemonReviewPublisher;
}): DaemonNoAppReviews {
  const { dataRoot, readAccount, bind } = options;
  const runs = new Map<
    string,
    { readonly accountId: string; readonly unattended: boolean }
  >();

  const recordPath = ({
    executionId,
    jobId,
    stepId,
    childExecutionId,
  }: WorkerPipelineHostRequest): string =>
    join(
      dataRoot,
      'pipeline-executions',
      executionId,
      'host',
      digest(jobId, stepId, childExecutionId),
      RECORD_FILE,
    );

  const read = async (path: string): Promise<ReviewRecord | undefined> => {
    let text: string;
    try {
      text = await readConfinedFileUtf8(dataRoot, path, RECORD_MAX_BYTES);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return undefined;
      throw error;
    }
    return parseRecord(text);
  };

  const save = (path: string, record: ReviewRecord): Promise<void> =>
    atomicWriteFile(path, serialized(record), {
      dataRoot,
      durable: true,
    });

  const mayHavePostedReview = async (executionId: string): Promise<boolean> => {
    const host = join(dataRoot, 'pipeline-executions', executionId, 'host');
    try {
      for (const entry of await readdir(host, { withFileTypes: true }))
        if (
          entry.isDirectory() &&
          (await read(join(host, entry.name, RECORD_FILE)))
        )
          return true;
      return false;
    } catch (error) {
      return !(isErrnoException(error) && error.code === 'ENOENT');
    }
  };

  const sentence = async (
    executionId: string,
    { problem, fix }: Advice,
    next: string,
  ): Promise<string> =>
    [
      problem,
      ...((await mayHavePostedReview(executionId)) ? [LOOK_FIRST] : []),
      fix,
      next,
    ].join(' ');

  const accountRefusal = async (
    executionId: string,
    found: ReviewAccount,
    phase: Phase,
    refusal: PipelineReviewAccountRefusal,
  ): Promise<Error> => {
    let advice: Advice;
    if (found.kind === 'account') advice = ACCOUNT_CHANGED[phase];
    else if (found.kind === 'missing' && phase === 'retained')
      advice = LOGGED_OUT_RUN;
    else advice = ACCOUNT_REFUSALS[found.kind];
    return pipelineReviewAccountRefusedError(
      refusal,
      await sentence(
        executionId,
        advice,
        phase === 'start' ? START_AGAIN : RESUME,
      ),
      phase,
    );
  };

  const notPosted = async (
    executionId: string,
    advice: Advice,
    reason: Refusal['reason'] = null,
  ): Promise<Refusal> =>
    new Refusal(reason, await sentence(executionId, advice, START_AGAIN));

  const accountLost = (executionId: string): Promise<Refusal> =>
    notPosted(executionId, ACCOUNT_LOST, 'owner_context_unavailable');

  const settle = async (
    executionId: string,
    path: string,
    record: ReviewRecord,
  ): Promise<void> => {
    try {
      if (record.open === null && record.published.size === 0)
        await rm(path, { force: true });
      else await save(path, record);
    } catch (error) {
      process.stderr.write(
        `${JSON.stringify({
          level: 'warn',
          component: 'pipeline-no-app-reviews',
          message:
            "Couldn't save what became of a GitHub review of a workflow step. If the step is asked for again, the review counts as one that may have been posted.",
          executionId,
          error:
            (isErrnoException(error) ? error.code : undefined) ?? 'unknown',
        })}\n`,
      );
    }
  };

  const send: DaemonNoAppReviews['publish'] = async (
    { identity },
    request,
    action,
    signal,
  ) => {
    const { requestId, owner } = request;
    const { executionId } = identity;
    const run = runs.get(executionId);
    if (run === undefined || owner !== 'personal' || owner !== identity.owner)
      throw await accountLost(executionId);
    const { accountId } = run;
    const { action: _action, ...review } = action;
    void _action;
    const content = digest(executionId, accountId, review);
    const path = recordPath(request);
    let saved: ReviewRecord;
    try {
      saved = (await read(path)) ?? NO_RECORD;
    } catch {
      return OUTCOME_UNKNOWN;
    }
    const { open, published } = saved;
    const answered = published.get(content);
    if (answered) return answered;
    if (open && open.content !== content) return OUTCOME_UNKNOWN;
    const publisher = await bind(accountId);
    if (!publisher) {
      if (open) return OUTCOME_UNKNOWN;
      throw await accountLost(executionId);
    }
    signal.throwIfAborted();
    const key = `${open?.requestId ?? requestId}:${content}`;
    if (!open) {
      const sending = { open: { requestId, content }, published };
      if (
        Buffer.byteLength(serialized(sending)) + ANSWER_MAX_BYTES >
        RECORD_MAX_BYTES
      )
        throw await notPosted(executionId, TOO_MANY);
      await save(path, sending).catch(async () => {
        throw await notPosted(executionId, NOT_RECORDED);
      });
    }
    const result = await publisher
      .publish(
        {
          review,
          owner,
          executionRef: executionId,
          idempotencyKey: key,
          deadline: Date.parse(request.deadlineAt),
          mayHavePosted: open !== null,
        },
        signal,
      )
      .catch(() => OUTCOME_UNKNOWN);
    const isUnknown = result
      ? result.status === 'failed' && result.reason === 'outcome_unknown'
      : open !== null;
    if (isUnknown) return OUTCOME_UNKNOWN;
    await settle(executionId, path, {
      open: null,
      published:
        result?.status === 'published'
          ? new Map([...published, [content, result]])
          : published,
    });
    if (result) return result;
    const now = await readAccount();
    throw now.kind === 'account' && now.accountId === accountId
      ? await notPosted(executionId, NOT_REACHED)
      : await accountLost(executionId);
  };

  return {
    admits: ({ owner }, { initiator }) =>
      owner === 'personal' &&
      !(isRecord(initiator) && initiator.pairedDeviceId !== undefined),

    admit: async ({ params, launch, reviewAccount }, phase) => {
      if (!hasReviewStep(launch.pipeline)) return (admitted) => admitted;
      if (phase === 'retained' && reviewAccount === undefined)
        throw pipelineLaunchRefusedError();
      const account = await readAccount();
      if (account.kind !== 'account')
        throw await accountRefusal(
          params.executionId,
          account,
          phase,
          account.kind === 'missing' ? 'missing' : 'unusable',
        );
      const { accountId } = account;
      const kept = accountDigest(accountId);
      if (phase === 'retained' && reviewAccount !== kept)
        throw await accountRefusal(
          params.executionId,
          account,
          phase,
          'unusable',
        );
      return (admitted) => {
        runs.set(params.executionId, {
          accountId,
          unattended: params.initiationSource !== 'user',
        });
        return { ...admitted, reviewAccount: kept };
      };
    },

    requireAccount: async (executionId, phase) => {
      const run = runs.get(executionId);
      if (run === undefined) return;
      const now = await readAccount();
      if (now.kind !== 'account' || now.accountId !== run.accountId)
        throw await accountRefusal(executionId, now, phase, 'unusable');
    },

    forget: (executionId) => void runs.delete(executionId),

    publish: async (run, request, action, signal) => {
      const { executionId } = run.identity;
      const result = await send(run, request, action, signal);
      if (
        result.status === 'published' ||
        runs.get(executionId)?.unattended === false
      )
        return result;
      if (result.status === 'unavailable')
        throw await notPosted(executionId, UNAVAILABLE[result.reason]);
      if (result.reason === 'outcome_unknown')
        throw new Refusal(null, MAY_HAVE_POSTED);
      throw await notPosted(executionId, FAILED[result.reason]);
    },
  };
}
