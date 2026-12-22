import type * as UsageLimitRoute from '../main/canopy-runtime/daemon-usage-limited-chats-route';
import type * as ResumeQueueRoute from '../main/canopy-runtime/daemon-resume-queue-route';
import type * as UsageLimitDaemon from '../main/__tests__/helpers/usage-limit-daemon';

// `usage-limited-chats.json`, its resume authorization side files, and
// `resume-queue.json` are owned by `core-daemon` (CAN-9909). Main's tests
// have no daemon process, so main's real routes (their platform, reachability
// and wire checks) send to the daemon's own module in process: its handlers
// over the test's data root behind a dispatcher that checks the caller's
// grants and every request and reply against the wire schemas. A suite takes
// the daemon away, changes the caller or holds a call through
// `usageLimitDaemon` in main/__tests__/helpers/usage-limit-daemon.ts.
jest.mock(
  '../main/canopy-runtime/daemon-usage-limited-chats-route',
  (): typeof UsageLimitRoute => {
    const actual = jest.requireActual<typeof UsageLimitRoute>(
      '../main/canopy-runtime/daemon-usage-limited-chats-route',
    );
    const daemon = jest.requireActual<typeof UsageLimitDaemon>(
      '../main/__tests__/helpers/usage-limit-daemon',
    );
    const route = actual.createDaemonUsageLimitedChatsRoute({
      reachable: () => daemon.usageLimitDaemon.reachable,
      send: daemon.sendToUsageLimitDaemon,
    });
    return { ...actual, sendUsageLimitedChatsCall: route };
  },
);

jest.mock(
  '../main/canopy-runtime/daemon-resume-queue-route',
  (): typeof ResumeQueueRoute => {
    const actual = jest.requireActual<typeof ResumeQueueRoute>(
      '../main/canopy-runtime/daemon-resume-queue-route',
    );
    const daemon = jest.requireActual<typeof UsageLimitDaemon>(
      '../main/__tests__/helpers/usage-limit-daemon',
    );
    const route = actual.createDaemonResumeQueueRoute({
      reachable: () => daemon.usageLimitDaemon.reachable,
      send: daemon.sendToResumeQueueDaemon,
    });
    return { ...actual, sendResumeQueueCall: route };
  },
);
