import type { AgentRunRequest } from '@canopy/core-runtime/node/agent/delegation-actor/actor-host';
import type { AgentDelegationBroker } from '@canopy/core-runtime/node/chat/delegation/broker';
import { DelegationParent } from '@canopy/core-runtime/node/chat/delegation/parent';
import type { ProviderAuthStateMachine } from '@canopy/core-runtime/node/agent/provider-auth';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  delegateAttemptRef,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type { DelegationModelDiscovery } from '@canopy/protocol/delegation/discovery';
import {
  evaluateManagedDelegationModelPolicy,
  managedDelegationBillingKind,
  managedDelegationModelPolicyRefusal,
  managedDelegationRouteKey,
} from '@canopy/protocol/delegation/model-policy';
import {
  AgentTurnUnpreparedError,
  hiddenReasons,
  type TurnCapabilityOffer,
} from './agent-turn-capabilities';
import type { DaemonTurnStarter } from './chat-turn-starter';
import type {
  DaemonDelegateLimit,
  DaemonDelegateStarterReader,
} from './project-turn-tools';
import {
  daemonParentToolNames,
  type DaemonDelegationChatTarget,
  type DaemonDelegationParents,
  type DaemonWideParents,
} from './daemon-parent-delegation';
import { namedAgentItem } from './delegate-agent-items';
import {
  DELEGATE_AGENT_UNCHECKED,
  isDelegateAgent,
  type DelegateAgent,
  type ExpandAgent,
  type DelegateAgents,
} from './delegate-agents';
import {
  delegateCapabilityPicks,
  type TurnCapabilityItem,
} from './delegate-capability-picks';
import type { DelegateToolRoutes } from './delegate-app-tools';
import type { ChildFeed, DelegateFeed, DelegateFeeds } from './delegate-feed';
import type {
  DaemonChildPayments,
  DaemonParentGrant,
} from './delegated-child-payment';
import type { DaemonChildSessions } from './delegated-child-sessions';
import {
  continuedChildTask,
  DAEMON_CHILD_MODEL_BLOCKED,
  DAEMON_CHILD_MODEL_RULES_UNREAD,
  DAEMON_CHILD_PAYER_CHANGED,
  daemonChildApprovalMode,
  daemonChildBilling,
  daemonChildIsLeased,
  daemonChildRunner,
  daemonChildSignInRefusal,
  daemonGatewayModel,
  daemonWorkContext,
  decideDaemonChild,
  DAEMON_CHILD_CONTINUE_AGENT,
  DAEMON_CHILD_PARENT_ENDED,
  daemonChildAgentNotHeld,
  daemonChildHarness,
  type DaemonChildGrant,
  type DaemonChildHarness,
  type DaemonChildModel,
  type DaemonChildParent,
  type DaemonChildSignIn,
} from './delegated-child-policy';
import {
  delegateLine,
  type DaemonChildStage,
  type DaemonDelegatedChildParents,
  type StagedDaemonChild,
} from './delegated-child-stage';
import {
  DAEMON_CHILD_ROUTE_LABEL,
  daemonProviderAuthGeneration,
  readDaemonDelegationPolicy,
  type DaemonDelegatedChildPorts,
  type DaemonDelegationParentTurn,
} from './delegation-child-runs';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';
import { daemonPinnedThinkingLevels } from './preference-model-facts';
import type { SubagentAdmissionPorts } from './subagent-admission';

export function daemonChildModel(
  modelId: string,
): DaemonChildModel | undefined {
  const { aliases, models } = DAEMON_PREFERENCE_MODEL_PINS;
  const routed = daemonGatewayModel(modelId);
  const named = routed?.modelId ?? modelId;
  const id = Object.prototype.hasOwnProperty.call(aliases, named)
    ? aliases[named]
    : named;
  const pin = models.find((each) => each.id === id);
  return (
    pin && {
      runtimeModelId: pin.id,
      label: pin.label,
      harness: pin.harness,
      ...(routed && { gateway: routed.gateway }),
      thinkingLevels: daemonPinnedThinkingLevels(pin.id) ?? [],
    }
  );
}

export function daemonStoredApprovalMode(
  repository: () => Pick<ChatStateV2Repository, 'getState'> | undefined,
): (scope: WorkerAgentTurnScope) => Promise<unknown> {
  return async ({ workspaceId, worktreeId, chatId }) => {
    const state = await repository()?.getState(
      { projectId: workspaceId, worktreeId },
      { chatIds: [chatId] },
    );
    const tab = state?.tabsFile.tabs.find((each) => each.id === chatId);
    return tab && tab.kind !== 'file' ? tab.approvalMode : undefined;
  };
}

