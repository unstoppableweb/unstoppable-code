import { normalizeApprovalRules } from '@canopy/protocol/approval-policy';
import {
  WORKER_AGENT_APPROVAL_MODES,
  WORKER_AGENT_TURN_FAILED_CODE,
  WORKER_AGENT_TURN_FAILED_MESSAGE,
  WORKER_AGENT_TURN_PAYLOAD_FORMAT,
  type WorkerAgentTurnLaunch,
  type WorkerAgentTurnOutcome,
  type WorkerAgentTurnRunParams,
  type WorkerAgentTurnRunResult,
} from '@canopy/protocol/canopy-core';
import { agentRunLaunchUnavailableError } from '@canopy/core-runtime/node/agent/turns/worker-agent-runs';
import { type TurnEventSink } from '@canopy/core-runtime/node/agent/turns';
import {
  DEFAULT_CODEX_SPEED,
  applyAgentSessionCodexSpeed,
} from '@canopy/execution-engine/lib/codex-speed';
import type { ApprovalMode, ApprovalRule } from '@canopy/desktop-shared/types';
import type { AgentInterfacePort } from '../agents/agent-interface-port';
import type { ChatTurnRootAcceptanceResult } from '@canopy/core-runtime/node/agent/session';
import type {
  AgentSession,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import type { PipelineEditorToolRuntime } from '../pipeline-editor/runtime';
import {
  getChatTurnAuditStatus,
  isRootTerminalChatEventData,
  readCodexRootThreadId,
  readCodexRootTurnId,
} from '@canopy/desktop-shared/node/lib/chat-turn-audit';
import { isRecord } from '../lib/type-guards';
import { z } from 'zod';
import { SERVED_TURN_SURFACES } from './served-turn-surfaces';
import { AgentRunClosedError } from './staged-agent-run';
import {
  TurnHostMembersSchema,
  receiveTurnHostMembers,
  type PipelineEditorRuntimeDescriptor,
} from './turn-host-members';
import { resolveTurnLaunch } from './turn-launch';
import { turnSessionPreparations } from './turn-worker-host';
import {
  TurnGateRefusedError,
  evaluateTurnGate,
  type TurnGatePort,
  type TurnRouteLifecyclePort,
  type TurnRunRoute,
  type TurnServingRef,
} from './turn-serving-ports';

/** What a served turn's host sends besides its host members, as data. */
const ApprovalModeSchema = z.enum(WORKER_AGENT_APPROVAL_MODES);

/** Approval rules that cross whole: a rule the normalizer would drop fails it. */
const ApprovalRulesSchema = z
  .unknown()
  .refine(
    (value) =>
      Array.isArray(value) &&
      normalizeApprovalRules(value).length === value.length,
  )
  .transform(normalizeApprovalRules);

const ServedTurnRecordSchema = z.strictObject({
  members: TurnHostMembersSchema,
  send: z.strictObject({
    userInitiatedTurn: z.boolean(),
    /** The send's own approval fields: they only ever narrow the chat's. */
    approval: z.strictObject({
      approvalMode: ApprovalModeSchema.optional(),
      sessionApprovalRules: ApprovalRulesSchema.optional(),
      admittedApproval: z
        .strictObject({
          approvalMode: ApprovalModeSchema,
          sessionApprovalRules: ApprovalRulesSchema,
        })
        .optional(),
    }),
  }),
});
export type ServedTurnRecord = z.infer<typeof ServedTurnRecordSchema>;

/** The approval a served turn re-reads before its send (W14 G2). */
export interface ServedTurnApprovalRead {
  /** chatTurnApprovalRevision, sampled before the read began. */
  readonly revisionBeforeRead: number;
  readonly approvalMode: ApprovalMode;
  readonly chatApprovalMode: ApprovalMode;
  readonly sessionApprovalRules: ApprovalRule[];
}

/**
 * The serving host's ports for a served turn, composed once at startup
 * (CAN-6995 S1b-2c). Every call takes ids or data the run carries.
 */
export interface TurnServingHost {
  rootPath(
    ref: TurnServingRef,
    cwdRootId: string,
    surface: WorkerAgentTurnLaunch['surface'],
  ): Promise<string | null>;
  admittedApprovalRules(
    ref: TurnServingRef,
    admissionId: string,
  ): ApprovalRule[] | null;
  readonly gates: TurnGatePort;
  readonly routes: TurnRouteLifecyclePort;
  interfacePort(): AgentInterfacePort;
  recoverNativeHistory(
    ref: TurnServingRef,
    userMessageId: string | undefined,
    options: { throughTurn: boolean },
  ): Promise<string>;
  forgetNativeConversation(ref: TurnServingRef): Promise<void>;
  pipelineEditorRuntime(
    descriptor: PipelineEditorRuntimeDescriptor,
  ): PipelineEditorToolRuntime;
  /** Re-reads the chat's approval, sampling the revision first. */
  readApproval(
    ref: TurnServingRef,
    send: ServedTurnRecord['send']['approval'],
  ): Promise<ServedTurnApprovalRead>;
  /** Narrows the chat's session rules and live mode to `read`. */
  applyApproval(ref: TurnServingRef, read: ServedTurnApprovalRead): void;
  /** Acquires the run's session inside its worker execution (T2). */
  createSession(
    ref: TurnServingRef,
    options: AgentSessionOptions,
    onEvent: (data: unknown, mark?: () => void) => Promise<void>,
    interfacePort: AgentInterfacePort,
    lifecycle: {
      turnUserMessageId: string;
      acceptTurnRoot(
        turnUserMessageId: string,
      ): Promise<ChatTurnRootAcceptanceResult>;
      drainEventsBeforeRemoval(): Promise<void>;
      onRemoved(): void;
    },
  ): Promise<AgentSession>;
  stop(ref: TurnServingRef): Promise<void>;
}

const APPROVAL_PASSES = 3;

function outcomeOf(data: Record<string, unknown>): WorkerAgentTurnOutcome {
  const status = getChatTurnAuditStatus(data);
  return status === 'success'
    ? 'completed'
    : status === 'failure'
      ? 'failed'
      : 'cancelled';
}

function resultOf(
  turnRunId: string,
  outcome: WorkerAgentTurnOutcome,
  eventCount: number,
): WorkerAgentTurnRunResult {
  return outcome === 'failed'
    ? {
        turnRunId,
        eventCount,
        status: 'failed',
        error: {
          code: WORKER_AGENT_TURN_FAILED_CODE,
          message: WORKER_AGENT_TURN_FAILED_MESSAGE,
        },
      }
    : { turnRunId, eventCount, status: outcome };
}

/**
 * Serves one turn from its launch (CAN-6995 S1b-2c): resolves the launch
 * and its host members, creates the session, applies the setters, re-reads
 * the approval, passes the gates and sends in one tick, then settles on the
 * root terminal. Fails rather than falling back to a staged run; a failure
 * before the provider send also goes to the handle that began the run.
 */
export async function serveTurn(
  params: WorkerAgentTurnRunParams,
  record: unknown,
  host: TurnServingHost,
  signal: AbortSignal,
  sink: TurnEventSink,
): Promise<WorkerAgentTurnRunResult> {
  // R11: an unknown run fails before any session exists.
  let route: TurnRunRoute;
  try {
    route = host.routes.forRun(params.turnRunId);
  } catch {
    throw agentRunLaunchUnavailableError();
  }
  let sent = false;
  try {
    return await serveLaunch(params, record, host, route, signal, sink, () => {
      sent = true;
    });
  } catch (error) {
    if (!sent) route.failedBeforeSend(error);
    throw error;
  }
}

async function serveLaunch(
  params: WorkerAgentTurnRunParams,
  record: unknown,
  host: TurnServingHost,
  route: TurnRunRoute,
  signal: AbortSignal,
  sink: TurnEventSink,
  onSent: () => void,
): Promise<WorkerAgentTurnRunResult> {
  const { launch, turnRunId } = params;
  if (!launch || !SERVED_TURN_SURFACES[launch.surface])
    throw agentRunLaunchUnavailableError();
  const prompt = launch.prompt.blocks
    .map((block) => (block.type === 'text' ? block.text : null))
    .filter((text): text is string => text !== null);
  if (prompt.length !== launch.prompt.blocks.length)
    throw agentRunLaunchUnavailableError();
  const members = receiveTurnHostMembers(
    isRecord(record) ? record.members : undefined,
  );
  const parsed = ServedTurnRecordSchema.safeParse(
    members.ok && isRecord(record)
      ? { ...record, members: members.members }
      : null,
  );
  if (!parsed.success) throw agentRunLaunchUnavailableError();
  const { members: hostMembers, send } = parsed.data;
  const ref: TurnServingRef = {
    turnRunId,
    scope: params.scope,
    userMessageId: params.turnId,
  };
  const cwd = await host.rootPath(ref, launch.cwdRootId, launch.surface);
  const resolved = resolveTurnLaunch(launch, params, {
    rootPath: () => cwd,
    admittedApprovalRules: (id) => host.admittedApprovalRules(ref, id),
    aiCreditsRouting: () => null,
  });
  if (!resolved.ok) throw agentRunLaunchUnavailableError();
  const editorRuntime = hostMembers.pipelineEditorRuntime;
  const nativeHistory = hostMembers.nativeHistory;
  const options: AgentSessionOptions = {
    ...resolved.options,
    ...(hostMembers.pluginSelections !== undefined
      ? { pluginSelections: hostMembers.pluginSelections }
      : {}),
    ...(hostMembers.assistantMode !== undefined
      ? { assistantMode: hostMembers.assistantMode }
      : {}),
    ...(hostMembers.toolProfileHash !== undefined
      ? { toolProfileHash: hostMembers.toolProfileHash }
      : {}),
    ...(nativeHistory
      ? {
          nativeHistory: {
            persist: false,
            recoverHistory: (userMessageId: string | undefined) =>
              host.recoverNativeHistory(ref, userMessageId, {
                throughTurn:
                  nativeHistory.continuedUserMessageId !== null &&
                  userMessageId === nativeHistory.continuedUserMessageId,
              }),
            forgetNativeConversation: () => host.forgetNativeConversation(ref),
          },
        }
      : {}),
    ...(editorRuntime
      ? { pipelineEditorRuntime: host.pipelineEditorRuntime(editorRuntime) }
      : {}),
  };

  let sequence = 0;
  let rootThreadId: string | undefined;
  let rootTurnId: string | undefined;
  let settle: (outcome: WorkerAgentTurnOutcome) => void = () => undefined;
  const settled = new Promise<WorkerAgentTurnOutcome>((resolve) => {
    settle = resolve;
  });
  const onEvent = async (data: unknown, mark?: () => void): Promise<void> => {
    const nextRoot = readCodexRootThreadId(data);
    if (nextRoot && nextRoot !== rootThreadId) {
      rootThreadId = nextRoot;
      rootTurnId = undefined;
    }
    rootTurnId = readCodexRootTurnId(data, rootThreadId) ?? rootTurnId;
    const terminal =
      isRecord(data) &&
      isRootTerminalChatEventData(data, rootThreadId, rootTurnId);
    await sink(
      {
        kind: 'transcript',
        turnRunId,
        sequence: sequence++,
        format: WORKER_AGENT_TURN_PAYLOAD_FORMAT,
        terminal,
        payload: data,
      },
      mark ? { markPersistenceSettled: mark } : {},
    );
    if (terminal && isRecord(data)) settle(outcomeOf(data));
  };
  const onAbort = (): void => {
    void host.stop(ref).finally(() => settle('cancelled'));
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    const prepareSession = async (): Promise<AgentSession> => {
      const session = await host.createSession(
        ref,
        options,
        onEvent,
        host.interfacePort(),
        {
          turnUserMessageId: params.turnId,
          acceptTurnRoot: (id) => route.acceptTurnRoot(id),
          drainEventsBeforeRemoval: () => route.drainEventsBeforeRemoval(),
          onRemoved: () => route.onRemoved(),
        },
      );
      await applyAgentSessionCodexSpeed(
        session,
        options.modelConfig?.speed ?? DEFAULT_CODEX_SPEED,
      );
      await session.setContextWindow?.(options.modelConfig?.contextWindow);
      await session.setPlanMode(options.planMode ?? false);
      if (options.providerType === 'claude' && session.setRtkEnabled)
        await session.setRtkEnabled(options.rtkEnabled ?? false);
      if (
        session.setCodexAppServerIdleTimeoutMinutes &&
        options.codexAppServerIdleTimeoutMinutes !== undefined
      )
        await session.setCodexAppServerIdleTimeoutMinutes(
          options.codexAppServerIdleTimeoutMinutes,
        );
      return session;
    };
    const prepareSessionAgain = turnSessionPreparations({
      scope: params.scope,
      turnId: params.turnId,
      ended: () => signal.aborted,
    });
    let session = await prepareSession();
    for (let pass = 1; ; ) {
      const read = await host.readApproval(ref, send.approval);
      host.applyApproval(ref, read);
      await session.setApprovalMode(read.approvalMode);
      signal.throwIfAborted();
      // The send tick: every gate, then the send, with no await between.
      const approval = evaluateTurnGate(
        host.gates,
        'approvalStillCurrent',
        (gates) =>
          gates.approvalStillCurrent(ref, {
            revisionBeforeRead: read.revisionBeforeRead,
            chatApprovalMode: read.chatApprovalMode,
          }),
      );
      if (approval.kind === 'stale') {
        if (pass >= APPROVAL_PASSES)
          throw new TurnGateRefusedError(
            'approvalStillCurrent',
            'the approval kept changing before the send',
          );
        pass += 1;
        continue;
      }
      const sessionRoute = evaluateTurnGate(
        host.gates,
        'sessionRouteCurrent',
        (gates) => gates.sessionRouteCurrent(ref),
      );
      if (sessionRoute.kind === 'stale') {
        const prepared = await prepareSessionAgain(prepareSession);
        if (prepared !== session) route.sessionReplaced();
        session = prepared;
        continue;
      }
      evaluateTurnGate(host.gates, 'pipelineEditorTurnCurrent', (gates) =>
        gates.pipelineEditorTurnCurrent(ref),
      );
      session.sendMessage(prompt.join('\n'), {
        userInitiatedTurn: send.userInitiatedTurn,
        userMessageId: params.turnId,
      });
      onSent();
      // Only a sent turn is ended through its settle; before the send, the
      // host cancels the run, and the abort check above refuses the send.
      route.adoptSettle(settle);
      break;
    }
    await sink({ kind: 'accepted', turnRunId, sequence: sequence++ });
    const outcome = await settled;
    await sink({ kind: 'terminal', turnRunId, sequence: sequence++, outcome });
    return resultOf(turnRunId, outcome, sequence);
  } catch (error) {
    // A Stop while the session was prepared again: nothing was sent.
    if (error instanceof AgentRunClosedError)
      return resultOf(turnRunId, 'cancelled', sequence);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
