import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  CORE_DEFERRED_TOOLS_DAEMON_RELOAD_KIND,
  CoreDeferredToolReloads,
  type DeferredToolReloadHost,
  type DeferredToolReloadScope,
  type DeferredToolReloadSettlement,
} from '@canopy/core-runtime/node/agent/deferred-tools';
import type {
  DeferredToolsHostPort,
  DeferredToolsTurnHost,
} from '@canopy/core-runtime/node/agent/deferred-tools/module';
import type { OperationServicePort } from '@canopy/core-runtime/node/operations';
import {
  mcpServerEntryId,
  pluginEntryId,
  skillEntryId,
  type DeferredToolsReloadAdditions,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnScope,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import {
  DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE,
  DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
} from '@canopy/protocol/deferred-tools-reload';
import type { ChatTabPluginSelections } from '@canopy/protocol/plugins/selections';
import type { SkippedPick } from '@canopy/protocol/skipped-picks';
import {
  chatInputDeliveryFailure,
  chatInputRefusal,
  type ChatInputDeliveryEvent,
  type ChatInputWithdrawal,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import type { DaemonHostedTurnHarness } from './agent-host-in-process';
import {
  AgentTurnUnpreparedError,
  type DaemonTurnCapabilities,
} from './agent-turn-capabilities';
import { isDaemonWorktreeScope } from './agent-turn-approval-authority';
import type { DaemonDeferredToolsCatalog } from './canopy-turn-deferred-tools';
import { unionPluginSelections } from './catalog-selection';
import { DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE } from './chat-repository-port';
import {
  assertServersNotSkipped,
  MCP_SERVERS_UNCHECKED,
  mcpServerKey,
  toolsNotTurnedOnPrompt,
  withLostTools,
} from './turn-tool-reloads';

export const DAEMON_TOOL_RELOAD_STORED_SESSION_WAIT_MS = 15_000;
const STORED_SESSION_POLL_MS = 50;
const APPROVAL_RETRY_MS = 50;
const SAVE_TRIES = 3;
const MCP_SERVERS_NEED_TYPED_MESSAGE =
  "MCP servers can only be added while the chat answers a person's own message. The person can turn them on in the plugin picker of the chat composer.";
const MCP_SERVER_TURNED_OFF =
  'A requested MCP server was turned off or needs a login. Check it in MCP Servers.';
const MCP_SERVERS_ADDED_PROMPT = `${DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE}
<system_instruction>If the tools of an MCP server you requested are missing, or its login is refused, continue without it. Name the server and tell the person to check it or log in again in MCP Servers.</system_instruction>`;

type TurnInput = Omit<
  Parameters<DaemonHostedTurnHarness['run']>[0],
  'isolation'
>;
type Steering = Parameters<NonNullable<TurnInput['bindSteering']>>[0];
type Delegation = TurnInput['delegation'];
type Frame = Parameters<TurnInput['emit']>[0];
type Outcome = Awaited<ReturnType<DaemonHostedTurnHarness['run']>>;
type Steer = Parameters<Steering['steer']>[0];
type ApprovalMode = Parameters<NonNullable<Steering['setApprovalMode']>>[0];

type Prepare = NonNullable<DaemonHostedTurnHarness['prepare']>;

export interface ReloadableTurnHarness<Input extends TurnInput = TurnInput> {
  prepare?: (
    ...given: Parameters<Prepare>
  ) => Promise<string | null> | undefined;
  run(input: Input): Promise<Outcome>;
}

export interface ReloadingTurnHarness<Input extends TurnInput = TurnInput> {
  prepare?: Prepare;
  run(input: Input): Promise<Outcome>;
}

function preparationOf(
  harness: Pick<ReloadableTurnHarness, 'prepare'>,
): Pick<ReloadingTurnHarness, 'prepare'> {
  if (!harness.prepare) return {};
  return {
    prepare: async (...given) => (await harness.prepare?.(...given)) ?? null,
  };
}

export interface DaemonChatToolReloadPorts {
  readonly operations: OperationServicePort;
  readonly ownerId: string;
  readonly readCatalog: (
    recipient: WorkerAgentTurnScope,
    input: Parameters<DeferredToolsHostPort['readCatalog']>[0],
    signal?: AbortSignal,
  ) => Catalog;
  readonly readPicks: (scope: WorkerAgentTurnScope) => Promise<{
    readonly picks: ChatTabPluginSelections | undefined;
    readonly loadsMore: boolean;
  } | null>;
  readonly savePicks: (
    scope: WorkerAgentTurnScope,
    change: {
      readonly commandId: string;
      readonly expected: ChatTabPluginSelections | undefined;
      readonly picks: ChatTabPluginSelections;
    },
  ) => Promise<'saved' | 'changed'>;
  readonly capabilities: Pick<
    DaemonTurnCapabilities,
    'prepare' | 'forget' | 'addsMcpServers'
  > &
    Partial<Pick<DaemonTurnCapabilities, 'mcpServers' | 'skipped'>>;
  readonly storedSession: (
    scope: WorkerAgentTurnScope,
  ) => Promise<string | null>;
  readonly endKeptWork: (scope: WorkerAgentTurnScope) => Promise<void>;
  readonly onError?: (error: unknown, context: string) => void;
  readonly storedSessionWaitMs?: number;
}

export interface DaemonChatToolReloads {
  attach(ports: DaemonChatToolReloadPorts): void;
  provider(scope: WorkerAgentTurnScope): string | undefined;
  turnHost(scope: WorkerAgentTurnScope): DeferredToolsTurnHost | undefined;
  acknowledge(scope: WorkerAgentTurnScope, toolCallId: string): boolean;
  delivered(scope: WorkerAgentTurnScope, requestId: string): boolean;
  wrap<Input extends TurnInput>(
    harness: ReloadableTurnHarness<Input>,
  ): ReloadingTurnHarness<Input>;
  close(): void;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolResultOf(
  payload: unknown,
  toolCallId: string,
  provider: string,
): 'ok' | 'error' | undefined {
  if (!isRecord(payload)) return undefined;
  if (provider === 'codex') {
    if (payload.type !== 'item.completed') return undefined;
    const { item } = payload;
    if (
      !isRecord(item) ||
      item.type !== 'dynamic_tool_call' ||
      typeof item.id !== 'string' ||
      `codex-${item.id}` !== toolCallId
    )
      return undefined;
    return item.success === true && item.status === 'completed'
      ? 'ok'
      : 'error';
  }
  if (payload.type !== 'user') return undefined;
  const content = isRecord(payload.message)
    ? payload.message.content
    : undefined;
  if (!Array.isArray(content)) return undefined;
  const result: unknown = content.find(
    (block: unknown) =>
      isRecord(block) &&
      block.type === 'tool_result' &&
      block.tool_use_id === toolCallId,
  );
  if (!isRecord(result)) return undefined;
  return result.is_error === true ? 'error' : 'ok';
}

function isDelivery(payload: unknown): payload is ChatInputDeliveryEvent {
  return isRecord(payload) && payload.type === 'canopy_input_delivery';
}

function untilAborted<T>(
  value: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const stop = (): void => resolve(undefined);
    signal.addEventListener('abort', stop, { once: true });
    void value
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
}

function refusedDuringReload(attemptId: string): WorkerAgentTurnSteerResult {
  const refusal = chatInputRefusal('steering-unavailable');
  return {
    kind: 'rejected',
    attemptId,
    reason: refusal.summary,
    refusal,
    fallback: 'ordinary',
  };
}

const coreScope = (scope: WorkerAgentTurnScope): DeferredToolReloadScope => ({
  workspaceId: scope.workspaceId,
  worktreeId: scope.worktreeId,
  chatId: scope.chatId,
});

const scopeKey = (scope: WorkerAgentTurnScope): string =>
  JSON.stringify([scope.workspaceId, scope.worktreeId, scope.chatId]);

interface Attempt {
  readonly stop: AbortController;
  readonly over: Deferred<void>;
  steering?: Steering;
  accepted: boolean;
}

interface RestartEnd {
  readonly outcome: 'failed' | 'cancelled';
  readonly text: string | null;
}

interface Restart {
  readonly going: Deferred<string>;
  readonly ended: Deferred<RestartEnd>;
  readonly resumed: Deferred<boolean>;
  stopping?: Promise<void>;
  launched: boolean;
}

interface SentSteer {
  readonly steer: Steer;
  accepted: boolean;
  carried?: Deferred<WorkerAgentTurnSteerResult | undefined>;
}

type Catalog = Promise<DaemonDeferredToolsCatalog>;
type Admission = ReturnType<DeferredToolsHostPort['requestReload']>;

type McpRefusals = DaemonDeferredToolsCatalog['mcpRefusals'];
type ReadMcpRefusals = (signal: AbortSignal) => Promise<McpRefusals>;

interface ReloadPayload {
  readonly turn: ReloadableTurn;
  readonly additions: DeferredToolsReloadAdditions;
  readonly readRefusals: ReadMcpRefusals;
}

type Reloads = CoreDeferredToolReloads<ReloadPayload>;

interface TurnPorts {
  readonly reloads: Reloads;
  readonly ports: DaemonChatToolReloadPorts;
}

function openedOnce(port: NonNullable<Delegation>): NonNullable<Delegation> {
  let opened: Awaited<ReturnType<typeof port.open>> = null;
  return {
    ...port,
    open: async (signal) => (opened ??= await port.open(signal)),
  };
}

function endOf({ outcome }: DeferredToolReloadSettlement): RestartEnd {
  if (outcome === 'cancelled') return { outcome: 'cancelled', text: null };
  return {
    outcome: 'failed',
    text:
      outcome === 'enable_failed'
        ? DEFERRED_TOOLS_ENABLE_FAILURE_MESSAGE
        : DEFERRED_TOOLS_RESUME_FAILURE_MESSAGE,
  };
}

class ReloadableTurn {
  readonly scope: WorkerAgentTurnScope;
  readonly params: WorkerAgentTurnRunParams;
  readonly signal: AbortSignal;
  over = false;
  sessionId: string | null;
  nextPrompt = DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE;
  private attempt: Attempt | undefined;
  private restart: Restart | undefined;
  private bound = false;
  private mode: ApprovalMode | undefined;
  private generation: string | undefined;
  private provider: ChatInputDeliveryEvent['provider'] = 'claude';
  private readonly steers = new Map<string, SentSteer>();
  private readonly delegation: Delegation;

  constructor(
    private readonly input: TurnInput,
    private readonly host: TurnPorts,
  ) {
    this.params = input.params;
    this.scope = input.params.scope;
    this.signal = input.signal;
    this.delegation = input.delegation && openedOnce(input.delegation);
    const session = input.params.launch?.session;
    this.sessionId =
      session && session.fork === null ? session.providerSessionId : null;
  }

  async run<Input extends TurnInput>(
    harness: ReloadableTurnHarness<Input>,
    first: Input,
  ): Promise<Outcome> {
    const stop = (): void => {
      this.host.reloads.cancel(coreScope(this.scope), 'The turn was stopped.');
    };
    this.signal.addEventListener('abort', stop, { once: true });
    try {
      let input = first;
      for (;;) {
        const outcome = await this.runOnce(harness, input);
        const restart = this.restart;
        if (this.signal.aborted || !restart) return outcome;
        if (restart.launched) return await this.endRestart(restart);
        const next = await untilAborted(
          Promise.race([restart.going.promise, restart.ended.promise]),
          this.signal,
        );
        if (next === undefined) return 'cancelled';
        if (typeof next !== 'string') return this.finish(next);
        input = this.withLiveMode(this.resumed(first, next));
        if (!(await this.prepareAgain(harness, input)))
          return await this.endRestart(restart);
        restart.launched = true;
        input = this.withLiveMode(input);
      }
    } finally {
      this.over = true;
      this.signal.removeEventListener('abort', stop);
      this.dropCarried();
      this.host.reloads.cancel(coreScope(this.scope), 'The turn ended.');
    }
  }

  noteResult(toolCallId: string): boolean {
    if (this.restart || this.over || this.signal.aborted) return false;
    this.restart = {
      going: deferred(),
      ended: deferred(),
      resumed: deferred(),
      launched: false,
    };
    const taken = this.host.reloads.acknowledge({
      scope: coreScope(this.scope),
      toolCallId,
    });
    if (taken) void this.interrupt();
    else this.restart = undefined;
    return taken;
  }

  interrupt(): Promise<void> {
    const { attempt, restart } = this;
    if (!attempt || !restart) return Promise.resolve();
    restart.stopping ??= (async (): Promise<void> => {
      if (this.steers.size > 0) await this.takeBackSteers(attempt);
      attempt.stop.abort();
      await attempt.over.promise;
    })();
    return restart.stopping;
  }

  async resume(sessionId: string): Promise<void> {
    const { restart } = this;
    if (!restart) throw new Error('No restart is waiting.');
    restart.going.resolve(sessionId);
    if (!(await restart.resumed.promise))
      throw new Error('The agent did not take the continued turn.');
  }

  settle(settlement: DeferredToolReloadSettlement): void {
    const { restart } = this;
    if (!restart) return;
    restart.ended.resolve(endOf(settlement));
    this.attempt?.stop.abort();
  }

  private async endRestart(restart: Restart): Promise<Outcome> {
    restart.resumed.resolve(false);
    const end = await untilAborted(restart.ended.promise, this.signal);
    return end ? this.finish(end) : 'cancelled';
  }

  private finish({ outcome, text }: RestartEnd): Outcome {
    if (text !== null)
      this.input.emit({
        kind: 'transcript',
        terminal: false,
        payload: {
          type: 'error',
          error: text,
          canopy_turn_user_message_id: this.messageId(),
        },
      });
    return outcome;
  }

  private messageId(): string {
    return this.params.launch?.prompt.messageId ?? this.params.turnId;
  }

  private async runOnce<Input extends TurnInput>(
    harness: ReloadableTurnHarness<Input>,
    input: Input,
  ): Promise<Outcome> {
    const attempt: Attempt = {
      stop: new AbortController(),
      over: deferred(),
      accepted: false,
    };
    this.attempt = attempt;
    try {
      return await harness.run({
        ...input,
        ...(this.delegation && { delegation: this.delegation }),
        signal: AbortSignal.any([this.signal, attempt.stop.signal]),
        emit: (frame) => this.emit(attempt, frame),
        accepted: () => this.accept(attempt),
        bindSteering: (steering) => this.bind(attempt, steering),
      });
    } catch (error) {
      if (!this.restart) throw error;
      return 'failed';
    } finally {
      attempt.over.resolve();
    }
  }

  private async prepareAgain<Input extends TurnInput>(
    harness: ReloadableTurnHarness<Input>,
    input: Input,
  ): Promise<boolean> {
    try {
      const { ports } = this.host;
      await ports.endKeptWork(this.scope);
      const until =
        performance.now() +
        (ports.storedSessionWaitMs ??
          DAEMON_TOOL_RELOAD_STORED_SESSION_WAIT_MS);
      while (
        (await ports.storedSession(this.scope)) !==
        input.session.providerSessionId
      ) {
        if (this.signal.aborted || performance.now() >= until) return false;
        await delay(STORED_SESSION_POLL_MS);
      }
      if (this.signal.aborted) return false;
      const refusal = await harness.prepare?.(input.params, this.signal);
      return refusal == null;
    } catch (error) {
      this.host.ports.onError?.(error, 'turn-tool-reload:prepare');
      return false;
    }
  }

  private resumed<Input extends TurnInput>(
    first: Input,
    sessionId: string,
  ): Input {
    const { launch } = first.params;
    if (!launch) return first;
    const { instructions, session } = launch;
    return {
      ...first,
      continues: true,
      session: { ...first.session, providerSessionId: sessionId },
      params: {
        ...first.params,
        launch: {
          ...launch,
          session: {
            ...session,
            providerSessionId: sessionId,
            reconstructionSeedId: null,
            fork: null,
          },
          instructions:
            session.providerSessionId === null
              ? {
                  ...instructions,
                  globalInstructionsSnapshot:
                    instructions.globalInstructionsBlock,
                }
              : instructions,
          prompt: {
            ...launch.prompt,
            blocks: [
              {
                type: 'text',
                text: this.nextPrompt,
              },
            ],
          },
        },
      },
    };
  }

  private withLiveMode<Input extends TurnInput>(input: Input): Input {
    const { launch } = input.params;
    return launch && this.mode !== undefined
      ? {
          ...input,
          params: {
            ...input.params,
            launch: {
              ...launch,
              approval: { ...launch.approval, mode: this.mode },
            },
          },
        }
      : input;
  }

  private accept(attempt: Attempt): void {
    if (attempt !== this.attempt || attempt.stop.signal.aborted) return;
    attempt.accepted = true;
    const { restart } = this;
    if (!restart?.launched) return this.input.accepted();
    this.restart = undefined;
    restart.resumed.resolve(true);
  }

  private emit(attempt: Attempt, frame: Frame): void {
    if (attempt !== this.attempt || attempt.stop.signal.aborted) return;
    if (frame.kind === 'steering') {
      this.generation ??= frame.generation;
      this.provider = frame.provider;
      this.input.emit({ ...frame, generation: this.generation });
      if (frame.steer && attempt.accepted && !this.restart)
        this.sendCarried(attempt);
      return;
    }
    if (frame.kind !== 'transcript') return this.input.emit(frame);
    const { payload } = frame;
    if (isDelivery(payload)) return this.deliver(frame, payload);
    if (
      isRecord(payload) &&
      this.params.providerId !== 'codex' &&
      typeof payload.session_id === 'string' &&
      payload.parent_tool_use_id == null
    )
      this.sessionId = payload.session_id;
    if (
      this.params.providerId === 'codex' &&
      isRecord(payload) &&
      payload.type === 'thread.started' &&
      typeof payload.thread_id === 'string' &&
      payload.thread_id.length > 0
    )
      this.sessionId = payload.thread_id;
    if (this.restart && frame.terminal) return;
    this.input.emit(frame);
    this.watchForResult(payload);
  }

  private watchForResult(payload: unknown): void {
    const { reloads } = this.host;
    const scope = coreScope(this.scope);
    const waiting = reloads.active(scope);
    if (!waiting || waiting.acknowledged) return;
    const result = toolResultOf(
      payload,
      waiting.toolCallId,
      this.params.providerId,
    );
    if (result === 'ok') this.noteResult(waiting.toolCallId);
    else if (result === 'error')
      reloads.cancelUnacknowledged(
        scope,
        waiting.toolCallId,
        'The load result did not reach the agent.',
      );
  }

  private deliver(frame: Frame, event: ChatInputDeliveryEvent): void {
    if (frame.kind !== 'transcript') return;
    const sent = this.steers.get(event.attemptId);
    if (sent?.carried && event.phase === 'withdrawn') return;
    if (event.phase === 'accepted' && sent) sent.accepted = true;
    else if (event.phase !== 'accepted') this.steers.delete(event.attemptId);
    this.input.emit({
      ...frame,
      payload: { ...event, generation: this.generation ?? event.generation },
    });
  }

  private bind(attempt: Attempt, steering: Steering): void {
    if (attempt !== this.attempt) return;
    attempt.steering ??= steering;
    if (this.bound) return;
    this.bound = true;
    this.input.bindSteering?.({
      ...(steering.setApprovalMode && {
        setApprovalMode: (mode): Promise<void> => this.setApprovalMode(mode),
      }),
      ...(steering.withdraw && {
        withdraw: (attemptId): Promise<ChatInputWithdrawal> =>
          this.withdraw(attemptId),
      }),
      target: () => this.attempt?.steering?.target(),
      steer: (steer) => this.steer(steer),
    });
  }

  private async applyMode(mode: ApprovalMode): Promise<void> {
    const steering = this.attempt?.steering;
    if (!steering?.setApprovalMode) throw new Error('No live session.');
    await steering.setApprovalMode(mode);
  }

  private async setApprovalMode(mode: ApprovalMode): Promise<void> {
    const before = this.mode;
    this.mode = mode;
    if (!this.restart) {
      try {
        await this.applyMode(mode);
        return;
      } catch (error) {
        if (!this.restart) {
          this.mode = before;
          throw error;
        }
      }
    }
    while (this.restart && !this.over && !this.signal.aborted) {
      if (!this.restart.launched) return;
      try {
        await this.applyMode(mode);
        return;
      } catch {
        await delay(APPROVAL_RETRY_MS);
      }
    }
    await this.applyMode(mode);
  }

  private async steer(steer: Steer): Promise<WorkerAgentTurnSteerResult> {
    if (this.restart) return refusedDuringReload(steer.attemptId);
    const steering = this.attempt?.steering;
    if (!steering) throw new Error('No session.');
    const sent: SentSteer = { steer, accepted: false };
    this.steers.set(steer.attemptId, sent);
    try {
      const result = await steering.steer(steer);
      const again = await sent.carried?.promise;
      const answer = again ?? result;
      if (answer.kind === 'accepted') sent.accepted = true;
      else if (answer.kind !== 'pending') this.steers.delete(steer.attemptId);
      return answer;
    } catch (error) {
      const again = await sent.carried?.promise;
      if (again) return again;
      this.steers.delete(steer.attemptId);
      throw error;
    }
  }

  private async withdraw(attemptId: string): Promise<ChatInputWithdrawal> {
    const sent = this.steers.get(attemptId);
    if (sent?.carried && this.restart) {
      this.steers.delete(attemptId);
      const refusal = chatInputRefusal('handoff-interrupted');
      sent.carried.resolve({
        kind: 'rejected',
        attemptId,
        reason: refusal.summary,
        refusal,
      });
      this.report(attemptId, { phase: 'withdrawn' });
      return { kind: 'withdrawn', attemptId, evidenceId: attemptId };
    }
    return (
      (await this.attempt?.steering?.withdraw?.(attemptId)) ?? {
        kind: 'unsupported',
        attemptId,
      }
    );
  }

  private async takeBackSteers(attempt: Attempt): Promise<void> {
    await Promise.all(
      Array.from(this.steers, async ([attemptId, sent]) => {
        const carried = deferred<WorkerAgentTurnSteerResult | undefined>();
        sent.carried = carried;
        const answer = await Promise.resolve(
          attempt.steering?.withdraw?.(attemptId),
        ).catch(() => undefined);
        if (answer?.kind === 'withdrawn') return;
        sent.carried = undefined;
        this.steers.delete(attemptId);
        carried.resolve(undefined);
      }),
    );
  }

  private sendCarried(attempt: Attempt): void {
    for (const [attemptId, sent] of this.steers) {
      const { carried } = sent;
      if (!carried) continue;
      sent.carried = undefined;
      const { text, userMessageId } = sent.steer;
      void Promise.resolve(
        attempt.steering?.steer({ text, attemptId, userMessageId }),
      )
        .catch(() => undefined)
        .then((result) => {
          if (result?.kind === 'accepted' || result?.kind === 'pending')
            carried.resolve(result);
          else this.dropSteer(attemptId, sent, carried);
        });
    }
  }

  private dropSteer(
    attemptId: string,
    sent: SentSteer,
    carried: Deferred<WorkerAgentTurnSteerResult | undefined>,
  ): void {
    this.steers.delete(attemptId);
    if (sent.accepted)
      this.report(attemptId, {
        phase: 'unknown',
        failure: chatInputDeliveryFailure('session-ended'),
      });
    carried.resolve(refusedDuringReload(attemptId));
  }

  private dropCarried(): void {
    for (const [attemptId, sent] of Array.from(this.steers))
      if (sent.carried) this.dropSteer(attemptId, sent, sent.carried);
  }

  private report(
    attemptId: string,
    event: Pick<ChatInputDeliveryEvent, 'phase' | 'failure'>,
  ): void {
    if (this.generation === undefined) return;
    this.input.emit({
      kind: 'transcript',
      terminal: false,
      payload: {
        type: 'canopy_input_delivery',
        provider: this.provider,
        generation: this.generation,
        attemptId,
        ...event,
      },
    });
  }
}

function refusedLoad(reasons: readonly string[]): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: `Nothing was loaded, because this chat can't use it. ${reasons
      .slice(0, 5)
      .map((reason) => reason.slice(0, 400))
      .join(' ')} Continue with the tools you have.`,
    retry: { kind: 'never' },
  });
}

