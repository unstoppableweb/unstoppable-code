import { claudePlaceOf } from '@canopy/core-platform/claude-place';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSdkMcpServer,
  query,
  tool,
} from '@anthropic-ai/claude-agent-sdk';
import { createWindowsStdioPort } from '@canopy/core-platform/execution-host/windows-stdio';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { resolveWindowsGitBash } from '@canopy/core-platform/windows-shells';
import {
  configureCodexProviderHostPort,
  type CodexProviderHostDelegationPort,
  type CodexProviderHostPort,
} from '@canopy/core-runtime/node/agent/providers/codex';
import type { ClaudeSettingsGate } from '@canopy/core-runtime/node/agent/agent-settings';
import { ClaudeSettingsFileRefusedError } from '@canopy/core-runtime/node/claude-settings-file';
import { assertPrivateDirectoryAcl } from '@canopy/core-runtime/node/chat/delegation/private-storage';
import { type DelegationParent } from '@canopy/core-runtime/node/chat/delegation/parent';
import type { DelegationTranscriptPort } from '@canopy/core-runtime/node/chat/delegation/transcript-port';
import { DelegationChildNormalizer } from '@canopy/core-runtime/node/chat/delegation-streaming/child-row-normalizers';
import {
  DELEGATION_STREAM_PREVIEW_LIMITS,
  DelegationTranscriptRecorder,
} from '@canopy/core-runtime/node/chat/delegation-streaming/transcript-recorder';
import {
  createClaudeDelegateTools,
  createClaudeDelegationRunner,
  delegateTurnTools,
  isDelegateTurnTool,
  type DelegateTurnTools,
  type DelegationCallGate,
  type ClaudeDelegationCosts,
  type ClaudeDelegationHost,
} from '@canopy/desktop-shared/node/agent/delegation/claude-runner';
import {
  createCodexDelegationRunnerWithTools,
  createCodexToolsOfDelegate,
  type CodexDelegationToolHost,
} from '@canopy/desktop-shared/node/agent/providers/codex/codex-runner';
import {
  delegatedCodexCommandEnvironment,
  delegationCodexConfigArgs,
} from '@canopy/desktop-shared/node/delegation/codex-command-environment';
import {
  buildCodexDelegationPermissionProfiles,
  CODEX_DELEGATION_READ_ONLY_PROFILE,
  CODEX_DELEGATION_WRITE_PROFILE,
} from '@canopy/desktop-shared/node/delegation/codex-sandbox-profile';
import {
  buildDelegationClaudeEnvironment,
  DELEGATION_WINDOWS_PROFILE_KEYS,
} from '@canopy/desktop-shared/node/delegation/environment';
import { resolveDelegationGitAccess } from '@canopy/desktop-shared/node/delegation/git-access';
import {
  DelegationRunnerError,
  type LocalDelegationContext,
  type LocalDelegationRunner,
} from '@canopy/desktop-shared/node/delegation/local-runner';
import { DelegationNativePolicy } from '@canopy/desktop-shared/node/delegation/native-policy';
import {
  CLAUDE_HOST_ROUTED_ENV,
  assertClaudeSettingsUsable,
  claudeSettingsNamePayer,
  withClaudeProjectSettings,
} from '@canopy/execution-engine/node/agent-host/daemon-host/claude-project-settings';
import { ownCodexSignIn } from '@canopy/execution-engine/node/agent-host/daemon-host/codex-turn-profile';
import type { DaemonAgentSubagentHarness } from '@canopy/execution-engine/node/agent-host/daemon-host/server';
import {
  resolveAmbientClaudePluginIds,
  resolveAutoLoadedClaudeModPluginIds,
} from '@canopy/execution-engine/node/claude/claude-settings';
import { agentSecretAmbientEnvDirUnder } from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';
import type { CodexRuntimeService } from '@canopy/execution-engine/node/codex-runtime/runtime-service';
import { projectCodexThreadItem } from '@canopy/execution-engine/node/codex-runtime/thread-item-projection';
import { resolveAnthropicMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { getBundledClaudeBinaryPath } from '@canopy/execution-engine/pipelines/config-paths';
import {
  CanopyJsonValueSchema,
  type CanopyJsonValue,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { createDelegatedClaudeSettings } from './agent-delegated-settings';
import type { AgentDelegationError } from '@canopy/protocol/delegation';
import { narrow, spawnClaudeCli } from './agent-claude-host-ports';
import {
  hidingSettingsValues,
  type DaemonChatTurnApprovalPort,
} from './agent-claude-turn-approval-port';
import {
  askPersonForDelegate,
  delegateToolDetails,
  openDaemonChildApprovals,
  type DaemonChildApprovals,
  withAskedServers,
  type DelegatePersonCard,
} from './agent-delegated-child-approvals';
import { createDaemonCommandOutputSpools } from './chat-host-ports';
import type { DaemonSecretHiding } from './agent-secret-turn-guard';
import {
  AgentTurnUnpreparedError,
  delegateUnpreparedText,
  hiddenReasons,
  type DelegateCapabilities,
} from './agent-turn-capabilities';
import { type DaemonTurnStarter, mayUseChatTools } from './chat-turn-starter';
import type { ChildFeed } from './delegate-feed';
import type { DaemonChildPayment } from './delegated-child-payment';
import { namedAgentItem, type NamedAgentItem } from './delegate-agent-items';
import {
  DAEMON_CHILD_CAPABILITIES_UNREAD,
  DAEMON_CHILD_SETTINGS_PAYER,
  DAEMON_NESTED_DELEGATION_AT_LIMIT,
  DAEMON_NESTED_DELEGATION_GUIDANCE,
  daemonAgentItemsCard,
  daemonAgentItemsRefused,
  daemonAgentLeftOut,
  daemonAgentServerTaken,
  daemonSteeringGuidance,
} from './delegated-child-policy';
import type { DaemonDelegatedSetupHint } from './delegated-setup-hint';
import type {
  DaemonChildStage,
  DaemonDelegatedChildParents,
  TakenDaemonChild,
} from './delegated-child-stage';
import { DAEMON_PREFERENCE_MODEL_PINS } from './preference-model-pins.generated';

type ClaudeHost = ClaudeDelegationHost<DelegateTurnTools, ChildFeed>;

export interface DaemonDelegatedChildrenOptions {
  readonly stage: DaemonChildStage;
  readonly dataRoot: string;
  readonly secureDataRoot?: string;
  readonly toolsNamespace: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly approvals: DaemonChatTurnApprovalPort;
  readonly parents: DaemonDelegatedChildParents;
  readonly transcriptPort: (scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }) => DelegationTranscriptPort | undefined;
  readonly claude: Pick<ClaudeHost, 'query' | 'executablePath' | 'spawn'>;
  readonly codex: () => CodexRuntimeService;
  readonly gitExecutable: () => Promise<string>;
  readonly setupHint?: DaemonDelegatedSetupHint;
  readonly temporaryRoot?: string;
  readonly agentSettings?: ClaudeSettingsGate;
  readonly tellInChat?: (
    child: Pick<TakenDaemonChild['request'], 'parent' | 'delegationId'>,
    text: string,
  ) => void;
  readonly reportError: (error: unknown) => void;
}

export function daemonClaudeChildHost(
  ownedChildAddon?: string,
): DaemonDelegatedChildrenOptions['claude'] {
  const windowsStdio = ownedChildAddon
    ? createWindowsStdioPort(ownedChildAddon)
    : undefined;
  return {
    query,
    executablePath: () => getBundledClaudeBinaryPath(),
    spawn: (options) =>
      spawnClaudeCli(options, { ...(windowsStdio && { windowsStdio }) }),
  };
}

const CHILD_ENDED = 'parent_cancelled';

const leasedCodexConfig = (
  config: Readonly<Record<string, unknown>>,
): Record<string, CanopyJsonValue> =>
  Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      CanopyJsonValueSchema.parse(value),
    ]),
  );

