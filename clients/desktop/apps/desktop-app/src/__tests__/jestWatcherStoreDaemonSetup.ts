import type * as StoreRoute from '../main/lib/daemon-watcher-store-route';
import type * as WatcherDaemon from '../main/__tests__/helpers/watcher-daemon';

jest.mock('../main/lib/daemon-watcher-store-route', (): typeof StoreRoute => {
  const helper = jest.requireActual<typeof WatcherDaemon>(
    '../main/__tests__/helpers/watcher-daemon',
  );
  return {
    DAEMON_WATCHER_STORE_PLATFORMS: helper.DAEMON_WATCHER_STORE_PLATFORMS,
    WatcherStoreNotSent: helper.WatcherStoreNotSent,
    registerWatcherAdmissionVerifier: helper.registerWatcherAdmissionVerifier,
    readWatcherStore: helper.readWatcherStore,
    commitWatcherStore: helper.commitWatcherStore,
    commitCanonicalWatcherStore: helper.commitCanonicalWatcherStore,
    serveWatcherSchedulerTicks: helper.serveWatcherSchedulerTicks,
    serveWatcherControlRequests: helper.serveWatcherControlRequests,
    listWatchersInDaemon: helper.listWatchersInDaemon,
    createWatcherInDaemon: helper.createWatcherInDaemon,
    deleteWatchersInDaemon: helper.deleteWatchersInDaemon,
    holdWatcherFiringInDaemon: helper.holdWatcherFiringInDaemon,
    releaseWatcherFiringInDaemon: helper.releaseWatcherFiringInDaemon,
    acknowledgeWatcherMessageDeliveryInDaemon:
      helper.acknowledgeWatcherMessageDeliveryInDaemon,
  };
});
