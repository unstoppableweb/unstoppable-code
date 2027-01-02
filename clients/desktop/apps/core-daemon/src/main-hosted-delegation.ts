import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import type { CoreDelegationTurnSpawn } from '@canopy/core-runtime/node/agent/delegation-control';
import { DELEGATION_ADMISSION_UNCERTAIN } from '@canopy/core-runtime/node/chat/delegation/parent';
import type { CoreDelegationTurnReads } from '@canopy/core-runtime/node/chat/delegation/reads';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS,
  CoreChatTurnLaunchIntentSchema,
  managedDelegationErrorPayload,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import type { DelegationModelDiscovery } from '@canopy/protocol/delegation/discovery';
import type { DaemonChatTurnApprovalAuthority } from './agent-turn-approval-authority';
import { ChatTurnLaunchAttemptsView } from './chat-host-ports';
import { isCoworkRoot } from './chat-turn-instructions';
import type {
  DaemonChatMainHosted,
  HeldMainHostedTurn,
} from './chat-turn-main-hosted';
import {
  daemonParentToolNames,
  type DaemonDelegationParents,
} from './daemon-parent-delegation';
import type { MainHostedParentGrant } from './delegated-child-payment';
import {
  DAEMON_CHILD_OTHER_ACCOUNT,
  type DaemonChildHarness,
  type DaemonParentTurn,
} from './delegated-child-policy';

const PARENT = 'claude';

const SnapshotSchema =
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS['core.managedDelegation.get']
    .result;
const OutputSchema =
  CORE_MANAGED_DELEGATION_QUERY_DEFINITIONS[
    'core.managedDelegation.output.read'
  ].result;
const ErrorSchema = SnapshotSchema.shape.error.unwrap();

const OPERATION_META = new Set(['scope', 'chatId', '_meta']);

type SpawnParams = Parameters<CoreDelegationTurnSpawn>[0];
type ChatParams = Pick<SpawnParams, 'scope' | 'chatId'>;

export interface MainHostedParentSignIn {
  readonly pays: boolean;
  readonly defaultProfile: boolean;
  readonly unread?: true;
}

export interface MainHostedDelegationOptions {
  readonly toolsNamespace: string;
  readonly repository: () =>
    | Pick<ChatStateV2Repository, 'getState' | 'getTurnLaunchAttempts'>
    | undefined;
  readonly parents: () =>
    | Pick<DaemonDelegationParents, 'open' | 'call' | 'close'>
    | undefined;
  readonly authority: () => Pick<
    DaemonChatTurnApprovalAuthority,
    'revision' | 'parentDelegation'
  >;
  readonly signIn: (
    scope: WorkerAgentTurnScope,
    provider: DaemonChildHarness,
    model: string,
    messageId: string,
  ) => Promise<MainHostedParentSignIn>;
  readonly models: () => Promise<DelegationModelDiscovery>;
  readonly modelHarness: (modelId: string) => DaemonChildHarness | undefined;
}

type HostedTab = Exclude<
  Awaited<
    ReturnType<ChatStateV2Repository['getState']>
  >['tabsFile']['tabs'][number],
  { readonly kind: 'file' }
>;

type HostedRuns = Pick<
  DaemonChatMainHosted,
  'runningIn' | 'holdsRun' | 'onRunEnding'
>;

interface HostedParent {
  readonly run: HeldMainHostedTurn;
  readonly turn: DaemonParentTurn & {
    readonly model: string;
    readonly launch: NonNullable<DaemonParentTurn['launch']>;
  };
  readonly signIn: MainHostedParentSignIn;
  readonly revision: number;
}

