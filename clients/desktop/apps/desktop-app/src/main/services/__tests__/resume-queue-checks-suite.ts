import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import type {
  ResumeQueueEntry,
  ResumeQueueSnapshot,
} from '@canopy/desktop-shared/types';
import type * as QueueHostModule from '../resume-queue-host';

const PATHS = {
  gate: '../chat-state-construction-gate',
  storage: '../resume-queue-storage',
  electron: 'electron',
  send: '../../lib/web-contents-send',
  quota: '../../account-proxy/quota-wait',
} as const;

const entry = (id: string): ResumeQueueEntry => ({
  id,
  target: {
    kind: 'chat',
    projectId: 'app-advisor',
    worktreeId: 'home',
    chatId: id,
  },
  interruptionId: '1',
  title: id,
  workspaceName: 'Workspace',
  status: 'waiting',
  createdAt: 1,
});

interface World {
  readonly host: typeof QueueHostModule;
  readonly saved: () => ResumeQueueSnapshot;
  readonly dispatched: string[];
}

async function withQueue(
  entries: ResumeQueueEntry[],
  canDispatch: (
    entry: ResumeQueueEntry | undefined,
  ) => Promise<boolean | string>,
  use: (world: World) => Promise<void>,
): Promise<void> {
  let saved: ResumeQueueSnapshot = {
    version: 1,
    revision: 1,
    paused: false,
    entries,
  };
  const read = (): Promise<ResumeQueueSnapshot> =>
    Promise.resolve(structuredClone(saved));
  jest.doMock(PATHS.gate, () => ({
    isChatStateConstructionAdmitted: (): boolean => false,
  }));
  jest.doMock(PATHS.storage, () => ({
    loadResumeQueueFromDaemon: read,
    getResumeQueueFromDaemon: read,
    saveResumeQueueToDaemon: (next: ResumeQueueSnapshot): Promise<void> => {
      saved = structuredClone(next);
      return Promise.resolve();
    },
    enqueueResumeQueueOnDaemon: jest.fn(),
  }));
  jest.doMock(PATHS.electron, () => ({
    BrowserWindow: { getAllWindows: (): object[] => [] },
  }));
  jest.doMock(PATHS.send, () => ({ sendToWebContents: jest.fn() }));
  jest.doMock(PATHS.quota, () => ({ stopAccountProxyQuotaWaits: jest.fn() }));
  jest.useFakeTimers();
  try {
    await jest.isolateModulesAsync(async () => {
      const host = await import('../resume-queue-host');
      const dispatched: string[] = [];
      host.configureResumeQueue({
        canDispatch: ([candidate]) => canDispatch(candidate),
        dispatch: ({ id }) => {
          dispatched.push(id);
          return Promise.resolve('resumed');
        },
        reconcile: () => Promise.resolve({ status: 'waiting' }),
      });
      try {
        await use({ host, saved: () => saved, dispatched });
      } finally {
        host.stopResumeQueue();
        await host.flushResumeQueue();
      }
    });
  } finally {
    jest.useRealTimers();
    for (const path of Object.values(PATHS)) forgetDoMock(jest, path);
  }
}

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 500 && !done(); tries += 1)
    await jest.advanceTimersByTimeAsync(20);
  expect(done()).toBe(true);
}

export function registerResumeQueueChecksSuite(): void {
  describe('the checks before a queued Resume is sent', () => {
    it('goes on to the next entry when a check throws, and keeps the first waiting', async () => {
      await withQueue(
        [entry('broken'), entry('good')],
        (candidate) =>
          candidate?.id === 'broken'
            ? Promise.reject(new Error('Not served here.'))
            : Promise.resolve(true),
        async ({ host, saved, dispatched }) => {
          host.startResumeQueue();
          await until(() => saved().entries[1]?.status === 'resumed');
          expect(dispatched).toEqual(['good']);
          expect(saved().entries[0]).toMatchObject({ status: 'waiting' });
        },
      );
    }, 20_000);

    it('never starts an entry whose check never answers, and ends it as failed', async () => {
      await withQueue(
        [entry('hung')],
        () => new Promise(() => undefined),
        async ({ host, saved, dispatched }) => {
          const { RESUME_CHECKS } = await import('../resume-queue-checks');
          RESUME_CHECKS.limitMs = 30;
          RESUME_CHECKS.maxFailures = 2;
          RESUME_CHECKS.retryMs = 1;
          host.startResumeQueue();
          await until(() => saved().entries[0]?.status === 'failed');
          expect(dispatched).toEqual([]);
        },
      );
    }, 20_000);

    it('counts nothing against an entry while core-daemon is away, and starts it once it can', async () => {
      let refusals = 0;
      let away = true;
      await withQueue(
        [entry('waiting')],
        () => {
          if (!away) return Promise.resolve(true);
          refusals += 1;
          return Promise.reject(
            Object.assign(new Error('Away.'), {
              payload: { kind: 'unavailable', retry: { kind: 'after' } },
            }),
          );
        },
        async ({ host, saved, dispatched }) => {
          const { RESUME_CHECKS } = await import('../resume-queue-checks');
          RESUME_CHECKS.maxFailures = 1;
          RESUME_CHECKS.retryMs = 1;
          host.startResumeQueue();
          await until(() => refusals > 0);
          await jest.advanceTimersByTimeAsync(200);
          expect(saved().entries[0]?.status).toBe('waiting');
          away = false;
          await until(() => saved().entries[0]?.status === 'resumed');
          expect(dispatched).toEqual(['waiting']);
        },
      );
    }, 20_000);
  });
}
