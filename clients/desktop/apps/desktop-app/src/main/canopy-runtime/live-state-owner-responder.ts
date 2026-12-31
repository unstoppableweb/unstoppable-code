import type { W5LiveResourcePort } from '@canopy/core-runtime/node/w5/lifecycle-effect-ports';
import type {
  WorkerPipelineHostRequest,
  WorkerPipelineOwnerRequest,
} from '@canopy/protocol/canopy-core';
import {
  LocalFenceHolder,
  runInLocalFenceHolder,
} from '../app-advisor/local-fence-holder';
import { destructiveFailureCode } from '../lib/destructive-failure-context';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { DaemonPipelineOwnerAnswer } from '../pipelines/daemon-pipeline-owner';

export const LIVE_STATE_HOLDERS_MAX = 64;

type LiveStatePort = Pick<
  W5LiveResourcePort,
  | 'fenceWorktree'
  | 'releaseWorktreeFence'
  | 'commitWorktreeFence'
  | 'drainWorktree'
>;

type LiveStateRequest = Extract<
  WorkerPipelineOwnerRequest,
  {
    action:
      | 'owner.w5.liveState.fence'
      | 'owner.w5.liveState.drain'
      | 'owner.w5.liveState.release'
      | 'owner.w5.liveState.commit';
  }
>;

export interface LiveStateOwnerResponder {
  answer(
    envelope: Pick<WorkerPipelineHostRequest, 'request'>,
  ): Promise<DaemonPipelineOwnerAnswer>;
  releaseAll(): void;
  holderCount(): number;
}

function failure(message: string): DaemonPipelineOwnerAnswer {
  return {
    result: { status: 'failure', failureReason: null, message, outputs: {} },
  };
}

function isLiveStateRequest(
  request: WorkerPipelineOwnerRequest | { action: string },
): request is LiveStateRequest {
  return request.action.startsWith('owner.w5.liveState.');
}

export function createLiveStateOwnerResponder(
  live: LiveStatePort | (() => Promise<LiveStatePort>),
): LiveStateOwnerResponder {
  const holders = new Map<string, LocalFenceHolder>();
  const port = (): Promise<LiveStatePort> =>
    typeof live === 'function' ? live() : Promise.resolve(live);

  return {
    async answer({ request }) {
      if (!isLiveStateRequest(request))
        return failure(`Unsupported live-state request ${request.action}.`);
      const step = request.action.slice('owner.w5.liveState.'.length) as
        | 'fence'
        | 'drain'
        | 'release'
        | 'commit';
      const { holderId, worktree } = request;
      const done: DaemonPipelineOwnerAnswer = {
        result: {
          status: 'owner',
          value: { kind: `w5.liveState.${step}`, holderId, done: true },
        },
      };
      if (worktree === null) {
        holders.get(holderId)?.release();
        holders.delete(holderId);
        return done;
      }
      let holder = holders.get(holderId);
      if (!holder) {
        if (step !== 'fence')
          return failure(`w5.liveState.${step}: holder-unknown`);
        if (holders.size >= LIVE_STATE_HOLDERS_MAX)
          return failure('w5.liveState.fence: too-many-holders');
        holder = new LocalFenceHolder();
        holders.set(holderId, holder);
      }
      const target = {
        workspaceId: worktree.workspaceId,
        worktreeId: worktree.worktreeId,
      };
      try {
        const resolved = await port();
        await runInLocalFenceHolder(holder, () =>
          step === 'fence'
            ? resolved.fenceWorktree(target)
            : step === 'drain'
              ? resolved.drainWorktree(target)
              : step === 'release'
                ? resolved.releaseWorktreeFence(target)
                : resolved.commitWorktreeFence(target),
        );
      } catch (error) {
        const code = destructiveFailureCode(error);
        logMainProcessWarn('Live-state request failed', { step, code });
        return failure(`w5.liveState.${step}: ${code}`);
      }
      return done;
    },
    releaseAll() {
      for (const holder of holders.values()) holder.release();
      holders.clear();
    },
    holderCount: () => holders.size,
  };
}

let registered: LiveStateOwnerResponder | null = null;

export async function registerDaemonLiveStateOwnerHandler(): Promise<void> {
  if (registered) return;
  const responder = createLiveStateOwnerResponder(async () => {
    const { electronLiveResourcePort } =
      await import('../lib/worktree-live-cleanup');
    return electronLiveResourcePort;
  });
  registered = responder;
  const { onDaemonPipelineOwnerClosed, setDaemonPipelineOwnerScopeHandler } =
    await import('../pipelines/daemon-pipeline-owner');
  setDaemonPipelineOwnerScopeHandler('core:w5', (envelope) =>
    responder.answer(envelope),
  );
  onDaemonPipelineOwnerClosed(() => responder.releaseAll());
}