export interface MainHostedDelegation {
  attach(runs: HostedRuns): void;
  readonly turnSpawn: CoreDelegationTurnSpawn;
  readonly turnReads: CoreDelegationTurnReads;
  holdsRun(turnRunId: string): boolean;
  liveRun(scope: WorkerAgentTurnScope): string | undefined;
  hasRoot(cwdRootId: string): boolean;
  admittedRevision(turnRunId: string): number | null;
  runningMode(turnRunId: string): unknown;
  planning(scope: WorkerAgentTurnScope): Promise<boolean>;
  grant(turnRunId: string): MainHostedParentGrant | undefined;
  payerUnread(turnRunId: string): boolean;
}

function delegationError(
  error: AgentDelegationError,
  kind: 'query' | 'instruction',
): CanopyOperationError {
  return new CanopyOperationError(managedDelegationErrorPayload(error, kind));
}

export function claudeSpawnArguments(
  task: Omit<SpawnParams, 'scope' | 'chatId' | '_meta'>,
): Record<string, unknown> {
  const given = {
    model: task.modelId,
    description: task.description,
    prompt: task.prompt,
    name: task.name,
    isolation: task.isolation,
    permissions: task.permissions,
    thinking_level: task.thinkingLevel,
    fast_mode: task.fastMode,
    allow_nested_delegation: task.allowNestedDelegation,
    inherit_capabilities: task.inheritCapabilities,
    capabilities: task.capabilities,
    allow_capability_discovery: task.allowCapabilityDiscovery,
    if_busy: task.ifBusy,
    taskIds: task.taskIds,
  };
  return Object.fromEntries(
    Object.entries(given).filter(([, value]) => value !== undefined),
  );
}

function answerOf(
  text: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: AgentDelegationError } {
  const refusal: { readonly ok: false; readonly error: AgentDelegationError } =
    {
      ok: false,
      error:
        text === DELEGATION_ADMISSION_UNCERTAIN
          ? { code: 'launch_uncertain', message: text, retryable: true }
          : { code: 'policy_blocked', message: text, retryable: false },
    };
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return refusal;
  }
  if (Reflect.get(Object(answer), 'ok') === true)
    return { ok: true, value: Reflect.get(Object(answer), 'value') };
  const error = ErrorSchema.safeParse(Reflect.get(Object(answer), 'error'));
  return error.success ? { ok: false, error: error.data } : refusal;
}