const asRefusedLoad = (error: unknown): unknown =>
  error instanceof AgentTurnUnpreparedError
    ? refusedLoad(error.reasons)
    : error;

function checkPreparedServers(
  capabilities: DaemonChatToolReloadPorts['capabilities'],
  turnRunId: string,
  { mcpServerRefs }: DeferredToolsReloadAdditions,
): void {
  if (mcpServerRefs.length === 0) return;
  assertServersNotSkipped(
    mcpServerRefs,
    capabilities.skipped?.(turnRunId) ?? [],
  );
  if (!capabilities.mcpServers?.(turnRunId)?.servers.length)
    throw new AgentTurnUnpreparedError([
      'The MCP server is not ready. Check its connection in MCP Servers.',
    ]);
}

function withoutSkippedServers(
  catalog: DaemonDeferredToolsCatalog,
  skipped: readonly SkippedPick[],
): DaemonDeferredToolsCatalog {
  if (skipped.length === 0) return catalog;
  const keys = new Set(skipped.map(({ key }) => key));
  const { effectiveSelections } = catalog;
  return {
    ...catalog,
    effectiveSelections: {
      ...effectiveSelections,
      mcpServerRefs: effectiveSelections.mcpServerRefs.filter(
        (ref) => !keys.has(mcpServerKey(ref)),
      ),
    },
  };
}

