import type { UUID } from 'node:crypto';
import type {
  HookJSONOutput,
  McpSdkServerConfigWithInstance,
  McpServerConfig,
  PermissionResult,
  Query,
  SDKResultMessage,
  SDKUserMessage,
  SpawnedProcess,
  SpawnOptions,
  query,
} from '@anthropic-ai/claude-agent-sdk';
import { delegationBlockId } from '@canopy/agent-transcript';
import { DelegationChildNormalizer } from '@canopy/core-runtime/node/chat/delegation-streaming/child-row-normalizers';
import {
  DELEGATION_STREAM_PREVIEW_LIMITS,
  DelegationTranscriptRecorder,
} from '@canopy/core-runtime/node/chat/delegation-streaming/transcript-recorder';
import {
  AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT,
  classifyAgentFailure,
  type AgentFailureClassification,
} from '@canopy/execution-engine/agent-failures';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import type { AgentDelegationUsage } from '@canopy/protocol/delegation';
import { chatInputRefusal } from '@canopy/protocol/remote-control/shell/input-delivery';
import { buildClaudeThinkingOptions } from '@canopy/desktop-shared/types';
import { claudePermissionModeFor } from '@canopy/desktop-shared/node/claude/claude-approval-adapter';
import {
  ClaudeSessionMcpServers,
  gatedClaudeMcpTarget,
} from '@canopy/desktop-shared/node/claude/claude-session-mcp-servers';
import { ClaudeInputDelivery } from '../providers/claude/claude-input-delivery';
import type {
  ResolvedAgentRouteSnapshot,
  RunnerAvailability,
} from '../../delegation/types';
import {
  DelegationRunnerError,
  LocalDelegationRunner,
  type LocalDelegationContext,
  type LocalDelegationOutcome,
} from '../../delegation/local-runner';
import {
  DELEGATION_NATIVE_CLAUDE_TOOLS,
  DELEGATION_NATIVE_PRIVATE_PATTERNS,
  delegatedToolDenialReason,
  type DelegationNativePolicy,
} from '../../delegation/native-policy';
import type { DelegationParent } from '../../delegation/parent';
import type {
  DelegationTranscriptChange,
  DelegationTranscriptPort,
} from '../../delegation/transcript-port';
import type {
  DelegationCapabilityReloadController,
  DelegationCapabilityReloadHost,
  PendingDelegationCapabilityReload,
} from './capability-reload';
import { ChildAppendQueue } from './child-append-queue';
import { ClaudeDelegationUsage } from './claude-usage';
import { delegationStopSignal } from './stop-signal';

export {
  createClaudeDelegateTools,
  delegateTurnTools,
  isDelegateTurnTool,
  type DelegateTurnTools,
  type DelegateLedger,
  type DelegationCallGate,
} from '../../delegation/delegation-tools';

export interface ClaudeDelegationAppTools {
  toolForClaudeName(name: string): { readonly key: string } | undefined;
}

export interface ClaudeDelegationToolGroup {
  owns(name: string): boolean;
  bind(
    name: string,
    input: unknown,
    callId: string,
  ): ReturnType<DelegationParent['bindClaude']>;
  ownsAppTool(name: string): boolean;
  readonly server: McpSdkServerConfigWithInstance;
}

export interface ClaudeDelegationCosts {
  load(): Promise<void>;
  beginQuery(
    queryId: string,
    startedFrom?: { readonly sessionId: string; readonly fork: boolean },
  ): void;
  endQuery(queryId: string): void;
  resultCostUsd(
    queryId: string,
    result: Record<string, unknown>,
    model: string,
  ): number | undefined;
}

export interface ClaudeDelegationHost<
  AppTools extends ClaudeDelegationAppTools,
  Ledger,