export function createMainHostedDelegation(
  options: MainHostedDelegationOptions,
): MainHostedDelegation {
  const names = daemonParentToolNames(options.toolsNamespace, PARENT);
  const opened = new Map<string, HostedParent>();
  const opening = new Map<string, Promise<HostedParent | undefined>>();
  let runs: HostedRuns | undefined;

  const scopeOf = ({ scope, chatId }: ChatParams): WorkerAgentTurnScope => ({
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    chatId,
  });
  const runOf = (
    { scope, chatId }: ChatParams,
    { caller, lease }: CanopyHandlerContext,
  ): HeldMainHostedTurn | undefined =>
    lease && caller.interfaceKind === 'desktop'
      ? runs?.runningIn(
          {
            scope: {
              projectId: scope.workspaceId,
              worktreeId: scope.worktreeId,
            },
            chatId,
          },
          lease.leaseId,
        )
      : undefined;
  const heldRun = (turnRunId: string): HostedParent | undefined =>
    runs?.holdsRun(turnRunId) === true ? opened.get(turnRunId) : undefined;
  const parentIn = ({
    workspaceId,
    worktreeId,
    chatId,
  }: WorkerAgentTurnScope): HostedParent | undefined =>
    [...opened.values()].find(
      ({ run, turn: { scope } }) =>
        scope.workspaceId === workspaceId &&
        scope.worktreeId === worktreeId &&
        scope.chatId === chatId &&
        heldRun(run.turnRunId) !== undefined,
    );
  const tabOf = async ({
    workspaceId: projectId,
    worktreeId,
    chatId,
  }: WorkerAgentTurnScope): Promise<HostedTab | undefined> => {
    const state = await options
      .repository()
      ?.getState({ projectId, worktreeId }, { chatIds: [chatId] });
    const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
    return tab && tab.kind !== 'file' ? tab : undefined;
  };

  const turnOf = async (
    run: HeldMainHostedTurn,
    scope: WorkerAgentTurnScope,
  ): Promise<HostedParent | undefined> => {
    const repository = options.repository();
    const authority = options.authority();
    const revision = authority.revision(scope);
    if (!repository || !authority.parentDelegation || revision === null)
      return undefined;
    const [tab, attempts] = await Promise.all([
      tabOf(scope),
      repository.getTurnLaunchAttempts(run.scope),
    ]);
    const record = new ChatTurnLaunchAttemptsView(attempts, 0).find(
      run.attemptRef,
    );
    const parsed = CoreChatTurnLaunchIntentSchema.safeParse(record?.intent);
    const message = tab?.messages.find(({ id }) => id === run.messageId);
    if (
      !tab ||
      !parsed.success ||
      record?.claim?.turnRunId !== run.turnRunId ||
      tab.providerType !== PARENT ||
      (tab.executionHarness !== undefined && tab.executionHarness !== PARENT)
    )
      return undefined;
    const intent = parsed.data;
    const model = intent.model.selectedModelId ?? tab.model;
    if (
      !model ||
      message?.voiceHandoff === true ||
      message?.inputMode === 'voice' ||
      intent.inputMode === 'voice' ||
      isCoworkRoot(scope.workspaceId, intent.cwdRootId) ||
      (tab.executionContext != null && tab.executionContext !== 'personal')
    )
      return undefined;
    const [delegation, signIn] = await Promise.all([
      authority.parentDelegation({
        scope,
        harness: PARENT,
        approvalMode: intent.approval.mode,
        sessionRules: tab.sessionApprovalRules,
      }),
      options.signIn(scope, PARENT, model, run.messageId),
    ]);
    if (!delegation) return undefined;
    return {
      run,
      revision,
      signIn,
      turn: {
        turnRunId: run.turnRunId,
        scope,
        turnId: run.messageId,
        providerId: PARENT,
        model,
        launch: {
          cwdRootId: intent.cwdRootId,
          mode: {
            planMode: intent.mode?.planMode === true || tab.planMode === true,
            codexProposalMode: null,
          },
          approval: {
            mode: intent.approval.mode,
            policyRevision: revision,
            admissionId: run.attemptRef,
          },
          delegation,
          codex: null,
          executionContext: null,
        },
      },
    };
  };

  const forget = (turnRunId: string): void => {
    opening.delete(turnRunId);
    if (opened.delete(turnRunId)) options.parents()?.close(turnRunId);
  };

  const open = async (
    run: HeldMainHostedTurn,
    scope: WorkerAgentTurnScope,
  ): Promise<HostedParent | undefined> => {
    const { turnRunId } = run;
    const parents = options.parents();
    const parent = parents && (await turnOf(run, scope));
    if (!parent || !opening.has(turnRunId)) return undefined;
    opened.set(turnRunId, parent);
    const { tools } = await parents.open(parent.turn);
    if (tools && opened.get(turnRunId) === parent) return parent;
    opened.delete(turnRunId);
    parents.close(turnRunId);
    return undefined;
  };

  const parentOf = (
    run: HeldMainHostedTurn,
    scope: WorkerAgentTurnScope,
  ): Promise<HostedParent | undefined> => {
    const { turnRunId } = run;
    const known = opening.get(turnRunId);
    if (known) return known;
    const started = Promise.resolve()
      .then(() => open(run, scope))
      .catch(() => {
        forget(turnRunId);
        return undefined;
      })
      .then((parent) => {
        if (!parent && opening.get(turnRunId) === started)
          opening.delete(turnRunId);
        return parent;
      });
    opening.set(turnRunId, started);
    return started;
  };

  const unavailable = (kind: 'query' | 'instruction'): CanopyOperationError =>
    delegationError(
      {
        code: 'parent_unavailable',
        message: "This chat's current turn can't use delegates.",
        retryable: false,
      },
      kind,
    );

  const call = async (
    run: HeldMainHostedTurn,
    tool: string,
    input: Record<string, unknown>,
    callId: string,
    kind: 'query' | 'instruction',
    signal: AbortSignal,
  ): Promise<unknown> => {
    const { turnRunId } = run;
    const response = await options.parents()?.call(
      turnRunId,
      {
        threadId: turnRunId,
        turnId: turnRunId,
        callId,
        namespace: null,
        tool,
        arguments: input,
      },
      signal,
    );
    const [content] = response?.contentItems ?? [];
    if (content?.type !== 'inputText') throw unavailable(kind);
    const answer = answerOf(content.text);
    if (!answer.ok) throw delegationError(answer.error, kind);
    return answer.value;
  };

  return {
    attach(hosted) {
      runs = hosted;
      hosted.onRunEnding(forget);
    },
    turnSpawn: async (params, context) => {
      const run = runOf(params, context);
      if (!run) return null;
      const parent = await parentOf(run, scopeOf(params));
      if (!parent) throw unavailable('instruction');
      if (
        !parent.signIn.defaultProfile &&
        !parent.signIn.unread &&
        options.modelHarness(params.modelId) === PARENT
      )
        throw delegationError(
          {
            code: 'auth_required',
            message: DAEMON_CHILD_OTHER_ACCOUNT,
            retryable: false,
          },
          'instruction',
        );
      const { scope, chatId, _meta: meta, ...task } = params;
      void scope;
      void chatId;
      const started = SnapshotSchema.safeParse(
        await call(
          run,
          names.spawn,
          claudeSpawnArguments(task),
          meta.idempotencyKey,
          'instruction',
          context.signal,
        ),
      );
      if (!started.success) throw unavailable('instruction');
      return started.data;
    },
    turnReads: {
      models: (params, context) =>
        runOf(params, context) ? options.models() : Promise.resolve(null),
      output: async (params, context) => {
        const run = runOf(params, context);
        if (!run) return null;
        if (!(await parentOf(run, scopeOf(params)))) throw unavailable('query');
        const output = OutputSchema.safeParse(
          await call(
            run,
            names.output,
            Object.fromEntries(
              Object.entries(params).filter(
                ([key, value]) =>
                  !OPERATION_META.has(key) && value !== undefined,
              ),
            ),
            `read:${randomUUID()}`,
            'query',
            context.signal,
          ),
        );
        if (!output.success) throw unavailable('query');
        return output.data;
      },
    },
    holdsRun: (turnRunId) => heldRun(turnRunId) !== undefined,
    liveRun: (scope) => parentIn(scope)?.run.turnRunId,
    hasRoot: (cwdRootId) =>
      [...opened.values()].some(
        ({ run, turn }) =>
          turn.launch.cwdRootId === cwdRootId &&
          heldRun(run.turnRunId) !== undefined,
      ),
    admittedRevision: (turnRunId) => heldRun(turnRunId)?.revision ?? null,
    runningMode: (turnRunId) => heldRun(turnRunId)?.turn.launch.approval.mode,
    planning: async (scope) =>
      parentIn(scope) !== undefined && (await tabOf(scope))?.planMode === true,
    grant: (turnRunId) => {
      const parent = heldRun(turnRunId);
      return parent?.signIn.pays
        ? {
            binding: {
              attemptRef: parent.run.attemptRef,
              admissionGeneration: parent.run.admissionGeneration,
              scope: parent.turn.scope,
              provider: PARENT,
              route: 'native',
            },
            defaultProfile: parent.signIn.defaultProfile,
          }
        : undefined;
    },
    payerUnread: (turnRunId) => heldRun(turnRunId)?.signIn.unread === true,
  };
}
