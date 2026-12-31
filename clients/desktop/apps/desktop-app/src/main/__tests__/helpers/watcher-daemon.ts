import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  DESKTOP_DISPATCH_TAG_PRINCIPAL,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { withBotFileLock } from '@canopy/core-runtime/node/bots/registry-store';
import {
  createWatcherStoreModule,
  type WatcherBotFenceCheckResult,
  type WatcherScheduler,
} from '@canopy/core-runtime/node/initiated-work/watcher-store';
import { isBotLive } from '@canopy/protocol/bot-liveness';
import { APP_ADVISOR_BOT_ID, isBotId } from '@canopy/protocol/chat-targets';
import {
  CORE_INITIATED_WORK_WATCHER_GRANTS,
  WATCHER_STORE_GRANT,
  WatcherDeliveryAcknowledgeResultSchema,
  WatcherFiringHoldResultSchema,
  WatcherReportSchema,
  WatcherStoreCommitResultSchema,
  WatcherStoreReadResultSchema,
  type CanopyCallerDescriptor,
  type WatcherAgentOwnerOutcome,
  type WatcherReport,
} from '@canopy/protocol/canopy-core';
import type * as BotsGateModule from '../../bots/gate';
import type * as BotStoreRuntimeModule from '../../bots/store-runtime';
import type * as CoreWatcherAdapterModule from '../../canopy-runtime/core-watcher-adapter';
import type * as WatchersModule from '../../app-advisor/watchers';
import type * as PathsModule from '../../lib/paths';
import type * as StoreRoute from '../../lib/daemon-watcher-store-route';

export class WatcherStoreNotSent extends CanopyOperationError {}

export const DAEMON_WATCHER_STORE_PLATFORMS: typeof StoreRoute.DAEMON_WATCHER_STORE_PLATFORMS =
  {
    darwin: true,
    linux: true,
    win32: true,
  };

const activeVerifiers = new Map<string, StoreRoute.WatcherAdmissionVerifier>();

export const registerWatcherAdmissionVerifier: typeof StoreRoute.registerWatcherAdmissionVerifier =
  (verify) => {
    const token = randomUUID();
    activeVerifiers.set(token, verify);
    return {
      token,
      dispose: (): void => {
        activeVerifiers.delete(token);
      },
    };
  };

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  authorityId: 'desktop',
  clientInstanceId: 'electron-main:watcher-store',
  interfaceKind: 'desktop',
  dispatchTagPrincipal: DESKTOP_DISPATCH_TAG_PRINCIPAL,
  grants: [
    WATCHER_STORE_GRANT,
    CORE_INITIATED_WORK_WATCHER_GRANTS.read,
    CORE_INITIATED_WORK_WATCHER_GRANTS.write,
  ],
};

const dispatchers = new Map<string, CanopyDispatcher>();
const schedulers = new Map<string, WatcherScheduler>();
let activeTick: [string, StoreRoute.WatcherSchedulerTickPass] | null = null;
let activeControl: StoreRoute.WatcherControlOwnerHandler | null = null;

function unwrapOutcome(outcome: WatcherAgentOwnerOutcome): WatcherReport {
  if (outcome.status === 'ok') return outcome.report;
  throw new CanopyOperationError({
    kind: outcome.kind,
    ...(outcome.code ? { code: outcome.code } : {}),
    message: outcome.message,
    retry: { kind: 'never' },
  });
}

function defaultControlHandler(): StoreRoute.WatcherControlOwnerHandler {
  return {
    listWatchers: (req, sig) => {
      const mod =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../canopy-runtime/core-watcher-adapter') as typeof CoreWatcherAdapterModule;
      return mod.executeDesktopWatcherAgentList(req, sig);
    },
    createWatchers: (req, sig) => {
      const mod =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../canopy-runtime/core-watcher-adapter') as typeof CoreWatcherAdapterModule;
      return mod.executeDesktopWatcherAgentCreate(req, sig);
    },
    deleteWatchers: (req, sig) => {
      const mod =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../canopy-runtime/core-watcher-adapter') as typeof CoreWatcherAdapterModule;
      return mod.executeDesktopWatcherAgentDelete(req, sig);
    },
    setFiringHold: (req) => {
      const mod =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../app-advisor/watchers') as typeof WatchersModule;
      mod.getAppAdvisorWatcherService().holdChatFiring(req);
    },
    releaseFiringHold: async (req) => {
      const mod =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../app-advisor/watchers') as typeof WatchersModule;
      await mod.getAppAdvisorWatcherService().releaseChatFiring(req);
    },
    acknowledgeDelivery: (req) => {
      const mod =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../app-advisor/watchers') as typeof WatchersModule;
      return {
        acknowledged: mod
          .getAppAdvisorWatcherService()
          .acknowledgeWatcherMessageDelivery(req.watcherId, req.deliveryId, {
            stage: req.stage,
            ok: req.ok,
            error: req.error,
          }),
      };
    },
  };
}

