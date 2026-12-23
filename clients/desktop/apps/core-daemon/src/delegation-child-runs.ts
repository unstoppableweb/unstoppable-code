/**
 * CAN-9909 B4: the child runs of the daemon's delegation broker actors. A
 * delegate request to a daemon-hosted chat's broker resolves only the route
 * the daemon serves (`daemonServesSubagent`: a fresh, native, read-only Codex
 * child at depth 0 in the parent's shared worktree, on the parent turn's own
 * model), and its runner starts the child through the admission-wrapped
 * subagent worker (`DaemonSubagentAdmissions`), so the child runs, and ends
 * with its parent turn run, inside the daemon.
 *
 * Fail closed: every policy fact comes from daemon-owned state, read afresh
 * on each route resolution and authorization. The managed delegation mode and
 * allowed-models policy are read from the daemon's preferences file (an
 * unreadable file refuses); the Codex auth generation is the daemon's provider
 * auth state machine (no confirmed sign-in, or a pending account change,
 * refuses). Anything the daemon cannot decide here is refused, never admitted
 * on Electron main's behalf.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
  managedDelegationModelPolicyRefusal,
  managedDelegationRouteKey,
  normalizeManagedDelegationModelPolicy,
  type ManagedDelegationModelPolicy,
} from '@canopy/protocol/delegation/model-policy';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';

const PREFERENCES_FILE = 'preferences.json';
/** The only route key a daemon child runs on: Codex on the user's own account. */
const DAEMON_SUBAGENT_ROUTE_KEY = managedDelegationRouteKey(
  DAEMON_SUBAGENT_RUNNER.harnessId,
  'account',
);
const DAEMON_SUBAGENT_RUNTIME_VERSION = 'daemon-native-1';

interface DelegationPolicy {
  readonly mode: ManagedDelegationMode;
  readonly modelPolicy: ManagedDelegationModelPolicy | undefined;
  /** Changes with either fact, so a route captured before a change is refused. */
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

/** The policy as the daemon's preferences file holds it; undefined when unreadable. */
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
  // Absent means off, as preferences default it.
  const mode = normalizeManagedDelegationMode(record.managedDelegationMode);
  const modelPolicy = normalizeManagedDelegationModelPolicy(
    record.managedDelegationModelPolicy,
  );
  return { mode, modelPolicy, revision: digest([mode, modelPolicy ?? null]) };
}

/** The daemon's Codex auth generation; undefined unless a sign-in is confirmed and settled. */
export function daemonCodexAuthGeneration(
  auth: Pick<ProviderAuthStateMachine, 'snapshot' | 'signInSequence'>,
): string | undefined {
  const snapshot = auth.snapshot();
  const codex = snapshot.providers.codex;
  if (
    codex.lastConfirmedStatus?.authenticated !== true ||
    codex.confirmedFingerprint === null ||
    codex.pendingFingerprint !== null
  )
    return undefined;
  return `codex-auth:${digest([
    snapshot.epoch,
    auth.signInSequence('codex'),
    codex.confirmedFingerprint,
  ])}`;
}

type DelegatedEvent = AgentDelegationEvent['event'];

/**
 * The broker's view of a daemon child once its result is in: started, its
 * answer, then its terminal. The broker records a transcript only for a
 * running generation, and only `started` makes it running; the journal entry
 * stays `starting` until then, which is what the admission redeems.
 */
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
  /** The admission-wrapped subagent worker: it redeems the journal entry and supervises the child. */
  readonly subagents: SubagentExecutionWorker;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getTurnLaunchAttempts'>
    | undefined;
  /** Whether the chat turn hand-offs still hold this parent turn run. */
  readonly holdsRun: (turnRunId: string) => boolean;
  readonly nativeTurn: (turnRunId: string) => string | undefined;
  readonly providerAuth: Pick<
    ProviderAuthStateMachine,
    'snapshot' | 'signInSequence'
  >;
  readonly onError?: (error: unknown, context: string) => void;
}

/** The live, accepted parent turn's model, or undefined when the parent is not served here. */
async function parentTurnModel(
  options: DaemonDelegationChildRunsOptions,
  parent: DelegationParentContext,
): Promise<string | undefined> {
  const repository = options.repository();
  if (
    !repository ||
    parent.depth !== 0 ||
    parent.parentDelegationId !== undefined ||
    parent.harnessId !== DAEMON_SUBAGENT_RUNNER.harnessId ||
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
    !options.holdsRun(attempt.claim.turnRunId) ||
    options.nativeTurn(attempt.claim.turnRunId) !== parent.turnId
  )
    return undefined;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(attempt.intent);
  return intent.success
    ? (intent.data.model.selectedModelId ?? undefined)
    : undefined;
}