> {
  readonly namespace: string;
  readonly query: typeof query;
  readonly executablePath: () => string;
  readonly spawn: (
    options: SpawnOptions,
    owner: { readonly sessionKey: string; readonly delegationId: string },
  ) => SpawnedProcess & { readonly pid?: number | null | undefined };
  readonly ambientSecretDenyRules: () => readonly string[];
  readonly costs: () => ClaudeDelegationCosts;
  readonly createTools: (options: {
    readonly namespace: string;
    readonly delegation?: DelegationParent;
    readonly appTools?: AppTools;
    readonly ledger?: Ledger;
    readonly authorizeLedger?: (
      tool: string,
      readOnly: boolean,
      callId: string,
      signal?: AbortSignal,
    ) => Promise<boolean>;
  }) => ClaudeDelegationToolGroup | undefined;
  readonly delegationGuidance: (parent: DelegationParent | undefined) => string;
  readonly appToolGuidance: (appTools: AppTools | undefined) => string;
  readonly ledgerGuidance: (ledger: Ledger | undefined) => string;
  readonly retainLedger: (
    context: LocalDelegationContext,
    delegation: DelegationParent | undefined,
    open:
      | ((context: LocalDelegationContext) => Promise<Ledger | undefined>)
      | undefined,
  ) => Promise<Ledger | undefined>;
}

async function refuseDisallowedContinuation(prepared: {
  readonly admitContinuation?: () => Promise<string | undefined>;
}): Promise<void> {
  const refusal = await prepared.admitContinuation?.();
  if (refusal)
    throw new DelegationRunnerError({
      code: 'policy_blocked',
      message: refusal,
      retryable: false,
    });
}

export interface ClaudeDelegationPreparation<
  AppTools extends ClaudeDelegationAppTools = ClaudeDelegationAppTools,
> {
  readonly waitForQuotaRecovery?: (
    failure: AgentFailureClassification,
    signal?: AbortSignal,
  ) => Promise<void>;
  readonly admitContinuation?: () => Promise<string | undefined>;
  readonly model: string;
  readonly environment: Record<string, string>;
  readonly tools: DelegationNativePolicy;
  readonly plugins?: readonly {
    type: 'local';
    path: string;
    skipMcpDiscovery?: boolean;
  }[];
  readonly skillNames?: readonly string[];
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly providerGatedMcpServers?: readonly string[];
  readonly appTools?: AppTools;
  readonly ambientPluginIds?: readonly string[];
  readonly capabilityReload?: {
    readonly controller: DelegationCapabilityReloadController;
    readonly host: DelegationCapabilityReloadHost<
      ClaudeDelegationPreparation<AppTools>
    >;
  };
}

export const DELEGATED_CLAUDE_SETTING_SOURCES = [
  'user',
  'project',
  'local',
] as const;

function sdkFailureMessage(
  result: SDKResultMessage,
  assistantError: string | undefined,
  hasPartialText: boolean,
): string {
  const detail =
    result.subtype === 'success'
      ? result.result
      : result.errors.filter((error) => error.trim()).join('; ');
  const reason = detail.trim() || assistantError || result.subtype;
  const safeReason = redactSecrets(reason)
    .replace(/[A-Za-z0-9_\-+/=]{40,}/g, '<redacted>')
    .replace(/\s+/g, ' ')
    .trim();
  const suffix = hasPartialText ? ' Retained partial output is available.' : '';
  const prefix = 'The delegated SDK turn failed: ';
  return `${prefix}${safeReason.slice(0, 4096 - prefix.length - suffix.length)}${suffix}`;
}

function selectedMcpTool(
  name: string,
  servers: Readonly<Record<string, McpServerConfig>>,
): boolean {
  return Object.keys(servers).some((server) => {
    const prefix = `mcp__${server}__`;
    const tool = name.startsWith(prefix) ? name.slice(prefix.length) : '';
    return Boolean(tool);
  });
}

function managedMessage(message: string): string {
  return message.trimStart().startsWith('/')
    ? `Managed delegated task:\n${message}`
    : message;
}

function isUUID(value: string): value is UUID {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function toolUseIdsFor(
  event: unknown,
  isTarget: (name: string) => boolean,
): string[] {
  const content = record(record(event)?.message)?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const raw of content) {
    const block = record(raw);
    if (
      block?.type === 'tool_use' &&
      typeof block.id === 'string' &&
      typeof block.name === 'string' &&
      isTarget(block.name)
    )
      ids.push(block.id);
  }
  return ids;
}

function toolResultIdsFor(event: unknown): string[] {
  const content = record(record(event)?.message)?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const raw of content) {
    const block = record(raw);
    if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
      ids.push(block.tool_use_id);
  }
  return ids;
}