function dispatcher(): CanopyDispatcher {
  // Resolved per call through the test registry, so a suite's own path mock
  // still decides the data root without eagerly loading Electron-coupled code.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getDataDir } = require('../../lib/paths') as typeof PathsModule;
  const root = getDataDir();
  let existing = dispatchers.get(root);
  if (!existing) {
    const botsFilePath = join(root, 'bots.json');
    const { module, scheduler } = createWatcherStoreModule({
      dataRoot: root,
      platform: process.platform,
      flushDirectory: async (directoryPath) => {
        await flushDirectory(directoryPath, {
          os:
            process.platform === 'darwin' ||
            process.platform === 'linux' ||
            process.platform === 'win32'
              ? process.platform
              : 'linux',
        });
      },
      withBotFenceLock: (fences, runUnderFence) =>
        withBotFileLock(botsFilePath, async () => {
          const evaluate = (): WatcherBotFenceCheckResult => {
            const needsGateOrRegistry = fences.some(
              (fence) =>
                fence.botId !== APP_ADVISOR_BOT_ID ||
                fence.primary !== undefined,
            );
            if (!needsGateOrRegistry) return { status: 'ok' };
            // Resolved per call so a suite's own gate/registry mocks apply.
            const { isBotsExperimentEnabled } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('../../bots/gate') as typeof BotsGateModule;
            if (!isBotsExperimentEnabled()) {
              return { status: 'mismatch', failed: fences };
            }
            const { getBotRegistryStore } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('../../bots/store-runtime') as typeof BotStoreRuntimeModule;
            const snapshot = getBotRegistryStore().snapshot();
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
              const record = snapshot.find(
                (candidate) => candidate.botId === fence.botId,
              );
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
          return runUnderFence(evaluate());
        }),
      confirmAdmission: (request) => {
        const verifier = activeVerifiers.get(request.admissionToken);
        if (!verifier) {
          return Promise.resolve({
            outcome: 'unavailable',
            message: 'Desktop owner admission verifier is not registered.',
          });
        }
        try {
          const verified = verifier(request.stage);
          return Promise.resolve(verified);
        } catch {
          return Promise.resolve({ outcome: 'refused' });
        }
      },
      scheduler: {
        host: {
          presence: () => (activeTick?.[0] === root ? 'attached' : 'detached'),
          onPresenceChange: () => (): void => undefined,
          tick: (r, s) =>
            activeTick?.[0] === root
              ? activeTick[1](r, s)
              : Promise.resolve({ status: 'not_ready' }),
        },
        options: { tickMs: 1_000 },
      },
      controlHost: {
        listWatchers: async (params, sig) => {
          const h = activeControl ?? defaultControlHandler();
          return unwrapOutcome(
            await h.listWatchers(
              {
                recipient: params.recipient,
                searchJson: JSON.stringify(params.search),
              },
              sig,
            ),
          );
        },
        createWatchers: async (params, sig) => {
          const h = activeControl ?? defaultControlHandler();
          const request =
            params.request.kind === 'setup'
              ? {
                  kind: 'setup' as const,
                  inputJson: JSON.stringify(params.request.input),
                }
              : params.request.kind === 'github'
                ? {
                    kind: 'github' as const,
                    inputJson: JSON.stringify(params.request.input),
                    ...(params.request.repoId !== undefined
                      ? { repoId: params.request.repoId }
                      : {}),
                  }
                : params.request;
          return unwrapOutcome(
            await h.createWatchers(
              {
                recipient: params.recipient,
                request,
                ...(params.createdBy !== undefined
                  ? { createdBy: params.createdBy }
                  : {}),
                chatTurn: params.chatTurn === true,
              },
              sig,
            ),
          );
        },
        deleteWatchers: async (params, sig) => {
          const h = activeControl ?? defaultControlHandler();
          return unwrapOutcome(
            await h.deleteWatchers(
              {
                recipient: params.recipient,
                watcherIds: [...params.watcherIds],
              },
              sig,
            ),
          );
        },
        setFiringHold: async (params) => {
          const h = activeControl ?? defaultControlHandler();
          await h.setFiringHold(params);
        },
        releaseFiringHold: async (params) => {
          const h = activeControl ?? defaultControlHandler();
          await h.releaseFiringHold(params);
        },
        acknowledgeDelivery: async (params) => {
          const h = activeControl ?? defaultControlHandler();
          return await h.acknowledgeDelivery(params);
        },
      },
    });
    existing = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: module.definitions,
      handlers: module.handlers,
    });
    dispatchers.set(root, existing);
    if (scheduler) schedulers.set(root, scheduler);
  }
  return existing;
}