const fullModelIds = (runtimeModelId: string): string[] =>
  Object.entries(DAEMON_PREFERENCE_MODEL_PINS.aliases).flatMap(([name, id]) =>
    id === runtimeModelId && name.startsWith('claude-') ? [name] : [],
  );

const SESSION_TOTALS_MAX = 512;

function runCosts(
  totals: Map<string, number>,
  resumedSession: string | undefined,
): ClaudeDelegationCosts {
  let known = resumedSession === undefined || totals.has(resumedSession);
  return {
    load: () => Promise.resolve(),
    beginQuery: () => undefined,
    endQuery: () => undefined,
    resultCostUsd: (_queryId, result) => {
      const { session_id: session, total_cost_usd: total } = result;
      if (
        typeof session !== 'string' ||
        typeof total !== 'number' ||
        !Number.isFinite(total) ||
        total < 0
      )
        return undefined;
      const before = totals.get(session) ?? 0;
      const lower = total < before;
      const zeroOfFailedResult = total === 0 && (lower || !known);
      if (zeroOfFailedResult) return undefined;
      totals.delete(session);
      totals.set(session, total);
      const [oldest] = totals.keys();
      if (totals.size > SESSION_TOTALS_MAX && oldest !== undefined)
        totals.delete(oldest);
      const cost = known && !lower ? total - before : undefined;
      known = true;
      return cost;
    },
  };
}

