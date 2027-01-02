import type * as UsageLimitRoute from '../main/canopy-runtime/daemon-usage-limited-chats-route';
import type * as ResumeQueueRoute from '../main/canopy-runtime/daemon-resume-queue-route';
import type * as UsageLimitDaemon from '../main/__tests__/helpers/usage-limit-daemon';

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
