import type {
  AgentSession,
  SteeringTarget,
} from '@canopy/core-runtime/node/agent/session';
import {
  isStricterApprovalMode,
  sessionApprovalRulesWithin,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import type { ApprovalMode, ApprovalRule } from '@canopy/desktop-shared/types';
import {
  WorkerAgentTurnSteerResultSchema,
  type MainHostedSteeredInput,
  type WorkerAgentTurnOutcome,
  type WorkerAgentTurnSteerParams,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import {
  CHAT_STEER_PAYER_MISMATCH,
  chatInputDeliveryFailure,
  chatInputRefusal,
  type ChatInputDeliveryEvent,
  type ChatSteeringCapabilities,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { answerStopInTime } from './main-hosted-stop-answer';

export interface MainHostedRun {
  settle(outcome: WorkerAgentTurnOutcome): void;
  readonly settlement?: Promise<{ readonly status: WorkerAgentTurnOutcome }>;
}
type Run = MainHostedRun;

export type TurnPayerMatch = 'same' | 'other' | 'not-as-shown';

type Finish = (outcome: WorkerAgentTurnOutcome) => Promise<boolean>;

export const held = new Map<string, MainHostedInputs>();

const claiming = new Set<Promise<void>>();

export async function claimedInputs(
  turnRunId: string,
  signal: AbortSignal,
): Promise<MainHostedInputs | undefined> {
  const over = new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
  while (!held.has(turnRunId) && claiming.size > 0 && !signal.aborted)
    await Promise.race([over, ...claiming]);
  return held.get(turnRunId);
}

const current = new WeakMap<AgentSession, MainHostedInputs>();

export interface SteeredInput {
  readonly messageId: string;
  readonly submittedText: string;
  readonly input: MainHostedSteeredInput;
}

export type RecordSteeredInput = (
  target: { projectId: string; worktreeId: string; chatId: string },
  provider: ChatInputDeliveryEvent['provider'],
  steered: SteeredInput,
  startsTurn: boolean,
) => void;

export class MainHostedInputs {
  private id?: string;
  private harness?: {
    session: AgentSession;
    run: Run | undefined;
    drain: () => Promise<void>;
  };
  private cancel?: (session: AgentSession) => Promise<void>;
  private cancelReload?: () => void;
  private stopping?: Promise<boolean>;
  relayedStop?: Promise<void>;
  private agentStopped = false;

  get harnessStopped(): boolean {
    return this.agentStopped;
  }
  private ending?: Promise<boolean>;
  private closed = false;
  skipSaves: () => void = () => undefined;
  private readonly savesSkipped = new Promise<void>((resolve) => {
    this.skipSaves = resolve;
  });
  private readonly modes = new Map<string, ApprovalMode>();
  readonly remote = new Set<string>();
  readonly shownSubscription = new Set<string>();
  tookRemoteInput = false;
  tookUnknownInput = false;
  readonly steered = new Set<string>();
  private readonly shown = new Map<
    string,
    SteeredInput & { readonly record: RecordSteeredInput }
  >();

  constructor(
    private readonly finish: Finish,
    private readonly canObserve: boolean,
    private readonly storedRules: () => Promise<
      readonly ApprovalRule[] | undefined
    >,
    private readonly approvalRevision: () => number,
    private readonly matchPayer: (
      showsSubscription: boolean,
    ) => Promise<TurnPayerMatch>,
    private readonly onHandoff: (sessionGone: boolean) => void,
    private readonly onStop?: (begun: boolean) => void,
    private readonly stopUnsent?: () => Promise<boolean> | undefined,
  ) {}

  bind(session: AgentSession, run: Run, drain: () => Promise<void>): void {
    this.onHandoff(session.isDisposed?.() === true);
    if (this.closed || !run.settlement) return;
    if (this.stopping) {
      run.settle('cancelled');
      void this.cancel?.(session).catch(() => undefined);
      return;
    }
    this.harness = { session, run, drain };
    current.set(session, this);
    void run.settlement
      .then(({ status }) => {
        if (this.closed || this.harness?.run !== run) return;
        return this.end(status);
      })
      .catch(() => undefined);
  }

  handOver(run: Run): void {
    if (this.closed || this.harness?.run !== run) return;
    this.harness = { ...this.harness, run: undefined };
  }

  handOverForReload(): boolean {
    const run = this.harness?.run;
    if (run && !this.stopping) this.handOver(run);
    return this.awaitingRun;
  }

  get awaitingRun(): boolean {
    return (
      !this.closed &&
      this.harness !== undefined &&
      this.harness.run === undefined
    );
  }

  private end(outcome: WorkerAgentTurnOutcome): Promise<boolean> {
    this.ending ??= (async (): Promise<boolean> => {
      try {
        await Promise.race([this.harness?.drain(), this.savesSkipped]);
      } catch {
        outcome = 'failed';
      }
      if (this.closed) return false;
      await this.finish(outcome);
      return outcome === 'cancelled';
    })();
    return this.ending;
  }

  claim(claimed: Promise<{ turnRunId: string }>): void {
    const answered: Promise<void> = claimed
      .then(
        ({ turnRunId }) => {
          if (this.closed || this.id) return;
          this.id = turnRunId;
          held.set(turnRunId, this);
        },
        () => this.release(),
      )
      .finally(() => claiming.delete(answered));
    claiming.add(answered);
  }

  get active(): boolean {
    return this.harness !== undefined;
  }

  get agentDone(): boolean {
    return this.ending !== undefined;
  }

  get awaitingStop(): boolean {
    return this.active && this.stopping !== undefined;
  }

  get quiesced(): boolean {
    return this.closed;
  }

  quiesce(): void {
    this.closed = true;
  }

  release(): void {
    this.quiesce();
    if (this.id && held.get(this.id) === this) held.delete(this.id);
    const session = this.harness?.session;
    if (session && current.get(session) === this) current.delete(session);
    this.harness = undefined;
  }

  private live(): AgentSession | undefined {
    const session = this.harness?.session;
    return !this.closed &&
      !this.ending &&
      session &&
      current.get(session) === this &&
      !session.isDisposed?.()
      ? session
      : undefined;
  }

  bindStop(
    cancel: (session: AgentSession) => Promise<void>,
    cancelReload?: () => void,
  ): void {
    this.cancel = cancel;
    this.cancelReload = cancelReload;
  }

  private begin(stop: Promise<boolean>): Promise<boolean> {
    this.stopping = stop;
    this.onStop?.(true);
    void stop.catch(() => {
      if (this.stopping !== stop) return;
      this.stopping = undefined;
      this.onStop?.(false);
    });
    return stop;
  }

  private answer(stop: Promise<boolean>): Promise<boolean> {
    return answerStopInTime(stop, () => this.agentStopped);
  }

  async stop(): Promise<boolean> {
    if (this.stopping) return this.answer(this.stopping);
    let stop: Promise<boolean>;
    let ended = (): void => undefined;
    const done = new Promise<void>((resolve) => {
      ended = resolve;
    });
    if (this.awaitingRun) {
      this.relayedStop = done;
      this.agentStopped = true;
      try {
        this.cancelReload?.();
      } catch {}
      stop = this.end('cancelled');
    } else {
      const session = this.live();
      const run = this.harness?.run;
      if (!session || !run || !this.cancel) {
        const unsent = this.active ? undefined : this.stopUnsent?.();
        return unsent ? this.answer(this.begin(unsent)) : false;
      }
      this.relayedStop = done;
      stop = this.cancel(session).then(() => {
        this.agentStopped = true;
        run.settle('cancelled');
        return this.end('cancelled');
      });
    }
    stop = stop.finally(() => {
      this.relayedStop = undefined;
      ended();
    });
    return this.answer(this.begin(stop));
  }

  stopFromWindow(stopHarness: () => Promise<void>): Promise<boolean> {
    if (this.stopping) return this.answer(this.stopping);
    const stop = stopHarness().then(async () => {
      this.agentStopped = true;
      this.skipSaves();
      this.harness?.run?.settle('cancelled');
      await this.end('cancelled');
      return this.finish('cancelled');
    });
    return this.answer(this.begin(stop));
  }

  steeringTarget(): SteeringTarget | undefined {
    return this.live()?.getSteeringTarget?.();
  }

  takePickedUp(
    attemptId: string,
  ): (SteeredInput & { readonly record: RecordSteeredInput }) | undefined {
    const shown = this.shown.get(attemptId);
    this.shown.delete(attemptId);
    return shown;
  }

  capabilities(): ChatSteeringCapabilities | null {
    const session = this.live();
    if (
      !this.canObserve ||
      this.stopping ||
      this.awaitingRun ||
      !session?.submitSteeringInput
    )
      return null;
    return session.getSteeringCapabilities?.() ?? null;
  }

  private runsLooserThan(mode: ApprovalMode): boolean {
    const session = this.harness?.session;
    return (
      session !== undefined &&
      isStricterApprovalMode(
        mode,
        session.getAppliedApprovalMode?.() ?? 'full-access',
      )
    );
  }

  private async readBesideStoredRules(): Promise<() => boolean> {
    if (!this.harness) return () => false;
    const revision = this.approvalRevision();
    const stored = await this.storedRules();
    return () => {
      const session = this.harness?.session;
      return (
        session !== undefined &&
        (stored === undefined ||
          this.approvalRevision() !== revision ||
          !sessionApprovalRulesWithin(
            session.getAppliedApprovalRules?.() ?? [],
            stored,
          ))
      );
    };
  }

  async admits(
    messageId: string,
    mode: ApprovalMode,
    steers: boolean,
  ): Promise<boolean> {
    if (
      steers &&
      ((await this.readBesideStoredRules())() || this.runsLooserThan(mode))
    )
      return false;
    this.modes.set(messageId, mode);
    return true;
  }

  async steer(
    params: WorkerAgentTurnSteerParams,
    signal: AbortSignal,
    input?: MainHostedSteeredInput,
    record?: RecordSteeredInput,
  ): Promise<WorkerAgentTurnSteerResult> {
    const besideStoredRules = await this.readBesideStoredRules();
    const payer = await this.matchPayer(
      this.shownSubscription.has(params.userMessageId),
    ).catch(() => 'other' as const);
    const session = this.live();
    const caps = this.capabilities();
    const { attemptId, expected, handoff } = params;
    const target = session?.getSteeringTarget?.();
    const mode = this.modes.get(params.userMessageId);
    if (
      !session?.submitSteeringInput ||
      handoff ||
      signal.aborted ||
      payer !== 'same' ||
      besideStoredRules() ||
      (mode !== undefined && this.runsLooserThan(mode)) ||
      !caps?.steer ||
      caps.steerBlockedReason ||
      caps.generation !== expected.generation ||
      (expected.target &&
        (target?.sessionId !== expected.target.sessionId ||
          target.turnId !== expected.target.turnId))
    ) {
      const refusal = chatInputRefusal('not-steerable');
      return {
        kind: 'rejected',
        attemptId,
        reason:
          payer === 'not-as-shown'
            ? CHAT_STEER_PAYER_MISMATCH.summary
            : refusal.summary,
        refusal,
        ...(!handoff && !signal.aborted && { fallback: 'ordinary' as const }),
      };
    }
    if (this.remote.has(params.userMessageId)) this.tookRemoteInput = true;
    if (mode === undefined) this.tookUnknownInput = true;
    this.steered.add(params.userMessageId);
    if (input && record)
      this.shown.set(attemptId, {
        messageId: params.userMessageId,
        submittedText: params.text,
        input,
        record,
      });
    try {
      const answer = await session.submitSteeringInput(
        params.text,
        attemptId,
        params.userMessageId,
        expected.target ?? target,
      );
      if (answer.attemptId === attemptId) {
        if (answer.kind === 'pending') return { kind: 'pending', attemptId };
        return WorkerAgentTurnSteerResultSchema.parse(answer);
      }
    } catch {}
    const failure = chatInputDeliveryFailure('handoff-error');
    return { kind: 'unknown', attemptId, reason: failure.summary, failure };
  }
}
