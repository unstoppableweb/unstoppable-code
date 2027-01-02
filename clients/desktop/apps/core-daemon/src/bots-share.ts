import { randomUUID } from 'node:crypto';
import { CanopyOperationError, type RuntimeModule } from '@canopy/core-runtime';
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
import type { DaemonBotsShareWrites } from './bots-share-writes';

const BOT_OWNER_SCOPE = 'core:bots';
const BOT_SHARED_UPDATES_SEEN_DEADLINE_MS = 10_000;
const BOT_SHARE_READ_DEADLINE_MS = 30_000;
const BOT_SHARED_UPDATE_REVIEW_DEADLINE_MS = 60_000;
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
  readonly botsBundle: Pick<DaemonBotsCoreBundle, 'core' | 'gate'>;
  readonly owner?: Pick<PipelineOwnerChannel, 'broker' | 'ownerSubscribed'>;
  readonly noApp?: {
    readonly liveEnabled: () => boolean;
    readonly openReader: DaemonBotsShareWrites['openUpdateReader'] | undefined;
  };
  readonly seenDeadlineMs?: number;
  readonly readDeadlineMs?: number;
  readonly reviewDeadlineMs?: number;
  readonly applyDeadlineMs?: number;
  readonly now?: () => number;
}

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
    localReader: () => {
      const local = options.noApp;
      if (owner?.ownerSubscribed() || !local) return undefined;
      if (!local.openReader)
        throw new CanopyOperationError({
          kind: 'capability_unavailable',
          message:
            'A Cloud account is unavailable on this device. Connect the desktop app to check shared Bots.',
          retry: { kind: 'never' },
        });
      return local.openReader(local.liveEnabled);
    },
    ownerSeen,
    ownerReview,
    ownerApply,
    logCheckFailure,
    ...(options.now && { now: options.now }),
  });
}
