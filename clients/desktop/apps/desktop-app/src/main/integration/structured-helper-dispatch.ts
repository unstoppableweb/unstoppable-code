import { assertHelperWorkerContext } from '@canopy/desktop-shared/node/lib/helper-worker-context';
import { BRAND } from '@canopy/brand/current';
import {
  getExecutionHarnessForModel,
  type ModelHarness,
} from '@canopy/desktop-shared/types';
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import type { AgentAuditLinkTarget } from '@canopy/desktop-shared/types';
import type {
  ClaudeStructuredHelperQueryOptions,
  CodexStructuredHelperRunner,
  CodexStructuredHelperQueryOptions,
  StructuredHelperQueryResult,
} from '@canopy/desktop-shared/lib/structured-helper-query';
import {
  runClaudeStructuredHelperQuery,
  StructuredHelperQueryError,
} from '@canopy/desktop-shared/lib/structured-helper-query';
import { parseStructuredJsonResult } from '@canopy/execution-engine/lib/claude-structured-output';
import {
  makeCodexStrictJsonSchema,
  normalizeCodexStructuredOutput,
} from '@canopy/desktop-shared/lib/codex-structured-output';
import {
  emptyHelperAgentPluginRuntime,
  type HelperAgentPluginRuntime,
} from '@canopy/desktop-shared/lib/helper-agent-plugins';
import type { HelperUsage } from '@canopy/execution-engine/lib/helper-usage';
import {
  isIsolatedHelperOmittedEnv,
  isolatedHelperClaudeModAdmission,
} from '@canopy/execution-engine/node/lib/isolated-helper-launch';
import { readPreferencesFile } from '../lib/preferences-store';
import type { ClaudeTerminalPermission } from './claude-terminal-settings';
import { READ_ONLY_TOOLS } from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import type { DisplacedClaudeLaunchSite } from '@canopy/execution-engine/node/lib/displaced-claude-launch';
import { admitDisplacedClaudeHelperLaunch } from './displaced-claude-launch-gate';
import { isEligibleForDaemonClaudeWorkerRunner } from '../lib/claude-tui-workers';
import {
  runDaemonClaudeWorker,
  type ClaudeWorkerRunResult,
} from '../canopy-runtime/daemon-workers-ipc-bridge';
import { helperProfileEnvironment } from '../helper-runs/helper-claude-profile';
import { codexRuntimeForWorkerRun } from '../codex/runtime-service';
import { isJsonValue } from '@canopy/execution-engine/node/codex-runtime';
import { resolveCodexMockAppServerOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import { createHash } from 'node:crypto';
import {
  codexServiceTierForModelConfig,
  mapThinkingToReasoningEffort,
  type CodexConfig,
  type CodexConfigValue,
} from '@canopy/execution-engine/lib/codex-model-config';
import { prepareCodexReportOnlyThread } from './codex-report-only';
import { codexNativeMemoryThreadConfig } from '@canopy/execution-engine/node/lib/native-memory';
import { resolveCodexRuntimeEnvironmentProfile } from '../lib/user-environment-runtime';
import type { ThreadStartParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadStartParams';
import {
  runWithTransientAgentRetry,
  AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT,
} from '@canopy/execution-engine/agent-failures';
import type {
  CodexSpawnProfileRequest,
  CodexThreadHandle,
} from '@canopy/execution-engine/node/codex-runtime';
import { spawnClaudeCodeProcessOffMain } from '../agents/claude-process-host-runner';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/execution-engine/lib/codex-speed';
import {
  admitCodexSpeed,
  reportCodexSpeedTurnFailure,
  type CodexSpeedAdmission,
  type CodexSpeedRouteEvidence,
} from '@canopy/core-runtime/node/agent/providers/codex';

export interface StructuredHelperDispatchOptions<
  T,
> extends ClaudeStructuredHelperQueryOptions<T> {
  kind: string;
  label: string;
  timeoutMs?: number;
  permission?: ClaudeTerminalPermission;
  settingSources?: SettingSource[];
  linkTarget?: AgentAuditLinkTarget;
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  executionHarness?: ModelHarness;
  resultValidationSchema?: Record<string, unknown>;
  onResultRejected?: (payload: unknown) => void;
  isolated?: boolean;
}

function reportToolAllowName(): string {
  return `mcp__${BRAND.tools.namespace}__ReportStructuredResult`;
}

interface CodexStructuredHelperRetryState {
  handle?: CodexThreadHandle;
}

function codexConfigRecordValue(
  value: CodexConfigValue | undefined,
): CodexConfig | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function structuredHelperCodexSpeedEvidence<T>(
  options: Omit<CodexStructuredHelperQueryOptions<T>, 'runner'>,
): CodexSpeedRouteEvidence {
  const workspaceEnvironment = resolveCodexRuntimeEnvironmentProfile({
    runtime: 'agent',
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  });
  return {
    selectedModel: options.model,
    runtimeModel: options.model,
    harness: 'codex',
    codexConfig: options.codexConfigOverride ?? null,
    environment: workspaceEnvironment.environment,
    mockProvider: resolveCodexMockAppServerOverride() !== undefined,
  };
}

async function runCodexStructuredHelperAttempt<T>(
  options: Omit<CodexStructuredHelperQueryOptions<T>, 'runner'>,
  captureEvent: (event: unknown) => void,
  retryState: CodexStructuredHelperRetryState,
  admission: CodexSpeedAdmission,
): Promise<StructuredHelperQueryResult<T>> {
  if (!isJsonValue(options.schema)) {
    throw new StructuredHelperQueryError(
      'Codex structured helper schema is not JSON-serializable',
      {},
    );
  }
  const outputSchema = makeCodexStrictJsonSchema(options.schema);
  if (!isJsonValue(outputSchema)) {
    throw new StructuredHelperQueryError(
      'Codex strict structured helper schema is not JSON-serializable',
      {},
    );
  }
  const pluginRuntime =
    options.pluginRuntime ?? emptyHelperAgentPluginRuntime();
  const reportOnly = options.permissionMode === 'report-only';
  const configuredMcpServers =
    codexConfigRecordValue(options.codexConfigOverride?.mcp_servers) ?? {};
  const mcpServers = reportOnly
    ? {}
    : {
        ...pluginRuntime.codexMcpServers,
        ...configuredMcpServers,
      };
  const roots = reportOnly ? [] : (pluginRuntime.codexCapabilityRoots ?? []);
  const snapshotId = createHash('sha256')
    .update(
      JSON.stringify({
        roots: roots.map((root) => root.id),
        mcpServers,
        dynamicTools: [],
      }),
    )
    .digest('hex');
  const mock = resolveCodexMockAppServerOverride();
  const workspaceEnvironment = resolveCodexRuntimeEnvironmentProfile({
    runtime: 'agent',
    ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
  });
  const runtimeProfile = {
    environment: {
      ...workspaceEnvironment.environment,
      ...(mock?.env ?? {}),
    },
    configArgs: mock?.configArgs ?? [],
    logicalWorkspaceEnvironmentId:
      workspaceEnvironment.logicalWorkspaceEnvironmentId,
    ...(workspaceEnvironment.secretVersionFingerprint
      ? {
          secretVersionFingerprint:
            workspaceEnvironment.secretVersionFingerprint,
        }
      : {}),
    ...(mock ? { mockProviderId: 'canopy-e2e' as const } : {}),
  } satisfies CodexSpawnProfileRequest;
  const runtime = codexRuntimeForWorkerRun('codexStructuredHelper');
  const events: unknown[] = [];
  let eventsFlushed = false;
  const flushEvents = async (): Promise<void> => {
    if (eventsFlushed) return;
    eventsFlushed = true;
    for (const event of events) {
      captureEvent(event);
      await options.transcriptObserver?.appendEvent(event);
    }
  };
  const config: NonNullable<ThreadStartParams['config']> = {
    service_tier: codexServiceTierForModelConfig(options.modelConfig),
    ...(options.codexConfigOverride ?? {}),
    mcp_servers: mcpServers,
    ...codexNativeMemoryThreadConfig(options.localMemoryEnabled),
  };
  const reportOnlyParams = reportOnly
    ? await prepareCodexReportOnlyThread(
        options.repoPath,
        config,
        runtimeProfile,
      )
    : undefined;
  try {
    const continuing = retryState.handle !== undefined;
    const handle =
      retryState.handle ??
      (await runtime.startThread({
        params: {
          cwd: options.repoPath,
          model: options.model,
          approvalPolicy: 'never',
          ...(reportOnlyParams ? {} : { sandbox: 'read-only' as const }),
          developerInstructions: options.systemPrompt,
          selectedCapabilityRoots: roots,
          config,
          ...reportOnlyParams,
          experimentalRawEvents: false,
          ephemeral: true,
        },
        capabilitySnapshotId: snapshotId,
        capabilityLeaseKind: 'ephemeral',
        capabilityLeaseExpiresAt: new Date(
          Date.now() + 60 * 60_000,
        ).toISOString(),
        profile: runtimeProfile,
      }));
    retryState.handle = handle;
    await options.transcriptObserver?.markSessionId?.(handle.threadId);
    const outcome = await handle.runTurn({
      input: [
        {
          type: 'text',
          text: continuing
            ? AGENT_TRANSIENT_RETRY_CONTINUE_PROMPT
            : options.combinedPrompt,
          text_elements: [],
        },
      ],
      ...(options.thinkingLevel
        ? {
            effort: mapThinkingToReasoningEffort(
              options.thinkingLevel,
              options.model,
            ),
          }
        : {}),
      outputSchema,
      signal: options.abortController?.signal,
      onEvent: (event) => {
        events.push(event);
      },
    });
    await flushEvents();
    const usage = {
      ...outcome.usage,
      messageCount: 1,
      assistantMessageCount: outcome.finalText ? 1 : 0,
    };
    if (outcome.status !== 'completed') {
      reportCodexSpeedTurnFailure(admission, options.model, {
        codexErrorInfo: outcome.errorInfo,
        message: outcome.error,
      });
      throw new StructuredHelperQueryError(
        outcome.error ?? `Codex helper ${outcome.status}`,
        usage,
      );
    }
    const parsed = parseStructuredJsonResult(outcome.finalText);
    const normalized = normalizeCodexStructuredOutput(parsed, options.schema);
    const value: T | null = options.isResult(normalized) ? normalized : null;
    return {
      value,
      usage,
    };
  } catch (error) {
    await flushEvents();
    throw error;
  }
}

export const codexStructuredHelperRunner: CodexStructuredHelperRunner = {
  async run<T>(
    options: Omit<CodexStructuredHelperQueryOptions<T>, 'runner'>,
  ): Promise<StructuredHelperQueryResult<T>> {
    assertHelperWorkerContext('codexStructuredHelperRunner.run');
    const admission = await admitCodexSpeed(
      readCodexSpeedRecord(options.modelConfig) ?? DEFAULT_CODEX_SPEED,
      structuredHelperCodexSpeedEvidence(options),
    );
    const retryState: CodexStructuredHelperRetryState = {};
    await options.transcriptObserver?.markAttempt?.(1);
    try {
      return await runWithTransientAgentRetry({
        waitForQuotaRecovery: options.waitForQuotaRecovery,
        provider: 'codex',
        model: options.model,
        signal: options.abortController?.signal,
        runAttempt: (captureEvent) =>
          runCodexStructuredHelperAttempt(
            options,
            captureEvent,
            retryState,
            admission,
          ),
        onRetry: async (notice) => {
          await options.onTransientRetry?.(notice);
          await options.transcriptObserver?.markAttempt?.(notice.nextAttempt);
        },
      });
    } finally {
      await retryState.handle?.delete().catch(() => undefined);
    }
  },
};

export function structuredHelperReportOnlyPermission(): ClaudeTerminalPermission {
  return {
    tools: [],
    allowedTools: [reportToolAllowName()],
  };
}

export function structuredHelperReadOnlyPermission(): ClaudeTerminalPermission {
  return {
    tools: [...READ_ONLY_TOOLS],
    allowedTools: [...READ_ONLY_TOOLS, reportToolAllowName()],
  };
}

function hasLocalClaudeRuntime(runtime: HelperAgentPluginRuntime): boolean {
  return runtime.claudePlugins.length > 0;
}

function usageFromWorker<T>(result: ClaudeWorkerRunResult<T>): HelperUsage {
  return result.usage;
}

function workerFailureMessage<T>(result: ClaudeWorkerRunResult<T>): string {
  switch (result.status) {
    case 'cancelled':
      return 'Claude worker was cancelled.';
    case 'interrupted':
      return 'Claude worker exited before completion.';
    case 'failure': {
      const detail = result.finalText.trim();
      return detail.length > 0 ? detail : 'Claude worker failed.';
    }
    default:
      return `Claude worker ended with status ${result.status}.`;
  }
}

async function appendWorkerTranscriptJsonl(
  transcriptJsonl: string,
  appendEvent: (event: unknown) => void | Promise<void>,
  captureEvent: (event: unknown) => void,
): Promise<void> {
  const lines = transcriptJsonl.split('\n').filter(Boolean);
  for (const line of lines) {
    const event = JSON.parse(line) as unknown;
    captureEvent(event);
    await appendEvent(event);
  }
}

function displacedHelperSite(kind: string): DisplacedClaudeLaunchSite {
  if (kind === 'pr_generation' || kind === 'worktree_summary') return kind;
  return 'structured_helper';
}

async function runDisplacedClaudeHelper<T>(
  options: StructuredHelperDispatchOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  const permission = options.permission ?? structuredHelperReadOnlyPermission();
  return runClaudeStructuredHelperQuery({
    ...options,
    spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
    tools: permission.tools,
    allowedTools: permission.allowedTools,
    disallowedTools: permission.disallowedTools,
    admitDisplacedLaunch: (sessionId) =>
      admitDisplacedClaudeHelperLaunch({
        ...(sessionId ? { sessionId } : {}),
        site: displacedHelperSite(options.kind),
        ...((options.projectId ?? options.workspaceId) !== undefined
          ? { projectId: options.projectId ?? options.workspaceId }
          : {}),
        ...(options.worktreeId !== undefined
          ? { worktreeId: options.worktreeId }
          : {}),
        ...(options.chatId !== undefined ? { chatId: options.chatId } : {}),
        cwd: options.repoPath,
        fullAccess: false,
        planMode: permission.permissionMode === 'plan',
        allowToolSearch:
          permission.allowedTools?.includes('ToolSearch') === true,
        ...(options.claudeEnvOverride
          ? { trustedEnvOverride: options.claudeEnvOverride }
          : {}),
        settingSources: options.settingSources ?? ['user', 'project', 'local'],
      }),
  });
}

export async function runStructuredHelper<T>(
  options: StructuredHelperDispatchOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  assertHelperWorkerContext('runStructuredHelper');
  const preferences = await readPreferencesFile().catch(() => null);
  const terminalMode =
    preferences?.canopyBackgroundProcessesMode === 'terminal';
  const pluginRuntime =
    options.pluginRuntime ?? emptyHelperAgentPluginRuntime();
  const workerCompatible =
    (options.executionHarness ?? getExecutionHarnessForModel(options.model)) ===
      'claude' && !hasLocalClaudeRuntime(pluginRuntime);
  const effectiveSettingSources = options.settingSources ?? [
    'user',
    'project',
    'local',
  ];
  const daemonWorkerEligible = isEligibleForDaemonClaudeWorkerRunner({
    settingSources: effectiveSettingSources,
    mcpServers: pluginRuntime.claudeMcpServers,
    onResultRejected: options.onResultRejected,
    resultValidationSchema: options.resultValidationSchema,
    permission: options.permission ?? structuredHelperReadOnlyPermission(),
    projectId: options.projectId ?? options.workspaceId,
    worktreeId: options.worktreeId,
    ...(options.claudeEnvOverride !== undefined && {
      claudeEnvOverride: options.claudeEnvOverride,
    }),
    ...helperProfileEnvironment(
      options.projectId ?? options.workspaceId,
      options.worktreeId,
    ),
  });
  const shouldUseWorker =
    workerCompatible && terminalMode && daemonWorkerEligible;

  if (options.connectorRead)
    return runClaudeStructuredHelperQuery({
      ...options,
      spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
    });

  if (options.isolated)
    return runClaudeStructuredHelperQuery({
      ...options,
      pluginRuntime: emptyHelperAgentPluginRuntime(),
      spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
      tools: [],
      allowedTools: [],
      settingSources: [],
      strictMcpConfig: true,
      omitEnv: isIsolatedHelperOmittedEnv,
      claudeModAdmission: isolatedHelperClaudeModAdmission(options.repoPath),
    });

  if (!shouldUseWorker) {
    if (workerCompatible && terminalMode)
      return runDisplacedClaudeHelper(options);
    return runClaudeStructuredHelperQuery({
      ...options,
      spawnClaudeCodeProcess: spawnClaudeCodeProcessOffMain,
      tools: options.permission?.tools,
      allowedTools: options.permission?.allowedTools,
      disallowedTools: options.permission?.disallowedTools,
      settingSources: options.settingSources,
    });
  }

  const abortSignal = options.abortController?.signal;
  await options.transcriptObserver?.markAttempt?.(1);
  return runWithTransientAgentRetry({
    waitForQuotaRecovery: options.waitForQuotaRecovery,
    provider: 'claude',
    model: options.model,
    signal: abortSignal,
    runAttempt: async (captureEvent) => {
      const result = await runDaemonClaudeWorker<T>({
        kind: options.kind,
        label: options.label,
        systemPrompt: options.systemPrompt,
        prompt: options.userMessage,
        schema: options.schema,
        isResult: options.isResult,
        model: options.model,
        thinkingLevel: options.thinkingLevel,
        permission: options.permission ?? structuredHelperReadOnlyPermission(),
        approvalMode: 'auto',
        maxTurns: options.maxTurns,
        claudeEnvOverride: options.claudeEnvOverride,
        projectId: options.projectId ?? options.workspaceId,
        worktreeId: options.worktreeId,
        chatId: options.chatId,
        timeoutMs: options.timeoutMs,
        signal: abortSignal,
      });

      await options.transcriptObserver?.markChatMode?.('terminal');
      if (result.transcriptJsonl.trim().length > 0) {
        await appendWorkerTranscriptJsonl(
          result.transcriptJsonl,
          options.transcriptObserver?.appendEvent ?? ((): void => undefined),
          captureEvent,
        );
      }
      if (result.status !== 'success') {
        throw new StructuredHelperQueryError(
          workerFailureMessage(result),
          usageFromWorker(result),
        );
      }

      return {
        value: options.isResult(result.result) ? result.result : null,
        usage: usageFromWorker(result),
      };
    },
    onRetry: async (notice) => {
      await options.onTransientRetry?.(notice);
      await options.transcriptObserver?.markAttempt?.(notice.nextAttempt);
    },
  });
}

export function createStructuredHelperRunner(args: {
  kind: string;
  label: string;
  provider: 'claude' | 'ollama';
  projectId?: string;
  worktreeId?: string;
  chatId?: string;
  linkTarget?: AgentAuditLinkTarget;
  permission?: ClaudeTerminalPermission;
  settingSources?: SettingSource[];
  executionHarness?: ModelHarness;
}) {
  return <T>(
    options: Omit<ClaudeStructuredHelperQueryOptions<T>, 'provider'>,
  ): Promise<StructuredHelperQueryResult<T>> =>
    runStructuredHelper({
      ...options,
      provider: args.provider,
      kind: args.kind,
      label: args.label,
      projectId: args.projectId,
      worktreeId: args.worktreeId,
      chatId: args.chatId,
      linkTarget: args.linkTarget,
      permission: args.permission,
      settingSources: args.settingSources,
      executionHarness: args.executionHarness,
    });
}

export function runDesktopClaudeStructuredHelperQuery<T>(
  options: ClaudeStructuredHelperQueryOptions<T>,
): Promise<StructuredHelperQueryResult<T>> {
  assertHelperWorkerContext('runDesktopClaudeStructuredHelperQuery');
  return runClaudeStructuredHelperQuery(options);
}