let codexPortInstalled = false;

const callGates = new WeakMap<DelegationParent, DelegationCallGate>();

const feedGuidance = (feed: ChildFeed | undefined): string =>
  feed ? `\n${feed.systemPrompt()}` : '';

const CODEX_TOOL_HOST: CodexDelegationToolHost<DelegateTurnTools, ChildFeed> = {
  createTools: ({
    delegation,
    appTools,
    ledger,
    authorizeLedger,
    threadId,
  }) => {
    const refuses = delegation && callGates.get(delegation);
    return createCodexToolsOfDelegate({
      threadId,
      ...(delegation && refuses && { delegation, refuses }),
      ...(appTools && { appTools }),
      ...(ledger && { ledger: ledger.tools }),
      ...(authorizeLedger && { authorizeLedger }),
    });
  },
  appToolGuidance: (appTools) =>
    appTools ? `\n${appTools.guidance('codex')}` : '',
  ledgerGuidance: feedGuidance,
  retainLedger: (context, _delegation, open) =>
    open?.(context) ?? Promise.resolve(undefined),
};

function installCodexPort(dataRoot: string): void {
  if (codexPortInstalled) return;
  const delegation = narrow<CodexProviderHostDelegationPort>(
    'codex.delegation',
    {
      childDelegationGuidance: () => '',
      createDefaultCommandOutputSpools: () =>
        createDaemonCommandOutputSpools(dataRoot),
      createDelegationChildNormalizer: (agentBlockId, options) =>
        new DelegationChildNormalizer(agentBlockId, {
          ...options,
          projectCodexThreadItem,
        }),
      createDelegationTranscriptRecorder: (limits) =>
        new DelegationTranscriptRecorder(limits),
      delegationStreamPreviewLimits: DELEGATION_STREAM_PREVIEW_LIMITS,
      codexDelegationReadOnlyProfile: CODEX_DELEGATION_READ_ONLY_PROFILE,
      codexDelegationWriteProfile: CODEX_DELEGATION_WRITE_PROFILE,
      buildCodexDelegationPermissionProfiles: (options) =>
        buildCodexDelegationPermissionProfiles({
          ...options,
          ambientSecretDirectory: agentSecretAmbientEnvDirUnder(dataRoot),
        }),
    },
  );
  configureCodexProviderHostPort(
    narrow<CodexProviderHostPort>('CodexProviderHostPort', { delegation }),
  );
  codexPortInstalled = true;
}

interface ChildItems {
  readonly given: DelegateCapabilities | undefined;
  readonly agentServers: ReadonlySet<string>;
  readonly leftOut: readonly NamedAgentItem[];
}

