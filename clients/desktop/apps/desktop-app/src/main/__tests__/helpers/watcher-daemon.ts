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
import { withWatcherRowChanges } from '@canopy/core-runtime/node/initiated-work/watcher-row-changes';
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

const adapter = (): typeof CoreWatcherAdapterModule =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../canopy-runtime/core-watcher-adapter') as typeof CoreWatcherAdapterModule;
const watchersModule = (): typeof WatchersModule =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require('../../app-advisor/watchers') as typeof WatchersModule;
const watchers = (): ReturnType<
  typeof WatchersModule.getAppAdvisorWatcherService
> => watchersModule().getAppAdvisorWatcherService();
const desktopControl: StoreRoute.WatcherControlOwnerHandler = {
  listWatchers: (...args) => adapter().executeDesktopWatcherAgentList(...args),
  createWatchers: (...args) =>
    adapter().executeDesktopWatcherAgentCreate(...args),
  deleteWatchers: (...args) =>
    adapter().executeDesktopWatcherAgentDelete(...args),
  setFiringHold: (request) => {
    watchers().holdChatFiring(request);
  },
  releaseFiringHold: async (request) => {
    await watchers().releaseChatFiring(request);
  },
  acknowledgeDelivery: ({ watcherId, deliveryId, stage, ok, error }) => ({
    acknowledged: watchers().acknowledgeWatcherMessageDelivery(
      watcherId,
      deliveryId,
      { stage, ok, error },
    ),
  }),
};
const control = (): StoreRoute.WatcherControlOwnerHandler =>
  activeControl ?? desktopControl;

function dataRoot(): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require('../../lib/paths') as typeof PathsModule).getDataDir();
}

type Fence = Parameters<
  NonNullable<
    Parameters<typeof createWatcherStoreModule>[0]['withBotFenceLock']
  >
>[0][number];
function checkFences(fences: readonly Fence[]): WatcherBotFenceCheckResult {
  const isAdvisor = ({ botId }: Fence): boolean => botId === APP_ADVISOR_BOT_ID;
  const checked = fences.filter(
    (fence) => !isAdvisor(fence) || fence.primary !== undefined,
  );
  if (checked.length === 0) return { status: 'ok' };
  const { isBotsExperimentEnabled } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../bots/gate') as typeof BotsGateModule;
  if (!isBotsExperimentEnabled())
    return { status: 'mismatch', failed: [...fences] };
  const { getBotRegistryStore } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../../bots/store-runtime') as typeof BotStoreRuntimeModule;
  const bots = getBotRegistryStore().snapshot();
  const failed = checked.filter((fence) => {
    const bot = isBotId(fence.botId)
      ? bots.find(({ botId }) => botId === fence.botId)
      : undefined;
    return (
      !bot ||
      (!isAdvisor(fence) && (bot.kind !== 'custom' || !isBotLive(bot))) ||
      (fence.primary !== undefined &&
        (bot.primaryChatId !== fence.primary.chatId ||
          bot.primaryRevision !== fence.primary.revision))
    );
  });
  return failed.length > 0 ? { status: 'mismatch', failed } : { status: 'ok' };
}