async function assertStillAdds(
  capabilities: DaemonChatToolReloadPorts['capabilities'],
  { turn, additions, readRefusals }: ReloadPayload,
  signal: AbortSignal,
): Promise<void> {
  if (additions.mcpServerRefs.length === 0) return;
  if ((await capabilities.addsMcpServers?.(turn.params, signal)) !== 'yes')
    throw new AgentTurnUnpreparedError([MCP_SERVERS_NEED_TYPED_MESSAGE]);
  const refusals = await readRefusals(signal).catch((error: unknown) => {
    throw new AgentTurnUnpreparedError([MCP_SERVERS_UNCHECKED], error);
  });
  if (
    additions.mcpServerRefs.some((ref) => refusals?.has(mcpServerEntryId(ref)))
  )
    throw new AgentTurnUnpreparedError([MCP_SERVER_TURNED_OFF]);
}

async function assertUsable(
  { capabilities }: DaemonChatToolReloadPorts,
  params: WorkerAgentTurnRunParams,
  picks: ChatTabPluginSelections,
  additions: DeferredToolsReloadAdditions,
  signal: AbortSignal,
): Promise<void> {
  const turnRunId = `tool-check:${randomUUID()}`;
  try {
    await capabilities.prepare(
      { ...params, turnRunId, checksOnly: true },
      signal,
      picks,
    );
    checkPreparedServers(capabilities, turnRunId, additions);
  } catch (error) {
    throw asRefusedLoad(error);
  } finally {
    capabilities.forget(turnRunId);
  }
}

