import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProviderAuthStateMachine } from '@canopy/core-runtime/node/agent/provider-auth';
import type { SubagentExecutionWorker } from '@canopy/core-runtime/node/agent/turns';
import type {
  DelegationActorChildRuns,
  AgentRunnerAdapter,
  AgentRunRequest,
  DelegatedEventSink,
  DelegationParentContext,
  DelegationStopReceipt,
  NativeRunHandle,
  RunnerAvailability,
  ResolvedAgentRouteSnapshot,
  ResolvedDelegationRoute,
  DelegationWorkspaceCommand,
} from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readDesktopPreferencesRecord } from '@canopy/core-runtime/node/filesystem/directory-read-preferences';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { CoreChatTurnLaunchIntentSchema } from '@canopy/protocol/canopy-core';
import type {
  CanopyAgentCustodyMode,
  WorkerAgentSubagentRunResult,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_SUBAGENT_RUNNER,
  daemonServesSubagent,
  WorkerAgentDelegationRefSchema,
  type WorkerAgentDelegationRef,
} from '@canopy/protocol/canopy-core/worker/agent-subagent-dispatch';
import type {
  AgentDelegationError,
  AgentDelegationEvent,
  AgentDelegationResult,
  AgentDelegationSpawnRequest,
} from '@canopy/protocol/delegation';
import {
  normalizeManagedDelegationMode,
  type ManagedDelegationMode,
} from '@canopy/protocol/delegation/discovery';
import {
  evaluateManagedDelegationModelPolicy,
  managedDelegationBillingKind,
  managedDelegationModelPolicyRefusal,
  managedDelegationRouteKey,
  normalizeManagedDelegationModelPolicy,
  type ManagedDelegationModelPolicy,
} from '@canopy/protocol/delegation/model-policy';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { signedInAccountOf } from './chat-turn-expected-account';
import { namedAgentItem } from './delegate-agent-items';
import {
  isDelegateAgent,
  type DelegateAgent,
  type DelegateAgentOutcome,
} from './delegate-agents';
import type { DelegateCapabilityPicks } from './delegate-capability-picks';
import type { DaemonChildSessions } from './delegated-child-sessions';
import {
  continuedChildTask,
  continuedRouteRefusal,
  DAEMON_CHILD_CONTINUE_INNER,
  DAEMON_CHILD_CONTINUE_SETUP,
  DAEMON_CHILD_FEED,
  DAEMON_CHILD_NEEDS_TURN,
  DAEMON_CHILD_SESSION_GONE,
  DAEMON_CHILD_SESSION_UNREAD,
  daemonContinuesSetup,
  daemonChildAgentNotHeld,
  daemonChildBilling,
  daemonChildHarness,
  daemonChildRunner,
  daemonChildSignInRefusal,
  daemonChildUnknownCapability,
  DAEMON_CHILD_SIGNED_OUT,
  decideDaemonChild,
  type DaemonChildGrant,
  type DaemonChildHarness,
  type DaemonChildModel,
  type DaemonChildParent,
  type DaemonChildPayer,
  type DaemonChildSignIn,
} from './delegated-child-policy';
import {
  delegateLine,
  type DaemonChildStage,
  type DaemonChildTicket,
  type StagedDaemonChild,
} from './delegated-child-stage';

const PREFERENCES_FILE = 'preferences.json';
const DAEMON_SUBAGENT_ROUTE_KEY = managedDelegationRouteKey(
  DAEMON_SUBAGENT_RUNNER.harnessId,
  'account',
);
const DAEMON_SUBAGENT_RUNTIME_VERSION = 'daemon-native-1';

interface DelegationPolicy {
  readonly mode: ManagedDelegationMode;
  readonly modelPolicy: ManagedDelegationModelPolicy | undefined;
  readonly revision: string;
}

function refusal(
  code: AgentDelegationError['code'],
  message: string,
): { readonly ok: false; readonly error: AgentDelegationError } {
  return { ok: false, error: { code, message, retryable: false } };
}

