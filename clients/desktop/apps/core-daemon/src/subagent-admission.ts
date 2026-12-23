import { randomUUID } from 'node:crypto';
import { canopyCapabilityUnavailableError } from '@canopy/core-runtime';
import { isDeepStrictEqual } from 'node:util';
import {
  agentRunLaunchUnavailableError,
  type SubagentApprovalKey,
  type SubagentExecutionWorker,
  type TurnLaunchReferencePort,
} from '@canopy/core-runtime/node/agent/turns';
import type { AgentRunRequest } from '@canopy/core-runtime/node/chat/delegation/types';
import {
  WorkerAgentSubagentRunParamsSchema,
  type WorkerAgentSubagentRunParams,
} from '@canopy/protocol/canopy-core/worker/agent-subagent-run';
import { daemonServesSubagent } from '@canopy/protocol/canopy-core/worker/agent-subagent-dispatch';
import {
  WORKER_AGENT_SUBAGENT_LAUNCH_FORMAT,
  type CanopyAgentCustodyMode,
  type CoreChatTurnLaunchIntent,
  type WorkerAgentSubagentRunResult,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DaemonChatTurnApprovalAuthority } from './agent-turn-approval-authority';

type Session = {
  readonly turnRunId: string;
  readonly turnId: string;
  readonly nativeTurnId: string;
};
type Dispatch = Pick<
  AgentRunRequest,
  | 'parent'
  | 'route'
  | 'task'
  | 'launchKey'
  | 'delegationId'
  | 'runGeneration'
  | 'resumeSessionId'
>;

export interface SubagentAdmissionPorts {
  /** Whether the parent turn run is still accepted and live here. */
  current(scope: WorkerAgentTurnScope, session: Session): boolean;
  /** Why an admission was refused; the refusal itself stays typed and value-free. */
  onError?(error: unknown, context: string): void;
  readonly approvals: Pick<
    DaemonChatTurnApprovalAuthority,
    'revision' | 'revisionKey'
  >;
  /** Reads the accepted attempt and the broker's journaled, still pending generation. */
  resolve(params: WorkerAgentSubagentRunParams): Promise<
    | {
        readonly request: Dispatch;
        readonly session: Session;
        readonly intent: CoreChatTurnLaunchIntent;
      }
    | undefined
  >;
}

interface Child {
  readonly params: WorkerAgentSubagentRunParams;
  readonly parent: Session;
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly revisionKey: string;
}

/** Sets the newest entry, dropping the oldest past max. */
function bounded<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  max: number,
): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const [oldest] = map.keys();
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Everything one parent turn run admitted, dropped together when it ends. */
interface ParentRun {
  readonly scope: WorkerAgentTurnScope;
  readonly session: Session;
  /** Spent generation keys: one journal entry is redeemed once per parent run. */
  readonly spent: Set<string>;
  readonly children: Set<string>;
  /** Finished children, so a stop racing completion settles idempotently. */
  readonly finished: Set<string>;
}

type RunIdentity = Omit<WorkerAgentSubagentRunParams, 'cancel'>;

/** How often live children are checked against their parent turn run. */
export const SUBAGENT_PARENT_SWEEP_MS = 1_000;
/** Stops that arrived before their run, kept so the run never starts. */
const EARLY_STOPS_MAX = 256;
/** Results of children whose parent run ended, so a late stop answers them. */
const RETIRED_MAX = 256;

/**
 * A retired child's answer for a late stop: its status (and failure), never
 * its output. Main's stop reads only that the run ended, so the daemon holds
 * no child output once the parent run is gone.
 */
function retiredResult(
  result: WorkerAgentSubagentRunResult,
): WorkerAgentSubagentRunResult {
  if (result.status === 'failed')
    return {
      subagentRunId: result.subagentRunId,
      status: 'failed',
      error: result.error,
    };
  return { subagentRunId: result.subagentRunId, status: result.status };
}

function matchesRequest(
  params: WorkerAgentSubagentRunParams,
  request: Dispatch,
): boolean {
  const { parent, route } = request;
  const { scope, delegationRef: ref } = params;
  return (
    !!ref &&
    request.delegationId === params.delegationId &&
    request.runGeneration === params.runGeneration &&
    route.harnessId === params.harnessId &&
    request.launchKey === ref.launchKey &&
    parent.chatId === scope.chatId &&
    parent.worktreeId === scope.worktreeId &&
    parent.projectId === scope.workspaceId &&
    parent.runtimeGeneration === ref.runtimeGeneration &&
    parent.toolCallId === ref.toolCallId &&
    parent.depth === ref.depth &&
    (parent.parentDelegationId ?? null) === ref.parentDelegationId &&
    (parent.parentRunGeneration ?? null) === ref.parentRunGeneration &&
    (parent.depth === 0 ? parent.userMessageId : null) === ref.parentTurnId
  );
}