function withAdditions(
  base: ChatTabPluginSelections | undefined,
  additions: DeferredToolsReloadAdditions,
): ChatTabPluginSelections {
  const none = { collectionIds: [], skillRefs: [], pluginRefs: [] };
  return unionPluginSelections(base ?? none, {
    collectionIds: [],
    ...additions,
  });
}

function reloadHost(
  ports: DaemonChatToolReloadPorts,
): DeferredToolReloadHost<ReloadPayload> {
  return {
    revalidate: () => Promise.resolve(null),
    capture: ({ payload: { turn } }) =>
      Promise.resolve({
        userMessageId: turn.params.turnId,
        sdkSessionId: turn.sessionId,
      }),
    enable: async ({ payload, requestId }, _capture, signal) => {
      const { turn, additions } = payload;
      const { scope } = turn;
      const skipped = (): readonly SkippedPick[] =>
        ports.capabilities.skipped?.(turn.params.turnRunId) ?? [];
      const skippedBefore = skipped();
      await turn.interrupt();
      for (let tries = 1; ; tries += 1) {
        signal.throwIfAborted();
        const chat = await ports.readPicks(scope);
        if (!chat?.loadsMore)
          throw new Error('Loading more tools was turned off for this chat.');
        const picks = withAdditions(chat.picks, additions);
        try {
          await ports.capabilities.prepare(turn.params, signal, picks);
          checkPreparedServers(
            ports.capabilities,
            turn.params.turnRunId,
            additions,
          );
          await assertStillAdds(ports.capabilities, payload, signal);
        } catch (error) {
          signal.throwIfAborted();
          if (
            additions.mcpServerRefs.length === 0 ||
            !(error instanceof AgentTurnUnpreparedError)
          )
            throw error;
          await ports.capabilities.prepare(turn.params, signal);
          turn.nextPrompt = toolsNotTurnedOnPrompt(error.reasons);
          break;
        }
        signal.throwIfAborted();
        turn.nextPrompt =
          additions.mcpServerRefs.length > 0
            ? MCP_SERVERS_ADDED_PROMPT
            : DEFERRED_TOOLS_RELOAD_CONTINUATION_TEMPLATE;
        const saved = await ports.savePicks(scope, {
          commandId: `turn-tools-${requestId}-${String(tries)}`,
          expected: chat.picks,
          picks,
        });
        if (saved === 'saved') break;
        if (tries >= SAVE_TRIES)
          throw new Error("The chat's tools changed while more were loading.");
      }
      turn.nextPrompt = withLostTools(
        turn.nextPrompt,
        skippedBefore,
        skipped(),
      );
      return { sdkSessionId: turn.sessionId };
    },
    resume: ({ payload: { turn } }, { sdkSessionId }) => {
      if (sdkSessionId === null)
        return Promise.reject(new Error('The agent session is not known.'));
      return turn.resume(sdkSessionId);
    },
    settleInterruptedTurn: ({ payload: { turn } }, settlement) => {
      turn.settle(settlement);
      return Promise.resolve();
    },
  };
}

