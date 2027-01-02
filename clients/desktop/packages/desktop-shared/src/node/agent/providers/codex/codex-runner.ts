import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import { BRAND } from '@canopy/brand/current';
import { randomUUID } from 'node:crypto';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import path from 'node:path';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import {
  codexServiceTierForModelConfig,
  type CodexConfig,
} from '@canopy/execution-engine/lib/codex-model-config';
import { applyCodexMultiAgentConfig } from '@canopy/execution-engine/lib/codex-multi-agent';
import type { CodexSelectedCapabilityRoot } from '@canopy/desktop-shared/types';
import { missingCodexGuardedPaths } from '@canopy/desktop-shared/node/delegation/codex-sandbox-profile';
import { delegationCommandEnvironment } from '@canopy/desktop-shared/node/delegation/command-environment';
import {
  LocalDelegationRunner,
  DelegationRunnerError,
  type LocalDelegationContext,
  type LocalDelegationOutcome,
} from '@canopy/desktop-shared/node/delegation/local-runner';
import type {
  ResolvedAgentRouteSnapshot,
  RunnerAvailability,
} from '@canopy/desktop-shared/node/delegation';
import type {
  DelegationTranscriptChange,
  DelegationTranscriptPort,
} from '@canopy/desktop-shared/node/delegation/transcript-port';
import {
  CODEX_PROJECT_DOC_THREAD_CONFIG,
  loadCodexThreadSeedItemsWithLoadCount,
  type CodexRuntimeService,
  type CodexSpawnProfileRequest,
  type CodexThreadHandle,
} from '@canopy/execution-engine/node/codex-runtime';
import type {
  AgentDelegationError,
  AgentDelegationUsage,
} from '@canopy/protocol/delegation';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { isCodexThreadWriterConflictError } from '@canopy/execution-engine/node/codex-runtime';
import { CodexResumeLooserError } from '@canopy/execution-engine/node/codex-runtime/resume-permissions';
import type { ThreadStartParams } from '@canopy/execution-engine/node/codex-runtime/generated/v2/ThreadStartParams';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import type { UserInput } from '@canopy/execution-engine/node/codex-runtime/generated/v2/UserInput';
import { codexRuntimeForWorkerRun } from './codex-worker-runtime';
import { CodexDelegationProgress } from '@canopy/desktop-shared/node/agent/delegation/codex-progress';
import { ChildAppendQueue } from '@canopy/desktop-shared/node/agent/delegation/child-append-queue';
import { delegationBlockId } from '@canopy/agent-transcript';
import { recordDelegationModelRejection } from '@canopy/desktop-shared/node/agent/delegation/model-rejections';
import type { CodexErrorInfo } from '@canopy/execution-engine/node/codex-runtime/generated/v2/CodexErrorInfo';
import { redactSecrets } from '@canopy/execution-engine/lib/redaction';
import type {
  DelegationCapabilityReloadController,
  DelegationCapabilityReloadHost,
} from '@canopy/desktop-shared/node/agent/delegation/capability-reload';
import {
  buildCodexDelegationPermissionProfiles,
  childDelegationGuidance,
  childLedgerGuidance,
  createCodexDelegateTools,
  createDefaultCommandOutputSpools,
  createDelegationChildNormalizer,
  createDelegationTranscriptRecorder,
  delegateAppToolGuidance,
  getDelegationStreamPreviewLimits,
  retainChildLedgerTools,
  type AccountProxyQuotaWait,
  type ChildLedgerTools,
  type DelegateCanopyTools,
  type DelegationCommandSpools,
  type DelegationNativePolicy,
} from './host-bridge';

export { createCodexDelegateTools as createCodexToolsOfDelegate } from '@canopy/desktop-shared/node/delegation/delegation-tools';

const CODEX_DELEGATION_READ_ONLY_PROFILE = 'delegated_read_only';
const CODEX_DELEGATION_WRITE_PROFILE = 'delegated_write';
type CodexDelegationSandboxProfileName =
  | typeof CODEX_DELEGATION_READ_ONLY_PROFILE
  | typeof CODEX_DELEGATION_WRITE_PROFILE;

const DISABLED_FEATURES = [
  'shell_snapshot',
  'multi_agent',
  'multi_agent_v2',
  'apps',
  'code_mode',
  'code_mode_host',
  'browser_use',
  'browser_use_external',
  'computer_use',
  'image_generation',
  'view_image',
  'skill_search',
  'sleep_tool',
  'goals',
  'in_app_browser',
  'in_app_local_automation',
  'remote_plugin',
  'tool_suggest',
  'plugins',
  'workspace_dependencies',
];

export const CODEX_DELEGATION_PLANNING_CONTINUATION =
  '<system_instruction>The parent chat started planning, so the rest of this task is read-only: shell commands and file edits can no longer write. Continue the interrupted request without writing, and report any changes that are still needed.</system_instruction>';

export const CODEX_DELEGATION_GRANTS_REVOKED_CONTINUATION =
  "<system_instruction>The parent chat's rules changed, so shell commands can no longer write. File edits may still work, and each may need the parent's approval. Continue the interrupted request, and report any changes that are still needed.</system_instruction>";

const CODEX_DELEGATION_SEARCH_REVOKED_CONTINUATION =
  "<system_instruction>The parent chat's rules no longer allow network access, so web search is no longer available. Continue the interrupted request without it, and say what you couldn't check.</system_instruction>";

const CODEX_DELEGATION_RESUME_CONTINUATION =
  '<system_instruction>Continue the interrupted request.</system_instruction>';

const CODEX_DELEGATION_PLAN_CHECK_MS = 250;

const CODEX_DELEGATION_GRANT_CHECK_MS = 1_000;

