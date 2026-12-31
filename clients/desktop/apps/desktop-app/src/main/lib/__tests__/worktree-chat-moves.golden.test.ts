import type * as IdentityTestHost from '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host';
import type * as AutomationDaemon from '../../__tests__/helpers/automation-daemon';
jest.mock('node:worker_threads', () =>
  jest
    .requireActual<typeof IdentityTestHost>(
      '@canopy/desktop-shared/node/w5-routed-writes/__tests__/fixtures/w5-test-commit-log-host',
    )
    .createTsxWorkerThreads(),
);
jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
    purgeWorktreeData: jest.fn(() => Promise.resolve()),
  })),
  peekObservabilityService: jest.fn(() => null),
}));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: jest.fn(),
}));
jest.mock('../code-graph-eager-seed', () => ({
  eagerSeedNewWorktreeCodeGraph: jest.fn(() => Promise.resolve()),
}));
jest.mock('../../archive/desktop-archive-io-runner', () => ({
  runArchiveIoRequest: (request: never): Promise<unknown> =>
    jest
      .requireActual<{
        executeArchiveIoRequest: (...args: unknown[]) => Promise<unknown>;
      }>('../../archive/desktop-archive-io-engine')
      .executeArchiveIoRequest(request, new AbortController().signal, {
        progress: () => {},
        child: { started: () => {}, exited: () => {} },
      }),
}));
jest.mock('../../cost-index/lifecycle', () => ({
  ...jest.requireActual<object>('../../cost-index/lifecycle'),
  prepareEntryCostArchive: jest.fn(() => Promise.resolve()),
  finishEntryCostArchive: jest.fn(() => Promise.resolve()),
}));
jest.mock('../project-worktree-runtime', () => ({
  ...jest.requireActual<object>('../project-worktree-runtime'),
  startProjectWorktreePostCreateSetup: (): Promise<void> => Promise.resolve(),
}));
jest.mock('../daemon-automation-store-route', () =>
  jest.requireActual<typeof AutomationDaemon>(
    '../../__tests__/helpers/automation-daemon',
  ),
);
jest.mock('../daemon-automation-run-route', () =>
  jest.requireActual<typeof AutomationDaemon>(
    '../../__tests__/helpers/automation-daemon',
  ),
);
jest.mock('../../canopy-runtime/daemon-chat-sessions-route', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '../../canopy-runtime/daemon-chat-sessions-route',
  ),
  readDaemonChatActiveSessions: jest.fn(() => Promise.resolve(null)),
}));

import { registerArchiveRestoreDaemonChatsSuite } from './archive-restore-daemon-chats-suite';
import { registerCombineWorktreesDaemonChatsSuite } from './combine-worktrees-daemon-chats-suite';
import { registerFailedImportDaemonChatsSuite } from './failed-import-daemon-chats-suite';

registerArchiveRestoreDaemonChatsSuite();
registerCombineWorktreesDaemonChatsSuite();
registerFailedImportDaemonChatsSuite();