const routeUnavailable = (): ReturnType<typeof refusal> =>
  refusal(
    'route_unavailable',
    'This delegate cannot run in the background service.',
  );

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function daemonDelegationPolicyStamp(
  dataRoot: string,
): Promise<string | undefined> {
  try {
    const info = await stat(join(dataRoot, PREFERENCES_FILE), { bigint: true });
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(
      ':',
    );
  } catch {
    return undefined;
  }
}

export async function readDaemonDelegationPolicy(
  dataRoot: string,
): Promise<DelegationPolicy | undefined> {
  let raw: string | undefined;
  try {
    raw = await readFile(join(dataRoot, PREFERENCES_FILE), 'utf8');
  } catch (error) {
    if (
      typeof error !== 'object' ||
      error === null ||
      !('code' in error) ||
      error.code !== 'ENOENT'
    )
      return undefined;
  }
  const record = raw === undefined ? {} : readDesktopPreferencesRecord(raw);
  if (!record) return undefined;
  const mode = normalizeManagedDelegationMode(record.managedDelegationMode);
  const modelPolicy = normalizeManagedDelegationModelPolicy(
    record.managedDelegationModelPolicy,
  );
  return { mode, modelPolicy, revision: digest([mode, modelPolicy ?? null]) };
}

export function daemonProviderAuthGeneration(
  auth: Pick<ProviderAuthStateMachine, 'snapshot' | 'signInSequence'>,
  provider: DaemonChildHarness,
): string | undefined {
  const snapshot = auth.snapshot();
  const state = snapshot.providers[provider];
  if (
    state.lastConfirmedStatus?.authenticated !== true ||
    state.confirmedFingerprint === null ||
    state.pendingFingerprint !== null
  )
    return undefined;
  return `${provider}-auth:${digest([
    snapshot.epoch,
    state.sessionChange?.revision ?? 0,
    state.confirmedFingerprint,
  ])}`;
}

export function daemonProviderAccountKey(
  auth: Pick<ProviderAuthStateMachine, 'snapshot'>,
  provider: DaemonChildHarness,
): string | undefined {
  return signedInAccountOf(
    provider,
    auth.snapshot().providers[provider].lastConfirmedStatus,
  );
}

export const daemonCodexAuthGeneration = (
  auth: Pick<ProviderAuthStateMachine, 'snapshot' | 'signInSequence'>,
): string | undefined => daemonProviderAuthGeneration(auth, 'codex');

type DelegatedEvent = AgentDelegationEvent['event'];

export function daemonChildEvents(
  subagentRunId: string,
  result: WorkerAgentSubagentRunResult,
): DelegatedEvent[] {
  const output = result.status === 'cancelled' ? undefined : result.output;
  const now = Date.now();
  const events: DelegatedEvent[] = [{ type: 'started' }];
  if (output?.items.length)
    events.push({
      type: 'transcript',
      items: output.items.map((item, index) => ({
        id: `${subagentRunId}:${index}`,
        sequence: index + 1,
        occurredAt: now,
        type: item.type,
        text: item.text,
      })),
      ...(output.truncated && { truncated: true }),
    });
  const finalText = output?.finalText ? { finalText: output.finalText } : {};
  events.push(
    result.status === 'failed'
      ? {
          type: 'terminal',
          status: 'failed',
          ...finalText,
          error: {
            code: 'runtime_error',
            message: result.error.message,
            retryable: false,
          },
        }
      : { type: 'terminal', status: result.status, ...finalText },
  );
  return events;
}

export interface DaemonDelegationChildRunsOptions {
  readonly agentCustody: CanopyAgentCustodyMode;
  readonly dataRoot: string;
  readonly subagents: SubagentExecutionWorker;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>
    | undefined;
  readonly holdsRun: (turnRunId: string) => boolean;
  readonly nativeTurn: (turnRunId: string) => string | undefined;
  readonly userTurn?: (turnRunId: string) => string | undefined;
  readonly providerAuth: Pick<
    ProviderAuthStateMachine,
    'snapshot' | 'signInSequence'
  >;
  readonly onError?: (error: unknown, context: string) => void;
  readonly children?: DaemonDelegatedChildPorts;
}