export interface CodexDelegationPreparation<AppTools = DelegateCanopyTools> {
  readonly waitForQuotaRecovery?: AccountProxyQuotaWait;
  readonly admitContinuation?: () => Promise<string | undefined>;
  readonly model: string;
  readonly config?: NonNullable<ThreadStartParams['config']>;
  readonly profile: CodexSpawnProfileRequest;
  readonly tools: DelegationNativePolicy;
  readonly selectedCapabilityRoots?: readonly CodexSelectedCapabilityRoot[];
  readonly selectedMcpServers?: CodexConfig;
  readonly appTools?: AppTools;
  readonly providerGatedMcpServers?: readonly string[];
  readonly capabilityReload?: {
    readonly controller: DelegationCapabilityReloadController;
    readonly host: DelegationCapabilityReloadHost<
      CodexDelegationPreparation<AppTools>
    >;
  };
  readonly commandEnvironment?: {
    readonly commandPath: string;
    readonly toolchainReadRoots: readonly string[];
    readonly temporaryDirectory: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function retryingCodexError(error: unknown): boolean {
  const details = record(error);
  return (
    details?.willRetry === true || record(details?.params)?.willRetry === true
  );
}

export function buildCodexDelegationThreadParams(options: {
  readonly cwd: string;
  readonly model: string;
  readonly config: NonNullable<ThreadStartParams['config']>;
  readonly instructions: string;
  readonly ambientMcp: Record<string, unknown>;
  readonly selectedCapabilityRoots?: readonly CodexSelectedCapabilityRoot[];
  readonly selectedMcpServers?: CodexConfig;
  readonly fastMode?: boolean;
  readonly writePaths?: readonly string[];
  readonly permissionProfile?: CodexDelegationSandboxProfileName;
  readonly readRoots?: readonly string[];
  readonly gitRoots?: readonly string[];
  readonly gitPrivateRoots?: readonly string[];
  readonly runtimeRoots?: readonly string[];
  readonly commandDirectories?: readonly string[];
  readonly commandPath?: string;
  readonly toolchainReadRoots?: readonly string[];
  readonly temporaryDirectory?: string;
  readonly missingPaths?: readonly string[];
  readonly webSearchDisabled?: boolean;
}): ThreadStartParams {
  const config = applyCodexMultiAgentConfig(options.config, { enabled: false });
  for (const name of [
    ...DISABLED_FEATURES,
    'request_permissions_tool',
    'shell_tool',
    'unified_exec',
    'skip_host_skill_discovery',
  ])
    delete config[`features.${name}`];
  const configuredProvider = config.model_provider;
  const profiles = buildCodexDelegationPermissionProfiles(options);
  const permissionProfile =
    options.permissionProfile === CODEX_DELEGATION_WRITE_PROFILE &&
    profiles[CODEX_DELEGATION_WRITE_PROFILE]
      ? CODEX_DELEGATION_WRITE_PROFILE
      : CODEX_DELEGATION_READ_ONLY_PROFILE;
  return {
    cwd: options.cwd,
    model: options.model,
    serviceTier: codexServiceTierForModelConfig(options),
    modelProvider:
      typeof configuredProvider === 'string' && configuredProvider.length > 0
        ? configuredProvider
        : 'openai',
    allowProviderModelFallback: false,
    approvalPolicy: 'untrusted',
    approvalsReviewer: 'user',
    permissions: permissionProfile,
    ephemeral: false,
    selectedCapabilityRoots: [...(options.selectedCapabilityRoots ?? [])],
    experimentalRawEvents: false,
    baseInstructions: options.instructions,
    developerInstructions: '',
    dynamicTools: [],
    config: {
      ...config,
      ...CODEX_PROJECT_DOC_THREAD_CONFIG,
      skills: { max_context_tokens: 1 },
      shell_environment_policy: {
        inherit: 'core',
        experimental_use_profile: false,
        set: delegationCommandEnvironment(options.commandDirectories ?? [], {
          systemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
          ...(options.commandPath ? { commandPath: options.commandPath } : {}),
          ...(options.temporaryDirectory
            ? { temporaryDirectory: options.temporaryDirectory }
            : {}),
        }),
      },
      permissions: profiles,
      default_permissions: permissionProfile,
      mcp_servers: Object.fromEntries([
        ...Object.keys(options.ambientMcp).map(
          (name) => [name, { enabled: false }] as const,
        ),
        ...Object.entries(options.selectedMcpServers ?? {}),
      ]),
      features: {
        ...Object.fromEntries(DISABLED_FEATURES.map((name) => [name, false])),
        plugins: Boolean(options.selectedCapabilityRoots?.length),
        skill_search: Boolean(options.selectedCapabilityRoots?.length),
        request_permissions_tool: true,
        shell_tool: true,
        unified_exec: true,
        skip_host_skill_discovery: true,
      },
      ...(options.webSearchDisabled ? { web_search: 'disabled' } : {}),
      'features.memories': false,
    },
  };
}

function addUsage(
  total: AgentDelegationUsage,
  usage: AgentDelegationUsage | undefined,
): AgentDelegationUsage {
  if (!usage) return total;
  const sum = (
    left: number | undefined,
    right: number | undefined,
  ): number | undefined =>
    left === undefined && right === undefined
      ? undefined
      : (left ?? 0) + (right ?? 0);
  const next: Record<string, number> = {};
  for (const key of [
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheCreationInputTokens',
    'costUsd',
  ] as const) {
    const value = sum(total[key], usage[key]);
    if (value !== undefined) next[key] = value;
  }
  return next;
}

function providerGatedServer(
  serverName: string,
  gated: ReadonlySet<string>,
): string | undefined {
  return gated.has(serverName) ? serverName : undefined;
}

const PROVIDER_ERROR_MAX_CHARACTERS = 500;

const MODEL_REJECTION_PATTERNS = [
  /\bmodel\b.*\bnot supported\b/i,
  /\bunsupported model\b/i,
  /\bmodel_not_found\b/i,
  /\bmodel\b.*\bdoes not exist\b/i,
];

const AUTH_FAILURE_PATTERN =
  /\b(?:unauthori[sz]ed|not (?:logged|signed) in|authentication (?:failed|required)|invalid (?:api key|token|credentials?)|(?:access token|token|session) (?:has )?expired|(?:log|sign) ?in required|please (?:log|sign) in)\b/i;

function providerErrorText(raw: string): { text: string; status?: number } {
  const trimmed = raw.trim();
  const prefixStatus = /\bstatus:?\s*(\d{3})\b/i.exec(trimmed)?.[1];
  const start = trimmed.indexOf('{');
  if (start >= 0) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start));
      const body = record(parsed);
      const message = [
        record(body?.error)?.message,
        body?.error,
        body?.detail,
        body?.message,
      ].find(
        (value): value is string =>
          typeof value === 'string' && value.trim().length > 0,
      );
      const status =
        typeof body?.status === 'number'
          ? body.status
          : prefixStatus
            ? Number(prefixStatus)
            : undefined;
      if (message)
        return {
          text: message.trim(),
          ...(status !== undefined ? { status } : {}),
        };
    } catch {}
  }
  return {
    text: trimmed,
    ...(prefixStatus ? { status: Number(prefixStatus) } : {}),
  };
}

