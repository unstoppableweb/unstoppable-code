import {
  CoreChatTurnRunAuditListParamsSchema,
  type CoreChatTurnRunAudit,
} from '@canopy/protocol/canopy-core';
import {
  DaemonRunAccountProxyUsage,
  daemonRunRouting,
  endedDaemonRun,
  type EndedDaemonRun,
} from '../../observability/daemon-chat-turn';
import type { ObservabilityService } from '../../observability/service';
import {
  createDaemonChatTurnAuditImport,
  daemonChatTurnAuditCalls,
  daemonTurnWorktreeExists,
  type DaemonChatTurnAuditCalls,
} from '../daemon-chat-turn-audit-route';

export function registerDaemonChatTurnAuditRouteSuite(
  createAuditService?: () => ObservabilityService,
): void {
  void createAuditService;
  describe('the record of a turn core-daemon ran (CAN-9907)', () => {
    const run = (turn: string, chatId: string): CoreChatTurnRunAudit => ({
      turnRunId: `${turn.repeat(8)}-1111-4111-8111-111111111111`,
      scope: { workspaceId: 'proj-1', worktreeId: 'wt-1', chatId },
      turnId: turn,
      userMessageId: turn,
      origin: 'user',
      startedAtMs: 1,
      provider: 'codex',
      executionHarness: 'codex',
      model: 'gpt-5.5',
      requestedModel: 'gpt-5.5',
      serviceTier: 'default',
      sdkSessionId: 'thread-1',
      planMode: false,
      initiationSource: 'user',
      turnSource: 'person',
      end: { endedAtMs: 2, outcome: 'completed', durationMs: 1, pausedMs: 0 },
      lastFrame: 0,
      droppedFrames: 0,
    });
    const runs = [run('1', 'a'), run('2', 'a'), run('3', 'b')];
    let kept: Set<string>;
    const calls: DaemonChatTurnAuditCalls = {
      list: () =>
        Promise.resolve({
          runs: runs.filter(({ turnRunId }) => kept.has(turnRunId)),
        }),
      frames: () => Promise.resolve({ frames: [], next: null }),
      ack: (turnRunId) => {
        kept.delete(turnRunId);
        return Promise.resolve({ acknowledged: [turnRunId] });
      },
    };
    const sync = async (
      record: jest.Mock,
      worktreeExists: () => Promise<boolean>,
    ): Promise<string[]> => {
      kept = new Set(runs.map(({ turnRunId }) => turnRunId));
      await createDaemonChatTurnAuditImport({
        calls,
        worktreeExists,
        observability: () => ({ recordDaemonChatTurn: record }),
        chatFacts: () =>
          Promise.resolve({ originalUserText: 'Go', isStandalone: false }),
      }).sync();
      return runs.flatMap(({ turnRunId, turnId }) =>
        kept.has(turnRunId) ? [turnId] : [],
      );
    };
    const there = (): Promise<boolean> => Promise.resolve(true);

    it('stays with core-daemon until it is on disk, and holds back later turns of that chat only', async () => {
      const record = jest.fn(({ run: each }: { run: CoreChatTurnRunAudit }) =>
        Promise.resolve(each.turnId !== '1'),
      );
      await expect(sync(record, there)).resolves.toEqual(['1', '2']);
      expect(record).toHaveBeenCalledTimes(2);
    });

    it('keeps the entry of a workflow assistant turn for as long as its workflow exists, and waits while that is not known', async () => {
      const workflowRun: CoreChatTurnRunAudit = {
        ...run('4', 'c'),
        scope: {
          workspaceId: 'pipeline-editor',
          worktreeId: 'wf-0a1b2c3d-1111-4111-8111-000000000001',
          chatId: 'c',
        },
      };
      const imported = async (
        exists: boolean | undefined,
      ): Promise<unknown> => {
        const record = jest.fn(() => Promise.resolve(true));
        let listed = [workflowRun];
        await createDaemonChatTurnAuditImport({
          calls: {
            ...calls,
            list: () => Promise.resolve({ runs: listed }),
            ack: (turnRunId) => {
              listed = [];
              return Promise.resolve({ acknowledged: [turnRunId] });
            },
          },
          worktreeExists: (each) =>
            daemonTurnWorktreeExists(
              each,
              exists === undefined
                ? undefined
                : (): Promise<boolean> => Promise.resolve(exists),
            ),
          observability: () => ({ recordDaemonChatTurn: record }),
          chatFacts: () =>
            Promise.resolve({ originalUserText: 'Go', isStandalone: false }),
        }).sync();
        return record.mock.calls;
      };
      await expect(imported(true)).resolves.toEqual([
        [
          expect.objectContaining({
            usageOnly: false,
            start: { originalUserText: 'Go', isStandalone: false },
          }),
        ],
      ]);
      await expect(imported(false)).resolves.toEqual([
        [expect.objectContaining({ usageOnly: true })],
      ]);
      await expect(imported(undefined)).resolves.toEqual([]);
    });

    it.each([
      ['an older core-daemon', undefined, {}],
      ['a core-daemon that serves them', 2, { revision: 2 }],
      ['a core-daemon that says who paid', 3, { revision: 3 }],
      ['a newer core-daemon', 4, { revision: 3 }],
    ] as const)(
      'asks for the runs of Ollama turns only where core-daemon knows the question: %s',
      async (_name, served, sent) => {
        const query = jest.fn(() => Promise.resolve({ runs: [] }));
        const client = {
          manifest: {
            schemaRevisions: new Map(
              served === undefined
                ? []
                : [['core.chat.turn.run.audit.list', served]],
            ),
          },
          query,
        };
        await expect(
          daemonChatTurnAuditCalls(() =>
            Promise.resolve(client as never),
          ).list(),
        ).resolves.toEqual({ runs: [] });
        expect(query.mock.calls).toEqual([
          ['core.chat.turn.run.audit.list', sent],
        ]);
        expect(CoreChatTurnRunAuditListParamsSchema.parse(sent)).toEqual(sent);
      },
    );

    it.each([
      ['account_proxy', { accountProxyRouted: true }],
      ['ai_credits', { aiCreditsRouted: true }],
      ['model_gateway', { aiCreditsRouted: true }],
      [undefined, {}],
    ] as const)('CAN-9907: says a turn was paid by %s', (payer, routing) => {
      expect(daemonRunRouting({ payer })).toEqual(routing);
    });

    it('CAN-9907: counts each answer of the account proxy for one turn only', () => {
      const usage = new DaemonRunAccountProxyUsage();
      const ended = (
        turn: string,
        chatId: string,
        endedAtMs: number,
        payer: CoreChatTurnRunAudit['payer'] = 'account_proxy',
      ): EndedDaemonRun => {
        const audited = endedDaemonRun({
          ...run(turn, chatId),
          ...(payer && { payer }),
          end: { endedAtMs, outcome: 'completed', durationMs: 1, pausedMs: 0 },
        });
        if (!audited) throw new Error('The run has no end.');
        return audited;
      };
      const answer = (authIndex: string, atMs: number, chatId = 'a'): void =>
        usage.hold(
          {
            sessionId: `proj-1/wt-1/${chatId}`,
            connectionId: 'conn-1',
            authIndex,
            label: null,
            provider: 'claude',
            daemonTurn: true,
          },
          atMs,
        );
      answer('aaaaaaaa', 10);
      answer('aaaaaaaa', 20);
      answer('cccccccc', 20, 'b');
      answer('bbbbbbbb', 40);
      const first = ended('1', 'a', 30);
      const next = ended('2', 'a', 50);
      const counted = (
        of: EndedDaemonRun,
      ): (readonly [string, number])[] | undefined =>
        usage
          .of(of)
          ?.accounts.map(({ authIndex, requests }) => [authIndex, requests]);
      expect(counted(first)).toEqual([['aaaaaaaa', 2]]);
      expect(counted(first)).toEqual([['aaaaaaaa', 2]]);
      usage.forget(first);
      expect(counted(first)).toBeUndefined();
      expect(counted(next)).toEqual([['bbbbbbbb', 1]]);
      expect(counted(ended('2', 'a', 50, 'ai_credits'))).toBeUndefined();
      usage.forget(next);
      expect(counted(next)).toBeUndefined();
      expect(counted(ended('3', 'b', 30))).toEqual([['cccccccc', 1]]);
    });

    it('keeps no entry for a deleted worktree, and waits while nobody can say', async () => {
      const record = jest.fn(() => Promise.resolve(true));
      await expect(sync(record, () => Promise.resolve(false))).resolves.toEqual(
        [],
      );
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ usageOnly: true }),
      );
      record.mockClear();
      await expect(
        sync(record, () => Promise.reject(new Error('unreadable'))),
      ).resolves.toEqual(['1', '2', '3']);
      expect(record).not.toHaveBeenCalled();
    });
  });
}
