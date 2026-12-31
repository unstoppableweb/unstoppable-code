/**
 * CAN-9912 D3-2 (CAN-10006): Electron main answers core-daemon's `core:w5`
 * live-state requests. One `holderId` is one fence holder (CAN-4989) across
 * requests; only a fence starts one; a failed step answers a code-only
 * failure; the owner session's end releases every holder.
 */
import {
  currentLocalFenceHolder,
  deferUntilLocalFenceHolderEnds,
  type LocalFenceHolder,
} from '../../app-advisor/local-fence-holder';
import {
  LIVE_STATE_HOLDERS_MAX,
  createLiveStateOwnerResponder,
} from '../../canopy-runtime/live-state-owner-responder';

const TARGET = { workspaceId: 'ws-1', worktreeId: 'wt-1' } as const;
type Step = 'fence' | 'drain' | 'release' | 'commit';

function request(
  step: Step,
  holderId: string,
  worktree: typeof TARGET | null = TARGET,
): { request: never } {
  return {
    request: {
      action: `owner.w5.liveState.${step}`,
      holderId,
      worktree,
    } as never,
  };
}

type LiveTarget = { workspaceId: string; worktreeId: string };
type LiveCall = (target: LiveTarget) => Promise<void>;
interface FakeLive {
  readonly calls: Array<{ step: Step; holder: LocalFenceHolder }>;
  readonly lifted: string[];
  fail(step: Step | null): void;
  readonly port: {
    fenceWorktree: LiveCall;
    drainWorktree: LiveCall;
    releaseWorktreeFence: LiveCall;
    commitWorktreeFence: LiveCall;
  };
}

function fakeLive(): FakeLive {
  const calls: Array<{ step: Step; holder: LocalFenceHolder }> = [];
  const lifted: string[] = [];
  let failing: Step | null = null;
  const record =
    (step: Step): LiveCall =>
    (target) => {
      calls.push({ step, holder: currentLocalFenceHolder() });
      if (step === 'fence')
        deferUntilLocalFenceHolderEnds(() => lifted.push(target.worktreeId));
      if (failing === step)
        return Promise.reject(
          Object.assign(new Error('/secret/path failed'), {
            code: 'live-state:sessions',
          }),
        );
      return Promise.resolve();
    };
  return {
    calls,
    lifted,
    fail: (step: Step | null): void => {
      failing = step;
    },
    port: {
      fenceWorktree: record('fence'),
      drainWorktree: record('drain'),
      releaseWorktreeFence: record('release'),
      commitWorktreeFence: record('commit'),
    },
  };
}

export function registerW5LiveStateResponderSuite(): void {
  describe('main live-state responder (CAN-9912 D3-2)', () => {
    it('answers each kind for its holder and runs them as one fence holder', async () => {
      const live = fakeLive();
      const responder = createLiveStateOwnerResponder(live.port);
      for (const step of ['fence', 'drain', 'commit', 'release'] as const)
        await expect(responder.answer(request(step, 'h-1'))).resolves.toEqual({
          result: {
            status: 'owner',
            value: {
              kind: `w5.liveState.${step}`,
              holderId: 'h-1',
              done: true,
            },
          },
        });
      const holders = new Set(live.calls.map(({ holder }) => holder));
      expect(holders.size).toBe(1);
      expect([...holders][0]?.active).toBe(true);
      expect(live.lifted).toEqual([]);
      await responder.answer(request('release', 'h-1', null));
      expect(live.lifted).toEqual(['wt-1']);
      expect(responder.holderCount()).toBe(0);
    });

    it('keeps different holders apart', async () => {
      const live = fakeLive();
      const responder = createLiveStateOwnerResponder(live.port);
      await responder.answer(request('fence', 'h-1'));
      await responder.answer(request('fence', 'h-2'));
      expect(live.calls[0]?.holder).not.toBe(live.calls[1]?.holder);
      await responder.answer(request('release', 'h-1', null));
      expect(live.lifted).toEqual(['wt-1']);
      expect(responder.holderCount()).toBe(1);
    });

    it.each(['drain', 'release', 'commit'] as const)(
      'refuses %s for a holder main does not hold',
      async (step) => {
        const live = fakeLive();
        const responder = createLiveStateOwnerResponder(live.port);
        await expect(responder.answer(request(step, 'gone'))).resolves.toEqual({
          result: {
            status: 'failure',
            failureReason: null,
            message: `w5.liveState.${step}: holder-unknown`,
            outputs: {},
          },
        });
        expect(live.calls).toEqual([]);
      },
    );

    it('a refused drain answers its code only, never the message', async () => {
      const live = fakeLive();
      const responder = createLiveStateOwnerResponder(live.port);
      await responder.answer(request('fence', 'h-1'));
      live.fail('drain');
      const answer = await responder.answer(request('drain', 'h-1'));
      expect(answer.result).toMatchObject({
        status: 'failure',
        message: 'w5.liveState.drain: live-state:sessions',
      });
      expect(JSON.stringify(answer)).not.toContain('/secret/path');
      // The fence stays down until the daemon ends the holder.
      expect(live.lifted).toEqual([]);
    });

    it('the owner session ending releases every holder', async () => {
      const live = fakeLive();
      const responder = createLiveStateOwnerResponder(live.port);
      await responder.answer(request('fence', 'h-1'));
      await responder.answer(request('fence', 'h-2'));
      responder.releaseAll();
      expect(live.lifted).toEqual(['wt-1', 'wt-1']);
      expect(responder.holderCount()).toBe(0);
      // A late commit for an ended holder is refused, not run unfenced.
      await expect(
        responder.answer(request('commit', 'h-1')),
      ).resolves.toMatchObject({ result: { status: 'failure' } });
    });

    it('caps open holders and ends an unknown holder idempotently', async () => {
      const live = fakeLive();
      const responder = createLiveStateOwnerResponder(live.port);
      for (let index = 0; index < LIVE_STATE_HOLDERS_MAX; index++)
        await responder.answer(request('fence', `h-${index}`));
      await expect(
        responder.answer(request('fence', 'one-more')),
      ).resolves.toMatchObject({
        result: {
          status: 'failure',
          message: 'w5.liveState.fence: too-many-holders',
        },
      });
      await expect(
        responder.answer(request('release', 'never-held', null)),
      ).resolves.toMatchObject({ result: { status: 'owner' } });
    });

    it('rejects a request outside the live-state kinds', async () => {
      const responder = createLiveStateOwnerResponder(fakeLive().port);
      await expect(
        responder.answer({
          request: { action: 'owner.bots.readPrimary' } as never,
        }),
      ).resolves.toMatchObject({ result: { status: 'failure' } });
    });
  });
}