function safeProviderMessage(text: string): string {
  const safe = redactSecrets(text)
    .replace(/[A-Za-z0-9_\-+/=]{40,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim();
  return safe.length > PROVIDER_ERROR_MAX_CHARACTERS
    ? `${safe.slice(0, PROVIDER_ERROR_MAX_CHARACTERS - 1)}…`
    : safe;
}

function codexTurnFailure(options: {
  readonly error?: string;
  readonly errorInfo?: CodexErrorInfo;
  readonly partialOutput: boolean;
}): { readonly error: AgentDelegationError; readonly modelRejected: boolean } {
  const provider = options.error ? providerErrorText(options.error) : undefined;
  const message = provider ? safeProviderMessage(provider.text) : '';
  const partial = options.partialOutput
    ? ' Retained partial output is available.'
    : '';
  const modelRejected =
    options.errorInfo === 'modelNotFound' ||
    (Boolean(provider) &&
      MODEL_REJECTION_PATTERNS.some((pattern) =>
        pattern.test(provider?.text ?? ''),
      ));
  if (modelRejected)
    return {
      modelRejected,
      error: {
        code: 'route_unavailable',
        message: `The provider does not offer this model to the signed-in account: ${message}${partial}`,
        retryable: false,
      },
    };
  if (
    options.errorInfo === 'unauthorized' ||
    provider?.status === 401 ||
    AUTH_FAILURE_PATTERN.test(provider?.text ?? '')
  )
    return {
      modelRejected,
      error: {
        code: 'auth_required',
        message: `Log in to the provider again${message ? `: ${message}` : '.'}${partial}`,
        retryable: false,
      },
    };
  return {
    modelRejected,
    error: {
      code: 'runtime_error',
      message: `The delegated native turn failed${message ? `: ${message}` : '.'}${partial}`,
      retryable: false,
    },
  };
}

export interface CodexDelegationRunnerOptions<AppTools, Ledger> {
  available: (route: ResolvedAgentRouteSnapshot) => Promise<RunnerAvailability>;
  prepare: (
    context: LocalDelegationContext,
  ) => Promise<CodexDelegationPreparation<AppTools>>;
  reportError: (error: unknown) => void;
  delegation?: (
    context: LocalDelegationContext,
  ) => DelegationParent | undefined;
  ledger?: (context: LocalDelegationContext) => Promise<Ledger | undefined>;
  runtime?: () => CodexRuntimeService;
  loadResumeItems?: (
    runtime: CodexRuntimeService,
    threadId: string,
  ) => Promise<JsonValue[]>;
  transcriptPort?: DelegationTranscriptPort;
  spools?: () => DelegationCommandSpools;
}

export interface CodexDelegationToolHost<AppTools, Ledger> {
  readonly createTools: (options: {
    readonly delegation?: DelegationParent;
    readonly appTools?: AppTools;
    readonly ledger?: Ledger;
    readonly authorizeLedger?: (
      tool: string,
      readOnly: boolean,
      callId: string,
      signal?: AbortSignal,
    ) => Promise<boolean>;
    readonly threadId: string;
  }) => ReturnType<typeof createCodexDelegateTools>;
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

export function createCodexDelegationRunner(
  options: CodexDelegationRunnerOptions<DelegateCanopyTools, ChildLedgerTools>,
): LocalDelegationRunner {
  return createCodexDelegationRunnerWithTools(options, {
    createTools: createCodexDelegateTools,
    appToolGuidance: (appTools) => delegateAppToolGuidance(appTools, 'codex'),
    ledgerGuidance: childLedgerGuidance,
    retainLedger: retainChildLedgerTools,
  });
}

export function createCodexDelegationRunnerWithTools<
  AppTools extends object,
  Ledger extends object,
>(
  options: CodexDelegationRunnerOptions<AppTools, Ledger>,
  toolHost: CodexDelegationToolHost<AppTools, Ledger>,
): LocalDelegationRunner {
  return new LocalDelegationRunner(
    'codex',
    'codex-app-server',
    options.available,
    async (context): Promise<LocalDelegationOutcome> => {
      let prepared = await options.prepare(context);
      const delegation = options.delegation?.(context);
      if (delegation)
        context.retain(() => {
          delegation.detach();
          return Promise.resolve();
        });
      const ledger = await toolHost.retainLedger(
        context,
        delegation,
        options.ledger,
      );
      const assertRestricted = (
        candidate: CodexDelegationPreparation<AppTools>,
      ): void => {
        if (
          candidate.profile.environmentPolicy !== 'restricted' ||
          candidate.profile.includeCanopySecrets
        )
          throw new Error(
            'Delegated Codex requires its restricted spawn profile',
          );
      };
      assertRestricted(prepared);
      const effort = context.request.route.effectiveThinkingLevel;
      if (effort === 'ultra')
        throw new DelegationRunnerError({
          code: 'capability_unavailable',
          message:
            'Ultra orchestration is unavailable in a managed delegated runner.',
          retryable: false,
        });
      const runtime = (
        options.runtime ??
        ((): CodexRuntimeService =>
          codexRuntimeForWorkerRun('codexDelegationRunner'))
      )();
      const currentConfig = await runtime
        .admin()
        .request('config/read', { cwd: context.request.cwd }, prepared.profile);
      const ambient = record(record(currentConfig)?.config);
      const ambientMcp = record(ambient?.mcp_servers);
      if (context.signal.aborted)
        throw new Error('Delegation cancelled before native launch');
      const sandboxWrites = new Map<
        DelegationNativePolicy,
        readonly string[]
      >();
      const sandboxWriteRoots = async (
        candidate: CodexDelegationPreparation<AppTools>,
      ): Promise<readonly string[]> => {
        const known = sandboxWrites.get(candidate.tools);
        if (known) return known;
        const roots = await candidate.tools.prepareCodexSandboxWrites();
        if (roots.length) sandboxWrites.set(candidate.tools, roots);
        return roots;
      };
      const sandboxProfile = (
        candidate: CodexDelegationPreparation<AppTools>,
        writePaths: readonly string[],
      ): CodexDelegationSandboxProfileName =>
        writePaths.length && candidate.tools.writable()
          ? CODEX_DELEGATION_WRITE_PROFILE
          : CODEX_DELEGATION_READ_ONLY_PROFILE;
      const threadParams = (
        candidate: CodexDelegationPreparation<AppTools>,
        writePaths: readonly string[] = [],
        permissionProfile: CodexDelegationSandboxProfileName = CODEX_DELEGATION_READ_ONLY_PROFILE,
        webSearchDisabled = false,
        missingPaths: readonly string[] = [],
      ): ThreadStartParams =>
        buildCodexDelegationThreadParams({
          missingPaths,
          cwd: candidate.tools.cwd,
          webSearchDisabled,
          model: candidate.model,
          fastMode: context.request.task.fastMode,
          config: candidate.config ?? {},
          writePaths,
          permissionProfile,
          instructions: `${candidate.tools.instructions('codex', permissionProfile === CODEX_DELEGATION_WRITE_PROFILE)}${childDelegationGuidance(delegation)}${toolHost.appToolGuidance(candidate.appTools)}\nNative shell commands run with your login-shell PATH, a private writable TMPDIR and no network. For current or public information, use your web search tool when you have one; say so when you have none. Use exec_command with login:false to preserve the delegated command environment. Global/system Git configuration is disabled. Git metadata remains read-only even when source edits have explicit grants.${candidate.tools.gitAccess.commandDirectories[0] ? ` The native Git executable is ${path.join(candidate.tools.gitAccess.commandDirectories[0], hostOperatingSystem() === 'win32' ? 'git.exe' : 'git')}; use that absolute path if a login shell overrides PATH.` : ''}${toolHost.ledgerGuidance(ledger)}`,
          ambientMcp: ambientMcp ?? {},
          selectedCapabilityRoots: candidate.selectedCapabilityRoots,
          selectedMcpServers: candidate.selectedMcpServers,
          readRoots: candidate.tools.readRoots,
          gitRoots: candidate.tools.gitAccess.metadataRoots,
          gitPrivateRoots: candidate.tools.gitAccess.privateMetadataRoots,
          runtimeRoots: candidate.tools.gitAccess.runtimeRoots,
          commandDirectories: candidate.tools.gitAccess.commandDirectories,
          ...(candidate.commandEnvironment
            ? {
                commandPath: candidate.commandEnvironment.commandPath,
                toolchainReadRoots:
                  candidate.commandEnvironment.toolchainReadRoots,
                temporaryDirectory:
                  candidate.commandEnvironment.temporaryDirectory,
              }
            : {}),
        });
      const delegateTools = (
        candidate: CodexDelegationPreparation<AppTools>,
        threadId: string,
      ): ReturnType<typeof createCodexDelegateTools> =>
        toolHost.createTools({
          ...(delegation ? { delegation } : {}),
          ...(candidate.appTools ? { appTools: candidate.appTools } : {}),
          ...(ledger
            ? {
                ledger,
                authorizeLedger: (
                  tool,
                  readOnly,
                  callId,
                  signal,
                ): Promise<boolean> =>
                  candidate.tools.authorizeAppTool(
                    BRAND.tools.namespace,
                    tool,
                    readOnly,
                    callId,
                    signal,
                  ),
              }
            : {}),
          threadId,
        });
      const ownership = (
        candidate: CodexDelegationPreparation<AppTools>,
      ): {
        capabilitySnapshotId: string;
        capabilityLeaseKind: 'ephemeral';
        profile: CodexSpawnProfileRequest;
      } => ({
        capabilitySnapshotId: context.request.route.capabilitySnapshotHash,
        capabilityLeaseKind: 'ephemeral' as const,
        profile: candidate.profile,
      });
      const seedItems = async (threadId: string): Promise<JsonValue[]> => {
        if (options.loadResumeItems)
          return options.loadResumeItems(runtime, threadId);
        const { codexHome } = await runtime.getCanonicalState();
        const loaded = await loadCodexThreadSeedItemsWithLoadCount({
          codexHome,
          threadId,
        });
        if (loaded.loadedItemCount === 0)
          throw new Error(
            'Cannot continue the delegated task on a new thread without retained Codex history',
          );
        return loaded.items;
      };
      let threadWrites = false;
      let threadReadOnly: 'planning' | 'grants' | undefined;
      let threadWebSearchDisabled = false;
      let threadSearchPolicyKey: string | undefined;
      const openThread = async (
        candidate: CodexDelegationPreparation<AppTools>,
        resumeSessionId: string | undefined,
      ): Promise<CodexThreadHandle> => {
        const grants = await sandboxWriteRoots(candidate);
        const revoked =
          grants.length > 0 &&
          (await candidate.tools.codexSandboxWritesRevoked());
        const writePaths = revoked ? [] : grants;
        const permissionProfile = sandboxProfile(candidate, writePaths);
        const searchPolicyKey = candidate.tools.policyContextKey();
        const webSearchDisabled = await candidate.tools
          .codexWebSearchDenied()
          .catch((error: unknown): boolean => {
            options.reportError(error);
            return true;
          });
        const params = threadParams(
          candidate,
          writePaths,
          permissionProfile,
          webSearchDisabled,
          await missingCodexGuardedPaths({
            cwd: candidate.tools.cwd,
            gitRoots: candidate.tools.gitAccess.metadataRoots,
            gitPrivateRoots: candidate.tools.gitAccess.privateMetadataRoots,
          }),
        );
        const advertisedTools = delegateTools(candidate, '');
        if (advertisedTools) params.dynamicTools = advertisedTools.specs;
        const refreshDelegationTools =
          advertisedTools !== undefined ||
          grants.length > 0 ||
          threadWrites ||
          webSearchDisabled !== threadWebSearchDisabled ||
          Boolean(candidate.selectedCapabilityRoots?.length) ||
          Boolean(Object.keys(candidate.selectedMcpServers ?? {}).length);
        threadWrites = permissionProfile === CODEX_DELEGATION_WRITE_PROFILE;
        threadWebSearchDisabled = webSearchDisabled;
        threadSearchPolicyKey = searchPolicyKey;
        threadReadOnly = threadWrites
          ? undefined
          : !candidate.tools.writable()
            ? 'planning'
            : revoked
              ? 'grants'
              : undefined;
        if (!resumeSessionId)
          return runtime.startThread({ ...ownership(candidate), params });
        const onNewThread = async (): Promise<CodexThreadHandle> =>
          runtime.materializeThread({
            ...ownership(candidate),
            params,
            items: await seedItems(resumeSessionId),
          });
        if (refreshDelegationTools) return onNewThread();
        return runtime
          .resumeThread({
            ...ownership(candidate),
            params: {
              threadId: resumeSessionId,
              cwd: params.cwd,
              model: params.model,
              serviceTier: params.serviceTier,
              modelProvider: params.modelProvider,
              approvalPolicy: params.approvalPolicy,
              approvalsReviewer: params.approvalsReviewer,
              permissions: params.permissions,
              baseInstructions: params.baseInstructions,
              developerInstructions: params.developerInstructions,
              config: params.config,
            },
            refuseOtherProfile: true,
          })
          .catch((error: unknown) => {
            if (
              error instanceof CodexResumeLooserError ||
              isCodexThreadWriterConflictError(error)
            )
              return onNewThread();
            throw error;
          });
      };
      let handle = await openThread(prepared, context.request.resumeSessionId);
      context.retain(() => handle.unsubscribe());
      context.setInterrupt(() => handle.interrupt());
      context.setSteer((request) =>
        handle.submitSteeringInput(request.message, request.attemptId),
      );
      await context.emit({ type: 'started', nativeSessionId: handle.threadId });
      if (context.signal.aborted)
        throw new Error('Delegation cancelled after native thread allocation');
      const progress = new CodexDelegationProgress();
      const appendChildChanges = context.appendChildChanges;
      const transcript = createDelegationTranscriptRecorder(
        appendChildChanges ? getDelegationStreamPreviewLimits() : undefined,
      );
      const spools = appendChildChanges
        ? (options.spools ?? createDefaultCommandOutputSpools)()
        : undefined;
      const reportWithoutMasking = (error: unknown): void => {
        try {
          options.reportError(error);
        } catch {}
      };
      const childNormalizer = appendChildChanges
        ? createDelegationChildNormalizer(
            delegationBlockId(
              context.request.delegationId,
              context.request.runGeneration,
            ),
            {
              ...(spools ? { spools } : {}),
              onStorageFailure: (error: unknown): void => {
                context.failTranscript?.(error);
              },
              onDiagnostic: ({ kind, segment, count }): void => {
                reportWithoutMasking(
                  new Error(
                    `Codex delegation observed ${count} event${count === 1 ? '' : 's'} for closed segment ${segment} (${kind})`,
                  ),
                );
              },
            },
          )
        : undefined;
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
      let events: Promise<void> = Promise.resolve();
      const settleChildTurn = async (
        threadId: string,
        turnId: string | undefined,
        kind: 'completed' | 'interrupted' | 'failed',
      ): Promise<void> => {
        if (!childNormalizer) return;
        let laneError: unknown;
        let laneFailed = false;
        try {
          await events;
        } catch (error) {
          laneError = error;
          laneFailed = true;
        }
        try {
          await appendNormalizedChanges(
            await childNormalizer.settleTurn({
              threadId,
              ...(turnId === undefined ? {} : { turnId }),
              kind,
            }),
          );
        } catch (error) {
          reportWithoutMasking(error);
          if (!laneFailed) throw error;
        }
        if (laneFailed) throw laneError;
      };
      const loadToolName =
        CANOPY_INJECTED_TOOL_REGISTRY.load_deferred_tools.codexToolName;
      const reload = prepared.capabilityReload;
      let transcriptLimitExceeded = false;
      let transcriptInterrupt: Promise<void> | undefined;
      const turnStop: {
        interrupt?: Promise<void>;
        readOnly?: 'planning' | 'grants' | 'search';
      } = {};
      let lastTranscript = 0;
      let lastProgress = 0;
      let settledUsage: AgentDelegationUsage = {};
      let outcomeUsage: AgentDelegationUsage = {};
      let finalProgress = '';
      let input: readonly string[] = [context.request.task.prompt];
      let outcome: Awaited<ReturnType<CodexThreadHandle['runTurn']>>;
      try {
        for (;;) {
          const segment = handle;
          const segmentPrepared = prepared;
          const hostTools = delegateTools(segmentPrepared, segment.threadId);
          const selectedMcpNames = new Set(
            Object.keys(segmentPrepared.selectedMcpServers ?? {}),
          );
          const gatedMcpNames = new Set(
            segmentPrepared.providerGatedMcpServers ?? [],
          );
          const segmentWrites = threadWrites;
          const segmentSearch = !threadWebSearchDisabled;
          segmentPrepared.tools.setCodexTurnWrites(segmentWrites);
          let turnIdKnown = false;
          let currentTurnId: string | undefined;
          let turnSettled = false;
          const restartable = (): boolean =>
            turnIdKnown &&
            !turnSettled &&
            !turnStop.interrupt &&
            !transcriptLimitExceeded &&
            !context.signal.aborted;
          const stoppable = (): boolean => segmentWrites && restartable();
          const stopReadOnly = (
            reason: 'planning' | 'grants' | 'search',
          ): void => {
            if (reason === 'search' ? !restartable() : !stoppable()) return;
            turnStop.readOnly = reason;
            turnStop.interrupt = segment.interrupt().catch((error: unknown) => {
              options.reportError(error);
            });
          };
          let grantCheck: Promise<void> | undefined;
          let grantCheckedAt = 0;
          let grantPolicyKey: string | undefined;
          const checkGrants = (force: boolean): void => {
            if (grantCheck || !stoppable()) return;
            const policyKey = segmentPrepared.tools.policyContextKey();
            const now = Date.now();
            if (
              !force &&
              grantCheckedAt > 0 &&
              policyKey === grantPolicyKey &&
              now - grantCheckedAt < CODEX_DELEGATION_GRANT_CHECK_MS
            )
              return;
            grantCheckedAt = now;
            grantPolicyKey = policyKey;
            grantCheck = segmentPrepared.tools
              .codexSandboxWritesRevoked()
              .catch((error: unknown): boolean => {
                options.reportError(error);
                return true;
              })
              .then((revoked) => {
                grantCheck = undefined;
                if (revoked) stopReadOnly('grants');
              })
              .catch((error: unknown) => {
                options.reportError(error);
              });
          };
          const checkWriteAuthority = (force = false): void => {
            if (!stoppable()) return;
            if (!segmentPrepared.tools.writable()) stopReadOnly('planning');
            else if (segmentPrepared.tools.codexSandboxWritesNarrowing())
              stopReadOnly('grants');
            else checkGrants(force);
          };
          let searchCheck: Promise<void> | undefined;
          let searchCheckedAt = 0;
          let searchPolicyKey = threadSearchPolicyKey;
          const checkSearchAuthority = (force: boolean): void => {
            if (!segmentSearch || searchCheck || !restartable()) return;
            const policyKey = segmentPrepared.tools.policyContextKey();
            const now = Date.now();
            if (
              !force &&
              policyKey === searchPolicyKey &&
              now - searchCheckedAt < CODEX_DELEGATION_GRANT_CHECK_MS
            )
              return;
            searchCheckedAt = now;
            searchPolicyKey = policyKey;
            searchCheck = segmentPrepared.tools
              .codexWebSearchDenied()
              .catch((error: unknown): boolean => {
                options.reportError(error);
                return true;
              })
              .then((denied) => {
                searchCheck = undefined;
                if (denied) stopReadOnly('search');
              })
              .catch((error: unknown) => {
                options.reportError(error);
              });
          };
          const checkAuthority = (force = false): void => {
            checkWriteAuthority(force);
            checkSearchAuthority(force);
          };
          const turn = segment.runTurn({
            input: input.map((text): UserInput => ({
              type: 'text',
              text,
              text_elements: [],
            })),
            ...(effort ? { effort: effort === 'off' ? 'none' : effort } : {}),
            serviceTier: threadParams(segmentPrepared).serviceTier,
            signal: context.signal,
            startupTimeoutMs: 30_000,
            ...(hostTools ? { hostToolPolicy: hostTools.policy } : {}),
            ...(selectedMcpNames.size
              ? {
                  mcpElicitationPolicy: {
                    allowExternalMutation: true,
                    evaluate: (
                      call: {
                        serverName: string;
                        toolName: string;
                        approvalKind: string;
                      },
                      requestSignal?: AbortSignal,
                    ):
                      | { approved: boolean; externalMutation: boolean }
                      | Promise<{
                          approved: boolean;
                          externalMutation: boolean;
                        }> => {
                      const admitted =
                        call.approvalKind === 'mcp_tool_call' &&
                        selectedMcpNames.has(call.serverName) &&
                        call.toolName.length > 0;
                      const gated = providerGatedServer(
                        call.serverName,
                        gatedMcpNames,
                      );
                      if (!admitted || gated === undefined)
                        return { approved: admitted, externalMutation: true };
                      return segmentPrepared.tools
                        .authorizeMcp(
                          gated,
                          call.toolName,
                          undefined,
                          randomUUID(),
                          requestSignal ?? context.signal,
                        )
                        .then((approved) => ({
                          approved,
                          externalMutation: true,
                        }));
                    },
                  },
                }
              : {}),
            nativeApprovalPolicy: (method, request, requestSignal) => {
              checkAuthority(true);
              return segmentPrepared.tools.approveCodex(
                method,
                request,
                requestSignal,
              );
            },
            onEvent: (event) => {
              if (
                event.method === 'turn/started' &&
                event.params.threadId === segment.threadId
              ) {
                const eventTurn = record(event.params.turn);
                const eventTurnId = eventTurn?.id;
                if (typeof eventTurnId === 'string' && eventTurnId)
                  currentTurnId = eventTurnId;
              } else if (
                currentTurnId === undefined &&
                event.params.threadId === segment.threadId &&
                (event.method === 'turn/completed' ||
                  (event.method === 'error' &&
                    event.params.willRetry === false))
              ) {
                const eventTurn = record(event.params.turn);
                const eventTurnId =
                  (typeof eventTurn?.id === 'string' && eventTurn.id) ||
                  (typeof event.params.turnId === 'string' &&
                    event.params.turnId) ||
                  undefined;
                if (eventTurnId) currentTurnId = eventTurnId;
              }
              if (
                !turnIdKnown &&
                event.method === 'turn/started' &&
                event.params.threadId === segment.threadId &&
                typeof record(event.params.turn)?.id === 'string'
              ) {
                turnIdKnown = true;
                queueMicrotask(() => checkAuthority());
              } else checkAuthority();
              segmentPrepared.tools.observeCodex(event.method, event.params);
              progress.receive(event);
              transcript.codex(event);
              if (childNormalizer) {
                events = events.then(async () =>
                  queueNormalizedChanges(await childNormalizer.codex(event)),
                );
                void events.catch(options.reportError);
              }
              if (
                transcript.limitExceeded &&
                !childNormalizer &&
                !transcriptLimitExceeded
              ) {
                transcriptLimitExceeded = true;
                transcriptInterrupt = segment.interrupt().catch((error) => {
                  options.reportError(error);
                });
              }
              const item = record(event.params.item);
              if (
                reload &&
                !reload.controller.delivered &&
                !transcriptLimitExceeded &&
                event.method === 'item/completed' &&
                item?.type === 'dynamicToolCall' &&
                item.namespace == null &&
                item.tool === loadToolName &&
                reload.controller.pending &&
                reload.controller.markDelivered()
              )
                turnStop.interrupt ??= segment
                  .interrupt()
                  .catch((error: unknown) => {
                    options.reportError(error);
                  });
              if (
                Date.now() - lastTranscript >= 200 ||
                event.method === 'item/completed'
              ) {
                const items = transcript.take();
                const truncated = transcript.truncated;
                if (items?.length)
                  events = events.then(() =>
                    context.emit({ type: 'transcript', items, truncated }),
                  );
                lastTranscript = Date.now();
                void events.catch(options.reportError);
              }
              if (
                progress.usage &&
                event.method === 'thread/tokenUsage/updated'
              ) {
                const usage = addUsage(settledUsage, progress.usage);
                events = events.then(() =>
                  context.emit({ type: 'usage', usage }),
                );
                void events.catch(options.reportError);
              }
              if (Date.now() - lastProgress >= 200) {
                const captured = progress.text;
                if (captured) {
                  const truncated = progress.truncated;
                  lastProgress = Date.now();
                  events = events.then(() =>
                    context.emit({
                      type: 'progress',
                      text: captured,
                      truncated,
                    }),
                  );
                  void events.catch(options.reportError);
                }
              }
              return childNormalizer ? events : undefined;
            },
          });
          const writeCheck =
            segmentWrites || segmentSearch
              ? setInterval((): void => {
                  try {
                    checkAuthority();
                  } catch (error) {
                    options.reportError(error);
                  }
                }, CODEX_DELEGATION_PLAN_CHECK_MS)
              : undefined;
          writeCheck?.unref?.();
          let turnOutcome:
            | Awaited<ReturnType<CodexThreadHandle['runTurn']>>
            | undefined;
          let turnError: unknown;
          let turnFailed = false;
          try {
            turnOutcome = await turn;
          } catch (error) {
            turnFailed = true;
            turnError = error;
          } finally {
            turnSettled = true;
            clearInterval(writeCheck);
          }
          if (
            childNormalizer &&
            !(turnFailed && retryingCodexError(turnError))
          ) {
            await settleChildTurn(
              segment.threadId,
              turnOutcome?.turnId ?? currentTurnId,
              turnOutcome?.status ?? 'failed',
            );
          }
          if (turnFailed) throw turnError;
          if (!turnOutcome)
            throw new Error('Codex runTurn returned no outcome');
          outcome = turnOutcome;
          const stopping = turnStop.interrupt;
          const stoppedReadOnly = turnStop.readOnly;
          turnStop.interrupt = undefined;
          turnStop.readOnly = undefined;
          if (stopping) await stopping;
          outcomeUsage = addUsage(outcomeUsage, {
            inputTokens: outcome.usage.inputTokens,
            outputTokens: outcome.usage.outputTokens,
            cachedInputTokens: outcome.usage.cacheReadInputTokens,
            cacheCreationInputTokens: outcome.usage.cacheCreationInputTokens,
            costUsd: outcome.usage.totalCostUsd,
          });
          let quotaRecovered = false;
          if (
            outcome.status === 'failed' &&
            segmentPrepared.waitForQuotaRecovery &&
            !context.signal.aborted &&
            !transcriptLimitExceeded
          ) {
            const failure = classifyAgentFailure({
              provider: 'codex',
              accountScope: 'native',
              events: [
                {
                  type: 'codex',
                  event: {
                    type: 'turn.failed',
                    error: {
                      message: outcome.error,
                      codexErrorInfo: outcome.errorInfo,
                    },
                  },
                },
              ],
              error: outcome.error,
            });
            if (failure?.kind === 'provider_usage_limit') {
              await segmentPrepared.waitForQuotaRecovery(
                failure,
                context.signal,
              );
              context.signal.throwIfAborted();
              const refusal = await segmentPrepared.admitContinuation?.();
              if (refusal)
                throw new DelegationRunnerError({
                  code: 'policy_blocked',
                  message: refusal,
                  retryable: false,
                });
              if (!segmentWrites) {
                input = [CODEX_DELEGATION_RESUME_CONTINUATION];
                continue;
              }
              quotaRecovered = true;
            }
          }
          const reloading = reload?.controller.delivered === true;
          const continuingReadOnly =
            stoppedReadOnly !== undefined && outcome.status === 'interrupted';
          if (
            !(quotaRecovered || reloading || continuingReadOnly) ||
            transcriptLimitExceeded ||
            context.signal.aborted ||
            (outcome.status === 'failed' && !quotaRecovered)
          ) {
            reload?.controller.discardUndelivered();
            break;
          }
          let continuation: string[] = quotaRecovered
            ? [CODEX_DELEGATION_RESUME_CONTINUATION]
            : [];
          if (reload && reloading) {
            const performed = await reload.controller.perform(
              reload.host,
              context.signal,
            );
            assertRestricted(performed.prepared);
            prepared = performed.prepared;
            continuation = [performed.continuation];
          } else {
            reload?.controller.discardUndelivered();
          }
          settledUsage = addUsage(settledUsage, progress.usage);
          progress.usage = undefined;
          const continuationRefusal = await prepared.admitContinuation?.();
          if (continuationRefusal) {
            reload?.controller.discardUndelivered();
            throw new DelegationRunnerError({
              code: 'policy_blocked',
              message: continuationRefusal,
              retryable: false,
            });
          }
          const next = await openThread(prepared, segment.threadId);
          handle = next;
          await segment.unsubscribe().catch((error: unknown) => {
            options.reportError(error);
          });
          await context.emit({
            type: 'started',
            nativeSessionId: next.threadId,
          });
          if (context.signal.aborted) break;
          const madeReadOnly =
            segmentWrites && !threadWrites ? threadReadOnly : undefined;
          const notices = [
            ...(madeReadOnly === 'planning'
              ? [CODEX_DELEGATION_PLANNING_CONTINUATION]
              : madeReadOnly === 'grants'
                ? [CODEX_DELEGATION_GRANTS_REVOKED_CONTINUATION]
                : []),
            ...(segmentSearch && threadWebSearchDisabled
              ? [CODEX_DELEGATION_SEARCH_REVOKED_CONTINUATION]
              : []),
          ];
          input =
            continuation.length || notices.length
              ? [...continuation, ...notices]
              : [CODEX_DELEGATION_RESUME_CONTINUATION];
        }
      } catch (error) {
        if (context.signal.aborted) reload?.controller.cancel();
        throw error;
      } finally {
        if (context.signal.aborted) reload?.controller.cancel();
        try {
          await events;
        } finally {
          try {
            await appendNormalizedChanges(
              childNormalizer ? await childNormalizer.finish() : [],
            );
          } finally {
            try {
              await childNormalizer?.close();
            } catch (error) {
              reportWithoutMasking(error);
            }
          }
        }
        await transcriptInterrupt;
        const items = transcript.take();
        if (items?.length)
          await context.emit({
            type: 'transcript',
            items,
            truncated: transcript.truncated,
          });
        finalProgress = progress.text;
        if (finalProgress)
          await context.emit({
            type: 'progress',
            text: finalProgress,
            truncated: progress.truncated,
          });
      }
      if (transcriptLimitExceeded)
        throw new DelegationRunnerError({
          code: 'runtime_error',
          message:
            'Delegated transcript exceeded the safe retention budget. The native turn was stopped.',
          retryable: false,
        });
      let failure: AgentDelegationError | undefined;
      if (outcome.status === 'failed') {
        const described = codexTurnFailure({
          ...(outcome.error ? { error: outcome.error } : {}),
          ...(outcome.errorInfo ? { errorInfo: outcome.errorInfo } : {}),
          partialOutput: Boolean(
            outcome.finalText.trim() || finalProgress.trim(),
          ),
        });
        failure = described.error;
        if (described.modelRejected)
          recordDelegationModelRejection({
            ...(context.request.route.authAccountKey !== undefined
              ? { accountKey: context.request.route.authAccountKey }
              : {}),
            modelId: context.request.route.runtimeModelId,
          });
        options.reportError(
          new Error(`Delegated Codex turn failed (${failure.code})`),
        );
      }
      return {
        status:
          outcome.status === 'completed'
            ? 'completed'
            : outcome.status === 'interrupted'
              ? 'cancelled'
              : 'failed',
        finalText: outcome.finalText,
        usage: outcomeUsage,
        ...(failure ? { error: failure } : {}),
      };
    },
    options.reportError,
    { transcriptPort: options.transcriptPort },
  );
}
