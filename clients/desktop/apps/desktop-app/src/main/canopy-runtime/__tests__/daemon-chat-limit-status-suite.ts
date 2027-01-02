import type {
  CoreExecutionStatus,
  CoreExecutionStatusEventsItem,
} from '@canopy/protocol/canopy-core';
import { getResourceMonitorService } from '../../resource-monitor';
import { getDaemonExecutionStatus } from '../daemon-execution-status';

type Session = Parameters<
  ReturnType<typeof getDaemonExecutionStatus>['observe']
>[0];
type Listener = (frame: {
  readonly kind: 'item';
  readonly item: CoreExecutionStatusEventsItem;
}) => void;

const NOTHING_RUNS = { active: 0, pending: 0, maxActive: null, blocked: false };

const statusOf = (active: number, full: boolean): CoreExecutionStatus =>
  Object.assign(
    {
      sampledAt: new Date().toISOString(),
      cpuPercent: 0,
      memoryRssBytes: 0,
      processCount: 0,
      pressure: {
        level: 'ok' as const,
        reasons: [],
        warningMemoryBytes: 1,
        criticalMemoryBytes: 2,
      },
      groups: [],
      families: {
        pipeline: NOTHING_RUNS,
        script: NOTHING_RUNS,
        terminal: NOTHING_RUNS,
      },
      memoryGuardBlocked: false,
    },
    { chatTurns: { active, maxActive: 10, full } },
  );

export function registerDaemonChatLimitStatusSuite(): void {
  describe('the message box knows when the maximum number of chats is running', () => {
    it.each([
      ['a core-daemon that counts its chats', 2, { chatTurns: true }],
      ['an older core-daemon', 1, {}],
    ])(
      'follows %s, and asks only one that knows it',
      async (_which, revision, asked) => {
        const monitor = getResourceMonitorService();
        const source = getDaemonExecutionStatus();
        const lost = new AbortController();
        const opened: object[] = [];
        let tell: Listener = () => undefined;
        const client = {
          signal: lost.signal,
          manifest: {
            has: (): boolean => true,
            schemaRevisions: new Map([
              ['core.execution.status.events', revision],
            ]),
          },
          query: (): Promise<never> =>
            Promise.reject(new Error('Nothing is read here.')),
          openStream: (_name: string, params: object): Promise<object> => {
            opened.push(params);
            return Promise.resolve({
              close: (): void => undefined,
              onFrame: (listener: Listener): (() => void) => {
                tell = listener;
                return () => undefined;
              },
            });
          },
        };
        const settle = (): Promise<void> =>
          new Promise((resolve) => setTimeout(resolve, 20));
        const seen = (): object => monitor.getSnapshot().guards.chatTurns;
        monitor.start(() => null);
        try {
          source.observe({
            client,
            lease: { state: 'active' },
          } as unknown as Session);
          await settle();
          expect(opened).toEqual([{ cursor: null, ...asked }]);
          tell({ kind: 'item', item: { status: statusOf(10, true) } });
          await settle();
          expect(seen()).toMatchObject({ activeTurns: 10, blocked: true });
          tell({ kind: 'item', item: { status: statusOf(9, false) } });
          await settle();
          expect(seen()).toMatchObject({ activeTurns: 9, blocked: false });
          tell({ kind: 'item', item: { status: statusOf(10, true) } });
          await settle();
          lost.abort();
          await settle();
          expect(seen()).toMatchObject({ activeTurns: 0, blocked: false });
        } finally {
          lost.abort();
          monitor.dispose();
        }
      },
    );
  });
}
