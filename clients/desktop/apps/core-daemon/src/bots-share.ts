import { randomUUID } from 'node:crypto';
import type { RuntimeModule } from '@canopy/core-runtime';
import type {
  BotSharedSource,
  SharedBotUpdateCloudStatus,
  SharedBotUpdateRead,
} from '@canopy/core-runtime/node/bots/bot-home';
import {
  createCoreBotsSharedUpdatesModule,
  type CoreBotsSharedUpdatesModuleOptions,
} from '@canopy/core-runtime/node/bots/shared-updates-module';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import {
  WORKER_PIPELINE_OWNER_SERVED_REVISIONS,
  type WorkerPipelineHostRequest,
  type WorkerPipelineOwnerResult,
} from '@canopy/protocol/canopy-core';
import type { BotId } from '@canopy/protocol/chat-targets';
import type { DaemonBotsCoreBundle } from './bots';

const BOT_OWNER_SCOPE = 'core:bots';
const BOT_SHARED_UPDATES_SEEN_DEADLINE_MS = 10_000;
/** One cloud read through the owner: the cloud client's 15 s timeout and some. */
const BOT_SHARE_READ_DEADLINE_MS = 30_000;
/** Review: the same read, then the install gate and the copy's own files. */
const BOT_SHARED_UPDATE_REVIEW_DEADLINE_MS = 60_000;
/** Apply: fetches the share, writes instructions/routines/provenance and flushes. */
const BOT_SHARED_UPDATE_APPLY_DEADLINE_MS = 120_000;

type ShareOwnerRequest = Extract<
  WorkerPipelineHostRequest['request'],
  {
    action:
      | 'owner.bots.sharedUpdates.seen'
      | 'owner.bots.sharedUpdates.review'
      | 'owner.bots.sharedUpdates.apply'
      | 'owner.bots.share.account'
      | 'owner.bots.share.read';
  }
>;

export interface DaemonBotsShareModuleOptions {
  /** B1's bundle: the one settings store, event stream and Labs gate. */
  readonly botsBundle: Pick<DaemonBotsCoreBundle, 'core' | 'gate'>;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly seenDeadlineMs?: number;
  readonly readDeadlineMs?: number;
  readonly reviewDeadlineMs?: number;
  readonly applyDeadlineMs?: number;
  readonly now?: () => number;
}

/**
 * A share read the owner couldn't make (B4b): the cloud's answer, or no
 * owner to read with. The update check backs off and writes nothing.
 */
export class DaemonBotShareReadError extends Error {
  constructor(
    readonly status: SharedBotUpdateCloudStatus,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonBotShareReadError';
  }
}

function cloudStatus(error: unknown): SharedBotUpdateCloudStatus {
  return error instanceof DaemonBotShareReadError ? error.status : undefined;
}

function logCheckFailure(error: unknown): void {
  // Only the failure's kind: never the cloud's text or the share's id.
  const status = cloudStatus(error);
  process.stderr.write(
    `${JSON.stringify({
      level: 'warn',
      message: '[bots] Couldn’t check a shared Bot for updates',
      ...(status === undefined
        ? { kind: error instanceof Error ? error.name : typeof error }
        : { status }),
    })}\n`,
  );
}

/**
 * Core-daemon shared Bots module (CAN-9910, Slices B4a and B4b): the update
 * check of shared Bot copies (`core.bots.sharedUpdates.check`), Review update
 * (`core.bots.sharedUpdates.review`) and Not now
 * (`core.bots.sharedUpdates.dismiss`). The daemon writes the copy's
 * `settings.json` through B1's settings store. Electron main keeps the cloud
 * credential, so the share is read through the owner cloud transport
 * (`owner.bots.share.account` / `owner.bots.share.read`), and rule R3 asks
 * main's own reads (`owner.bots.sharedUpdates.seen`) for a version this
 * module didn't read. Main makes Review (`owner.bots.sharedUpdates.review`)
 * and keeps no copy of its read: the daemon records it. With no owner, one that doesn't serve a request, or
 * one that leaves or misses its deadline, nothing is read: the check backs
 * off with no update, and Not now answers `dismissed: false` and writes
 * nothing.
 */