export interface DaemonDelegationParentTurn {
  readonly turnRunId: string;
  readonly messageId: string;
  readonly harness: DaemonChildHarness;
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly within?: StagedDaemonChild;
}

export interface DaemonDelegatedChildPorts {
  readonly stage: DaemonChildStage;
  readonly model: (modelId: string) => DaemonChildModel | undefined;
  readonly agent?: (
    turn: DaemonDelegationParentTurn,
    modelId: string,
    signal: AbortSignal,
    startedOn: string | undefined,
  ) => Promise<DelegateAgentOutcome>;
  readonly parent: (
    turn: DaemonDelegationParentTurn,
  ) => Promise<DaemonChildParent>;
  readonly signIn: (
    turn: DaemonDelegationParentTurn,
    provider: DaemonChildHarness,
  ) => Promise<DaemonChildSignIn>;
  readonly session?: DaemonChildSessions;
  readonly refusal?: (
    turn: DaemonDelegationParentTurn,
    grant: DaemonChildGrant,
    signal: AbortSignal,
  ) => Promise<AgentDelegationError | undefined>;
  readonly picks?: (
    turn: Pick<DaemonDelegationParentTurn, 'turnRunId' | 'within'>,
    task: AgentDelegationSpawnRequest,
    agent: DelegateAgent | undefined,
  ) => DelegateCapabilityPicks;
  readonly maxDepth?: DelegationActorChildRuns['maxDepth'];
  readonly handOff?: (
    turn: DaemonDelegationParentTurn,
    task: AgentDelegationSpawnRequest,
    harness: DaemonChildHarness,
    signal: AbortSignal,
  ) => Promise<AgentDelegationResult<void>> | undefined;
  readonly onAdmitted?: DelegationActorChildRuns['onAdmitted'];
  readonly deliverUpward?: DelegationActorChildRuns['deliverUpward'];
  readonly parentCwd?: (parent: DelegationParentContext) => string | undefined;
  readonly manageWorkspace?: (
    turnRunId: string,
    harness: DaemonChildHarness,
    command: DelegationWorkspaceCommand,
  ) => Promise<void>;
}

const CHILD_GONE_MS = 15_000;

async function parentTurn(
  options: DaemonDelegationChildRunsOptions,
  parent: DelegationParentContext,
): Promise<
  | (DaemonDelegationParentTurn & { readonly modelId: string | undefined })
  | undefined
> {
  const line = options.children
    ? delegateLine(options.children.stage, parent)
    : parent.depth === 0 && parent.parentDelegationId === undefined
      ? { root: parent }
      : undefined;
  const { root, within } = line ?? {};
  const harness = root && daemonChildHarness(root.harnessId);
  const repository = options.repository();
  if (
    !repository ||
    !root ||
    !harness ||
    (!options.children && harness !== DAEMON_SUBAGENT_RUNNER.harnessId) ||
    !parent.userMessageId ||
    !isValidId(parent.projectId) ||
    !isValidId(parent.worktreeId)
  )
    return undefined;
  const ledger = new ChatTurnLaunchAttemptsView(
    await repository.getTurnLaunchAttempts({
      projectId: parent.projectId,
      worktreeId: parent.worktreeId,
    }),
    0,
  );
  const accepted = ledger
    .toLedger()
    .records.filter(
      (row) => row.chatId === parent.chatId && row.state === 'accepted',
    );
  const [attempt] = accepted;
  if (
    accepted.length !== 1 ||
    !attempt?.claim ||
    attempt.messageId !== parent.userMessageId ||
    (within && within.turnRunId !== attempt.claim.turnRunId) ||
    !options.holdsRun(attempt.claim.turnRunId) ||
    (options.nativeTurn(attempt.claim.turnRunId) !== root.turnId &&
      options.userTurn?.(attempt.claim.turnRunId) !== root.turnId)
  )
    return undefined;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(attempt.intent);
  return intent.success
    ? {
        turnRunId: attempt.claim.turnRunId,
        messageId: attempt.messageId,
        harness,
        projectId: parent.projectId,
        worktreeId: parent.worktreeId,
        chatId: parent.chatId,
        ...(within && { within }),
        modelId: intent.data.model.selectedModelId ?? undefined,
      }
    : undefined;
}

