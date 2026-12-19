import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import type {
  PlatformOperatingSystem,
  RuntimeModule,
} from '@canopy/core-runtime';
import {
  createDefaultBotRecord,
  parseRegistryFile,
  withBotFileLock,
} from '@canopy/core-runtime/node/bots/registry-store';
import {
  createDaemonHookQueue,
  type DaemonHookHostActions,
} from '@canopy/core-runtime/node/initiated-work/daemon-hook-queue';
import {
  createWatcherStoreModule,
  type WatcherBotFenceCheckResult,
  type WatcherSchedulerHost,
  type WatcherStore,
} from '@canopy/core-runtime/node/initiated-work/watcher-store';
import {
  PipelineHostUnavailableError,
  type PipelineOwnerChannel,
} from '@canopy/core-runtime/node/pipeline';
import type {
  OperationService,
  OperationServicePort,
} from '@canopy/core-runtime/node/operations';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { worktreeCheckoutName } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import { WORKER_PIPELINE_OWNER_SERVED_REVISIONS } from '@canopy/protocol/canopy-core';
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import type { DaemonBotsCoreBundle } from './bots';
import { desktopSharedWorkspaceConfigNormalizer } from './canopy-json-source';

/**
 * `core.initiatedWork.chatClaim.*` and `core.initiatedWork.queue.*` over the
 * daemon's operation ledger (CAN-9909 H2 Part A): the daemon writes the hook
 * queue files and registers the three child kinds itself. The checkout is
 * read from the workspace manifest only to accept legacy saved paths.
 * `hostActions` lets the daemon's hook runner ask the owner to launch a chat
 * or workflow action (CAN-9913 H1).
 */
export function createDaemonHookQueueModule(options: {
  readonly canonicalDataRoot: string;
  readonly operations: OperationServicePort &
    Pick<OperationService, 'cancelQueuedPipeline'>;
}): { module: RuntimeModule; hostActions: DaemonHookHostActions } {
  const workspaces = join(options.canonicalDataRoot, 'workspaces');
  const manifests = createW5RecordImageReaders({
    root: () => workspaces,
    store: { read: readNodeW5File },
  }).manifest();
  return createDaemonHookQueue({
    dataRoot: options.canonicalDataRoot,
    operations: options.operations,
    checkoutDir: async (workspaceId, worktreeId) => {
      const { config } =
        desktopSharedWorkspaceConfigNormalizer.normalizeWorkspaceConfig(
          await manifests.read(workspaceId),
        );
      return join(
        workspaces,
        workspaceId,
        worktreeCheckoutRootOfManifest(config),
        worktreeCheckoutName(workspaceId, worktreeId),
      );
    },
    onError: (error, context): void => {
      process.stderr.write(
        `${JSON.stringify({ level: 'warn', message: 'hook queue failure', context, error: error instanceof Error ? error.name : 'unknown' })}\n`,
      );
    },
  });
}

type WatcherOwner = Pick<
  PipelineOwnerChannel,
  'broker' | 'ownerSubscribed' | 'onOwnerChange' | 'onOwnerEpochEnd'
>;

/** CAN-9910 advwatch S3: owner channel adapter for `owner.watcher.scheduler.tick`. */
export function createWatcherSchedulerHost(
  owner: WatcherOwner,
  deadlineMs = 120_000,
): WatcherSchedulerHost {
  const action = 'owner.watcher.scheduler.tick';
  const rev = WORKER_PIPELINE_OWNER_SERVED_REVISIONS[action];
  const { broker, ownerSubscribed: isSub } = owner;
  const serves = (): boolean => isSub() && broker.servesOwner(action, rev);
  return {
    presence: () =>
      !isSub() ? 'detached' : serves() ? 'attached' : 'unserved',
    onPresenceChange(fn) {
      let live = true;
      const fire = (): void => void (live && fn());
      const offC = owner.onOwnerChange(fire);
      const onE = (r: boolean): void =>
        void (fire(), r && queueMicrotask(fire));
      const offE = owner.onOwnerEpochEnd(onE);
      return (): void => ((live = false), offC(), offE());
    },
    async tick({ watcherIds, revision }, sig) {
      if (sig.aborted)
        throw sig.reason instanceof Error
          ? sig.reason
          : new DOMException('Aborted', 'AbortError');
      if (!serves()) throw new PipelineHostUnavailableError();
      const req: Parameters<typeof broker.raiseOwner>[0] = {
        requestId: randomUUID(),
        executionId: 'core:watchers',
        jobId: '_tick',
        stepId: '_tick',
        childExecutionId: null,
        attempt: 0,
        iteration: 0,
        owner: null,
        deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
        request: { action, watcherIds: [...watcherIds], revision },
      };
      const bound = AbortSignal.any([sig, AbortSignal.timeout(deadlineMs)]);
      const onErr = (e: unknown): never => {
        throw sig.aborted || serves() ? e : new PipelineHostUnavailableError();
      };
      const { result } = await broker.raiseOwner(req, bound).catch(onErr);
      const val = result.status === 'owner' ? result.value : null;
      if (val?.kind !== 'watcher.scheduler.tick')
        throw new Error(`Desktop owner failed request ${action}.`);
      const { status, nextCheckInMs } = val;
      return { status, ...(nextCheckInMs !== undefined && { nextCheckInMs }) };
    },
  };
}