export function createDaemonBotsShareModule(
  options: DaemonBotsShareModuleOptions,
): RuntimeModule {
  const seenDeadlineMs =
    options.seenDeadlineMs ?? BOT_SHARED_UPDATES_SEEN_DEADLINE_MS;
  const readDeadlineMs = options.readDeadlineMs ?? BOT_SHARE_READ_DEADLINE_MS;
  const reviewDeadlineMs =
    options.reviewDeadlineMs ?? BOT_SHARED_UPDATE_REVIEW_DEADLINE_MS;
  const applyDeadlineMs =
    options.applyDeadlineMs ?? BOT_SHARED_UPDATE_APPLY_DEADLINE_MS;
  const { owner } = options;

  /**
   * One owner request; null when no owner serves it, or it left or missed
   * the deadline before answering. An owner failure throws.
   */
  const raise = async (
    request: ShareOwnerRequest,
    deadlineMs: number,
  ): Promise<WorkerPipelineOwnerResult | null> => {
    if (
      !owner ||
      !owner.ownerSubscribed() ||
      !owner.broker.servesOwner(
        request.action,
        WORKER_PIPELINE_OWNER_SERVED_REVISIONS[request.action],
      )
    ) {
      return null;
    }
    const deadline = AbortSignal.timeout(deadlineMs);
    let settlement: Awaited<
      ReturnType<PipelineOwnerChannel['broker']['raiseOwner']>
    >;
    try {
      settlement = await owner.broker.raiseOwner(
        {
          requestId: randomUUID(),
          executionId: BOT_OWNER_SCOPE,
          jobId: '_run',
          stepId: '_run',
          childExecutionId: null,
          attempt: 0,
          iteration: 0,
          owner: null,
          deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
          request,
        },
        deadline,
      );
    } catch (error) {
      // No owner to answer, one that left, or one that missed the deadline
      // (our own signal, whatever realm its reason comes from).
      if (
        error instanceof PipelineHostUnavailableError ||
        !owner.ownerSubscribed() ||
        deadline.aborted
      ) {
        return null;
      }
      throw error;
    }
    if (settlement.result.status !== 'owner') {
      const message =
        settlement.result.status === 'failure' && settlement.result.message
          ? settlement.result.message
          : `Desktop owner failed request ${request.action}.`;
      throw new Error(message);
    }
    return settlement.result.value;
  };
  const unexpected = (action: ShareOwnerRequest['action']): Error =>
    new Error(`Unexpected owner response for ${action}.`);

  const ownerSeen = async (
    botId: BotId,
    contentHash: string,
  ): Promise<{ readonly installedContentHash: string } | null> => {
    // The owner left or missed the deadline: nothing this computer read is
    // known, so Not now writes nothing.
    const answer = await raise(
      { action: 'owner.bots.sharedUpdates.seen', botId, contentHash },
      seenDeadlineMs,
    );
    if (answer === null) return null;
    if (answer.kind !== 'bots.sharedUpdates.seen')
      throw unexpected('owner.bots.sharedUpdates.seen');
    return answer.installedContentHash === null
      ? null
      : { installedContentHash: answer.installedContentHash };
  };

  // No owner to ask: read as signed out, so a Team or Organization copy
  // reads nothing and shows no update.
  const currentAccount = async (): Promise<string | null> => {
    const answer = await raise(
      { action: 'owner.bots.share.account' },
      seenDeadlineMs,
    );
    if (answer === null) return null;
    if (answer.kind !== 'bots.share.account')
      throw unexpected('owner.bots.share.account');
    return answer.accountKey;
  };

  const readShare = async (
    source: BotSharedSource,
    botId: BotId,
  ): Promise<SharedBotUpdateRead> => {
    const answer = await raise(
      { action: 'owner.bots.share.read', botId, source },
      readDeadlineMs,
    );
    // No owner to read with: quiet, as signed out, and backed off.
    if (answer === null)
      throw new DaemonBotShareReadError(
        'login',
        'No desktop owner reads shared Bots now.',
      );
    if (answer.kind !== 'bots.share.read')
      throw unexpected('owner.bots.share.read');
    const { read } = answer;
    if (read.outcome === 'failed')
      throw new DaemonBotShareReadError(
        read.login ? 'login' : (read.status ?? undefined),
        'The shared Bot could not be read.',
      );
    return { contentHash: read.contentHash, reader: read.readerKey };
  };

  const ownerReview: CoreBotsSharedUpdatesModuleOptions['ownerReview'] = async (
    botId,
  ) => {
    const answer = await raise(
      { action: 'owner.bots.sharedUpdates.review', botId },
      reviewDeadlineMs,
    );
    if (answer === null) return null;
    if (answer.kind !== 'bots.sharedUpdates.review')
      throw unexpected('owner.bots.sharedUpdates.review');
    const { review, read } = answer;
    if (read === null) return { review, read: null };
    // The reader as this module keys it (rule R2): see `readShare`.
    const reader = read.readerKey ?? 'public';
    return {
      review,
      read:
        read.outcome === 'gone'
          ? { gone: true, reader }
          : {
              gone: false,
              reader,
              contentHash: read.contentHash,
              installedContentHash: read.installedContentHash,
            },
    };
  };

  const ownerApply: NonNullable<
    CoreBotsSharedUpdatesModuleOptions['ownerApply']
  > = async (botId, expectedLatestContentHash) => {
    const answer = await raise(
      {
        action: 'owner.bots.sharedUpdates.apply',
        botId,
        expectedLatestContentHash,
      },
      applyDeadlineMs,
    );
    if (answer === null) return null;
    if (answer.kind !== 'bots.sharedUpdates.apply')
      throw unexpected('owner.bots.sharedUpdates.apply');
    const { result, read } = answer;
    if (read === null) return { result, read: null };
    const reader = read.readerKey ?? 'public';
    return {
      result,
      read:
        read.outcome === 'gone'
          ? { gone: true, reader }
          : {
              gone: false,
              reader,
              contentHash: read.contentHash,
              installedContentHash: read.installedContentHash,
            },
    };
  };

  return createCoreBotsSharedUpdatesModule({
    bots: options.botsBundle.core,
    isEnabled: options.botsBundle.gate.isEnabled,
    refreshEnabled: options.botsBundle.gate.refresh,
    cloud: { currentAccount, fetch: readShare, cloudStatus },
    ownerSeen,
    ownerReview,
    ownerApply,
    logCheckFailure,
    ...(options.now && { now: options.now }),
  });
}
