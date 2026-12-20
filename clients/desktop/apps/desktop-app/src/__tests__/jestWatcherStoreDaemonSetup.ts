import type * as StoreRoute from '../main/lib/daemon-watcher-store-route';
import type * as WatcherDaemon from '../main/__tests__/helpers/watcher-daemon';

// `app-advisor-watchers.json` and `app-advisor-watchers-canonical.json` are
// owned by `core-daemon` (CAN-9910 advwatch S2). Main's tests have no daemon
// process, so the route answers in process with the daemon's own watcher store
// module over the test's data root, every request and reply validated against
// the wire schemas. The production route stays fail-closed; suites that test
// the real route use `jest.requireActual` or `jest.dontMock`, and suites that
// take the daemon away spy on `jest.requireMock`.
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