/**
 * Sole writer of `<dataRoot>/app-advisor-watchers.json` and
 * `<dataRoot>/app-advisor-watchers-canonical.json` (CAN-9910 advwatch S2).
 * Verifies cross-process Q2 Bot fences against the daemon's own Bots registry
 * and Labs gate immediately before each atomic rename.
 */
export function createDaemonWatcherStoreModule(options: {
  readonly canonicalDataRoot: string;
  readonly os: PlatformOperatingSystem;
  readonly botsBundle: DaemonBotsCoreBundle;
  readonly owner?: WatcherOwner;
}): { readonly module: RuntimeModule; readonly store: WatcherStore } {
  const botsFilePath = join(options.canonicalDataRoot, 'bots.json');
  const host = options.owner && createWatcherSchedulerHost(options.owner);
  return createWatcherStoreModule({
    dataRoot: options.canonicalDataRoot,
    platform: options.os,
    ...(host && { scheduler: { host } }),
    flushDirectory: async (directoryPath) => {
      await flushDirectory(directoryPath, { os: options.os });
    },
    withBotFenceLock: (fences, runUnderFence) =>
      withBotFileLock(botsFilePath, async () => {
        const evaluate = async (): Promise<WatcherBotFenceCheckResult> => {
          const needsGateOrRegistry = fences.some(
            (fence) =>
              fence.botId !== APP_ADVISOR_BOT_ID || fence.primary !== undefined,
          );
          if (!needsGateOrRegistry) return { status: 'ok' };
          let gateState: 'enabled' | 'disabled' | 'unavailable';
          try {
            gateState = options.botsBundle.gate.refreshState
              ? await options.botsBundle.gate.refreshState()
              : (await options.botsBundle.gate.refresh())
                ? 'enabled'
                : 'disabled';
          } catch {
            return {
              status: 'unavailable',
              message: 'Bot experiment state could not be read.',
            };
          }
          if (gateState === 'unavailable') {
            return {
              status: 'unavailable',
              message: 'Bot experiment state is unavailable.',
            };
          }
          if (gateState !== 'enabled') {
            return { status: 'mismatch', failed: fences };
          }
          let raw: string | null;
          try {
            raw = await readFile(botsFilePath, 'utf8');
          } catch (error: unknown) {
            if (
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'ENOENT'
            ) {
              raw = null;
            } else {
              return {
                status: 'unavailable',
                message: 'Bot registry could not be read.',
              };
            }
          }
          const records = new Map<
            string,
            ReturnType<typeof createDefaultBotRecord>
          >();
          if (raw === null) {
            const defaultBot = createDefaultBotRecord();
            records.set(defaultBot.botId, defaultBot);
          } else {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(raw);
            } catch {
              return {
                status: 'unavailable',
                message: 'Bot registry is unreadable.',
              };
            }
            const parsed = parseRegistryFile(parsedJson);
            if (parsed.kind !== 'valid') {
              return {
                status: 'unavailable',
                message: 'Bot registry is unreadable.',
              };
            }
            for (const record of parsed.records) {
              records.set(record.botId, record);
            }
            if (!records.has(APP_ADVISOR_BOT_ID)) {
              const defaultBot = createDefaultBotRecord();
              records.set(defaultBot.botId, defaultBot);
            }
          }
          const failed = [];
          for (const fence of fences) {
            if (!isBotId(fence.botId)) {
              failed.push(fence);
              continue;
            }
            if (
              fence.botId === APP_ADVISOR_BOT_ID &&
              fence.primary === undefined
            ) {
              continue;
            }
            const record = records.get(fence.botId);
            if (!record) {
              failed.push(fence);
              continue;
            }
            if (
              fence.botId !== APP_ADVISOR_BOT_ID &&
              (record.kind !== 'custom' || !isBotLive(record))
            ) {
              failed.push(fence);
              continue;
            }
            if (
              fence.primary !== undefined &&
              (record.primaryChatId !== fence.primary.chatId ||
                record.primaryRevision !== fence.primary.revision)
            ) {
              failed.push(fence);
            }
          }
          return failed.length > 0
            ? { status: 'mismatch', failed }
            : { status: 'ok' };
        };
        return runUnderFence(await evaluate());
      }),
  });
}