function dispatcher(): CanopyDispatcher {
  const root = dataRoot();
  let existing = dispatchers.get(root);
  if (!existing) {
    const { platform } = process;
    const { module, scheduler } = createWatcherStoreModule({
      dataRoot: root,
      platform,
      flushDirectory: async (directory) => {
        await flushDirectory(directory, {
          os:
            platform === 'darwin' || platform === 'win32' ? platform : 'linux',
        });
      },
      withBotFenceLock: (fences, runUnderFence) =>
        withBotFileLock(join(root, 'bots.json'), async () =>
          runUnderFence(checkFences(fences)),
        ),
      confirmAdmission: ({ admissionToken, stage }) => {
        const verify = activeVerifiers.get(admissionToken);
        if (!verify)
          return Promise.resolve({
            outcome: 'unavailable',
            message: 'Desktop owner admission verifier is not registered.',
          });
        return Promise.resolve(verify(stage));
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
        listWatchers: async ({ recipient, search }, signal) =>
          unwrapOutcome(
            await control().listWatchers(
              { recipient, searchJson: JSON.stringify(search) },
              signal,
            ),
          ),
        createWatchers: async (
          { recipient, request, createdBy, chatTurn },
          signal,
        ) =>
          unwrapOutcome(
            await control().createWatchers(
              {
                recipient,
                request:
                  request.kind === 'setup'
                    ? {
                        kind: request.kind,
                        inputJson: JSON.stringify(request.input),
                      }
                    : request.kind === 'github'
                      ? {
                          kind: request.kind,
                          inputJson: JSON.stringify(request.input),
                          ...(request.repoId !== undefined && {
                            repoId: request.repoId,
                          }),
                        }
                      : request,
                ...(createdBy !== undefined && { createdBy }),
                chatTurn: chatTurn === true,
              },
              signal,
            ),
          ),
        deleteWatchers: async ({ recipient, watcherIds }, signal) =>
          unwrapOutcome(
            await control().deleteWatchers(
              { recipient, watcherIds: [...watcherIds] },
              signal,
            ),
          ),
        setFiringHold: async (params) => control().setFiringHold(params),
        releaseFiringHold: async (params) =>
          control().releaseFiringHold(params),
        acknowledgeDelivery: async (params) =>
          control().acknowledgeDelivery(params),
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
    const root = dataRoot();
    if (prev && prev !== root) schedulers.get(prev)?.stop();
    activeTick = [root, pass];
    const s = schedulers.get(root);
    void (prev === root ? s?.kick() : s?.start());
  };

const PREFIX = 'core.initiatedWork.watcher';
const instruct = (
  name: string,
  params: unknown,
  signal?: AbortSignal,
  idempotencyKey?: string,
): Promise<unknown> =>
  dispatcher().instruction(`${PREFIX}.${name}`, params, {
    caller,
    ...(idempotencyKey !== undefined && { metadata: { idempotencyKey } }),
    ...(signal && { signal }),
  });

export const readWatcherStore: typeof StoreRoute.readWatcherStore = async (
  scope = 'both',
  signal,
) =>
  WatcherStoreReadResultSchema.parse(
    await dispatcher().query(
      `${PREFIX}.store.read`,
      { scope },
      { caller, ...(signal && { signal }) },
    ),
  );

export const commitWatcherStore: typeof StoreRoute.commitWatcherStore = async (
  params,
  beforeSend,
  signal,
  stored,
) => {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  beforeSend?.();
  return WatcherStoreCommitResultSchema.parse(
    await instruct(
      'store.commit',
      stored ? withWatcherRowChanges(params, stored) : params,
      signal,
    ),
  );
};
export const commitCanonicalWatcherStore: typeof StoreRoute.commitCanonicalWatcherStore =
  commitWatcherStore;

export const serveWatcherControlRequests: typeof StoreRoute.serveWatcherControlRequests =
  (handler) => {
    activeControl = handler;
  };

export const listWatchersInDaemon: typeof StoreRoute.listWatchersInDaemon =
  async (params, signal) =>
    WatcherReportSchema.parse(
      await dispatcher().query(`${PREFIX}.list`, params, {
        caller,
        ...(signal && { signal }),
      }),
    );

export const createWatcherInDaemon: typeof StoreRoute.createWatcherInDaemon =
  async (params, idempotencyKey, signal, markDispatched) => {
    markDispatched?.();
    return WatcherReportSchema.parse(
      await instruct('create', params, signal, idempotencyKey),
    );
  };

export const deleteWatchersInDaemon: typeof StoreRoute.deleteWatchersInDaemon =
  async (params, idempotencyKey, signal, markDispatched) => {
    markDispatched?.();
    return WatcherReportSchema.parse(
      await instruct('delete', params, signal, idempotencyKey),
    );
  };

export const holdWatcherFiringInDaemon: typeof StoreRoute.holdWatcherFiringInDaemon =
  async (params, signal) =>
    WatcherFiringHoldResultSchema.parse(
      await instruct('firingHold.set', params, signal),
    );

export const releaseWatcherFiringInDaemon: typeof StoreRoute.releaseWatcherFiringInDaemon =
  async (params, signal) =>
    WatcherFiringHoldResultSchema.parse(
      await instruct('firingHold.release', params, signal),
    );

export const acknowledgeWatcherMessageDeliveryInDaemon: typeof StoreRoute.acknowledgeWatcherMessageDeliveryInDaemon =
  async (params, signal) =>
    WatcherDeliveryAcknowledgeResultSchema.parse(
      await instruct('delivery.acknowledge', params, signal),
    );