const parentTurnModel = (
  options: DaemonDelegationChildRunsOptions,
  parent: DelegationParentContext,
): Promise<string | undefined> =>
  parentTurn(options, parent).then((turn) => turn?.modelId);

export const DAEMON_CHILD_ROUTE_LABEL: Readonly<
  Record<DaemonChildHarness, string>
> = {
  claude: 'Claude · Claude account',
  codex: 'Codex · ChatGPT account',
};

function childRoute(
  modelId: string,
  grant: DaemonChildGrant,
  payer: DaemonChildPayer['route'],
  policy: DelegationPolicy,
  authority: string,
  accountKey: string | undefined,
  agent: DelegateAgent | undefined,
): ResolvedDelegationRoute {
  const { harness, model } = grant;
  return {
    ...(accountKey !== undefined && { authAccountKey: accountKey }),
    selectedModelId: modelId,
    selectedModelLabel: agent?.name ?? model.label,
    runtimeModelId: model.runtimeModelId,
    runtimeModelLabel: model.label,
    ...(agent && { agentOverlay: agent.overlay }),
    ...daemonChildRunner(harness),
    runtimeVersion: DAEMON_SUBAGENT_RUNTIME_VERSION,
    modelSource: `${harness}-managed`,
    providerType: harness,
    assignmentRevision: authority,
    ...daemonChildBilling(payer),
    capabilities: [
      'read',
      'search',
      'write',
      'resume',
      'follow_up',
      'worktree',
      'progress',
      'usage',
      'cancel',
      'foreground',
      'background',
    ],
    supportedThinkingLevels: grant.supportedThinkingLevels,
    ...(grant.thinkingLevel && { effectiveThinkingLevel: grant.thinkingLevel }),
    capabilitySnapshotHash: digest(['daemon-child', harness, modelId]),
    capabilityGeneration: 1,
    policyRevision: policy.revision,
  };
}

function daemonRoute(
  modelId: string,
  policy: DelegationPolicy,
  authGeneration: string,
): ResolvedDelegationRoute {
  return {
    selectedModelId: modelId,
    runtimeModelId: modelId,
    harnessId: DAEMON_SUBAGENT_RUNNER.harnessId,
    runtimeKind: DAEMON_SUBAGENT_RUNNER.runtimeKind,
    runnerRegistrationId: DAEMON_SUBAGENT_RUNNER.runnerRegistrationId,
    runtimeVersion: DAEMON_SUBAGENT_RUNTIME_VERSION,
    adapterVersion: DAEMON_SUBAGENT_RUNNER.adapterVersion,
    modelSource: 'native',
    providerType: DAEMON_SUBAGENT_RUNNER.providerType,
    assignmentRevision: authGeneration,
    billingAuthority: 'native',
    aiCreditsRouted: false,
    capabilities: ['read'],
    supportedThinkingLevels: [],
    capabilitySnapshotHash: digest(['daemon-subagent', modelId]),
    capabilityGeneration: 1,
    policyRevision: policy.revision,
  };
}

function policyRefusal(
  policy: DelegationPolicy,
  modelId: string,
  route: { readonly key: string; readonly label: string } = {
    key: DAEMON_SUBAGENT_ROUTE_KEY,
    label: DAEMON_CHILD_ROUTE_LABEL.codex,
  },
): ReturnType<typeof refusal> | undefined {
  if (policy.mode === 'off')
    return refusal('policy_blocked', 'Subagents are turned off.');
  const decision = evaluateManagedDelegationModelPolicy(
    policy.modelPolicy,
    modelId,
    route.key,
  );
  return decision.allowed
    ? undefined
    : refusal(
        'policy_blocked',
        managedDelegationModelPolicyRefusal(
          decision.reason,
          modelId,
          route.label,
        ),
      );
}