export interface DaemonDelegatedChildrenFacts {
  readonly dataRoot: string;
  readonly stage: DaemonChildStage;
  readonly providerAuth: Pick<
    ProviderAuthStateMachine,
    'snapshot' | 'signInSequence'
  >;
  readonly delegationParents: () => Pick<
    DaemonDelegationParents,
    | 'live'
    | 'stopping'
    | 'planning'
    | 'harness'
    | 'cwd'
    | 'maxDepth'
    | 'cwdRootId'
    | 'feed'
    | 'deliverUpward'
  >;
  readonly starter: DaemonDelegateStarterReader;
  readonly limit?: DaemonDelegateLimit;
  readonly bots?: DaemonWideParents['bots'];
  readonly storedMode: (scope: WorkerAgentTurnScope) => Promise<unknown>;
  readonly secretsKept: (scope: WorkerAgentTurnScope) => Promise<boolean>;
  readonly hiding?: DaemonDelegatedChildParents['hiding'];
  readonly runningMode: (turnRunId: string) => unknown;
  readonly signIn: (
    scope: WorkerAgentTurnScope,
    provider: DaemonChildHarness,
  ) => Promise<DaemonChildSignIn>;
  readonly session?: DaemonChildSessions;
  readonly manageWorkspace?: DaemonDelegatedChildPorts['manageWorkspace'];
  readonly grant: (turnRunId: string) => DaemonParentGrant | undefined;
  readonly payerUnread?: (turnRunId: string) => boolean;
  readonly payments: DaemonChildPayments;
  readonly capabilities: (turnRunId: string) => TurnCapabilityOffer | undefined;
  readonly agents: DelegateAgents;
  readonly feeds?: DelegateFeeds;
  readonly toolRoutes?: DelegateToolRoutes;
  readonly nested?: {
    readonly toolsNamespace: string;
    readonly broker: (scope: {
      readonly projectId: string;
      readonly worktreeId: string;
    }) => Promise<AgentDelegationBroker | undefined>;
    readonly reportError: (error: unknown) => void;
  };
  readonly modelBlocked: (
    scope: WorkerAgentTurnScope,
    model: string,
    executionContext: string | null,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly revisionKey: (scope: WorkerAgentTurnScope) => string | null;
  readonly approve: DaemonWideParents['approve'];
  readonly stopTurn: DaemonWideParents['stopTurn'];
}

export interface DaemonDelegatedChildrenPorts {
  readonly wide: DaemonWideParents;
  readonly children: DaemonDelegatedChildPorts;
  readonly decide: NonNullable<SubagentAdmissionPorts['decide']>;
  readonly parents: DaemonDelegatedChildParents;
}

export function daemonDelegatedChildren(
  facts: DaemonDelegatedChildrenFacts,
): DaemonDelegatedChildrenPorts {
  const runningMode = (turnRunId: string): unknown => {
    const parents = facts.delegationParents();
    return parents.harness(turnRunId) === 'claude' &&
      parents.planning(turnRunId)
      ? 'ask'
      : facts.runningMode(turnRunId);
  };
  const parentOf = async ({
    turnRunId,
    messageId,
    harness,
    projectId,
    worktreeId,
    chatId,
  }: DaemonDelegationParentTurn): Promise<DaemonChildParent> => {
    const grant = facts.grant(turnRunId);
    const binding = grant?.binding;
    const gateway =
      grant?.model === undefined
        ? undefined
        : daemonGatewayModel(grant.model)?.gateway;
    const own =
      binding?.scope.workspaceId === projectId &&
      binding.scope.worktreeId === worktreeId &&
      binding.scope.chatId === chatId;
    return {
      harness,
      starter: await facts
        .starter(
          { workspaceId: projectId, worktreeId, chatId },
          messageId,
          harness,
        )
        .catch((): DaemonTurnStarter => 'unknown'),
      payer:
        binding && own && binding.provider !== 'opencode'
          ? {
              provider: binding.provider,
              route: binding.route,
              ...(gateway !== undefined && { gateway }),
            }
          : null,
      ...(!binding &&
        facts.payerUnread?.(turnRunId) === true && { payerUnread: true }),
    };
  };

  const authState = (
    provider: DaemonChildHarness,
  ): DelegationModelDiscovery['models'][number]['authState'] => {
    if (daemonProviderAuthGeneration(facts.providerAuth, provider))
      return 'ready';
    const { lastConfirmedStatus } =
      facts.providerAuth.snapshot().providers[provider];
    return lastConfirmedStatus === null ? 'unknown' : 'required';
  };

  const models = async (
    turnRunId?: string,
  ): Promise<DelegationModelDiscovery> => {
    const payer =
      (turnRunId !== undefined && facts.grant(turnRunId)?.binding.route) ||
      'native';
    const kind = managedDelegationBillingKind(
      daemonChildBilling(payer).billingAuthority,
    );
    const policy = await readDaemonDelegationPolicy(facts.dataRoot);
    const choices = DAEMON_PREFERENCE_MODEL_PINS.models.flatMap((pin) => {
      const model = daemonChildModel(pin.id);
      if (!model) return [];
      const decision = policy
        ? evaluateManagedDelegationModelPolicy(
            policy.modelPolicy,
            pin.id,
            managedDelegationRouteKey(pin.harness, kind),
          )
        : ({ allowed: false, reason: 'model_not_selected' } as const);
      return [
        {
          modelId: pin.id,
          label: pin.label,
          harnessId: pin.harness,
          runtimeKind: daemonChildRunner(pin.harness).runtimeKind,
          supportedThinkingLevels: model.thinkingLevels.filter(
            (level) => level !== 'ultra' && level !== 'persistent',
          ),
          capabilities: ['read', 'search', 'write'],
          availability: decision.allowed ? 'unknown' : 'unavailable',
          authState: daemonChildIsLeased(payer)
            ? ('ready' as const)
            : authState(pin.harness),
          ...(!decision.allowed && {
            disabledReason: managedDelegationModelPolicyRefusal(
              decision.reason,
              pin.label,
              DAEMON_CHILD_ROUTE_LABEL[pin.harness],
            ),
          }),
        } as const,
      ];
    });
    const scope =
      turnRunId === undefined
        ? undefined
        : facts.grant(turnRunId)?.binding.scope;
    if (!scope) return { models: choices, truncated: false };
    const listed = await facts.agents
      .list(scope)
      .catch(() => ({ agents: [], truncated: true }));
    const runnable = choices
      .filter(({ availability }) => availability !== 'unavailable')
      .map(({ modelId }) => modelId);
    return {
      models: choices,
      agents: listed.agents.map(({ agentId, label, ownModel }) => ({
        agentId,
        label,
        models: [
          ...runnable.filter((id) => id === ownModel),
          ...runnable.filter((id) => id !== ownModel),
        ],
      })),
      truncated: listed.truncated,
    };
  };

  const given = new WeakMap<AgentRunRequest, ReadonlySet<string>>();
  const itemsOf = ({
    turnRunId,
    within,
  }: {
    readonly turnRunId: string;
    readonly within?: StagedDaemonChild;
  }): readonly TurnCapabilityItem[] =>
    (facts.capabilities(turnRunId)?.items ?? []).filter(
      ({ id }) => !within || given.get(within.request)?.has(id) === true,
    );
  const parentOfChild = ({
    request: { parent },
    turnRunId,
  }: Pick<StagedDaemonChild, 'request' | 'turnRunId'>): StagedDaemonChild => {
    const within = delegateLine(facts.stage, parent)?.within;
    if (within?.turnRunId !== turnRunId)
      throw new AgentTurnUnpreparedError([DAEMON_CHILD_PARENT_ENDED]);
    return within;
  };

  const childFeeds = new WeakMap<AgentRunRequest, ChildFeed>();
  const feedOf = (
    target: DaemonDelegationChatTarget,
    within: StagedDaemonChild | undefined,
  ): DelegateFeed | undefined =>
    within
      ? childFeeds.get(within.request)
      : facts.delegationParents().feed(target);

  const nested = async (
    child: StagedDaemonChild,
  ): Promise<DelegationParent | undefined> => {
    const { request, turnRunId } = child;
    const { projectId, worktreeId } = request.parent;
    const harness = daemonChildHarness(request.route.harnessId);
    if (!facts.nested || !harness) return undefined;
    const { toolsNamespace, reportError } = facts.nested;
    const broker = await facts.nested.broker({ projectId, worktreeId });
    const owner = broker?.childContext(
      request,
      'child-tools',
      'child-communication',
    );
    if (!broker || !owner) return undefined;
    const startsOwn = broker.childContext(request, 'child-tools') !== undefined;
    const parentOptions: ConstructorParameters<typeof DelegationParent>[0] = {
      owner,
      harness,
      namespace: toolsNamespace,
      names: daemonParentToolNames(toolsNamespace, harness),
      broker,
      surface: 'worktree-chat',
      currentTurn: () => owner.turnId,
      removeQueued: () => Promise.resolve(),
      reportError,
      enableDelegationTools: startsOwn,
      ...(!startsOwn && {
        delegationToolsWithheld:
          request.task.allowNestedDelegation === true
            ? ('depth_limit' as const)
            : ('not_enabled' as const),
      }),
      requestSteering: (caller, asked) => broker.requestSteering(caller, asked),
      authorizeSpawn: () => {
        const turns = facts.delegationParents();
        return turns.live(turnRunId) && !turns.stopping(turnRunId);
      },
      discoverModels: () => models(turnRunId),
      discoverCapabilities: () =>
        Promise.resolve({
          capabilities: itemsOf({ turnRunId, within: child }).map((item) => ({
            ...item,
            inherited: true,
            assignable: true,
          })),
        }),
    };
    const parent = new DelegationParent(parentOptions);
    const feed = childFeeds.get(request);
    if (feed) parent.configureFeed(feed.hooks);
    return parent;
  };

  const expandFor =
    (turnRunId: string): ExpandAgent =>
    (selections, provider, signal) =>
      facts
        .capabilities(turnRunId)
        ?.agentItems?.(selections, provider, signal) ??
      Promise.resolve(undefined);
  const agentOf = async (
    { route, task }: Pick<AgentRunRequest, 'route' | 'task'>,
    scope: WorkerAgentTurnScope,
    signal: AbortSignal,
    turnRunId: string,
  ): Promise<DelegateAgent | undefined> => {
    if (!isDelegateAgent(task.modelId)) return undefined;
    const now = await facts.agents.resolve(
      task.modelId,
      scope,
      signal,
      route.runtimeModelId,
      expandFor(turnRunId),
    );
    if (!now.ok) throw new AgentTurnUnpreparedError([now.error.message]);
    if (
      now.value.overlay.artifact.artifactId !==
      route.agentOverlay?.artifact.artifactId
    )
      throw new AgentTurnUnpreparedError([DAEMON_CHILD_CONTINUE_AGENT]);
    return now.value;
  };

  return {
    wide: {
      starter: facts.starter,
      ...(facts.bots && { bots: facts.bots }),
      approve: facts.approve,
      stopTurn: facts.stopTurn,
      models,
      capabilities: (turnRunId) => facts.capabilities(turnRunId)?.items ?? [],
      secretsKept: facts.secretsKept,
      ...(facts.feeds && {
        feed: (params) =>
          facts.feeds?.ofTurn(params) ?? Promise.resolve(undefined),
      }),
    },
    children: {
      stage: facts.stage,
      model: daemonChildModel,
      parent: parentOf,
      signIn: ({ projectId, worktreeId, chatId }, provider) =>
        facts.signIn({ workspaceId: projectId, worktreeId, chatId }, provider),
      ...(facts.session && { session: facts.session }),
      refusal: async (turn, child, signal) => {
        const unpaid = await facts.payments.check(turn.turnRunId, {
          harness: child.harness,
          runtimeModelId: child.model.runtimeModelId,
          billedModelId: child.billedModelId,
        });
        if (unpaid) return unpaid;
        const blocked = await facts
          .modelBlocked(
            {
              workspaceId: turn.projectId,
              worktreeId: turn.worktreeId,
              chatId: turn.chatId,
            },
            child.model.runtimeModelId,
            daemonWorkContext(facts.grant(turn.turnRunId)?.executionContext),
            signal,
          )
          .catch(() => undefined);
        if (blocked === false) return undefined;
        return {
          code: 'policy_blocked',
          message: blocked
            ? DAEMON_CHILD_MODEL_BLOCKED
            : DAEMON_CHILD_MODEL_RULES_UNREAD,
          retryable: !blocked,
        };
      },
      agent: async (turn, modelId, signal, startedOn) => {
        const { projectId, worktreeId, chatId, turnRunId } = turn;
        const scope = { workspaceId: projectId, worktreeId, chatId };
        const found = await facts.agents.resolve(
          modelId,
          scope,
          signal,
          startedOn,
          expandFor(turnRunId),
        );
        if (found.ok) return found;
        const hide = facts.hiding?.(
          scope,
          facts.delegationParents().cwd(turn) ?? facts.dataRoot,
        );
        if (!hide) return found;
        const message = hiddenReasons(hide, [found.error.message]).join(' ');
        return { ...found, error: { ...found.error, message } };
      },
      picks: (turn, task, agent) =>
        delegateCapabilityPicks(
          itemsOf(turn),
          task,
          agent?.picked,
          agent?.own?.items.extras.map(({ ref, name }) => ({
            kind: ref.kind,
            name,
          })),
        ),
      maxDepth: (parent) => facts.delegationParents().maxDepth(parent),
      handOff: (turn, task, harness, signal) =>
        feedOf(turn, turn.within)?.handoff.validateTaskIds(
          task,
          harness,
          signal,
        ),
      onAdmitted: async (parent, task, delegationId): Promise<void> => {
        const line = delegateLine(facts.stage, parent);
        const feed = line && feedOf(parent, line.within);
        if (!feed) throw new Error('The Feed hand-off is unavailable.');
        await feed.handoff.onAdmitted(task, delegationId);
      },
      deliverUpward: (...asked) =>
        facts.delegationParents().deliverUpward(...asked),
      parentCwd: (parent) => facts.delegationParents().cwd(parent),
      ...(facts.manageWorkspace && {
        manageWorkspace: facts.manageWorkspace,
      }),
    },
    decide: async (scope, session, request) => {
      const line = delegateLine(facts.stage, request.parent);
      const harnessId = line && daemonChildHarness(line.root.harnessId);
      if (
        !line ||
        !harnessId ||
        (line.within && line.within.turnRunId !== session.turnRunId)
      )
        return undefined;
      const parent = await parentOf({
        turnRunId: session.turnRunId,
        messageId: session.turnId,
        harness: harnessId,
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
        chatId: scope.chatId,
      });
      const agent = await agentOf(
        request,
        scope,
        new AbortController().signal,
        session.turnRunId,
      ).catch(() => undefined);
      const model = isDelegateAgent(request.task.modelId)
        ? agent?.model
        : daemonChildModel(request.task.modelId);
      const decision = decideDaemonChild({
        parent,
        task: request.resumeSessionId
          ? continuedChildTask(request.task)
          : request.task,
        model,
      });
      if (
        !decision.ok ||
        !matchesRoute(request, decision.value) ||
        (await daemonChildSignInRefusal(
          parent.payer,
          decision.value.harness,
          (provider) => facts.signIn(scope, provider),
        ))
      )
        return undefined;
      const mode: ApprovalMode = daemonChildApprovalMode(
        await facts.storedMode(scope).catch(() => undefined),
        runningMode(session.turnRunId),
      );
      return { mode };
    },
    parents: {
      live: (turnRunId) => facts.delegationParents().live(turnRunId),
      stopping: (turnRunId) => facts.delegationParents().stopping(turnRunId),
      planning: (turnRunId) => facts.delegationParents().planning(turnRunId),
      storedMode: facts.storedMode,
      runningMode,
      starter: (scope, messageId, turnRunId) =>
        facts.starter(
          scope,
          messageId,
          facts.delegationParents().harness(turnRunId),
        ),
      ...(facts.limit && { limit: facts.limit }),
      capabilities: async ({ request, turnRunId }, provider, cwd, signal) => {
        const { parent, task, delegationId, runGeneration } = request;
        const agent = await agentOf(
          request,
          {
            workspaceId: parent.projectId,
            worktreeId: parent.worktreeId,
            chatId: parent.chatId,
          },
          signal,
          turnRunId,
        );
        const within =
          parent.depth > 0
            ? itemsOf({
                turnRunId,
                within: parentOfChild({ request, turnRunId }),
              }).map(({ id }) => id)
            : undefined;
        const prepared = await facts.capabilities(turnRunId)?.prepare(
          {
            key: delegateAttemptRef(delegationId, runGeneration),
            provider,
            cwd,
            inherit: task.inheritCapabilities !== false,
            picked: [
              ...(task.capabilities ?? []),
              ...(agent?.picked.map(({ id }) => id) ?? []),
            ],
            ...(within && { within }),
          },
          signal,
        );
        if (prepared) given.set(request, new Set(prepared.items));
        return prepared;
      },
      agentItems: async ({ request, turnRunId }, provider, cwd, signal) => {
        const { parent, delegationId, runGeneration } = request;
        const now = (): Promise<DelegateAgent | undefined> =>
          agentOf(
            request,
            {
              workspaceId: parent.projectId,
              worktreeId: parent.worktreeId,
              chatId: parent.chatId,
            },
            signal,
            turnRunId,
          );
        const agent = await now();
        const items = agent?.own?.items;
        if (!agent || !items || (!items.extras.length && !items.leftOut.length))
          return undefined;
        if (items.extras.length > 0 && parent.depth > 0)
          throw new AgentTurnUnpreparedError([
            daemonChildAgentNotHeld(
              agent.name,
              items.extras.map(namedAgentItem),
            ),
          ]);
        return {
          agent: agent.name,
          items,
          load: async (beside) => {
            const own = (await now())?.own;
            const loaded =
              own &&
              (await facts.capabilities(turnRunId)?.loadAgentItems?.(
                {
                  key: delegateAttemptRef(delegationId, runGeneration),
                  provider,
                  cwd,
                  agent: own.selections,
                  approved: items,
                  ...(beside && { beside }),
                },
                signal,
              ));
            if (!loaded)
              throw new AgentTurnUnpreparedError([DAEMON_CHILD_PARENT_ENDED]);
            return loaded;
          },
        };
      },
      pay: async ({ request, turnRunId }, signal) => {
        const { delegationId, runGeneration, route, task, parent } = request;
        const agent = await agentOf(
          request,
          {
            workspaceId: parent.projectId,
            worktreeId: parent.worktreeId,
            chatId: parent.chatId,
          },
          signal,
          turnRunId,
        ).catch((error: unknown) => {
          signal.throwIfAborted();
          if (!(error instanceof AgentTurnUnpreparedError))
            return DELEGATE_AGENT_UNCHECKED;
          const hide = facts.hiding?.(
            {
              workspaceId: parent.projectId,
              worktreeId: parent.worktreeId,
              chatId: parent.chatId,
            },
            request.cwd,
          );
          return (
            hide ? hiddenReasons(hide, error.reasons) : error.reasons
          ).join(' ');
        });
        if (typeof agent === 'string')
          return {
            ok: false,
            error: {
              code: 'capability_unavailable',
              message: agent,
              retryable: false,
            },
          };
        const model = agent?.model ?? daemonChildModel(task.modelId);
        const { harnessId, runtimeModelId } = route;
        const grant = facts.grant(turnRunId);
        const parentGateway =
          grant?.binding.route === 'modelGateway' && grant.model !== undefined
            ? daemonGatewayModel(grant.model)?.gateway
            : undefined;
        if (
          (harnessId !== 'claude' && harnessId !== 'codex') ||
          model?.runtimeModelId !== runtimeModelId ||
          daemonChildBilling(grant?.binding.route ?? 'native')
            .billingAuthority !== route.billingAuthority
        )
          return {
            ok: false,
            error: {
              code: 'auth_required',
              message: DAEMON_CHILD_PAYER_CHANGED,
              retryable: false,
            },
          };
        return facts.payments.open(
          turnRunId,
          {
            harness: harnessId,
            runtimeModelId,
            billedModelId:
              parentGateway === undefined
                ? runtimeModelId
                : `${runtimeModelId}@${parentGateway}`,
          },
          { delegationId, runGeneration },
          signal,
        );
      },
      revisionKey: facts.revisionKey,
      secretsKept: facts.secretsKept,
      cwd: (parent) =>
        delegateLine(facts.stage, parent)?.within?.request.cwd ??
        facts.delegationParents().cwd(parent),
      nested,
      appTools: async ({ request, turnRunId }, allows, signal) => {
        const turns = facts.delegationParents();
        const cwdRootId = turns.cwdRootId(request.parent);
        return cwdRootId === undefined
          ? undefined
          : facts.toolRoutes?.(
              {
                request,
                turnRunId,
                cwdRootId,
                isLive: () =>
                  turns.live(turnRunId) && !turns.stopping(turnRunId),
              },
              allows,
              signal,
            );
      },
      feed: async ({ request }, isLive) => {
        const cwdRootId = facts.delegationParents().cwdRootId(request.parent);
        const feed =
          cwdRootId === undefined
            ? undefined
            : await facts.feeds?.ofChild(request, cwdRootId, isLive);
        if (feed) childFeeds.set(request, feed);
        return feed;
      },
      ...(facts.hiding && { hiding: facts.hiding }),
    },
  };
}

function matchesRoute(
  { route, task }: Pick<AgentRunRequest, 'route' | 'task'>,
  { harness, model }: Pick<DaemonChildGrant, 'harness' | 'model'>,
): boolean {
  return (
    route.harnessId === harness &&
    route.selectedModelId === task.modelId &&
    route.runtimeModelId === model.runtimeModelId
  );
}