/** Never silently discard an overlay, credential, isolated checkout or resume. */
function projectLaunch(
  params: WorkerAgentSubagentRunParams,
  request: Dispatch,
  intent: CoreChatTurnLaunchIntent,
): WorkerAgentSubagentRunParams {
  const { task, route, parent } = request;
  // The same rule Electron main routes by, so a child it sends here is one
  // this daemon serves.
  if (!daemonServesSubagent(request, intent.model.selectedModelId))
    throw agentRunLaunchUnavailableError();
  const parsed = WorkerAgentSubagentRunParamsSchema.safeParse({
    subagentRunId: params.subagentRunId,
    delegationId: params.delegationId,
    runGeneration: params.runGeneration,
    harnessId: params.harnessId,
    scope: params.scope,
    materializationId: null,
    launch: {
      format: WORKER_AGENT_SUBAGENT_LAUNCH_FORMAT,
      cwdRootId: intent.cwdRootId,
      repoId: null,
      surface: 'worktree-chat',
      executionHarness: route.harnessId,
      delegation: {
        delegationId: request.delegationId,
        runGeneration: request.runGeneration,
        launchKey: request.launchKey,
        toolCallId: parent.toolCallId,
        depth: parent.depth,
        parentTurnId: parent.depth === 0 ? parent.userMessageId : null,
        parentDelegationId: parent.parentDelegationId ?? null,
        parentRunGeneration: parent.parentRunGeneration ?? null,
      },
      task: {
        description: task.description,
        name: task.name ?? null,
        executionMode: task.executionMode,
        contextPolicy: task.contextPolicy,
        isolation: task.isolation,
        writePaths: task.permissions?.writePaths ?? [],
        allowNestedDelegation: task.allowNestedDelegation ?? false,
      },
      model: {
        selectedModelId: route.selectedModelId,
        runtimeModelId: route.runtimeModelId,
        thinkingLevel: route.effectiveThinkingLevel ?? null,
        fastMode: task.fastMode ?? null,
      },
      route: {
        routeId: route.routeId ?? null,
        runnerRegistrationId: route.runnerRegistrationId,
        runtimeKind: route.runtimeKind,
        runtimeVersion: route.runtimeVersion,
        adapterVersion: route.adapterVersion,
        assignmentRevision: route.assignmentRevision,
        policyRevision: route.policyRevision,
        capabilitySnapshotHash: route.capabilitySnapshotHash,
        capabilityGeneration: route.capabilityGeneration,
      },
      agent: null,
      approval: {
        mode: 'ask',
        policyRevision: intent.approval.policyRevision,
        admissionId: randomUUID(),
      },
      session: { providerSessionId: null },
      executionContext: null,
      billing: { routes: [] },
      effectivePermission: 'read-only',
      prompt: { blocks: [{ type: 'text', text: task.prompt }] },
    },
  });
  if (!parsed.success) throw agentRunLaunchUnavailableError();
  return parsed.data;
}

/**
 * Holds only child runs. One journal entry can be spent once during its live
 * parent turn, and every child ends with its parent turn run.
 *
 * After a daemon restart these maps are empty while the journal may still
 * say `starting`. A replayed dispatch still cannot redeem that generation:
 * accepted turn runs do not survive a restart, so `current` refuses the old
 * parent run and `resolve` finds no accepted, live attempt for it.
 */
export class DaemonSubagentAdmissions {
  private readonly children = new Map<string, Child>();
  private readonly parents = new Map<string, ParentRun>();
  private readonly runs = new Map<
    string,
    {
      params: RunIdentity;
      controller: AbortController;
      result: Promise<WorkerAgentSubagentRunResult>;
    }
  >();
  private readonly finished = new Map<
    string,
    { params: RunIdentity; result: WorkerAgentSubagentRunResult }
  >();
  private readonly earlyStops = new Map<string, RunIdentity>();
  private readonly retired = new Map<
    string,
    { params: RunIdentity; result: WorkerAgentSubagentRunResult }
  >();
  private sweep: ReturnType<typeof setInterval> | undefined;
  readonly references: TurnLaunchReferencePort;