interface StartedChild {
  readonly ticket?: DaemonChildTicket;
  readonly params: {
    readonly subagentRunId: string;
    readonly delegationId: string;
    readonly runGeneration: number;
    readonly harnessId: string;
    readonly scope: {
      readonly workspaceId: string;
      readonly worktreeId: string;
      readonly chatId: string;
    };
    readonly delegationRef: WorkerAgentDelegationRef;
  };
}

function createDaemonChildRunner(
  options: DaemonDelegationChildRunsOptions,
  harness: DaemonChildHarness = DAEMON_SUBAGENT_RUNNER.harnessId,
): AgentRunnerAdapter {
  const { children } = options;
  const runner = daemonChildRunner(harness);
  const started = new Map<string, StartedChild>();
  const deliver = async (
    request: AgentRunRequest,
    sink: DelegatedEventSink,
    events: readonly DelegatedEvent[],
    after = 0,
  ): Promise<void> => {
    let sequence = after;
    for (const event of events)
      await sink({
        delegationId: request.delegationId,
        runGeneration: request.runGeneration,
        sequence: ++sequence,
        occurredAt: Date.now(),
        event,
      });
  };
  return {
    harnessId: runner.harnessId,
    runtimeKind: runner.runtimeKind,
    adapterVersion: runner.adapterVersion,
    canRun: (route): Promise<RunnerAvailability> =>
      Promise.resolve(
        route.runnerRegistrationId === runner.runnerRegistrationId &&
          route.runtimeVersion === DAEMON_SUBAGENT_RUNTIME_VERSION
          ? { available: true }
          : { available: false, error: routeUnavailable().error },
      ),
    start: async (request, sink): Promise<NativeRunHandle> => {
      const { parent, route } = request;
      const turn = children && (await parentTurn(options, parent));
      if (children && !turn) throw new Error(routeUnavailable().error.message);
      const subagentRunId = randomUUID();
      const params: StartedChild['params'] = {
        subagentRunId,
        delegationId: request.delegationId,
        runGeneration: request.runGeneration,
        harnessId: route.harnessId,
        scope: {
          workspaceId: parent.projectId,
          worktreeId: parent.worktreeId,
          chatId: parent.chatId,
        },
        delegationRef: WorkerAgentDelegationRefSchema.parse({
          runtimeGeneration: parent.runtimeGeneration,
          launchKey: request.launchKey,
          toolCallId: parent.toolCallId,
          depth: parent.depth,
          parentTurnId: parent.depth === 0 ? parent.userMessageId : null,
          parentDelegationId: parent.parentDelegationId ?? null,
          parentRunGeneration: parent.parentRunGeneration ?? null,
        }),
      };
      const ticket =
        turn &&
        children?.stage.stage(subagentRunId, {
          request,
          sink,
          turnRunId: turn.turnRunId,
        });
      started.set(subagentRunId, { params, ...(ticket && { ticket }) });
      void options.subagents
        .run(params, request.signal)
        .then(
          (result) => daemonChildEvents(subagentRunId, result),
          (error: unknown): DelegatedEvent[] => {
            options.onError?.(error, 'delegated child run');
            return [
              {
                type: 'terminal',
                status: 'failed',
                error: {
                  code: 'route_unavailable',
                  message:
                    'The background service could not start this delegate.',
                  retryable: false,
                },
              },
            ];
          },
        )
        .then(async (events) => {
          if (!ticket) return deliver(request, sink, events);
          children?.stage.discard(subagentRunId);
          await ticket.stopped(CHILD_GONE_MS);
          const last = events.slice(-1);
          if (!ticket.ended() && last.length > 0)
            await deliver(request, sink, last, ticket.lastSequence());
        })
        .catch((error: unknown) =>
          options.onError?.(error, 'delegated child terminal delivery'),
        );
      return { runId: subagentRunId };
    },
    stop: async (native): Promise<DelegationStopReceipt> => {
      const child = started.get(native.runId);
      if (!child) return { stopped: true };
      try {
        await options.subagents.run(
          { ...child.params, cancel: true },
          new AbortController().signal,
        );
        return child.ticket
          ? await child.ticket.stopped(CHILD_GONE_MS)
          : { stopped: true };
      } catch (error) {
        options.onError?.(error, 'delegated child stop');
        return {
          stopped: false,
          error: {
            code: 'launch_uncertain',
            message: 'The background service did not confirm the stop.',
            retryable: false,
          },
        };
      }
    },
    ...(children && {
      steer: (
        native,
        message,
      ): ReturnType<NonNullable<AgentRunnerAdapter['steer']>> =>
        started.get(native.runId)?.ticket?.steer(message) ??
        Promise.resolve({
          kind: 'rejected',
          attemptId: message.attemptId,
          reason: 'The delegated turn is no longer active',
          fallback: 'ordinary',
        }),
    }),
    close: (native): Promise<void> => {
      started.delete(native.runId);
      return Promise.resolve();
    },
  };
}

