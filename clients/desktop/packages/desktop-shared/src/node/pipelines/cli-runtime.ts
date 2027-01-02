import type { OpenCodePromptHost } from './opencode-prompt-runner';
import type { CopilotPromptHost } from './copilot-prompt-runner';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import {
  getCanopyDataDir,
  getCanopySecureDataDir,
} from '@canopy/execution-engine/canopy-paths';
import { readPreferencesEnvelopeRecord } from '@canopy/protocol/preferences';
import {
  getCursorRuntimeRootDir,
  getEnhancedEnv,
  getProjectActionsDir,
  getProjectActionsDirCandidates,
  getProjectPipelinesDir,
  getProjectPipelinesDirCandidates,
} from '@canopy/execution-engine/pipelines/config-paths';
import { getWorktreeCliRecord } from '../lib/worktree-cli-reads';
import { getPipelineExecutionPluginRuntimeDir } from '@canopy/execution-engine/node/lib/paths';
import type {
  CodexPromptRunnerRequest,
  CodexPromptRunnerResult,
  CopilotPromptRunnerResult,
  OpenCodePromptRunnerResult,
  CursorPromptRunnerRequest,
  CursorPromptRunnerResult,
  ExecutionRuntime,
  PipelineHostActions,
  ResolvePipelineTargetRequest,
  ResolvePipelineTargetResult,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import { extractEmbeddedResources } from './embedded-resources';
import { cursorRuntimeInstalled } from '../cursor/runtime-status';
import { resolveCursorLaunch } from '../cursor/runtime-launch';
import { fingerprintCursorRuntime } from '../cursor/runtime-fingerprint';
import {
  CURSOR_RUNTIME_VERSION,
  getCursorRuntimeArtifact,
  getCursorRuntimeTargetForHost,
} from '../cursor/runtime-metadata';
import {
  codexTranscriptEventsHaveAgentActivity,
  createCodexCapabilitySnapshotIds,
  configureCodexRuntimeHostHooks,
  createCodexRuntimeService,
  CodexCapabilityStore,
  getCodexRuntimeHostHooks,
  CodexHttpMcpProxyService,
  type CodexMcpLauncherCommand,
  type CodexStdioMcpLaunchRoute,
  type CodexRunTurnRequest,
  type CodexRuntimeService,
  type CodexThreadHandle,
  createHeadlessMcpElicitationPolicy,
  isForeignThreadTokenUsageEvent,
  projectCodexRuntimeEvent,
} from '@canopy/execution-engine/node/codex-runtime';
import { daemonHostSandboxDeniedReadPaths } from '@canopy/execution-engine/node/codex-runtime/confined-sandbox';
import { resolvePlugins } from '@canopy/execution-engine/node/plugins/plugin-resolver';
import {
  fillStandaloneMcpValues,
  type StandaloneMcpValuesReader,
} from '@canopy/execution-engine/node/plugins/standalone-mcp-values';
import { resolveCodexMockAppServerOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import {
  CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS,
  appendCodexSchemaInstruction,
  buildCodexPrompt,
  buildCodexStructuredOutputRetryPrompt,
  buildCodexSystemPrompt,
  isRetryableCodexStructuredOutputError,
  parseStructuredResponseText,
} from '@canopy/execution-engine/builtin-actions/agent-prompt/logic';
import { mapThinkingToReasoningEffort } from '@canopy/execution-engine/lib/codex-model-config';
import {
  SETUP_WITHDRAWN,
  createSetupWithdrawal,
  stepTimedOutMessage,
} from '@canopy/execution-engine/node/pipelines/step-timeout';
import { buildPipelineGlobalInstructionsBlock } from '@canopy/execution-engine/lib/global-instructions';
import { getBrandEnv } from '@canopy/execution-engine/brand/env';
import { classifyAgentFailure } from '@canopy/execution-engine/agent-failures';
import type { JsonValue } from '@canopy/execution-engine/node/codex-runtime/generated/serde_json/JsonValue';
import { isJsonValue } from '@canopy/execution-engine/node/codex-runtime/rollout-seed';
import { isRecord } from '@canopy/execution-engine/node/lib/type-guards';
import { savedPairedDeviceProjects } from '@canopy/execution-engine/node/pipelines/paired-device-projects';
import { buildCodexPipelineThreadConfig } from '@canopy/execution-engine/node/pipelines/codex-preferences';
import {
  codexNativeMemoryThreadConfig,
  localMemoryEnabledFromEnv,
} from '@canopy/execution-engine/node/lib/native-memory';
import {
  DEFAULT_OLLAMA_SERVER_PORT,
  DEFAULT_OLLAMA_HARNESS,
  getExecutionHarnessForModel,
  getModelSource,
  isOllamaResponsesVersionCompatible,
  isOllamaServerVersionCompatible,
  MINIMUM_OLLAMA_SERVER_VERSION,
  MINIMUM_OLLAMA_RESPONSES_VERSION,
  isOllamaModel,
  stripOllamaModelPrefix,
  type ModelHarnessInvocation,
} from '../../types';
import { isGatewayOnlyModel } from '@canopy/execution-engine/lib/gateway-model-availability';
import { buildCodexCompatibleOllamaConfig } from '../ollama';
import { spawnProviderProcessDirect } from '../provider-process/spawn';

export interface CliRuntimeArgs {
  pipelineHostActions?: PipelineHostActions;
  copilotHost?: CopilotPromptHost;
  opencodeHost?: OpenCodePromptHost;
  cwd: string;
  pipelinePath?: string;
  executionsDir?: string;
  bundledActionsDir?: string;
  isModelBlockedByOrgPolicy?: (modelId: string) => Promise<boolean>;
  isOrgModelPolicyActive?: () => Promise<boolean>;
  readStandaloneMcpValues?: StandaloneMcpValuesReader;
}

interface CliRuntimeDependencies {
  cursorHost?: {
    platform: string;
    arch: string;
  };
  cursorRuntimeDigest?: string;
}

function cliOrgModelPolicyFallback(): Promise<boolean> {
  return Promise.resolve(false);
}

function cliOrgModelPolicyActiveFallback(): Promise<boolean> {
  return Promise.resolve(false);
}

export class CodexMcpLauncherUnavailableError extends Error {
  constructor() {
    super('The Codex MCP launcher is not configured.');
    this.name = 'CodexMcpLauncherUnavailableError';
  }
}

let cliCodexRuntimeService: CodexRuntimeService | null = null;
let cliCodexMcpLauncher: CodexMcpLauncherCommand | null = null;
let cliHttpMcpProxyService: CodexHttpMcpProxyService | null = null;
let cliCodexShutdownPromise: Promise<void> | null = null;
const cliCodexCapabilityStore = new CodexCapabilityStore(getCanopyDataDir());
let cliCodexCapabilityGcPromise: Promise<void> | null = null;

export const CLI_CODEX_TURN_START_TIMEOUT_MS = 10 * 60_000;

export function getCliCodexTurnTimeoutOptions(): Pick<
  CodexRunTurnRequest,
  'startupTimeoutMs'
> {
  return { startupTimeoutMs: CLI_CODEX_TURN_START_TIMEOUT_MS };
}

export function createCliStdioMcpServerConfig(
  route: CodexStdioMcpLaunchRoute,
): Pick<CodexStdioMcpLaunchRoute, 'command' | 'args'> {
  return {
    command: route.command,
    args: route.args,
  };
}

export function configureCliCodexRuntime(options: {
  mcpLauncher: CodexMcpLauncherCommand;
}): void {
  if (cliCodexRuntimeService) return;
  cliCodexMcpLauncher = {
    command: options.mcpLauncher.command,
    args: [...options.mcpLauncher.args],
  };
}

function cliSandboxDeniedReadPaths(): readonly string[] {
  return daemonHostSandboxDeniedReadPaths(getCanopyDataDir(), {
    secureDataRoot: getCanopySecureDataDir(),
  });
}

function getCliCodexRuntimeService(): CodexRuntimeService {
  const mcpLauncher = cliCodexMcpLauncher;
  if (!mcpLauncher) throw new CodexMcpLauncherUnavailableError();
  cliCodexCapabilityGcPromise ??= cliCodexCapabilityStore
    .collectGarbage()
    .then(() => undefined)
    .catch(() => undefined);
  const hooks = getCodexRuntimeHostHooks();
  if (!hooks.sharedPluginDataDir || !hooks.sandboxDeniedReadPaths)
    configureCodexRuntimeHostHooks({
      sharedPluginDataDir: getCanopyDataDir,
      sandboxDeniedReadPaths: cliSandboxDeniedReadPaths,
      ...hooks,
    });
  cliCodexRuntimeService ??= createCodexRuntimeService({
    capabilityStore: cliCodexCapabilityStore,
    mcpLauncher,
  });
  return cliCodexRuntimeService;
}

function getCliHttpMcpProxyService(): CodexHttpMcpProxyService {
  cliHttpMcpProxyService ??= new CodexHttpMcpProxyService();
  return cliHttpMcpProxyService;
}

export function shutdownCliCodexRuntimeService(): Promise<void> {
  if (!cliCodexShutdownPromise) {
    const service = cliCodexRuntimeService;
    const httpMcpProxy = cliHttpMcpProxyService;
    cliCodexRuntimeService = null;
    cliHttpMcpProxyService = null;
    cliCodexShutdownPromise = Promise.all([
      service?.shutdown() ?? Promise.resolve(),
      httpMcpProxy?.shutdown() ?? Promise.resolve(),
      cliCodexCapabilityGcPromise ?? Promise.resolve(),
    ]).then(() => undefined);
  }
  return cliCodexShutdownPromise;
}

function readStringField(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function readStringArrayField(
  record: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const value = record[key];
  return Array.isArray(value) &&
    value.every((entry: unknown) => typeof entry === 'string')
    ? value
    : undefined;
}

function readStringRecordField(
  record: Record<string, unknown>,
  key: string,
): Record<string, string> | undefined {
  const value = record[key];
  if (!isRecord(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      return undefined;
    }
    result[name] = entry;
  }
  return result;
}

export function cliHttpMcpAuthorityId(
  upstreamUrl: string,
  headers: Record<string, string> | undefined,
): string {
  const normalizedHeaders = Object.entries(headers ?? {})
    .map(([name, value]) => [name.toLowerCase(), value] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return createHash('sha256')
    .update(JSON.stringify({ upstreamUrl, headers: normalizedHeaders }))
    .digest('hex');
}

export function createCliCodexCapabilitySnapshotIds(
  options: Parameters<typeof createCodexCapabilitySnapshotIds>[0],
): ReturnType<typeof createCodexCapabilitySnapshotIds> {
  return createCodexCapabilitySnapshotIds(options);
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function resolveCliOllamaPort(): Promise<number> {
  const configuredHost = process.env.OLLAMA_HOST?.trim();
  if (configuredHost) {
    try {
      const url = new URL(
        configuredHost.includes('://')
          ? configuredHost
          : `http://${configuredHost}`,
      );
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
        throw new Error('non-loopback host');
      }
      const port = url.port ? Number(url.port) : 11434;
      if (Number.isInteger(port) && port > 0 && port <= 65_535) return port;
    } catch {
      throw new Error(
        'OLLAMA_HOST must identify a loopback Ollama endpoint with a valid port.',
      );
    }
  }
  try {
    const raw = await fs.promises.readFile(
      path.join(getCanopyDataDir(), 'preferences.json'),
      'utf8',
    );
    const parsed: unknown = JSON.parse(raw);
    const configuredPort = isRecordValue(parsed)
      ? parsed.ollamaServerPort
      : undefined;
    if (
      typeof configuredPort === 'number' &&
      Number.isInteger(configuredPort) &&
      configuredPort > 0 &&
      configuredPort <= 65_535
    ) {
      return configuredPort;
    }
  } catch {}
  return DEFAULT_OLLAMA_SERVER_PORT;
}

export function cursorEnabledInPreferencesFile(parsed: unknown): boolean {
  return readPreferencesEnvelopeRecord(parsed)?.cursorEnabled === true;
}

async function readCliCursorEnabledPreference(): Promise<boolean> {
  try {
    const raw = await fs.promises.readFile(
      path.join(getCanopyDataDir(), 'preferences.json'),
      'utf8',
    );
    return cursorEnabledInPreferencesFile(JSON.parse(raw));
  } catch {
    return false;
  }
}

async function probeCliOllama(port: number): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(
      `http://127.0.0.1:${String(port)}/api/version`,
      { signal: controller.signal },
    );
    if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
    const body: unknown = await response.json();
    if (!isRecordValue(body) || typeof body.version !== 'string') {
      throw new Error('version response was malformed');
    }
    return body.version;
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : '';
    throw new Error(
      `Cannot connect to the configured Ollama server on 127.0.0.1:${String(port)}. Start Ollama or update OLLAMA_HOST${detail}.`,
    );
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveCliOllamaInvocation(
  model: string,
  harness: 'claude' | 'codex',
): Promise<ModelHarnessInvocation> {
  const port = await resolveCliOllamaPort();
  const version = await probeCliOllama(port);
  const runtimeModel = stripOllamaModelPrefix(model).trim();
  if (!runtimeModel) throw new Error('Invalid Ollama model ID.');
  if (harness === 'codex') {
    if (!isOllamaResponsesVersionCompatible(version)) {
      throw new Error(
        `Ollama ${version} does not support the Responses API required by the Codex harness. Upgrade Ollama to ${MINIMUM_OLLAMA_RESPONSES_VERSION} or newer.`,
      );
    }
    return {
      source: 'ollama',
      harness,
      runtimeModel,
      aiCreditsRouted: false,
      codexConfig: buildCodexCompatibleOllamaConfig(port, runtimeModel),
    };
  }
  if (!isOllamaServerVersionCompatible(version)) {
    throw new Error(
      `Ollama ${version} does not support the Messages API required by the Claude harness. Upgrade Ollama to ${MINIMUM_OLLAMA_SERVER_VERSION} or newer.`,
    );
  }
  return {
    source: 'ollama',
    harness,
    runtimeModel,
    aiCreditsRouted: false,
    envOverride: {
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${String(port)}`,
    },
  };
}

async function runCliCodexPrompt(
  request: CodexPromptRunnerRequest,
  readStandaloneMcpValues: StandaloneMcpValuesReader | undefined,
): Promise<CodexPromptRunnerResult> {
  const transcript: string[] = [];
  const transcriptEvents: unknown[] = [];
  const pushTranscriptLine = (line: string): void => {
    transcript.push(line);
    try {
      request.onTranscriptLine?.(line);
    } catch {}
  };
  let handle: CodexThreadHandle | undefined;
  const failureProvider =
    request.harnessInvocation?.source === 'ollama' ? 'ollama' : 'codex';
  const service = getCliCodexRuntimeService();
  const mcpOwnerId = `pipeline:${request.executionId}:${request.jobId}${request.childId ? `:${request.childId}` : ''}:${request.stepId}:${request.attempt}`;
  try {
    const pluginRuntimeRoot = getPipelineExecutionPluginRuntimeDir(
      '',
      request.executionId,
      request.jobId,
      request.stepId,
      request.childId,
    );
    const resolved = request.pluginSelections
      ? resolvePlugins(
          request.pluginSelections,
          request.projectId ?? 'pipeline',
          request.worktreeId ?? request.executionId,
          request.stepId,
          {
            purpose: 'codex-session',
            standaloneMcpValues: 'defer',
            runtimeDirs: {
              rootDir: pluginRuntimeRoot,
              claudePluginDir: path.join(
                pluginRuntimeRoot,
                'claude-sdk-plugin',
              ),
            },
          },
        )
      : undefined;
    for (const warning of resolved?.warnings ?? []) {
      pushTranscriptLine(JSON.stringify({ type: 'warning', message: warning }));
    }
    const standalone = resolved
      ? await fillStandaloneMcpValues(resolved, readStandaloneMcpValues, {
          ...(request.signal ? { signal: request.signal } : {}),
        })
      : { mcpServers: {}, valuesUnavailable: [] };
    for (const skipped of standalone.valuesUnavailable) {
      pushTranscriptLine(
        JSON.stringify({
          type: 'warning',
          message: `MCP server "${skipped.serverId}" skipped: ${skipped.message}`,
        }),
      );
    }
    const roots = (
      await cliCodexCapabilityStore.publishSelectedRoots(
        resolved?.selectedCapabilityRoots ?? [],
      )
    ).roots;
    const mcpServers: Record<string, JsonValue> = {};
    const httpMcpAuthorityIds: string[] = [];
    for (const [name, rawServer] of Object.entries(standalone.mcpServers)) {
      if (!isRecord(rawServer)) {
        continue;
      }
      const serverType = readStringField(rawServer, 'type');
      const command = readStringField(rawServer, 'command');
      if (serverType === 'stdio' && command) {
        const args = readStringArrayField(rawServer, 'args');
        const cwd = readStringField(rawServer, 'cwd');
        const env = readStringRecordField(rawServer, 'env');
        const route = await service.registerStdioMcpRoute({
          ownerId: mcpOwnerId,
          routeKey: name,
          command,
          ...(args ? { args } : {}),
          ...(cwd ? { cwd } : {}),
          ...(env ? { env } : {}),
        });
        const serverConfig = createCliStdioMcpServerConfig(route);
        if (isJsonValue(serverConfig)) {
          mcpServers[name] = serverConfig;
        }
        continue;
      }
      const upstreamUrl = readStringField(rawServer, 'url');
      if (serverType === 'http' && upstreamUrl) {
        const { headers: _headers, url: _url, ...serverConfig } = rawServer;
        void _headers;
        void _url;
        const headers = readStringRecordField(rawServer, 'headers');
        httpMcpAuthorityIds.push(
          `${name}:${cliHttpMcpAuthorityId(upstreamUrl, headers)}`,
        );
        const lease = await getCliHttpMcpProxyService().registerRoute({
          ownerId: mcpOwnerId,
          upstreamUrl,
          ...(headers ? { headers } : {}),
        });
        const proxyConfig = { ...serverConfig, url: lease.url };
        if (isJsonValue(proxyConfig)) {
          mcpServers[name] = proxyConfig;
        }
      }
    }
    const { snapshotId, legacySnapshotId } =
      createCliCodexCapabilitySnapshotIds({
        roots,
        mcpServers,
        mcpAuthorityIds: httpMcpAuthorityIds,
      });
    const mock = resolveCodexMockAppServerOverride();
    const sandbox =
      request.permissionPreset === 'dangerous_all'
        ? ('danger-full-access' as const)
        : request.permissionPreset === 'none'
          ? ('workspace-write' as const)
          : ('read-only' as const);
    const globalInstructionsBlock = request.resumeSessionId
      ? ''
      : buildPipelineGlobalInstructionsBlock(
          getBrandEnv(
            request.environment,
            'PREF_GLOBAL_INSTRUCTIONS_PIPELINES',
          ),
          { harness: failureProvider, model: request.model ?? '' },
        );
    const developerInstructions = buildCodexSystemPrompt(
      globalInstructionsBlock || undefined,
      request.permissionPreset,
    );
    const baseThreadConfig = buildCodexPipelineThreadConfig(
      request.environment,
      {
        ...(request.harnessInvocation?.codexConfig ?? {}),
        ...(Object.keys(mcpServers).length > 0
          ? { mcp_servers: mcpServers }
          : {}),
      },
    );
    const nativeMemoryConfig = codexNativeMemoryThreadConfig(
      localMemoryEnabledFromEnv(request.environment),
    );
    const threadConfig = { ...baseThreadConfig, ...nativeMemoryConfig };
    const common = {
      cwd: request.cwd,
      approvalPolicy: 'never' as const,
      sandbox,
      serviceTier: request.fastMode ? 'priority' : 'default',
      ...(request.model
        ? {
            model: request.harnessInvocation?.runtimeModel ?? request.model,
          }
        : {}),
      ...(developerInstructions ? { developerInstructions } : {}),
      config: threadConfig,
    };
    const profile = {
      environment: {
        ...request.environment,
        ...(request.harnessInvocation?.envOverride ?? {}),
        ...(mock?.env ?? {}),
      },
      configArgs: mock?.configArgs ?? [],
      logicalWorkspaceEnvironmentId: `pipeline:${request.projectId ?? 'default'}`,
      ...(mock ? { mockProviderId: 'canopy-e2e' } : {}),
    };
    handle = request.resumeSessionId
      ? await service.resumeThread({
          params: { threadId: request.resumeSessionId, ...common },
          capabilitySnapshotId: snapshotId,
          legacyCapabilitySnapshotId: legacySnapshotId,
          capabilityLeaseKind: 'persisted-helper',
          profile,
          ...(standalone.valuesUnavailable[0]
            ? {
                capabilitySnapshotMismatchHint: `MCP server "${standalone.valuesUnavailable[0].serverId}" was skipped: ${standalone.valuesUnavailable[0].message}`,
              }
            : {}),
        })
      : await service.startThread({
          params: {
            ...common,
            selectedCapabilityRoots: roots,
            experimentalRawEvents: false,
          },
          capabilitySnapshotId: snapshotId,
          capabilityLeaseKind: 'persisted-helper',
          profile,
        });
    pushTranscriptLine(
      JSON.stringify({ type: 'thread.started', thread_id: handle.threadId }),
    );
    const rootThreadId = handle.threadId;
    const maxAttempts = request.schema
      ? CODEX_STRUCTURED_OUTPUT_RETRY_ATTEMPTS + 1
      : 1;
    let prompt = appendCodexSchemaInstruction(
      buildCodexPrompt(request.prompt, request.systemPrompt),
      request.schema,
    );
    let lastError: Error | undefined;
    const deadline = Date.now() + request.totalTimeoutMs;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const remainingTimeoutMs = deadline - Date.now();
      if (remainingTimeoutMs <= 0) {
        throw new Error(stepTimedOutMessage(request.totalTimeoutMs));
      }
      const outcome = await handle.runTurn({
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        ...getCliCodexTurnTimeoutOptions(),
        totalTimeoutMs: remainingTimeoutMs,
        ...(request.schema ? { outputSchema: request.schema } : {}),
        ...(request.thinkingLevel && request.model
          ? {
              effort: mapThinkingToReasoningEffort(
                request.thinkingLevel,
                request.model,
              ),
            }
          : {}),
        signal: request.signal,
        mcpElicitationPolicy: createHeadlessMcpElicitationPolicy({
          allowedServers: Object.keys(mcpServers),
          allowExternalMutation: request.permissionPreset === 'dangerous_all',
        }),
        onEvent: (event) => {
          if (isForeignThreadTokenUsageEvent(event, rootThreadId)) {
            return;
          }
          const projected = projectCodexRuntimeEvent(event);
          transcriptEvents.push(projected);
          pushTranscriptLine(JSON.stringify(projected));
        },
      });
      try {
        if (outcome.status !== 'completed') {
          throw new Error(outcome.error ?? `Codex turn ${outcome.status}`);
        }
        const structured = request.schema
          ? parseStructuredResponseText(outcome.finalText)
          : undefined;
        return {
          status: 'success',
          sessionId: handle.threadId,
          rawText: outcome.finalText,
          ...(structured !== undefined ? { structured } : {}),
          transcript: `${transcript.join('\n')}\n`,
          ...(outcome.proposedPlanText
            ? { proposedPlan: outcome.proposedPlanText }
            : {}),
          usage: outcome.usage,
        };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (
          request.schema &&
          attempt < maxAttempts &&
          isRetryableCodexStructuredOutputError(lastError)
        ) {
          prompt = buildCodexStructuredOutputRetryPrompt(
            request.schema,
            lastError.message,
          );
          continue;
        }
        throw lastError;
      }
    }
    throw lastError ?? new Error('Codex workflow turn failed');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const classification = classifyAgentFailure({
      provider: failureProvider,
      accountScope: failureProvider === 'ollama' ? 'local' : 'native',
      model: request.model,
      events: transcriptEvents,
      error,
    });
    return {
      status: request.signal?.aborted ? 'cancelled' : 'failure',
      transcript: `${transcript.join('\n')}\n`,
      failure: {
        version: 1,
        provider: failureProvider,
        agent_harness: 'codex',
        ...(handle ? { session_id: handle.threadId } : {}),
        had_agent_activity:
          codexTranscriptEventsHaveAgentActivity(transcriptEvents),
        ...(classification ? { classification } : {}),
        message,
      },
    };
  } finally {
    await handle?.unsubscribe().catch(() => {});
    await service.revokeStdioMcpRoutes(mcpOwnerId);
    cliHttpMcpProxyService?.revokeOwner(mcpOwnerId);
  }
}

const CLI_CURSOR_CONNECT_MESSAGE =
  'Connect Cursor in the desktop app first; the CLI reuses that installation.';

const CLI_CURSOR_VERIFY_MESSAGE =
  'Cursor runtime verification failed. Reconnect Cursor in the desktop app to restore it; the CLI reuses that installation.';

async function runCliCursorPrompt(
  request: CursorPromptRunnerRequest,
  cursorHost?: CliRuntimeDependencies['cursorHost'],
  cursorRuntimeDigest?: string,
): Promise<CursorPromptRunnerResult> {
  const budgetStartedAt = request.budgetStartedAt ?? Date.now();
  const withdrawal = createSetupWithdrawal(
    request.signal ?? new AbortController().signal,
    budgetStartedAt + request.totalTimeoutMs - Date.now(),
  );
  const withdrawnResult = (): CursorPromptRunnerResult =>
    withdrawal.reason === 'cancelled'
      ? {
          status: 'cancelled',
          transcript: '',
          failure: {
            version: 1,
            provider: 'cursor',
            agent_harness: 'cursor',
            had_agent_activity: false,
            message: 'Cursor workflow turn was cancelled.',
          },
        }
      : {
          status: 'failure',
          transcript: '',
          failure: {
            version: 1,
            provider: 'cursor',
            agent_harness: 'cursor',
            had_agent_activity: false,
            message: stepTimedOutMessage(request.totalTimeoutMs),
          },
        };
  try {
    return await runCliCursorPromptInner();
  } finally {
    withdrawal.release();
  }

  async function runCliCursorPromptInner(): Promise<CursorPromptRunnerResult> {
    if (withdrawal.withdrawn) return withdrawnResult();
    const target = getCursorRuntimeTargetForHost(
      cursorHost?.platform,
      cursorHost?.arch,
    );
    const state = await withdrawal.race(cursorRuntimeInstalled(cursorHost));
    if (state === SETUP_WITHDRAWN) return withdrawnResult();
    const cursorEnabled = await withdrawal.race(
      readCliCursorEnabledPreference(),
    );
    if (cursorEnabled === SETUP_WITHDRAWN) return withdrawnResult();
    if (!target || !state.supported || !state.installed || !cursorEnabled) {
      return {
        status: 'failure',
        transcript: '',
        failure: {
          version: 1,
          provider: 'cursor',
          agent_harness: 'cursor',
          had_agent_activity: false,
          message: !target
            ? 'Cursor is not available on this device.'
            : CLI_CURSOR_CONNECT_MESSAGE,
        },
      };
    }
    const expectedDigest =
      cursorRuntimeDigest ??
      getCursorRuntimeArtifact(cursorHost?.platform, cursorHost?.arch)
        ?.filesSha256;
    const digest = await withdrawal.race(
      fingerprintCursorRuntime(
        path.join(getCursorRuntimeRootDir(), CURSOR_RUNTIME_VERSION),
        target.executables,
        withdrawal.signal,
      ).catch(() => undefined),
    );
    if (digest === SETUP_WITHDRAWN) return withdrawnResult();
    if (!expectedDigest || digest !== expectedDigest)
      return {
        status: 'failure',
        transcript: '',
        failure: {
          version: 1,
          provider: 'cursor',
          agent_harness: 'cursor',
          had_agent_activity: false,
          message: CLI_CURSOR_VERIFY_MESSAGE,
        },
      };
    const { runCursorPromptWithDriver } =
      await import('./cursor-prompt-runner');
    let launch;
    try {
      launch = resolveCursorLaunch(
        getCursorRuntimeRootDir(),
        CURSOR_RUNTIME_VERSION,
        target,
      );
    } catch {
      return {
        status: 'failure',
        transcript: '',
        failure: {
          version: 1,
          provider: 'cursor',
          agent_harness: 'cursor',
          had_agent_activity: false,
          message: CLI_CURSOR_CONNECT_MESSAGE,
        },
      };
    }
    return runCursorPromptWithDriver(
      { ...request, budgetStartedAt },
      {
        launch,
        target,
        spawner: spawnProviderProcessDirect,
        baseEnvironment: getEnhancedEnv({
          includeCanopySecrets: false,
          environment: false,
        }),
        reinstallGuidance:
          'Reconnect Cursor in the desktop app to reinstall it; the CLI reuses that installation.',
      },
    );
  }
}

function findActionsRoot(startPath: string | undefined): string | null {
  if (!startPath) {
    return null;
  }

  let current = path.resolve(startPath);
  if (fs.existsSync(current) && fs.statSync(current).isFile()) {
    current = path.dirname(current);
  }

  while (true) {
    const packageJson = path.join(current, 'package.json');
    const workspaceActionsDir = path.join(
      current,
      'packages',
      'desktop-shared',
      'resources',
      'actions',
    );
    if (fs.existsSync(packageJson) && fs.existsSync(workspaceActionsDir)) {
      return workspaceActionsDir;
    }

    const packageActionsDir = path.join(current, 'resources', 'actions');
    if (fs.existsSync(packageJson) && fs.existsSync(packageActionsDir)) {
      return packageActionsDir;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export function createCliExecutionRuntime(
  args: CliRuntimeArgs,
  dependencies: CliRuntimeDependencies = {},
): ExecutionRuntime {
  const embeddedRoot = extractEmbeddedResources();

  const bundledActionsDir =
    args.bundledActionsDir ??
    (embeddedRoot ? path.join(embeddedRoot, 'actions') : null) ??
    findActionsRoot(args.pipelinePath) ??
    findActionsRoot(args.cwd) ??
    path.resolve(
      process.cwd(),
      'packages',
      'desktop-shared',
      'resources',
      'actions',
    );

  const defaultExecutionsDir = path.join(
    getCanopyDataDir(),
    'pipeline-executions',
  );
  const executionsDir = args.executionsDir ?? defaultExecutionsDir;
  const tempRootDir = path.join(executionsDir, '.tmp');

  return {
    pipelineHostActions: args.pipelineHostActions,
    bundledActionsDir,
    executionsDir,
    getProjectActionsDir,
    getProjectActionsDirCandidates,
    getProjectPipelinesDir,
    getProjectPipelinesDirCandidates,
    tempRootDir,
    pairedDeviceProjects: savedPairedDeviceProjects(getCanopyDataDir()),
    isModelBlockedByOrgPolicy:
      args.isModelBlockedByOrgPolicy ?? cliOrgModelPolicyFallback,
    isOrgModelPolicyActive:
      args.isOrgModelPolicyActive ?? cliOrgModelPolicyActiveFallback,
    codexPromptRunner: {
      runCodexPrompt: (request) =>
        runCliCodexPrompt(request, args.readStandaloneMcpValues),
    },
    cursorPromptRunner: {
      runCursorPrompt: (request) =>
        runCliCursorPrompt(
          request,
          dependencies.cursorHost,
          dependencies.cursorRuntimeDigest,
        ),
    },
    copilotPromptRunner: {
      runCopilotPrompt: async (request): Promise<CopilotPromptRunnerResult> => {
        if (!args.copilotHost)
          return {
            status: 'failure',
            transcript: '',
            failure: {
              version: 1,
              provider: 'copilot',
              agent_harness: 'copilot',
              had_agent_activity: false,
              message:
                'Copilot requires a connected desktop execution host with the rollout enabled.',
            },
          };
        const { runCopilotPipelinePrompt } =
          await import('./copilot-prompt-runner');
        return runCopilotPipelinePrompt(request, args.copilotHost);
      },
    },
    antigravityPromptRunner: {
      async runAntigravityPrompt(request) {
        const { runAntigravityPipelinePrompt } =
          await import('./antigravity-prompt-runner');
        const { createCliAntigravityHost } =
          await import('../antigravity/cli-host');
        return runAntigravityPipelinePrompt(
          request,
          createCliAntigravityHost(request),
        );
      },
      async preflight(signal) {
        const { preflightCliAntigravity } =
          await import('../antigravity/cli-host');
        await preflightCliAntigravity(signal);
      },
    },
    opencodePromptRunner: {
      runOpenCodePrompt: async (
        request,
      ): Promise<OpenCodePromptRunnerResult> => {
        const { runOpenCodePipelinePrompt } =
          await import('./opencode-prompt-runner');
        const { createCliOpenCodeHost } = await import('../opencode/cli-host');
        return runOpenCodePipelinePrompt(
          request,
          args.opencodeHost ??
            createCliOpenCodeHost(request, {
              getMcpBroker: getCliCodexRuntimeService,
              getHttpProxy: getCliHttpMcpProxyService,
              ...(args.readStandaloneMcpValues
                ? { readStandaloneMcpValues: args.readStandaloneMcpValues }
                : {}),
            }),
        );
      },
    },
    resolvePipelineTarget,
    resolveModelHarnessInvocation(
      model,
      options,
    ): Promise<ModelHarnessInvocation> {
      const runtimeModel = model ?? '';
      const source = model ? getModelSource(model) : 'claude-managed';
      const harness =
        options?.harness ??
        (model
          ? (getExecutionHarnessForModel(model) ??
            (isOllamaModel(model) ? DEFAULT_OLLAMA_HARNESS : undefined))
          : 'claude');
      if (
        model &&
        (source === 'ai-gateway' || isGatewayOnlyModel(model)) &&
        harness !== 'opencode'
      ) {
        throw new Error(
          `Model "${model}" requires AI Credits routing, which is unsupported by the CLI runtime.`,
        );
      }
      if (source === 'opencode-managed' || harness === 'opencode') {
        return Promise.resolve({
          source: source ?? 'opencode-managed',
          harness: 'opencode',
          runtimeModel,
          aiCreditsRouted:
            source === 'ai-gateway' || isGatewayOnlyModel(runtimeModel),
        });
      }
      if (source === 'antigravity-managed' || harness === 'antigravity')
        return Promise.resolve({
          source: 'antigravity-managed',
          harness: 'antigravity',
          runtimeModel,
          aiCreditsRouted: false,
        });
      if (source === 'copilot-managed' || harness === 'copilot') {
        return Promise.resolve({
          source: 'copilot-managed',
          harness: 'copilot',
          runtimeModel,
          aiCreditsRouted: false,
        });
      }
      if (source === 'cursor-managed' || harness === 'cursor') {
        return Promise.resolve({
          source: 'cursor-managed',
          harness: 'cursor',
          runtimeModel,
          aiCreditsRouted: false,
        });
      }
      if (model && isOllamaModel(model) && harness) {
        return resolveCliOllamaInvocation(model, harness);
      }
      if (!source || !harness) {
        throw new Error(`Unknown model "${model ?? ''}".`);
      }
      return Promise.resolve({
        source,
        harness,
        runtimeModel,
        aiCreditsRouted: false,
      });
    },
  };
}

async function resolvePipelineTarget(
  request: ResolvePipelineTargetRequest,
): Promise<ResolvePipelineTargetResult> {
  if (request.requested.scope !== 'worktree') {
    throw new Error(
      `CLI runtime can only resolve worktree targets, received "${request.requested.scope}"`,
    );
  }

  const target = request.requested;
  const workspaceId = target.workspace_id;
  const worktreeId = target.worktree.id;
  const record = await getWorktreeCliRecord(workspaceId, worktreeId);
  return {
    cwd: record.path,
    scope: 'worktree',
    target: {
      scope: 'worktree',
      workspace_id: workspaceId,
      worktree_id: record.uuid,
      path: record.path,
      created: false,
    },
    projectId: workspaceId,
    worktreeId: record.uuid,
    repoPath: record.path,
  };
}