/** The one route a daemon child runs on; never an overlay, credential or hosted route. */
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
): ReturnType<typeof refusal> | undefined {
  if (policy.mode === 'off')
    return refusal('policy_blocked', 'Subagents are turned off.');
  const decision = evaluateManagedDelegationModelPolicy(
    policy.modelPolicy,
    modelId,
    DAEMON_SUBAGENT_ROUTE_KEY,
  );
  return decision.allowed
    ? undefined
    : refusal(
        'policy_blocked',
        managedDelegationModelPolicyRefusal(
          decision.reason,
          modelId,
          'Codex · ChatGPT account',
        ),
      );
}

interface StartedChild {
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
): AgentRunnerAdapter {
  const started = new Map<string, StartedChild>();
  const deliver = async (
    request: AgentRunRequest,
    sink: DelegatedEventSink,
    events: readonly DelegatedEvent[],
  ): Promise<void> => {
    let sequence = 0;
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
    harnessId: DAEMON_SUBAGENT_RUNNER.harnessId,
    runtimeKind: DAEMON_SUBAGENT_RUNNER.runtimeKind,
    adapterVersion: DAEMON_SUBAGENT_RUNNER.adapterVersion,
    canRun: (route): Promise<RunnerAvailability> =>
      Promise.resolve(
        route.runnerRegistrationId ===
          DAEMON_SUBAGENT_RUNNER.runnerRegistrationId &&
          route.runtimeVersion === DAEMON_SUBAGENT_RUNTIME_VERSION
          ? { available: true }
          : { available: false, error: routeUnavailable().error },
      ),
    start: (request, sink): Promise<NativeRunHandle> => {
      const { parent, route } = request;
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
      started.set(subagentRunId, { params });
      // The admission owns the child from here; only its result moves this
      // generation (started, answer, terminal).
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
        .then((events) => deliver(request, sink, events))
        .catch((error: unknown) =>
          options.onError?.(error, 'delegated child terminal delivery'),
        );
      return Promise.resolve({ runId: subagentRunId });
    },
    stop: async (native): Promise<DelegationStopReceipt> => {
      const child = started.get(native.runId);
      if (!child) return { stopped: true };
      try {
        // Any answer means the child no longer runs.
        await options.subagents.run(
          { ...child.params, cancel: true },
          new AbortController().signal,
        );
        return { stopped: true };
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
    close: (native): Promise<void> => {
      started.delete(native.runId);
      return Promise.resolve();
    },
  };
}

/** The broker ports a daemon actor admits children through. */
export function createDaemonDelegationChildRuns(
  options: DaemonDelegationChildRunsOptions,
): DelegationActorChildRuns {
  // No runner, even for a retained route. Let the broker report the
  // route refusal to the caller without consulting the signed-in account.
  if (options.agentCustody === 'daemon')
    return {
      runners: [],
      admissionOpen: () => true,
      resolveRoute: () => Promise.resolve(routeUnavailable()),
      authorize: () => Promise.resolve(routeUnavailable()),
    };
  const readPolicy = (): Promise<DelegationPolicy | undefined> =>
    readDaemonDelegationPolicy(options.dataRoot);
  return {
    runners: [
      {
        apiVersion: 1,
        registrationId: DAEMON_SUBAGENT_RUNNER.runnerRegistrationId,
        adapter: createDaemonChildRunner(options),
      },
    ],
    // Open once attached: no synchronous policy fact is cached here, so a
    // past "off" or unreadable read never outlives the request it refused.
    // The policy gate is resolveRoute and authorize, which read the policy
    // afresh on every call and refuse "off"; the actor still closes this
    // fence while it is unattached or its scope is closing.
    admissionOpen: (): boolean => true,
    resolveRoute: async (
      parent: DelegationParentContext,
      task: AgentDelegationSpawnRequest,
      signal: AbortSignal,
      retainedRoute?: ResolvedAgentRouteSnapshot,
    ): Promise<AgentDelegationResult<ResolvedDelegationRoute>> => {
      // Follow-ups, resumes and continuations are not served here.
      if (retainedRoute || signal.aborted) return routeUnavailable();
      // Neither has a daemon-owned capability fact yet.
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
      // A sign-out or account change since the route was captured.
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