function widerChildRuns(
  options: DaemonDelegationChildRunsOptions,
  children: DaemonDelegatedChildPorts,
  readPolicy: () => Promise<DelegationPolicy | undefined>,
): DelegationActorChildRuns {
  const resolve = async (
    parent: DelegationParentContext,
    task: AgentDelegationSpawnRequest,
    signal: AbortSignal,
    saved?: ResolvedAgentRouteSnapshot,
    startedOn = saved?.runtimeModelId,
    admitting = false,
  ): Promise<AgentDelegationResult<ResolvedDelegationRoute>> => {
    const policy = await readPolicy();
    if (!policy || signal.aborted) return routeUnavailable();
    if (policy.mode === 'off')
      return refusal('policy_blocked', 'Subagents are turned off.');
    const turn = await parentTurn(options, parent);
    if (!turn)
      return saved
        ? refusal('parent_unavailable', DAEMON_CHILD_NEEDS_TURN)
        : routeUnavailable();
    const facts = await children.parent(turn);
    const named = isDelegateAgent(task.modelId)
      ? await children.agent?.(turn, task.modelId, signal, startedOn)
      : undefined;
    if (named && !named.ok) return named;
    const agent = named?.value;
    const decision = decideDaemonChild({
      parent: facts,
      task,
      model: agent?.model ?? children.model(task.modelId),
    });
    if (!decision.ok) return decision;
    const { harness, model, route: payer } = decision.value;
    const blocked = policyRefusal(policy, model.runtimeModelId, {
      key: managedDelegationRouteKey(
        harness,
        managedDelegationBillingKind(
          daemonChildBilling(payer).billingAuthority,
        ),
      ),
      label: DAEMON_CHILD_ROUTE_LABEL[harness],
    });
    if (blocked) return blocked;
    const unsigned = await daemonChildSignInRefusal(
      facts.payer,
      harness,
      (provider) => children.signIn(turn, provider),
    );
    if (unsigned) return { ok: false, error: unsigned };
    const denied = await children.refusal?.(turn, decision.value, signal);
    if (denied) return { ok: false, error: denied };
    const picks = children.picks?.(turn, task, agent);
    if (picks?.ok === false)
      return refusal(
        'capability_unavailable',
        'unknown' in picks
          ? daemonChildUnknownCapability(picks.unknown)
          : daemonChildAgentNotHeld(agent?.name ?? '', picks.notHeld),
      );
    const extras = agent?.own?.items.extras ?? [];
    if (agent && extras.length > 0 && turn.within)
      return refusal(
        'capability_unavailable',
        daemonChildAgentNotHeld(agent.name, extras.map(namedAgentItem)),
      );
    if (admitting && task.taskIds?.length) {
      const handed = await children.handOff?.(turn, task, harness, signal);
      if (!handed) return refusal('capability_unavailable', DAEMON_CHILD_FEED);
      if (!handed.ok) return handed;
    }
    const authority =
      payer === 'native'
        ? daemonProviderAuthGeneration(options.providerAuth, harness)
        : `lease:${turn.turnRunId}:${payer}`;
    if (!authority) return refusal('auth_required', DAEMON_CHILD_SIGNED_OUT);
    const route = childRoute(
      task.modelId,
      decision.value,
      payer,
      policy,
      authority,
      payer === 'native'
        ? daemonProviderAccountKey(options.providerAuth, harness)
        : digest(['lease', authority]),
      agent,
    );
    const changed = saved && continuedRouteRefusal(saved, route);
    if (changed) return { ok: false, error: changed };
    return signal.aborted
      ? routeUnavailable()
      : {
          ok: true,
          value: picks ? { ...route, capabilityGrant: picks.grant } : route,
        };
  };
  const failed = (error: unknown): ReturnType<typeof refusal> => {
    options.onError?.(error, 'delegated child route');
    return routeUnavailable();
  };
  return {
    runners: (['claude', 'codex'] as const).map((harness) => ({
      apiVersion: 1,
      registrationId: daemonChildRunner(harness).runnerRegistrationId,
      adapter: createDaemonChildRunner(options, harness),
    })),
    ...(children.parentCwd && { parentCwd: children.parentCwd }),
    ...(children.maxDepth && { maxDepth: children.maxDepth }),
    ...(children.onAdmitted && { onAdmitted: children.onAdmitted }),
    ...(children.deliverUpward && { deliverUpward: children.deliverUpward }),
    manageWorkspace: async (command): Promise<void> => {
      const turn = await parentTurn(options, command.parent);
      if (!turn || !children.manageWorkspace)
        throw new Error('Isolated workspace ownership is unavailable');
      await children.manageWorkspace(turn.turnRunId, turn.harness, command);
    },
    admissionOpen: (): boolean => true,
    preflight: async (
      parent,
      task,
      signal,
    ): Promise<AgentDelegationResult<void>> => {
      if (
        !task.taskIds?.length &&
        !task.capabilities?.length &&
        !isDelegateAgent(task.modelId)
      )
        return { ok: true, value: undefined };
      const now = await resolve(
        parent,
        { ...task, executionMode: 'background' },
        signal,
        undefined,
        undefined,
        true,
      ).catch(failed);
      return now.ok ? { ok: true, value: undefined } : now;
    },
    resolveRoute: (parent, task, signal, saved) =>
      (saved
        ? resolve(parent, continuedChildTask(task), signal, saved)
        : resolve(parent, task, signal)
      ).catch(failed),
    checkContinuation: async (
      parent,
      target,
    ): Promise<AgentDelegationResult<void>> => {
      if (
        target.startedByDelegate &&
        (target.parentDelegationId === undefined ||
          target.parentDelegationId !== parent.parentDelegationId)
      )
        return refusal('capability_unavailable', DAEMON_CHILD_CONTINUE_INNER);
      if (!daemonContinuesSetup(target))
        return refusal('capability_unavailable', DAEMON_CHILD_CONTINUE_SETUP);
      const { route: saved, task, resumeSessionId, cwd } = target;
      const now = await resolve(
        parent,
        continuedChildTask(task),
        new AbortController().signal,
        saved,
      ).catch(failed);
      if (!now.ok) return now;
      const harness = daemonChildHarness(now.value.harnessId);
      if (!harness) return routeUnavailable();
      try {
        const kept = await children.session?.(
          harness,
          resumeSessionId,
          cwd,
          (await parentTurn(options, parent))?.turnRunId,
        );
        return kept === true
          ? { ok: true, value: undefined }
          : refusal('capability_unavailable', DAEMON_CHILD_SESSION_GONE);
      } catch (error) {
        options.onError?.(error, 'delegated child session');
        return {
          ok: false,
          error: {
            code: 'runtime_error',
            message: DAEMON_CHILD_SESSION_UNREAD,
            retryable: true,
          },
        };
      }
    },
    authorize: async (
      parent,
      route,
      signal,
    ): Promise<AgentDelegationResult<void>> => {
      const now = await resolve(
        parent,
        {
          modelId: route.selectedModelId,
          description: 'authorize',
          prompt: 'authorize',
          executionMode: 'background',
          contextPolicy: 'task_only',
          isolation: 'shared_worktree',
        },
        signal,
        undefined,
        route.runtimeModelId,
      ).catch(failed);
      if (!now.ok) return now;
      const { value } = now;
      return value.harnessId === route.harnessId &&
        value.runtimeModelId === route.runtimeModelId &&
        value.agentOverlay?.artifact.artifactId ===
          route.agentOverlay?.artifact.artifactId &&
        value.runnerRegistrationId === route.runnerRegistrationId &&
        value.runtimeVersion === route.runtimeVersion &&
        value.billingAuthority === route.billingAuthority &&
        value.authAccountKey === route.authAccountKey &&
        value.assignmentRevision === route.assignmentRevision &&
        value.policyRevision === route.policyRevision
        ? { ok: true, value: undefined }
        : routeUnavailable();
    },
  };
}

