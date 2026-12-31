import { setTimeout as delay } from 'node:timers/promises';
import type { ClaudeWorkerSignInWork } from '@canopy/core-runtime/node/agent/claude-worker-runner';
import {
  WORKER_OWNER_REVIEW_MS,
  type DaemonClaudeLoginGuard,
} from './agent-self-custody-claude';
import { CustodyRefusedError } from './agent-self-custody-refusal';
import { TURN_CREDENTIAL_ATTEST_MS } from './chat-turn-credentials';
import {
  isNoAppRefusal,
  type NoAppPayer,
  type NoAppWork,
} from './no-app-answers';
import type { DaemonAgentAnswers } from './pipeline-agent-answers';
import {
  AGENT_STEPS_WITHOUT_APP,
  DaemonAgentStepRefusedError,
} from './pipeline-agent-refusals';

const LOGIN_UNREAD_REVIEWS_MAX = 6;
const LOGIN_CHANGED_REVIEWS_MAX = 2;

export type DaemonAgentPayer = Extract<NoAppPayer, { kind: 'service' }>;

export interface DaemonAgentAccount {
  readonly agent: typeof AGENT_STEPS_WITHOUT_APP.harness;
  readonly accountType: typeof AGENT_STEPS_WITHOUT_APP.accountType;
  readonly payer: DaemonAgentPayer;
}

export interface DaemonAgentRunLogin {
  readonly account: DaemonAgentAccount;
  runStep<T>(
    signal: AbortSignal,
    step: (signal: AbortSignal) => Promise<T>,
    admit?: (signal: AbortSignal) => Promise<void>,
  ): Promise<T>;
}

export interface DaemonAgentLoginDeps {
  readonly noApp: Pick<DaemonAgentAnswers, 'readPayer' | 'requireLoginFile'>;
  readonly guard: Pick<DaemonClaudeLoginGuard, 'guardWorkerRun'>;
  readonly reviewMs?: number;
}

function refusedFor(cause: unknown): DaemonAgentStepRefusedError {
  if (cause instanceof DaemonAgentStepRefusedError) return cause;
  if (!(cause instanceof CustodyRefusedError))
    return new DaemonAgentStepRefusedError('sign_in_unreadable', { cause });
  const unchecked = cause.problem === 'unchecked';
  if (cause.reason === 'route_unsupported')
    return new DaemonAgentStepRefusedError(
      unchecked ? 'payer_unreadable' : 'payer_unsupported',
      { cause },
    );
  if (unchecked)
    return new DaemonAgentStepRefusedError('sign_in_unreadable', { cause });
  return new DaemonAgentStepRefusedError(
    cause.problem === 'signed_out' ? 'sign_in_missing' : 'sign_in_only_in_app',
    { cause },
  );
}

export async function openDaemonAgentRunLogin(
  run: {
    readonly work: NoAppWork & {
      readonly project: NonNullable<NoAppWork['project']>;
    };
    readonly payer?: NoAppPayer;
  },
  { noApp, guard, reviewMs = WORKER_OWNER_REVIEW_MS }: DaemonAgentLoginDeps,
  signal: AbortSignal,
): Promise<DaemonAgentRunLogin> {
  const work: ClaudeWorkerSignInWork = {
    projectId: run.work.project.projectId,
    ownerAtStage: { kind: 'personal' },
  };
  let payer = run.payer;
  let checkedFile: string | undefined;

  const within = async <T>(
    outer: AbortSignal,
    check: (bounded: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    try {
      return await check(
        AbortSignal.any([
          outer,
          AbortSignal.timeout(TURN_CREDENTIAL_ATTEST_MS),
        ]),
      );
    } catch (error) {
      throw refusedFor(error);
    }
  };
  const requirePayer = async (
    bounded: AbortSignal,
  ): Promise<DaemonAgentPayer> => {
    const file = await noApp.requireLoginFile(bounded);
    const found = await noApp.readPayer(run.work, bounded);
    if (isNoAppRefusal(found))
      throw new DaemonAgentStepRefusedError(found.code);
    if (found.kind !== 'service')
      throw new DaemonAgentStepRefusedError('payer_unsupported');
    if (
      payer &&
      (payer.kind !== 'service' ||
        payer.route !== found.route ||
        payer.identityDigest !== found.identityDigest)
    )
      throw new DaemonAgentStepRefusedError('payer_changed');
    payer = found;
    checkedFile = file;
    return found;
  };

  const kept = await within(signal, requirePayer);

  const reviewUntilEnded = async (
    live: AbortSignal,
    stop: (refused: DaemonAgentStepRefusedError) => void,
  ): Promise<void> => {
    let unread = 0;
    let unconfirmed = 0;
    let changed = false;
    for (;;) {
      await delay(reviewMs, undefined, { signal: live, ref: false }).catch(
        () => undefined,
      );
      if (live.aborted) return;
      try {
        const file = await within(live, (bounded) =>
          noApp.requireLoginFile(bounded),
        );
        changed ||= file !== checkedFile;
        if (changed) await within(live, requirePayer);
        unread = 0;
        unconfirmed = 0;
        changed = false;
      } catch (error) {
        if (live.aborted) return;
        const refused = refusedFor(error);
        if (changed) unconfirmed += 1;
        else unread += 1;
        if (
          refused.refusal.code === 'sign_in_unreadable' &&
          unconfirmed < LOGIN_CHANGED_REVIEWS_MAX &&
          unread < LOGIN_UNREAD_REVIEWS_MAX
        )
          continue;
        stop(refused);
        return;
      }
    }
  };

  return {
    account: {
      agent: AGENT_STEPS_WITHOUT_APP.harness,
      accountType: AGENT_STEPS_WITHOUT_APP.accountType,
      payer: kept,
    },
    async runStep(outer, step, admit) {
      await within<unknown>(outer, admit ?? requirePayer);
      const ended = new AbortController();
      const stopped = new AbortController();
      const live = AbortSignal.any([outer, ended.signal, stopped.signal]);
      const stop = (refused: DaemonAgentStepRefusedError): void => {
        if (!live.aborted) stopped.abort(refused);
      };
      try {
        await guard.guardWorkerRun(work, live, () =>
          stop(new DaemonAgentStepRefusedError('payer_unsupported')),
        );
      } catch (error) {
        ended.abort();
        throw refusedFor(error);
      }
      void reviewUntilEnded(live, stop);
      const running = Promise.resolve().then(() =>
        step(AbortSignal.any([outer, stopped.signal])),
      );
      const [outcome] = await Promise.allSettled([running]);
      ended.abort();
      stopped.signal.throwIfAborted();
      if (outer.aborted) return running;
      try {
        await within(outer, requirePayer);
      } catch (error) {
        if (!outer.aborted) {
          const { code } = refusedFor(error).refusal;
          const cause: unknown =
            outcome.status === 'rejected' ? outcome.reason : error;
          throw new DaemonAgentStepRefusedError(code, { cause });
        }
      }
      return running;
    },
  };
}