function sumDelegationUsage(
  a: AgentDelegationUsage,
  b: AgentDelegationUsage,
): AgentDelegationUsage {
  const sum: {
    -readonly [K in keyof AgentDelegationUsage]?: number;
  } = {};
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheCreationInputTokens',
  ] as const)
    if (a[key] !== undefined || b[key] !== undefined)
      sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
  return sum;
}

export function createClaudeDelegationRunner<
  AppTools extends ClaudeDelegationAppTools,
  Ledger,
>(options: {
  readonly host: ClaudeDelegationHost<AppTools, Ledger>;
  available: (route: ResolvedAgentRouteSnapshot) => Promise<RunnerAvailability>;
  prepare: (
    context: LocalDelegationContext,
  ) => Promise<ClaudeDelegationPreparation<AppTools>>;
  reportError: (error: unknown) => void;
  delegation?: (
    context: LocalDelegationContext,
  ) => DelegationParent | undefined;
  ledger?: (context: LocalDelegationContext) => Promise<Ledger | undefined>;
  transcriptPort?: DelegationTranscriptPort;
}): LocalDelegationRunner {
  const { host } = options;
  return new LocalDelegationRunner(
    'claude',
    'claude-sdk',
    options.available,
    async (context): Promise<LocalDelegationOutcome> => {
      let prepared = await options.prepare(context);
      const delegation = options.delegation?.(context);
      if (delegation)
        context.retain(
          () => {
            delegation.detach();
            return Promise.resolve();
          },
          { label: 'delegation-detach', phase: 'parent' },
        );
      const ledger = await host.retainLedger(
        context,
        delegation,
        options.ledger,
      );
      if (context.signal.aborted)
        throw new Error('Delegation cancelled before SDK launch');
      const costs = host.costs();
      await costs.load();
      const controller = new AbortController();
      let stream: Query | undefined = undefined;
      const processes: { process: SpawnedProcess; exited: Promise<void> }[] =
        [];
      const cancel = (): void => {
        controller.abort();
        stream?.close();
        prepared.capabilityReload?.controller.cancel();
        for (const child of processes)
          if (child.process.exitCode === null)
            child.process.kill(delegationStopSignal());
      };
      const cancelAndAwait = async (): Promise<void> => {
        cancel();
        await Promise.all(processes.map((child) => child.exited));
      };
      context.setInterrupt(cancelAndAwait);
      context.retain(cancelAndAwait, {
        label: 'native-process',
        phase: 'native',
      });
      const namespace = delegation?.options.namespace ?? host.namespace;
      const effort = context.request.route.effectiveThinkingLevel;
      if (effort === 'ultra')
        throw new DelegationRunnerError({
          code: 'capability_unavailable',
          message:
            'Ultra orchestration is unavailable in a managed delegated runner.',
          retryable: false,
        });

      const appendChildChanges = context.appendChildChanges;
      const childNormalizer = appendChildChanges
        ? new DelegationChildNormalizer(
            delegationBlockId(
              context.request.delegationId,
              context.request.runGeneration,
            ),
          )
        : undefined;
      const transcript = new DelegationTranscriptRecorder(
        childNormalizer ? DELEGATION_STREAM_PREVIEW_LIMITS : undefined,
      );
      const childAppends = appendChildChanges
        ? new ChildAppendQueue(appendChildChanges, (changes) =>
            childNormalizer?.acknowledge(changes),
          )
        : undefined;
      const queueNormalizedChanges = async (
        changes: readonly DelegationTranscriptChange[],
      ): Promise<void> => childAppends?.enqueue(changes);
      const appendNormalizedChanges = async (
        changes: readonly DelegationTranscriptChange[],
      ): Promise<void> => childAppends?.flush(changes);
      let costUsd = 0;
      let hasRecordedCost = false;
      let segmentIndex = 0;
      const withRunCost = (
        tokenUsage: AgentDelegationUsage,
      ): AgentDelegationUsage =>
        hasRecordedCost ? { ...tokenUsage, costUsd } : tokenUsage;
      let lastTranscript = 0;
      const flushTranscript = async (): Promise<void> => {
        const items = transcript.take();
        if (items?.length)
          await context.emit({
            type: 'transcript',
            items,
            truncated: transcript.truncated,
          });
      };
      let priorSegmentsUsage: AgentDelegationUsage = {};
      let usage: AgentDelegationUsage | undefined;
      let nativeSessionId = context.request.resumeSessionId;
      let startedEmitted = false;
      let inputDelivery = new ClaudeInputDelivery(
        `${context.request.delegationId}:${context.request.runGeneration}`,
        () => undefined,
        () => false,
      );
      let outcome: LocalDelegationOutcome | undefined;
      let streamFailure: Error | undefined;
      let nextPrompt = managedMessage(context.request.task.prompt);
      let text = '';

      // prettier-ignore
      try { for (;;) {
        if (context.signal.aborted) break;
        const queryId = `${context.request.delegationId}:${context.request.runGeneration}:${segmentIndex}`;
        segmentIndex += 1;
        const nested = host.createTools({
          namespace,
          ...(delegation ? { delegation } : {}),
          ...(prepared.appTools ? { appTools: prepared.appTools } : {}),
          ...(ledger
            ? {
                ledger,
                authorizeLedger: (
                  tool,
                  readOnly,
                  callId,
                  signal,
                ): Promise<boolean> =>
                  prepared.tools.authorizeAppTool(
                    host.namespace,
                    tool,
                    readOnly,
                    callId,
                    signal,
                  ),
              }
            : {}),
        });
        const selectedMcpServers = prepared.mcpServers ?? {};
        if (
          nested &&
          Object.prototype.hasOwnProperty.call(selectedMcpServers, namespace)
        )
          throw new DelegationRunnerError({
            code: 'capability_unavailable',
            message:
              'A selected Agent MCP server conflicts with managed delegation tools.',
            retryable: false,
          });
        const gatedServers = prepared.providerGatedMcpServers ?? [];
        const childMcpServers = new ClaudeSessionMcpServers(() => [
          ...Object.keys(selectedMcpServers),
          ...(nested ? [namespace] : []),
        ]);
        const privateReads = [
          ...DELEGATION_NATIVE_PRIVATE_PATTERNS.map(
            (pattern) => `Read(${pattern})`,
          ),
          ...host.ambientSecretDenyRules(),
        ];
        const allowed = prepared.skillNames?.length
          ? [...DELEGATION_NATIVE_CLAUDE_TOOLS, 'Skill']
          : DELEGATION_NATIVE_CLAUDE_TOOLS;

        const queryOptions: Parameters<typeof query>[0] = {
          prompt: nextPrompt,
          options: {
            cwd: prepared.tools.cwd,
            model: prepared.model,
            pathToClaudeCodeExecutable: host.executablePath(),
            abortController: controller,
            persistSession: true,
            ...(nativeSessionId ? { resume: nativeSessionId } : {}),
            includePartialMessages: true,
            systemPrompt: {
              type: 'custom',
              prompt: `${prepared.tools.instructions()}${host.delegationGuidance(delegation)}${host.appToolGuidance(prepared.appTools)}\nFor native file tools, the task path grants above apply. Bash uses the parent's command access and approval policy instead; do not assume it is confined by file-tool grants. For current or public information, use WebSearch and WebFetch; if they are refused, say so and why.${host.ledgerGuidance(ledger)}`,
              snapshot: false,
            },
            settingSources: [...DELEGATED_CLAUDE_SETTING_SOURCES],
            strictMcpConfig: true,
            skills: [...(prepared.skillNames ?? [])],
            ...(prepared.plugins?.length
              ? {
                  plugins: prepared.plugins.map((plugin) => ({
                    ...plugin,
                    skipMcpDiscovery: true,
                  })),
                }
              : {}),
            tools: allowed,
            allowedTools: [],
            mcpServers: nested
              ? { ...selectedMcpServers, [namespace]: nested.server }
              : selectedMcpServers,
            permissionMode: claudePermissionModeFor('auto', false),
            managedSettings: {
              permissions: { ask: ['*'], deny: privateReads },
            },
            settings: {
              permissions: { ask: ['*'], deny: privateReads },
              env: { CLAUDE_CODE_PLUGIN_DIRS: '' },
              ...(prepared.ambientPluginIds?.length
                ? {
                    enabledPlugins: Object.fromEntries(
                      prepared.ambientPluginIds.map((id) => [id, false]),
                    ),
                  }
                : {}),
            },
            hooks: {
              PreToolUse: [
                {
                  matcher: '*',
                  hooks: [
                    async (input, toolUseId): Promise<HookJSONOutput> => {
                      if (input.hook_event_name !== 'PreToolUse')
                        return { continue: true };
                      if (nested?.owns(input.tool_name)) {
                        const bound = nested.bind(
                          input.tool_name,
                          input.tool_input,
                          toolUseId ?? 'native',
                        );
                        return {
                          hookSpecificOutput: {
                            hookEventName: 'PreToolUse',
                            permissionDecision: bound.ok ? 'allow' : 'deny',
                            ...(bound.ok
                              ? { updatedInput: bound.value }
                              : {
                                  permissionDecisionReason:
                                    bound.error.message,
                                }),
                          },
                        };
                      }
                      const gatedMcp = gatedClaudeMcpTarget(
                        input.tool_name,
                        gatedServers,
                        gatedServers.length
                          ? await childMcpServers.forTool(
                              input.tool_name,
                              stream,
                              controller.signal,
                            )
                          : undefined,
                      );
                      if (gatedMcp) {
                        const approvedMcp =
                          'denied' in gatedMcp
                            ? false
                            : toolUseId
                              ? await prepared.tools.authorizeMcpToolUse(
                                  gatedMcp.server,
                                  gatedMcp.tool,
                                  input.tool_input,
                                  toolUseId,
                                )
                              : await prepared.tools.authorizeMcp(
                                  gatedMcp.server,
                                  gatedMcp.tool,
                                  input.tool_input,
                                  'native',
                                );
                        return {
                          hookSpecificOutput: {
                            hookEventName: 'PreToolUse',
                            permissionDecision: approvedMcp
                              ? 'allow'
                              : 'deny',
                            ...(approvedMcp
                              ? {}
                              : {
                                  permissionDecisionReason:
                                    'denied' in gatedMcp
                                      ? gatedMcp.denied
                                      : 'Delegated task permissions and parent approval policy',
                                }),
                          },
                        };
                      }
                      if (
                        selectedMcpTool(
                          input.tool_name,
                          selectedMcpServers,
                        ) ||
                        nested?.ownsAppTool(input.tool_name)
                      )
                        return {
                          hookSpecificOutput: {
                            hookEventName: 'PreToolUse',
                            permissionDecision: 'allow',
                          },
                        };
                      const approved = await prepared.tools.authorize(
                        input.tool_name,
                        input.tool_input,
                        toolUseId ?? 'native',
                      );
                      return {
                        hookSpecificOutput: {
                          hookEventName: 'PreToolUse',
                          permissionDecision: approved ? 'allow' : 'deny',
                          permissionDecisionReason:
                            (!approved &&
                              delegatedToolDenialReason(
                                input.tool_name,
                                input.tool_input,
                              )) ||
                            'Delegated task permissions and parent approval policy',
                        },
                      };
                    },
                  ],
                },
              ],
            },
            ...(effort ? buildClaudeThinkingOptions(effort) : {}),
            env: prepared.environment,
            spawnClaudeCodeProcess: (spawnOptions) => {
              const child = host.spawn(
                {
                  ...spawnOptions,
                  env: { ...prepared.environment },
                },
                {
                  sessionKey: context.request.parent.sessionKey,
                  delegationId: context.request.delegationId,
                },
              );
              const exited = new Promise<void>((resolve) => {
                child.once('exit', () => resolve());
                child.on('error', (error) => {
                  options.reportError(error);
                  if (child.pid === undefined) resolve();
                });
              });
              void exited.catch(options.reportError);
              processes.push({ process: child, exited });
              return child;
            },
            canUseTool: async (
              name,
              input,
              permission,
            ): Promise<PermissionResult> => {
              if (nested?.owns(name) || nested?.ownsAppTool(name))
                return { behavior: 'allow', updatedInput: input };
              const gatedMcp = gatedClaudeMcpTarget(
                name,
                gatedServers,
                gatedServers.length
                  ? await childMcpServers.forTool(
                      name,
                      stream,
                      controller.signal,
                    )
                  : undefined,
              );
              if (gatedMcp) {
                const approvedMcp =
                  'denied' in gatedMcp
                    ? false
                    : await prepared.tools.authorizeMcpToolUse(
                        gatedMcp.server,
                        gatedMcp.tool,
                        input,
                        permission.toolUseID,
                      );
                return approvedMcp
                  ? { behavior: 'allow', updatedInput: input }
                  : {
                      behavior: 'deny',
                      message:
                        'denied' in gatedMcp
                          ? gatedMcp.denied
                          : 'This tool is unavailable under the delegated task permissions.',
                    };
              }
              if (selectedMcpTool(name, selectedMcpServers))
                return { behavior: 'allow', updatedInput: input };
              return (await prepared.tools.authorize(
                name,
                input,
                permission.toolUseID,
              ))
                ? { behavior: 'allow', updatedInput: input }
                : {
                    behavior: 'deny',
                    message:
                      delegatedToolDenialReason(name, input) ??
                      'This tool is unavailable under the delegated task permissions.',
                  };
            },
          },
        };
        costs.beginQuery(
          queryId,
          nativeSessionId
            ? { sessionId: nativeSessionId, fork: false }
            : undefined,
        );
        try {
          stream = host.query(queryOptions);
        } catch (error) {
          costs.endQuery(queryId);
          throw error;
        }
        const activeQuery = stream;

        inputDelivery = new ClaudeInputDelivery(
          `${context.request.delegationId}:${context.request.runGeneration}`,
          () => undefined,
          () => false,
        );
        inputDelivery.setQuery(activeQuery);
        let liveSteering = true;
        const steerMessages = new Map<string, string>();
        context.setInterrupt(cancelAndAwait);
        context.setSteer((request) => {
          const uuid = request.attemptId;
          const sessionId = nativeSessionId;
          if (!liveSteering)
            return Promise.resolve({
              kind: 'rejected' as const,
              attemptId: uuid,
              reason: 'The delegated SDK turn has ended',
              fallback: 'ordinary' as const,
              refusal: chatInputRefusal('turn-ended'),
            });
          if (!isUUID(uuid))
            return Promise.resolve({
              kind: 'rejected' as const,
              attemptId: uuid,
              reason: 'The delegated session cannot correlate this message',
              refusal: chatInputRefusal('not-correlated'),
            });
          if (!sessionId)
            return Promise.resolve({
              kind: 'rejected' as const,
              attemptId: uuid,
              reason: 'The delegated session cannot correlate this message',
              fallback: 'ordinary' as const,
              refusal: chatInputRefusal('not-correlated'),
            });
          const admitted = prepared.admitContinuation
            ? prepared.admitContinuation()
            : Promise.resolve(undefined);
          return admitted.then((policyRefusal) => {
            if (policyRefusal)
              return {
                kind: 'rejected' as const,
                attemptId: uuid,
                reason: policyRefusal,
                refusal: chatInputRefusal('session-not-steerable'),
              };
            if (!liveSteering)
              return {
                kind: 'rejected' as const,
                attemptId: uuid,
                reason: 'The delegated SDK turn has ended',
                fallback: 'ordinary' as const,
                refusal: chatInputRefusal('turn-ended'),
              };
            steerMessages.set(uuid, request.message);
          return inputDelivery.submit(
            request.message,
            request.attemptId,
            request.attemptId,
            () => {
              const input =
                (async function* (): AsyncGenerator<SDKUserMessage> {
                  await Promise.resolve();
                  const steeringMessage: SDKUserMessage = {
                    type: 'user',
                    message: {
                      role: 'user',
                      content: managedMessage(request.message),
                    },
                    parent_tool_use_id: null,
                    uuid,
                    session_id: sessionId,
                  };
                  if (!inputDelivery.claimYield(uuid)) return;
                  yield steeringMessage;
                })();
              void activeQuery.streamInput(input).catch(() => {
                inputDelivery.rejectUnaccepted(
                  uuid,
                  'The delegated SDK could not accept steering input',
                );
              });
            },
          ).then((admission) =>
            admission.kind === 'rejected' &&
            admission.fallback === undefined &&
            admission.refusal?.code === 'steering-unavailable'
              ? { ...admission, fallback: 'ordinary' as const }
              : admission,
          );
          });
        });

        let lastProgress = 0;
        let assistantError: string | undefined;
        let quotaEvents: unknown[] = [];
        text = '';
        let segmentUsage = new ClaudeDelegationUsage();
        let undeliveredSteers: string[] = [];
        let continuedFrom:
          | { outcome: LocalDelegationOutcome; startedSteers: number }
          | undefined;
        const pendingLoadToolUseIds = new Set<string>();
        let deliveredReload: PendingDelegationCapabilityReload | undefined;
        const isLoadDeferredToolsCall = (name: string): boolean =>
          prepared.appTools?.toolForClaudeName(name)?.key ===
          'load_deferred_tools';

        try {
          for await (const event of activeQuery) {
            inputDelivery.observe(event);
            if (context.signal.aborted) break;
            transcript.claude(event);
            await queueNormalizedChanges(
              childNormalizer ? await childNormalizer.claude(event) : [],
            );
            if (transcript.limitExceeded && !childNormalizer) {
              cancel();
              throw new DelegationRunnerError({
                code: 'runtime_error',
                message:
                  'Delegated transcript exceeded the safe retention budget. The native turn was stopped.',
                retryable: false,
              });
            }
            if (
              Date.now() - lastTranscript >= 200 ||
              event.type === 'assistant' ||
              event.type === 'user'
            ) {
              await flushTranscript();
              lastTranscript = Date.now();
            }
            const capturedUsage = segmentUsage.receive(event);
            if (capturedUsage) {
              usage = withRunCost(
                sumDelegationUsage(priorSegmentsUsage, capturedUsage),
              );
              await context.emit({ type: 'usage', usage });
            }
            if (
              event.type === 'result' ||
              (event.type === 'assistant' && event.error)
            )
              quotaEvents = [...quotaEvents, event].slice(-4);
            if (event.type === 'system' && event.subtype === 'init') {
              nativeSessionId = event.session_id;
              if (record(event)?.parent_tool_use_id == null)
                childMcpServers.observeInit(event);
              if (!startedEmitted) {
                startedEmitted = true;
                await context.emit({
                  type: 'started',
                  nativeSessionId: event.session_id,
                });
              }
            }
            if (
              event.type === 'stream_event' &&
              event.event.type === 'content_block_delta' &&
              event.event.delta.type === 'text_delta'
            ) {
              text = text + event.event.delta.text;
              if (Date.now() - lastProgress >= 200) {
                await context.emit({ type: 'progress', text });
                lastProgress = Date.now();
              }
            }
            if (event.type === 'assistant' && prepared.capabilityReload)
              for (const id of toolUseIdsFor(event, isLoadDeferredToolsCall))
                pendingLoadToolUseIds.add(id);
            if (event.type === 'assistant' && event.error) {
              const detail = event.message.content
                .flatMap((block) =>
                  block.type === 'text' ? [block.text] : [],
                )
                .join(' ');
              assistantError = `${event.error}${detail ? `: ${detail}` : ''}`;
            }
            if (
              event.type === 'user' &&
              prepared.capabilityReload &&
              pendingLoadToolUseIds.size
            ) {
              let loadResultDelivered = false;
              for (const id of toolResultIdsFor(event))
                if (pendingLoadToolUseIds.delete(id))
                  loadResultDelivered = true;
              const reload =
                loadResultDelivered && pendingLoadToolUseIds.size === 0
                  ? prepared.capabilityReload.controller.markDelivered()
                  : undefined;
              if (reload) {
                deliveredReload = reload;
                if (typeof activeQuery.interrupt === 'function') {
                  try {
                    await activeQuery.interrupt();
                  } catch (error) {
                    options.reportError(error);
                  }
                } else {
                  activeQuery.close();
                }
              }
            }
            if (event.type === 'result') {
              liveSteering = false;
              const resultRecord = record(event);
              const resultCostUsd =
                resultRecord &&
                costs.resultCostUsd(queryId, resultRecord, prepared.model);
              if (resultCostUsd !== undefined) {
                costUsd = Number((costUsd + resultCostUsd).toFixed(12));
                hasRecordedCost = true;
              }
              const resultUsage: AgentDelegationUsage = {
                inputTokens: event.usage.input_tokens,
                outputTokens: event.usage.output_tokens,
                cachedInputTokens:
                  event.usage.cache_read_input_tokens ?? undefined,
                cacheCreationInputTokens:
                  event.usage.cache_creation_input_tokens ?? undefined,
              };
              usage = withRunCost(
                sumDelegationUsage(priorSegmentsUsage, resultUsage),
              );
              if (text) await context.emit({ type: 'progress', text });
              if (!deliveredReload) {
                outcome =
                  event.subtype === 'success' && !event.is_error
                    ? { status: 'completed', finalText: event.result, usage }
                    : {
                        status: 'failed',
                        usage,
                        error: {
                          code: 'runtime_error',
                          message: sdkFailureMessage(
                            event,
                            assistantError,
                            Boolean(text),
                          ),
                          retryable: false,
                        },
                      };
                if (inputDelivery.hasPending()) {
                  priorSegmentsUsage = usage;
                  segmentUsage = new ClaudeDelegationUsage();
                  text = '';
                  continuedFrom = {
                    outcome,
                    startedSteers: inputDelivery.startedCount(),
                  };
                  outcome = undefined;
                  liveSteering = true;
                  continue;
                }
                inputDelivery.endTurn();
                break;
              }
            }
          }
        } catch (error) {
          streamFailure =
            error instanceof Error
              ? error
              : new Error('Delegated SDK stream failed');
        } finally {
          liveSteering = false;
          undeliveredSteers = inputDelivery
            .admittedUnstarted()
            .flatMap((id) => steerMessages.get(id) ?? []);
          inputDelivery.endTurn();
          costs.endQuery(queryId);
        }
        if (
          !outcome &&
          continuedFrom &&
          inputDelivery.startedCount() === continuedFrom.startedSteers
        )
          outcome = continuedFrom.outcome;
        priorSegmentsUsage = usage ?? priorSegmentsUsage;
        if (text) {
          await context.emit({ type: 'progress', text });
          text = '';
        }
        await flushTranscript();
        if (
          outcome?.status === 'completed' &&
          undeliveredSteers.length &&
          !streamFailure &&
          !context.signal.aborted &&
          nativeSessionId
        ) {
          await refuseDisallowedContinuation(prepared);
          nextPrompt = managedMessage(undeliveredSteers.join('\n\n'));
          outcome = undefined;
          continue;
        }
        if (
          prepared.waitForQuotaRecovery &&
          nativeSessionId &&
          !context.signal.aborted &&
          (streamFailure || outcome?.status === 'failed')
        ) {
          const failure = classifyAgentFailure({
            provider: 'claude',
            accountScope: 'native',
            events: quotaEvents,
            error:
              streamFailure ??
              (outcome?.status === 'failed' ? outcome.error : undefined),
          });
          if (failure?.kind === 'provider_usage_limit') {
            await prepared.waitForQuotaRecovery(failure, context.signal);
            await refuseDisallowedContinuation(prepared);
            outcome = undefined;
            streamFailure = undefined;
            nextPrompt = managedMessage(
              [
                AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT,
                ...undeliveredSteers,
              ].join('\n\n'),
            );
            continue;
          }
        }
        if (streamFailure || outcome || context.signal.aborted) break;
        if (!deliveredReload) {
          prepared.capabilityReload?.controller.discardUndelivered();
          break;
        }
        try {
          await refuseDisallowedContinuation(prepared);
        } catch (refused) {
          prepared.capabilityReload?.controller.discardUndelivered();
          throw refused;
        }
        try {
          const capabilityReload = prepared.capabilityReload;
          if (!capabilityReload)
            throw new Error(
              'Delegated capability reload host is unavailable',
            );
          const result = await capabilityReload.controller.perform(
            capabilityReload.host,
            context.signal,
          );
          prepared = result.prepared;
          nextPrompt = result.continuation;
        } catch (error) {
          streamFailure =
            error instanceof Error
              ? error
              : new Error('Delegated capability reload failed');
          break;
        }
      }
        prepared.capabilityReload?.controller.discardUndelivered();
        if (streamFailure) throw streamFailure;
        return (
          outcome ?? {
            status: context.signal.aborted ? 'cancelled' : 'failed',
            usage,
            error: {
              code: 'runtime_error',
              message: 'The delegated SDK stream ended before completion.',
              retryable: false,
            },
          }
        );
      } finally {
        if (childNormalizer)
          await appendNormalizedChanges(await childNormalizer.finish());
      }
    },
    options.reportError,
    { transcriptPort: options.transcriptPort },
  );
}