export function createDaemonDelegationChildRuns(
  options: DaemonDelegationChildRunsOptions,
): DelegationActorChildRuns {
  if (options.agentCustody === 'daemon')
    return {
      runners: [],
      admissionOpen: () => true,
      resolveRoute: () => Promise.resolve(routeUnavailable()),
      authorize: () => Promise.resolve(routeUnavailable()),
      checkContinuation: () => Promise.resolve(routeUnavailable()),
    };
  const readPolicy = (): Promise<DelegationPolicy | undefined> =>
    readDaemonDelegationPolicy(options.dataRoot);
  if (options.children)
    return widerChildRuns(options, options.children, readPolicy);
  return {
    runners: [
      {
        apiVersion: 1,
        registrationId: DAEMON_SUBAGENT_RUNNER.runnerRegistrationId,
        adapter: createDaemonChildRunner(options),
      },
    ],
    admissionOpen: (): boolean => true,
    checkContinuation: (): Promise<AgentDelegationResult<void>> =>
      Promise.resolve(routeUnavailable()),
    resolveRoute: async (
      parent: DelegationParentContext,
      task: AgentDelegationSpawnRequest,
      signal: AbortSignal,
      retainedRoute?: ResolvedAgentRouteSnapshot,
    ): Promise<AgentDelegationResult<ResolvedDelegationRoute>> => {
      if (retainedRoute || signal.aborted) return routeUnavailable();
      if (task.thinkingLevel !== undefined || task.fastMode === true)
        return refusal(
          'capability_unavailable',
          'This delegate option is not available in the background service.',
        );
      const policy = await readPolicy();
      if (!policy) return routeUnavailable();
      const blocked = policyRefusal(policy, task.modelId);
      if (blocked) return blocked;
      const authGeneration = daemonCodexAuthGeneration(options.providerAuth);
      if (!authGeneration) return routeUnavailable();
      const parentModel = await parentTurnModel(options, parent).catch(
        (error: unknown) => {
          options.onError?.(error, 'delegated child route');
          return undefined;
        },
      );
      if (!parentModel || parentModel !== task.modelId || signal.aborted)
        return routeUnavailable();
      const route = daemonRoute(task.modelId, policy, authGeneration);
      if (!daemonServesSubagent({ route, task, parent }, parentModel))
        return routeUnavailable();
      return { ok: true, value: route };
    },
    authorize: async (
      parent: DelegationParentContext,
      route: ResolvedAgentRouteSnapshot,
      signal: AbortSignal,
    ): Promise<AgentDelegationResult<void>> => {
      if (
        signal.aborted ||
        route.runnerRegistrationId !==
          DAEMON_SUBAGENT_RUNNER.runnerRegistrationId ||
        route.runtimeVersion !== DAEMON_SUBAGENT_RUNTIME_VERSION
      )
        return routeUnavailable();
      const policy = await readPolicy();
      if (!policy || policy.revision !== route.policyRevision)
        return routeUnavailable();
      const blocked = policyRefusal(policy, route.selectedModelId);
      if (blocked) return blocked;
      if (
        daemonCodexAuthGeneration(options.providerAuth) !==
        route.assignmentRevision
      )
        return routeUnavailable();
      const parentModel = await parentTurnModel(options, parent).catch(
        (error: unknown) => {
          options.onError?.(error, 'delegated child authorize');
          return undefined;
        },
      );
      if (parentModel !== route.selectedModelId || signal.aborted)
        return routeUnavailable();
      return { ok: true, value: undefined };
    },
  };
}