export function createDaemonChatToolReloads(): DaemonChatToolReloads {
  const turns = new Map<string, ReloadableTurn>();
  let host: TurnPorts | undefined;

  const liveTurn = (
    scope: WorkerAgentTurnScope,
  ): ReloadableTurn | undefined => {
    const turn = turns.get(scopeKey(scope));
    return turn && !turn.over && !turn.signal.aborted ? turn : undefined;
  };

  const requestReload = async (
    turn: ReloadableTurn,
    { reloads, ports }: TurnPorts,
    {
      toolCallId,
      additions,
    }: Parameters<DeferredToolsHostPort['requestReload']>[0],
    mcpRefusals: McpRefusals,
    readRefusals: ReadMcpRefusals,
    signal: AbortSignal = turn.signal,
  ): Admission => {
    const { scope } = turn;
    if (reloads.active(coreScope(scope)))
      return { accepted: false, reason: 'reload_in_progress' };
    const chat = await ports.readPicks(scope);
    if (!chat?.loadsMore) return { accepted: false, reason: 'unavailable' };
    if (additions.mcpServerRefs.length > 0) {
      const adds = await ports.capabilities
        .addsMcpServers?.(turn.params, AbortSignal.any([signal, turn.signal]))
        .catch((error: unknown) => {
          throw asRefusedLoad(error);
        });
      if (adds !== 'yes')
        throw refusedLoad([
          adds === 'needs_person'
            ? MCP_SERVERS_NEED_TYPED_MESSAGE
            : "MCP servers can't be added while the chat is answering. The person can turn them on in the plugin picker of the chat composer.",
        ]);
    }
    for (const ref of additions.mcpServerRefs) {
      const refusal = mcpRefusals?.get(mcpServerEntryId(ref));
      if (refusal) throw refusedLoad([refusal]);
    }
    await assertUsable(
      ports,
      turn.params,
      withAdditions(chat.picks, additions),
      additions,
      AbortSignal.any([signal, turn.signal]),
    );
    if (liveTurn(scope) !== turn)
      return { accepted: false, reason: 'unavailable' };
    const admission = await reloads.request({
      originatingUserMessageId: turn.params.turnId,
      scope: coreScope(scope),
      toolCallId,
      payload: { turn, additions, readRefusals },
      origin: {
        kind: 'system',
        sourceId: `deferred-tools:${turn.params.providerId}`,
      },
      owner: { kind: 'system', id: ports.ownerId },
      enabledEntryIds: [
        ...additions.skillRefs.map(skillEntryId),
        ...additions.pluginRefs.map(pluginEntryId),
        ...additions.mcpServerRefs.map(mcpServerEntryId),
      ],
    });
    if (admission.accepted && liveTurn(scope) !== turn) {
      reloads.cancel(coreScope(scope), 'The turn ended.');
      return { accepted: false, reason: 'unavailable' };
    }
    return admission.accepted
      ? { accepted: true, requestId: admission.requestId }
      : { accepted: false, reason: admission.reason };
  };

  return {
    attach(ports) {
      host?.reloads.close();
      host = {
        ports,
        reloads: new CoreDeferredToolReloads<ReloadPayload>({
          operations: ports.operations,
          kind: CORE_DEFERRED_TOOLS_DAEMON_RELOAD_KIND,
          host: reloadHost(ports),
          ...(ports.onError && { onError: ports.onError }),
        }),
      };
    },
    provider: (scope) => liveTurn(scope)?.params.providerId,
    turnHost(scope) {
      const turn = liveTurn(scope);
      const current = host;
      if (!turn || !current) return undefined;
      let mcpRefusals: McpRefusals;
      let readRefusals: ReadMcpRefusals = () => Promise.resolve(mcpRefusals);
      return {
        readCatalog: async (input, signal): Catalog => {
          const catalog = await current.ports.readCatalog(scope, input, signal);
          mcpRefusals = catalog.mcpRefusals;
          readRefusals = async (again): Promise<McpRefusals> =>
            (await current.ports.readCatalog(scope, input, again)).mcpRefusals;
          return withoutSkippedServers(
            catalog,
            current.ports.capabilities.skipped?.(turn.params.turnRunId) ?? [],
          );
        },
        requestReload: (input, signal): Admission =>
          requestReload(
            turn,
            current,
            input,
            mcpRefusals,
            readRefusals,
            signal,
          ),
      };
    },
    acknowledge: (scope, toolCallId) =>
      liveTurn(scope)?.noteResult(toolCallId) ?? false,
    delivered(scope, requestId) {
      const waiting = host?.reloads.active(coreScope(scope));
      return (
        waiting?.requestId === requestId &&
        liveTurn(scope)?.noteResult(waiting.toolCallId) === true
      );
    },
    wrap: (harness) => ({
      ...preparationOf(harness),
      run: async (input) => {
        const current = host;
        if (
          !current ||
          !isDaemonWorktreeScope(input.params.scope) ||
          input.params.launch?.capabilities.deferredToolsAllowed !== true
        )
          return harness.run(input);
        const key = scopeKey(input.params.scope);
        const turn = new ReloadableTurn(input, current);
        turns.set(key, turn);
        try {
          return await turn.run(harness, input);
        } finally {
          if (turns.get(key) === turn) turns.delete(key);
        }
      },
    }),
    close() {
      host?.reloads.close();
    },
  };
}
