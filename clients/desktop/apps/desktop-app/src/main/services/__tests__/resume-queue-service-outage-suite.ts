/** CAN-9908: a transient core-daemon outage never latches the resume queue pause. */
import type {
  ResumeQueueEntry,
  ResumeQueueSnapshot,
} from '@canopy/desktop-shared/types';
import {
  ResumeQueueService,
  type ResumeQueueDependencies,
} from '../resume-queue-service';

const unavailable = (): Error =>
  Object.assign(new Error('core-daemon is not running'), {
    payload: {
      kind: 'unavailable',
      code: 'core.agent.usageLimit.unavailable',
      retry: { kind: 'after' },
    },
  });

const item = {
  target: {
    kind: 'chat' as const,
    projectId: 'app-advisor',
    worktreeId: 'home',
    chatId: 'resume-chat-1',
  },
  interruptionId: '1001',
  title: 'Interrupted Chat',
  workspaceName: 'Workspace',
  providers: ['claude' as const],
};

function entry(status: ResumeQueueEntry['status']): ResumeQueueEntry {
  return { ...item, id: 'entry-1', status, createdAt: 1 };
}

function harness(initial: ResumeQueueSnapshot | null): {
  deps: ResumeQueueDependencies;
  daemon: { snapshot: ResumeQueueSnapshot | null; saveFailures: number };
  changed: ResumeQueueSnapshot[];
} {
  const daemon = { snapshot: initial, saveFailures: 0 };
  const changed: ResumeQueueSnapshot[] = [];
  const deps: ResumeQueueDependencies = {
    load: () => Promise.resolve(structuredClone(daemon.snapshot)),
    save: (snapshot) => {
      if (daemon.saveFailures > 0) {
        daemon.saveFailures -= 1;
        return Promise.reject(unavailable());
      }
      daemon.snapshot = structuredClone(snapshot);
      return Promise.resolve();
    },
    getSnapshot: () =>
      Promise.resolve(
        structuredClone(
          daemon.snapshot ?? {
            version: 1,
            revision: 0,
            paused: false,
            entries: [],
          },
        ),
      ),
    dispatch: () => Promise.resolve('resumed'),
    reconcile: () => Promise.resolve({ status: 'waiting' }),
    now: () => 1_700_000_000_000,
    changed: (snapshot) => {
      changed.push(snapshot);
    },
  };
  return { deps, daemon, changed };
}

export function registerResumeQueueOutageSuite(): void {
  describe('ResumeQueueService transient daemon outage', () => {
    it('retries a cold-start recovery save that hit an outage', async () => {
      const { deps, daemon, changed } = harness({
        version: 1,
        revision: 3,
        paused: false,
        entries: [entry('resuming')],
      });
      daemon.saveFailures = 1;
      const service = new ResumeQueueService(deps);

      await expect(service.initialize()).rejects.toMatchObject({
        payload: { code: 'core.agent.usageLimit.unavailable' },
      });
      expect(service.snapshot().paused).toBe(false);
      expect(service.snapshot().error).toBeUndefined();

      await service.initialize();
      expect(service.snapshot().paused).toBe(false);
      expect(service.snapshot().entries.map((e) => e.status)).toEqual([
        'waiting',
      ]);
      expect(daemon.snapshot?.entries.map((e) => e.status)).toEqual([
        'waiting',
      ]);
      expect(changed.some((snapshot) => snapshot.paused)).toBe(false);
    });

    it('rejects pause typed during an outage and leaves the queue unpaused', async () => {
      const { deps, daemon, changed } = harness({
        version: 1,
        revision: 1,
        paused: false,
        entries: [entry('waiting')],
      });
      const service = new ResumeQueueService(deps);
      await service.initialize();
      daemon.saveFailures = 1;

      await expect(service.control('pause')).rejects.toMatchObject({
        payload: { code: 'core.agent.usageLimit.unavailable' },
      });
      expect(service.snapshot().paused).toBe(false);
      expect(service.snapshot().error).toBeUndefined();
      expect(daemon.snapshot?.paused).toBe(false);
      expect(changed.some((snapshot) => snapshot.paused)).toBe(false);

      // Once the daemon is back the same instance commits the pause.
      const paused = await service.control('pause');
      expect(paused.paused).toBe(true);
      expect(paused.error).toBeUndefined();
      expect(daemon.snapshot?.paused).toBe(true);
    });

    it('keeps a daemon-accepted entry from a timed-out enqueue across the next tick', async () => {
      const { deps, daemon } = harness({
        version: 1,
        revision: 1,
        paused: false,
        entries: [],
      });
      let enqueueCalls = 0;
      deps.enqueue = (): Promise<never> => {
        enqueueCalls += 1;
        // The daemon accepted the entry, but the reply missed the call deadline.
        daemon.snapshot = {
          version: 1,
          revision: 2,
          paused: false,
          entries: [entry('waiting')],
        };
        return Promise.reject(unavailable());
      };
      const dispatched: string[] = [];
      deps.dispatch = (claimed): Promise<'resumed'> => {
        dispatched.push(claimed.id);
        return Promise.resolve('resumed');
      };
      const service = new ResumeQueueService(deps);
      await service.initialize();

      await expect(service.enqueue([item])).rejects.toMatchObject({
        payload: { code: 'core.agent.usageLimit.unavailable' },
      });
      expect(enqueueCalls).toBe(1);
      expect(service.snapshot().paused).toBe(false);

      await service.tick();
      expect(dispatched).toEqual(['entry-1']);
      expect(daemon.snapshot?.entries.map((e) => [e.id, e.status])).toEqual([
        ['entry-1', 'resumed'],
      ]);
      expect(daemon.snapshot?.paused).toBe(false);
    });
  });
}