export const serveWatcherSchedulerTicks: typeof StoreRoute.serveWatcherSchedulerTicks =
  (pass) => {
    const prev = activeTick?.[0];
    if (!pass)
      return void ((activeTick = null), prev && schedulers.get(prev)?.stop());
    dispatcher();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getDataDir } = require('../../lib/paths') as typeof PathsModule;
    const root = getDataDir();
    if (prev && prev !== root) schedulers.get(prev)?.stop();
    activeTick = [root, pass];
    const s = schedulers.get(root);
    void (prev === root ? s?.kick() : s?.start());
  };

export const readWatcherStore: typeof StoreRoute.readWatcherStore = async (
  scope = 'both',
  signal,
) =>
  WatcherStoreReadResultSchema.parse(
    await dispatcher().query(
      'core.initiatedWork.watcher.store.read',
      { scope },
      { caller, ...(signal ? { signal } : {}) },
    ),
  );

export const commitWatcherStore: typeof StoreRoute.commitWatcherStore = async (
  params,
  beforeSend,
  signal,
) => {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  beforeSend?.();
  return WatcherStoreCommitResultSchema.parse(
    await dispatcher().instruction(
      'core.initiatedWork.watcher.store.commit',
      params,
      { caller, ...(signal ? { signal } : {}) },
    ),
  );
};

export const serveWatcherControlRequests: typeof StoreRoute.serveWatcherControlRequests =
  (handler) => {
    activeControl = handler;
  };

export const listWatchersInDaemon: typeof StoreRoute.listWatchersInDaemon =
  async (params, signal) =>
    WatcherReportSchema.parse(
      await dispatcher().query('core.initiatedWork.watcher.list', params, {
        caller,
        ...(signal ? { signal } : {}),
      }),
    );

export const createWatcherInDaemon: typeof StoreRoute.createWatcherInDaemon =
  async (params, idempotencyKey, signal, markDispatched) => {
    markDispatched?.();
    return WatcherReportSchema.parse(
      await dispatcher().instruction(
        'core.initiatedWork.watcher.create',
        params,
        {
          caller,
          metadata: { idempotencyKey },
          ...(signal ? { signal } : {}),
        },
      ),
    );
  };

export const deleteWatchersInDaemon: typeof StoreRoute.deleteWatchersInDaemon =
  async (params, idempotencyKey, signal, markDispatched) => {
    markDispatched?.();
    return WatcherReportSchema.parse(
      await dispatcher().instruction(
        'core.initiatedWork.watcher.delete',
        params,
        {
          caller,
          metadata: { idempotencyKey },
          ...(signal ? { signal } : {}),
        },
      ),
    );
  };

export const holdWatcherFiringInDaemon: typeof StoreRoute.holdWatcherFiringInDaemon =
  async (params, signal) =>
    WatcherFiringHoldResultSchema.parse(
      await dispatcher().instruction(
        'core.initiatedWork.watcher.firingHold.set',
        params,
        {
          caller,
          ...(signal ? { signal } : {}),
        },
      ),
    );

export const releaseWatcherFiringInDaemon: typeof StoreRoute.releaseWatcherFiringInDaemon =
  async (params, signal) =>
    WatcherFiringHoldResultSchema.parse(
      await dispatcher().instruction(
        'core.initiatedWork.watcher.firingHold.release',
        params,
        {
          caller,
          ...(signal ? { signal } : {}),
        },
      ),
    );

export const acknowledgeWatcherMessageDeliveryInDaemon: typeof StoreRoute.acknowledgeWatcherMessageDeliveryInDaemon =
  async (params, signal) =>
    WatcherDeliveryAcknowledgeResultSchema.parse(
      await dispatcher().instruction(
        'core.initiatedWork.watcher.delivery.acknowledge',
        params,
        {
          caller,
          ...(signal ? { signal } : {}),
        },
      ),
    );

export const commitCanonicalWatcherStore: typeof StoreRoute.commitCanonicalWatcherStore =
  async (params, beforeSend, signal) => {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    }
    beforeSend?.();
    return WatcherStoreCommitResultSchema.parse(
      await dispatcher().instruction(
        'core.initiatedWork.watcher.store.commit',
        params,
        { caller, ...(signal ? { signal } : {}) },
      ),
    );
  };