  constructor(
    private readonly ports: SubagentAdmissionPorts,
    turns: TurnLaunchReferencePort,
  ) {
    this.references = {
      hasRoot: (id): boolean => turns.hasRoot(id),
      hasAdmission: (id, key, revision): boolean =>
        turns.hasAdmission(id, key, revision),
      servesRoute: (route): boolean => turns.servesRoute(route),
      ...(turns.readClaudeCapabilities && {
        readClaudeCapabilities: turns.readClaudeCapabilities.bind(turns),
      }),
      hasSubagentAdmission: (id, key, revision): boolean =>
        this.hasSubagentAdmission(id, key, revision),
    };
  }

  private hasSubagentAdmission(
    id: string,
    key: SubagentApprovalKey,
    revision: number,
  ): boolean {
    const child = this.children.get(key.subagentRunId);
    if (!child || child.signal.aborted) return false;
    const { params, parent } = child;
    const approval = params.launch?.approval;
    return (
      params.delegationId === key.delegationId &&
      params.runGeneration === key.runGeneration &&
      isDeepStrictEqual(params.scope, key.scope) &&
      approval?.admissionId === id &&
      approval.policyRevision === revision &&
      this.ports.current(key.scope, parent) &&
      this.ports.approvals.revision(key.scope) === revision &&
      this.ports.approvals.revisionKey(key.scope) === child.revisionKey
    );
  }

  /** Ends every child of a parent run that is no longer live, and forgets it. */
  sweepParents(): void {
    for (const [turnRunId, entry] of this.parents) {
      if (this.ports.current(entry.scope, entry.session)) continue;
      this.parents.delete(turnRunId);
      for (const id of entry.children)
        this.children.get(id)?.controller.abort();
      for (const id of entry.finished) {
        const done = this.finished.get(id);
        this.finished.delete(id);
        if (done)
          bounded(
            this.retired,
            id,
            { params: done.params, result: retiredResult(done.result) },
            RETIRED_MAX,
          );
      }
    }
    if (this.parents.size === 0 && this.sweep) {
      clearInterval(this.sweep);
      this.sweep = undefined;
    }
  }

  private parentOf(scope: WorkerAgentTurnScope, session: Session): ParentRun {
    let entry = this.parents.get(session.turnRunId);
    if (!entry) {
      entry = {
        scope,
        session,
        spent: new Set(),
        children: new Set(),
        finished: new Set(),
      };
      this.parents.set(session.turnRunId, entry);
    }
    if (!this.sweep) {
      this.sweep = setInterval(
        () => this.sweepParents(),
        SUBAGENT_PARENT_SWEEP_MS,
      );
      this.sweep.unref?.();
    }
    return entry;
  }

  private async admit(
    params: WorkerAgentSubagentRunParams,
    controller: AbortController,
  ): Promise<Child> {
    const ref = params.delegationRef;
    if (!ref) throw agentRunLaunchUnavailableError();
    const revisionKey = this.ports.approvals.revisionKey(params.scope);
    if (!revisionKey) throw agentRunLaunchUnavailableError();
    const resolved = await this.ports.resolve(params);
    if (!resolved || !matchesRequest(params, resolved.request))
      throw agentRunLaunchUnavailableError();
    const { request, intent, session: parent } = resolved;
    if (ref.depth === 0 && ref.parentTurnId !== parent.turnId)
      throw agentRunLaunchUnavailableError();
    this.sweepParents();
    const key = JSON.stringify([params.delegationId, params.runGeneration]);
    const projected = projectLaunch(params, request, intent);
    if (
      !this.references.hasRoot(intent.cwdRootId) ||
      !this.ports.current(params.scope, parent) ||
      this.ports.approvals.revision(params.scope) !==
        intent.approval.policyRevision ||
      this.ports.approvals.revisionKey(params.scope) !== revisionKey ||
      this.parents.get(parent.turnRunId)?.spent.has(key) ||
      this.children.has(params.subagentRunId)
    )
      throw agentRunLaunchUnavailableError();

    const active = [...this.children.values()].filter(
      (child) => child.parent.turnRunId === parent.turnRunId,
    );
    if (
      active.some((child) => child.params.delegationId === params.delegationId)
    )
      throw agentRunLaunchUnavailableError();
    const direct = active.find(
      (child) =>
        child.params.delegationId === ref.parentDelegationId &&
        child.params.runGeneration === ref.parentRunGeneration,
    );
    if (
      ref.depth > 0 &&
      (!direct ||
        direct.signal.aborted ||
        !direct.params.launch?.task.allowNestedDelegation ||
        direct.params.launch.delegation.depth + 1 !== ref.depth)
    )
      throw agentRunLaunchUnavailableError();

    const child: Child = {
      params: projected,
      parent,
      revisionKey,
      controller,
      signal: AbortSignal.any([
        controller.signal,
        ...(direct ? [direct.signal] : []),
      ]),
    };
    const entry = this.parentOf(params.scope, parent);
    entry.spent.add(key);
    entry.children.add(params.subagentRunId);
    this.children.set(params.subagentRunId, child);
    return child;
  }