export function createDaemonDelegatedChildren(
  options: DaemonDelegatedChildrenOptions,
): DaemonAgentSubagentHarness {
  const { dataRoot, parents, reportError } = options;
  const sessionTotals = new Map<string, number>();

  const folder = async (
    context: LocalDelegationContext,
    prefix: string,
  ): Promise<string> => {
    const created = await realpath(
      await mkdtemp(join(options.temporaryRoot ?? tmpdir(), prefix)),
    );
    context.retain(() => rm(created, { recursive: true, force: true }), {
      label: 'background-task-dir',
      phase: 'preparation',
    });
    await assertPrivateDirectoryAcl(created);
    return created;
  };

  const scopeOf = (child: TakenDaemonChild): WorkerAgentTurnScope => {
    const { projectId, worktreeId, chatId } = child.request.parent;
    return { workspaceId: projectId, worktreeId, chatId };
  };
  const hidingOf = (child: TakenDaemonChild): DaemonSecretHiding | undefined =>
    parents.hiding?.(scopeOf(child), child.request.cwd);
  const shownReasons = (
    child: TakenDaemonChild,
    reasons: readonly string[],
  ): readonly string[] => {
    const hide = hidingOf(child);
    return hide ? hiddenReasons(hide, reasons) : reasons;
  };
  const starterOf = (child: TakenDaemonChild): Promise<DaemonTurnStarter> => {
    const { userMessageId } = child.request.parent;
    return userMessageId === undefined
      ? Promise.resolve('unknown')
      : parents.starter(scopeOf(child), userMessageId, child.turnRunId);
  };
  const secretsKept = async (child: TakenDaemonChild): Promise<boolean> =>
    (await parents.secretsKept?.(scopeOf(child)).catch(() => true)) === true;
  const mayRun = async (child: TakenDaemonChild): Promise<boolean> =>
    parents.live(child.turnRunId) &&
    mayUseChatTools(
      await starterOf(child).catch((): DaemonTurnStarter => 'unknown'),
    ) &&
    !(await secretsKept(child)) &&
    parents.live(child.turnRunId);

  const approvalsOf = new WeakMap<TakenDaemonChild, DaemonChildApprovals>();
  const feedOf = async (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
  ): Promise<ChildFeed | undefined> => {
    const feed = await parents
      .feed?.(
        child,
        () => !context.signal.aborted && parents.live(child.turnRunId),
      )
      .catch((error: unknown) => {
        reportError(error);
        return undefined;
      });
    if (feed)
      context.retain(
        () => {
          feed.dispose();
          return Promise.resolve();
        },
        { label: 'ledger-tools', phase: 'parent' },
      );
    return feed;
  };
  const appToolsOf = async (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
    tools: DelegationNativePolicy,
  ): Promise<DelegateTurnTools | undefined> => {
    try {
      const route = await parents.appTools?.(
        child,
        isDelegateTurnTool,
        context.signal,
      );
      if (!route) return undefined;
      context.retain(() => {
        route.close();
        return Promise.resolve();
      });
      return await delegateTurnTools({
        route: route.local,
        isolated: child.request.task.isolation === 'worktree',
        authorize: (name, readOnly, callId, signal) =>
          tools.authorizeAppTool(
            options.toolsNamespace,
            name,
            readOnly,
            callId,
            signal,
          ),
      });
    } catch (error) {
      reportError(error);
      return undefined;
    }
  };
  const nestedOf = async (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
  ): Promise<DelegationParent | undefined> => {
    const nested = await parents.nested?.(child);
    if (!nested) return undefined;
    const { harness } = nested.options;
    callGates.set(nested, async (name, input, callId, callSignal) => {
      const usable = async (): Promise<boolean> =>
        nested.active &&
        !context.signal.aborted &&
        callSignal?.aborted !== true &&
        !parents.stopping(child.turnRunId) &&
        (await mayRun(child));
      const approvals = approvalsOf.get(child);
      if (!approvals || !(await usable()))
        return 'The owning delegate is unavailable.';
      const toolName =
        harness === 'claude' ? `mcp__${options.toolsNamespace}__${name}` : name;
      const target = { kind: 'tool', toolName } as const;
      if (name === nested.options.names.requestSteering)
        return (await approvals.evaluate(target)) !== 'deny' && (await usable())
          ? undefined
          : `${name} was denied by the approval policy.`;
      let asked = false;
      const { workspaceId: projectId, worktreeId, chatId } = scopeOf(child);
      const hide = await hidingSettingsValues(
        options.approvals,
        { projectId, worktreeId, chatId },
        context.signal,
        hidingOf(child),
      );
      const { decision, unhidden } = await approvals
        .check(target, {
          title: `Delegated task wants to use ${name}`,
          details: delegateToolDetails(hide, toolName, input),
          suggestedTarget: target,
          toolUseId: callId,
          subagentId: child.request.delegationId,
          signal: callSignal
            ? AbortSignal.any([context.signal, callSignal])
            : context.signal,
          onAwaitingUser: () => {
            asked = true;
            void context
              .emit({ type: 'approval', pending: true })
              .catch(reportError);
          },
        })
        .finally(() =>
          asked
            ? context.emit({ type: 'approval', pending: false })
            : undefined,
        );
      if (decision === 'allow' && (await usable())) return undefined;
      return unhidden ?? `${name} was denied by the approval policy.`;
    });
    return nested;
  };

  const person = (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
    harness: 'claude' | 'codex',
    cwd: string,
    card: DelegatePersonCard,
  ): Promise<boolean> => {
    const scope = scopeOf(child);
    const hide = parents.hiding?.(scope, cwd);
    return askPersonForDelegate(
      {
        port: options.approvals,
        turnRunId: child.turnRunId,
        scope,
        harness,
        signal: context.signal,
        starter: () => starterOf(child),
        ...(hide && { hide }),
      },
      { ...card, subagentId: child.request.delegationId },
    );
  };

  const policyOf = async (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
    harness: 'claude' | 'codex',
    readRoots: readonly string[],
    { given, agentServers, leftOut }: ChildItems,
    nested: DelegationParent | undefined,
  ): Promise<DelegationNativePolicy> => {
    const { request, turnRunId } = child;
    const cwd = await realpath(request.cwd);
    if (!(await mayRun(child)) || context.signal.aborted)
      throw new DelegationRunnerError({
        code: 'route_unavailable',
        message: 'The captured child route lost its authority before launch.',
        retryable: false,
      });
    const scope = scopeOf(child);
    const hide = parents.hiding?.(scope, cwd);
    const approval = await openDaemonChildApprovals({
      port: options.approvals,
      dataRoot,
      turnRunId,
      scope,
      harness,
      cwd,
      signal: context.signal,
      storedMode: () => parents.storedMode(scope),
      runningMode: () => parents.runningMode(turnRunId),
      starter: () => starterOf(child),
      ...(parents.limit && {
        limit: (approvalMode, call, kind): Promise<string | null> => {
          const { userMessageId: messageId } = request.parent;
          return messageId === undefined || !parents.limit
            ? Promise.reject(new Error('This delegate names no turn.'))
            : parents.limit({ scope, messageId, approvalMode }, call, kind);
        },
      }),
      revisionKey: () => parents.revisionKey(scope),
      givenRoots: given?.readRoots ?? [],
      ...(hide && { hide }),
    });
    approvalsOf.set(child, approval);
    context.retain(
      () => {
        approval.dispose();
        return Promise.resolve();
      },
      { label: 'approval-session', phase: 'preparation' },
    );
    const { projectId } = request.parent;
    const hint =
      request.task.isolation === 'worktree'
        ? await options.setupHint?.({
            projectId,
            parentCwd: parents.cwd?.(request.parent) ?? cwd,
            checkout: cwd,
            harness,
          })
        : undefined;
    const instructions = [
      hint,
      request.route.agentOverlay?.systemPromptAppend,
      leftOut.length > 0 && daemonAgentLeftOut(leftOut),
      nested?.options.requestSteering &&
        nested.options.names.requestSteering &&
        daemonSteeringGuidance(nested.options.names.requestSteering),
      nested?.delegationToolsEnabled
        ? DAEMON_NESTED_DELEGATION_GUIDANCE
        : request.task.allowNestedDelegation === true &&
          DAEMON_NESTED_DELEGATION_AT_LIMIT,
    ]
      .filter(Boolean)
      .join('\n\n');
    return new DelegationNativePolicy({
      cwd,
      ...(instructions && { instructions }),
      ...(harness === 'codex' && {
        gitAccess: await resolveDelegationGitAccess(
          cwd,
          context.signal,
          options.gitExecutable,
        ),
      }),
      approval: withAskedServers(approval, agentServers, (card) =>
        person(child, context, harness, cwd, card),
      ),
      delegationId: request.delegationId,
      signal: context.signal,
      readRoots: [...readRoots, ...(given?.readRoots ?? [])],
      mcpServerNames: given?.mcpServerNames ?? [],
      skillNames: given?.claude?.skillNames ?? [],
      writable: () => parents.live(turnRunId) && !parents.planning(turnRunId),
      writePaths: request.task.permissions?.writePaths ?? [],
      emit: (event) => context.emit(event),
      mode: () => approval.mode(),
      allowed: async () =>
        !(await secretsKept(child)) &&
        !context.signal.aborted &&
        parents.live(turnRunId) &&
        !parents.stopping(turnRunId),
    });
  };

  const capabilitiesOf = async (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
    harness: 'claude' | 'codex',
  ): Promise<DelegateCapabilities | undefined> => {
    const given = await Promise.resolve(
      parents.capabilities(
        child,
        harness,
        await realpath(child.request.cwd),
        context.signal,
      ),
    ).catch((error: unknown) => {
      if (context.signal.aborted) throw error;
      throw new DelegationRunnerError({
        code: 'capability_unavailable',
        message:
          error instanceof AgentTurnUnpreparedError
            ? delegateUnpreparedText(shownReasons(child, error.reasons))
            : DAEMON_CHILD_CAPABILITIES_UNREAD,
        retryable: !(error instanceof AgentTurnUnpreparedError),
      });
    });
    if (given)
      context.retain(
        () => {
          given.release();
          return Promise.resolve();
        },
        { label: 'mcp-session', phase: 'preparation' },
      );
    return given;
  };

  const itemsOf = async (
    child: TakenDaemonChild,
    context: LocalDelegationContext,
    harness: 'claude' | 'codex',
  ): Promise<ChildItems> => {
    const given = await capabilitiesOf(child, context, harness);
    const nothing = { given, agentServers: new Set<string>(), leftOut: [] };
    const refuse = (message: string, retryable = false): never => {
      throw new DelegationRunnerError({
        code: 'capability_unavailable',
        message: shownReasons(child, [message]).join(' '),
        retryable,
      });
    };
    const unprepared = (error: unknown): never => {
      if (context.signal.aborted) throw error;
      return error instanceof AgentTurnUnpreparedError
        ? refuse(delegateUnpreparedText(shownReasons(child, error.reasons)))
        : refuse(DAEMON_CHILD_CAPABILITIES_UNREAD, true);
    };
    const cwd = await realpath(child.request.cwd);
    const own = await parents
      .agentItems?.(child, harness, cwd, context.signal)
      .catch(unprepared);
    if (!own) return nothing;
    const { agent, items } = own;
    const { leftOut, extras } = items;
    if (extras.length === 0) return { ...nothing, leftOut };
    const { title, description, list } = daemonAgentItemsCard(
      agent,
      extras.map((extra) => ({
        item: namedAgentItem(extra),
        servers: extra.servers.map(({ name }) => name),
      })),
      leftOut,
    );
    const waiting = (pending: boolean): void =>
      void context.emit({ type: 'approval', pending }).catch(reportError);
    const allowed = await person(child, context, harness, cwd, {
      title,
      description,
      details: { kind: 'tool', toolName: 'Start Agent', inputSummary: list },
      onAwaitingUser: () => waiting(true),
    }).finally(() => waiting(false));
    if (!allowed || parents.stopping(child.turnRunId) || !(await mayRun(child)))
      return refuse(daemonAgentItemsRefused(agent));
    const loaded = await own.load(given).catch(unprepared);
    context.retain(
      () => {
        loaded.given.release();
        return Promise.resolve();
      },
      { label: 'mcp-session', phase: 'preparation' },
    );
    if (loaded.taken !== undefined)
      return refuse(daemonAgentServerTaken(agent, loaded.taken));
    return {
      given: loaded.given,
      agentServers: new Set(loaded.servers),
      leftOut,
    };
  };

  const claudeRunner = (
    child: TakenDaemonChild,
    { env: lease, sdkModel, claudeFolder }: DaemonChildPayment,
  ): LocalDelegationRunner => {
    const costs = runCosts(sessionTotals, child.request.resumeSessionId);
    let nested: DelegationParent | undefined;
    let feed: ChildFeed | undefined;
    const settings = createDelegatedClaudeSettings<
      NonNullable<Parameters<ClaudeHost['query']>[0]['options']>,
      ReturnType<ClaudeHost['query']>
    >({
      gate: options.agentSettings,
      stopped: (message) =>
        new DelegationRunnerError({
          code: 'capability_unavailable',
          message,
          retryable: true,
        }),
      tell: (text) => options.tellInChat?.(child.request, text),
    });
    return createClaudeDelegationRunner<DelegateTurnTools, ChildFeed>({
      host: {
        ...options.claude,
        query: (input) => {
          const asked = input.options ?? {};
          if (!lease && claudeSettingsNamePayer(asked))
            throw new DelegationRunnerError({
              code: 'auth_required',
              message: DAEMON_CHILD_SETTINGS_PAYER,
              retryable: false,
            });
          return settings.query(
            withClaudeProjectSettings(asked, {
              localMemoryEnabled: true,
              leased: lease !== undefined,
              ...(lease && { routeEnv: lease }),
              fixedPayer: true,
              fixedModelIds: fullModelIds(child.request.route.runtimeModelId),
              skillsRunNoShell: true,
            }),
            (guarded) => options.claude.query({ ...input, options: guarded }),
          );
        },
        namespace: options.toolsNamespace,
        ambientSecretDenyRules: () => [],
        costs: () => costs,
        createTools: ({
          namespace,
          delegation,
          appTools,
          ledger,
          authorizeLedger,
        }) => {
          const refuses = delegation && callGates.get(delegation);
          return createClaudeDelegateTools({
            namespace,
            sdk: { createSdkMcpServer, tool },
            ...(delegation && refuses && { delegation, refuses }),
            ...(appTools && { appTools }),
            ...(ledger && { ledger: ledger.tools }),
            ...(authorizeLedger && { authorizeLedger }),
          });
        },
        delegationGuidance: () => '',
        appToolGuidance: (appTools) =>
          appTools ? `\n${appTools.guidance('claude')}` : '',
        ledgerGuidance: feedGuidance,
        retainLedger: (context, _delegation, open) =>
          open?.(context) ?? Promise.resolve(undefined),
      },
      available: () => Promise.resolve({ available: true }),
      transcriptPort: options.transcriptPort(child.request.parent),
      delegation: () => nested,
      ledger: () => Promise.resolve(feed),
      reportError,
      prepare: async (context) => {
        const tasks = await folder(context, 'delegated-tasks-');
        const temporary = await folder(context, 'delegated-runtime-');
        const items = await itemsOf(child, context, 'claude');
        const { given } = items;
        feed = await feedOf(child, context);
        nested = await nestedOf(child, context);
        const tools = await policyOf(
          child,
          context,
          'claude',
          [tasks],
          items,
          nested,
        );
        const appTools = await appToolsOf(child, context, tools);
        const { environment } = options;
        const windows = hostOperatingSystem() === 'win32';
        const place = claudeFolder ? claudePlaceOf(claudeFolder) : {};
        const claudeConfigDirectory =
          place.configDir ??
          (place.home === undefined
            ? environment.CLAUDE_CONFIG_DIR
            : undefined);
        const home = place.home ?? homedir();
        await settings.open(tools.cwd);
        context.retain(
          () => {
            settings.close();
            return Promise.resolve();
          },
          { label: 'agent-settings', phase: 'preparation' },
        );
        const pluginPlaces = {
          home,
          cwd: tools.cwd,
          ...(claudeConfigDirectory && { configDir: claudeConfigDirectory }),
        };
        await assertClaudeSettingsUsable(tools.cwd, {
          HOME: home,
          CLAUDE_CONFIG_DIR: claudeConfigDirectory,
        }).catch((error: unknown) => {
          throw error instanceof ClaudeSettingsFileRefusedError
            ? new DelegationRunnerError({
                code: 'capability_unavailable',
                message: error.message,
                retryable: false,
              })
            : error;
        });
        return {
          model: sdkModel ?? child.request.route.runtimeModelId,
          tools,
          ...(appTools && { appTools }),
          ...(given?.claude && {
            plugins: given.claude.plugins.map((path) => ({
              type: 'local' as const,
              path,
              skipMcpDiscovery: true,
            })),
            skillNames: given.claude.skillNames,
            mcpServers: given.claude.mcpServers,
            providerGatedMcpServers: given.mcpServerNames,
          }),
          ambientPluginIds: [
            ...(await resolveAmbientClaudePluginIds(pluginPlaces)),
            ...resolveAutoLoadedClaudeModPluginIds(pluginPlaces),
          ],
          environment: {
            ...buildDelegationClaudeEnvironment({
              canonicalHome: home,
              temporaryDirectory: temporary,
              backgroundTaskDirectory: tasks,
              ...(claudeConfigDirectory && { claudeConfigDirectory }),
              credentials: {},
              commandPath: environment.PATH ?? environment.Path ?? '',
              ...(windows && {
                windowsDirectory:
                  process.env.SystemRoot ?? process.env.SYSTEMROOT,
                gitBashPath: resolveWindowsGitBash(process.env) ?? undefined,
                windowsProfile: Object.fromEntries(
                  DELEGATION_WINDOWS_PROFILE_KEYS.map((key) => [
                    key,
                    process.env[key],
                  ]),
                ),
              }),
            }),
            ...(environment.USER && { USER: environment.USER }),
            ...(environment.LOGNAME && { LOGNAME: environment.LOGNAME }),
            ...(lease && { ...lease, ...CLAUDE_HOST_ROUTED_ENV }),
          },
        };
      },
    });
  };

  const codexRunner = (
    child: TakenDaemonChild,
    { codexConfig, sdkModel }: DaemonChildPayment,
  ): LocalDelegationRunner => {
    const leased = codexConfig && leasedCodexConfig(codexConfig);
    installCodexPort(dataRoot);
    let nested: DelegationParent | undefined;
    let feed: ChildFeed | undefined;
    let signInOfWholeRun: Promise<string> | undefined;
    return createCodexDelegationRunnerWithTools(
      {
        available: () => Promise.resolve({ available: true }),
        runtime: options.codex,
        transcriptPort: options.transcriptPort(child.request.parent),
        delegation: () => nested,
        ledger: () => Promise.resolve(feed),
        reportError,
        prepare: async (context) => {
          const items = await itemsOf(child, context, 'codex');
          const { given } = items;
          feed = await feedOf(child, context);
          nested = await nestedOf(child, context);
          const tools = await policyOf(
            child,
            context,
            'codex',
            [],
            items,
            nested,
          );
          const appTools = await appToolsOf(child, context, tools);
          const mock = resolveAnthropicMockEnvOverride();
          return {
            model:
              typeof leased?.model === 'string'
                ? leased.model
                : (sdkModel ?? child.request.route.runtimeModelId),
            tools,
            ...(appTools && { appTools }),
            ...(given?.codex && {
              selectedCapabilityRoots: given.codex.roots,
              selectedMcpServers: given.codex.mcpServers,
              providerGatedMcpServers: given.mcpServerNames,
            }),
            config: leased
              ? leased
              : mock
                ? {
                    model_provider: 'delegation_mock',
                    model_providers: {
                      delegation_mock: {
                        name: 'Delegation mock',
                        base_url: `${mock.ANTHROPIC_BASE_URL}/v1`,
                        wire_api: 'responses',
                        requires_openai_auth: false,
                        http_headers: {
                          Authorization: `Bearer ${mock.ANTHROPIC_API_KEY}`,
                        },
                      },
                    },
                  }
                : {},
            commandEnvironment: await delegatedCodexCommandEnvironment(
              options.environment.PATH ?? options.environment.Path ?? '',
              context,
              {
                dataDirectories: [
                  dataRoot,
                  ...(options.secureDataRoot ? [options.secureDataRoot] : []),
                ],
                warn: (message) => reportError(new Error(message)),
              },
            ),
            profile: {
              environmentPolicy: 'restricted',
              includeCanopySecrets: false,
              logicalWorkspaceEnvironmentId: `daemon:${child.request.parent.projectId}:delegation`,
              configArgs: delegationCodexConfigArgs(),
              commandDirectories: tools.gitAccess.commandDirectories,
              ...(mock && { mockProviderId: 'delegation-e2e' }),
              ...(!leased &&
                !mock && {
                  signedInAccount: await (signInOfWholeRun ??=
                    ownCodexSignIn()),
                }),
            },
          };
        },
      },
      CODEX_TOOL_HOST,
    );
  };

  return {
    async run({ params, signal }) {
      const child = options.stage.take(params.subagentRunId);
      if (!child) return 'failed';
      let status: string | undefined;
      const { request } = child;
      let payment: DaemonChildPayment | undefined;
      const refuse = (error?: AgentDelegationError): Promise<void> =>
        child
          .sink({
            delegationId: request.delegationId,
            runGeneration: request.runGeneration,
            sequence: 1,
            occurredAt: Date.now(),
            event: {
              type: 'terminal',
              status: 'failed',
              error: error ?? {
                code: 'parent_unavailable',
                message: 'The delegation parent is no longer active.',
                retryable: false,
              },
            },
          })
          .catch(reportError);
      try {
        const harness = request.route.harnessId;
        if (
          (harness !== 'claude' && harness !== 'codex') ||
          params.harnessId !== harness ||
          params.delegationId !== request.delegationId ||
          params.runGeneration !== request.runGeneration ||
          signal.aborted ||
          !(await mayRun(child))
        ) {
          await refuse();
          return 'failed';
        }
        const paid = await parents.pay(
          child,
          AbortSignal.any([request.signal, signal]),
        );
        if (!paid.ok) {
          await refuse(paid.error);
          return 'failed';
        }
        payment = paid.payment;
        const unpaid = new AbortController();
        payment.onLost(() => unpaid.abort());
        const over = AbortSignal.any([signal, unpaid.signal]);
        if (over.aborted || !(await mayRun(child))) {
          await refuse();
          return 'failed';
        }
        const runner =
          harness === 'claude'
            ? claudeRunner(child, payment)
            : codexRunner(child, payment);
        let ended: () => void = () => undefined;
        const end = new Promise<void>((resolve) => {
          ended = resolve;
        });
        const handle = await runner.start(
          { ...request, signal: AbortSignal.any([request.signal, over]) },
          async (event) => {
            try {
              await child.sink(event);
            } finally {
              if (event.event.type === 'terminal') {
                status = event.event.status;
                ended();
              }
            }
          },
        );
        child.bindSteer((message) => runner.steer(handle, message));
        const stop = (): void =>
          void runner.stop(handle, CHILD_ENDED).then(ended, ended);
        over.addEventListener('abort', stop, { once: true });
        if (over.aborted) stop();
        await end;
        over.removeEventListener('abort', stop);
        await runner.close(handle);
        return status === 'completed' ? 'completed' : 'failed';
      } catch (error) {
        reportError(error);
        if (status === undefined) await refuse();
        return 'failed';
      } finally {
        payment?.release();
        child.finish();
      }
    },
  };
}