  private async serve(
    host: SubagentExecutionWorker,
    params: RunIdentity,
    controller: AbortController,
  ): Promise<WorkerAgentSubagentRunResult> {
    const { subagentRunId } = params;
    const child = await this.admit(params, controller).catch(
      (error: unknown) => {
        this.ports.onError?.(error, 'subagent admission');
        throw agentRunLaunchUnavailableError();
      },
    );
    let settled: WorkerAgentSubagentRunResult | undefined;
    try {
      settled = child.signal.aborted
        ? { subagentRunId, status: 'cancelled' }
        : await host.run(child.params, child.signal);
      if (settled.subagentRunId !== subagentRunId) {
        settled = undefined;
        throw agentRunLaunchUnavailableError();
      }
      return settled;
    } finally {
      this.children.delete(subagentRunId);
      const entry = this.parents.get(child.parent.turnRunId);
      entry?.children.delete(subagentRunId);
      // Kept until the parent run ends, so a late stop answers this result.
      if (entry && settled) {
        entry.finished.add(subagentRunId);
        this.finished.set(subagentRunId, { params, result: settled });
      } else if (settled) {
        // Its parent ended first (the sweep cancelled it): retired at once,
        // so a late stop answers it and leaves no early stop behind.
        bounded(
          this.retired,
          subagentRunId,
          { params, result: retiredResult(settled) },
          RETIRED_MAX,
        );
      }
      controller.abort();
    }
  }

  /** A stop is idempotent: one for a finished run answers its result. */
  private stop(params: RunIdentity): Promise<WorkerAgentSubagentRunResult> {
    const { subagentRunId } = params;
    const active = this.runs.get(subagentRunId);
    if (active) {
      if (!isDeepStrictEqual(active.params, params))
        throw agentRunLaunchUnavailableError();
      active.controller.abort();
      // A refused or failed run is not running: the stop is confirmed.
      return active.result.catch(
        (): WorkerAgentSubagentRunResult => ({
          subagentRunId,
          status: 'cancelled',
        }),
      );
    }
    const done =
      this.finished.get(subagentRunId) ?? this.retired.get(subagentRunId);
    if (done) {
      if (!isDeepStrictEqual(done.params, params))
        throw agentRunLaunchUnavailableError();
      return Promise.resolve(done.result);
    }
    // Before its run: the run, when it comes, never starts.
    const early = this.earlyStops.get(subagentRunId);
    if (early && !isDeepStrictEqual(early, params))
      throw agentRunLaunchUnavailableError();
    bounded(this.earlyStops, subagentRunId, params, EARLY_STOPS_MAX);
    return Promise.resolve({ subagentRunId, status: 'cancelled' });
  }

  worker(
    host: SubagentExecutionWorker,
    custody: CanopyAgentCustodyMode,
  ): SubagentExecutionWorker {
    return {
      run: async (params, signal): Promise<WorkerAgentSubagentRunResult> => {
        const dispatch = WorkerAgentSubagentRunParamsSchema.safeParse(params);
        if (!dispatch.success || !dispatch.data.delegationRef)
          throw agentRunLaunchUnavailableError();
        const { cancel, ...identity } = dispatch.data;
        const { subagentRunId } = identity;
        if (cancel) return this.stop(identity);
        if (custody === 'daemon')
          throw canopyCapabilityUnavailableError(
            'The background service cannot start subagents with its own login.',
          );
        const early = this.earlyStops.get(subagentRunId);
        if (early) {
          this.earlyStops.delete(subagentRunId);
          if (!isDeepStrictEqual(early, identity))
            throw agentRunLaunchUnavailableError();
          return { subagentRunId, status: 'cancelled' };
        }
        if (this.runs.has(subagentRunId) || this.finished.has(subagentRunId))
          throw agentRunLaunchUnavailableError();
        if (signal.aborted) return { subagentRunId, status: 'cancelled' };
        const controller = new AbortController();
        const stop = (): void => controller.abort();
        signal.addEventListener('abort', stop, { once: true });
        const result = this.serve(host, identity, controller);
        this.runs.set(subagentRunId, { params: identity, controller, result });
        try {
          return await result;
        } finally {
          signal.removeEventListener('abort', stop);
          this.runs.delete(subagentRunId);
        }
      },
    };
  }
}
