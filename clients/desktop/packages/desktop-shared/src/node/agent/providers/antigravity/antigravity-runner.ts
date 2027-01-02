import { randomBytes, randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { McpServer } from '@agentclientprotocol/sdk/unstable';
import { BRAND } from '@canopy/brand/current';
import { antigravityModelsFromConfig } from '@canopy/execution-engine/lib/antigravity-models';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import { isJsonValue } from '@canopy/execution-engine/node/codex-runtime';
import { delegationBlockId } from '@canopy/agent-transcript';
import type { AcpPermissionRequest } from '@canopy/desktop-shared/node/acp';
import { AcpClientError } from '@canopy/desktop-shared/node/acp/errors';
import {
  AntigravitySessionConfigError,
  applyAntigravitySessionConfig,
} from '@canopy/desktop-shared/node/antigravity/session-config';
import { antigravityNativeOperation } from '@canopy/desktop-shared/node/antigravity/tool-approval';
import {
  isAntigravityWorkspaceConfigurationError,
  writesAntigravityExecutableConfiguration,
} from '@canopy/desktop-shared/node/antigravity/workspace-configuration';
import { antigravityTokenUsage } from '@canopy/desktop-shared/node/antigravity/usage';
import {
  antigravityWorkspaceRootsBlock,
  readAntigravityRepositoryInstructions,
} from '@canopy/desktop-shared/node/antigravity/repository-instructions';
import { ANTIGRAVITY_RUNTIME_VERSION } from '@canopy/desktop-shared/node/antigravity/runtime-metadata';
import { createAntigravityEventProjection } from '@canopy/desktop-shared/node/antigravity/event-projection';
import { expandLeadingCursorCommand } from '@canopy/desktop-shared/lib/cursor-capabilities';
import { materializeSelectedCapabilityRoot } from '@canopy/desktop-shared/node/cursor/capability-root';
import {
  DelegationRunnerError,
  LocalDelegationRunner,
  type LocalDelegationContext,
} from '@canopy/desktop-shared/node/delegation/local-runner';
import type { DelegationParent } from '@canopy/desktop-shared/node/delegation/parent';
import type { MaterializedCapabilityOverlay } from '@canopy/desktop-shared/node/delegation/agent-artifacts';
import type { DelegationCapabilitySource } from '@canopy/protocol/delegation';
import type {
  ResolvedAgentRouteSnapshot,
  RunnerAvailability,
} from '@canopy/desktop-shared/node/delegation';
import type {
  DelegationTranscriptChange,
  DelegationTranscriptPort,
} from '@canopy/desktop-shared/node/delegation/transcript-port';
import type {
  AntigravityRuntime,
  openAntigravityRuntime,
} from '@canopy/desktop-shared/node/antigravity/runtime';
import { antigravityHostPort } from '@canopy/core-runtime/node/agent/providers/antigravity';
import type {
  ProviderChildLedgerTools,
  ProviderDelegateCanopyTools,
  ProviderDelegationNativePolicy,
} from '@canopy/core-runtime/node/agent/providers/shared';
import {
  getAntigravityConnectionGeneration,
  onAntigravityDisconnect,
} from './connection-generation';
import {
  ANTIGRAVITY_DELEGATE_MODEL_REQUIRED,
  antigravityDelegateRawModel,
} from './delegation-admission';
import { ChildAppendQueue } from '@canopy/desktop-shared/node/agent/delegation/child-append-queue';

export interface AntigravityDelegationPreparation {
  readonly profileDir: string;
  readonly tools: ProviderDelegationNativePolicy;
  readonly appTools?: ProviderDelegateCanopyTools;
  readonly plugins: readonly { path: string }[];
  readonly mcpServers: Readonly<Record<string, McpServerConfig>>;
}

export interface AntigravityDelegationHost {
  openRuntime(
    input: Omit<Parameters<typeof openAntigravityRuntime>[0], 'spawnProcess'>,
  ): Promise<AntigravityRuntime>;
  connectionEnabled(): Promise<boolean>;
  connectionGeneration(): number;
  onDisconnect(listener: (generation: number) => void): () => void;
}

const productionHost: AntigravityDelegationHost = {
  openRuntime: (input) =>
    antigravityHostPort().connection.openAntigravityRuntime(input),
  connectionEnabled: () =>
    antigravityHostPort().connection.isAntigravityConnectionEnabled(),
  connectionGeneration: () => getAntigravityConnectionGeneration(),
  onDisconnect: (listener) => onAntigravityDisconnect(listener),
};

export const ANTIGRAVITY_DELEGATE_MCP_UNAVAILABLE =
  'Selected MCP servers are not available for Antigravity delegates yet. Remove them or choose another model.';

export const ANTIGRAVITY_DELEGATE_INHERITED_UNAVAILABLE =
  "Antigravity delegates can't receive capabilities inherited from their parent yet. Choose another model, or start it from a chat without selected capabilities.";

export const ANTIGRAVITY_DELEGATE_HOOKS_UNAVAILABLE =
  'Plugin hooks are not available for Antigravity delegates. Remove the plugin or choose another model.';

export function antigravityChildCapabilityRefusal(
  overlay: MaterializedCapabilityOverlay | undefined,
): string | undefined {
  if (!overlay) return undefined;
  const explicit = (source: DelegationCapabilitySource): boolean =>
    source === 'explicit' || source === 'agent';
  if (
    (overlay.homeEntries?.length ?? 0) > 0 ||
    !Object.values(overlay.provenance.roots).every(explicit) ||
    !overlay.provenance.mcpSelections.every(explicit) ||
    !overlay.items.every((item) => explicit(item.source))
  )
    return ANTIGRAVITY_DELEGATE_INHERITED_UNAVAILABLE;
  if (overlay.capabilities.mcpSelections.length > 0)
    return ANTIGRAVITY_DELEGATE_MCP_UNAVAILABLE;
  if (overlay.capabilities.hookDeclarations.length > 0)
    return ANTIGRAVITY_DELEGATE_HOOKS_UNAVAILABLE;
  return undefined;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unavailable(message: string): DelegationRunnerError {
  return new DelegationRunnerError({
    code: 'capability_unavailable',
    message,
    retryable: false,
  });
}

export async function authorizeDelegatedAntigravityTool(
  request: AcpPermissionRequest,
  tools: ProviderDelegationNativePolicy,
  signal: AbortSignal,
): Promise<'allow' | 'deny'> {
  if (signal.aborted || request.signal.aborted) return 'deny';
  const operation = antigravityNativeOperation(request);
  if (!operation) return 'deny';
  if (await writesAntigravityExecutableConfiguration(operation, tools.cwd))
    return 'deny';
  const callId = request.request.toolCall.toolCallId;
  const requestSignal = AbortSignal.any([signal, request.signal]);
  if (operation.tool === 'Bash') {
    const cwd = operation.input.cwd;
    if (
      cwd !== undefined &&
      (typeof cwd !== 'string' || path.resolve(tools.cwd, cwd) !== tools.cwd)
    )
      return 'deny';
    const allowed = await tools.authorize(
      'Bash',
      { command: operation.input.command },
      callId,
      false,
      requestSignal,
    );
    return allowed && !requestSignal.aborted ? 'allow' : 'deny';
  }
  const allowed = await tools.authorize(
    operation.tool,
    operation.input,
    callId,
    false,
    requestSignal,
  );
  if (!allowed || requestSignal.aborted) return 'deny';
  if (operation.tool === 'Read') {
    const file = operation.input.file_path;
    if (
      typeof file !== 'string' ||
      !(await lstat(path.resolve(tools.cwd, file)).then(
        (info) => info.isFile(),
        () => false,
      ))
    )
      return 'deny';
  }
  return requestSignal.aborted ? 'deny' : 'allow';
}

export const ANTIGRAVITY_DELEGATE_NATIVE_SUBAGENT =
  "Antigravity started a native subagent, which delegates can't use. The task was stopped.";

const NATIVE_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'define_subagent',
  'invoke_subagent',
  'manage_subagents',
  'send_message',
]);

export function isAntigravityNativeSubagentCall(update: unknown): boolean {
  if (!record(update)) return false;
  const inner = record(update.update) ? update.update : update;
  return (
    (inner.sessionUpdate === 'tool_call' ||
      inner.sessionUpdate === 'tool_call_update') &&
    typeof inner.name === 'string' &&
    NATIVE_SUBAGENT_TOOLS.has(inner.name)
  );
}

interface AntigravityChildBinding {
  readonly version: 1;
  readonly sessionId: string;
  readonly cwd: string;
  readonly runtimeVersion: string;
  readonly model: string;
}

async function readBinding(
  file: string,
): Promise<AntigravityChildBinding | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (
    !record(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.sessionId !== 'string' ||
    typeof parsed.cwd !== 'string' ||
    typeof parsed.runtimeVersion !== 'string' ||
    typeof parsed.model !== 'string'
  )
    return undefined;
  return {
    version: 1,
    sessionId: parsed.sessionId,
    cwd: parsed.cwd,
    runtimeVersion: parsed.runtimeVersion,
    model: parsed.model,
  };
}

async function writeBinding(
  file: string,
  binding: AntigravityChildBinding,
): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(binding), {
      flag: 'wx',
      mode: 0o600,
    });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function createAntigravityDelegationRunner(options: {
  available(route: ResolvedAgentRouteSnapshot): Promise<RunnerAvailability>;
  prepare(
    context: LocalDelegationContext,
  ): Promise<AntigravityDelegationPreparation>;
  delegation?(context: LocalDelegationContext): DelegationParent | undefined;
  ledger?: (
    context: LocalDelegationContext,
  ) => Promise<ProviderChildLedgerTools | undefined>;
  reportError(error: unknown): void;
  transcriptPort?: DelegationTranscriptPort;
  host?: AntigravityDelegationHost;
}): LocalDelegationRunner {
  const host = options.host ?? productionHost;
  const report = (error: unknown): void => {
    try {
      options.reportError(error);
    } catch (reportFailure) {
      antigravityHostPort().logging.warn(
        '[antigravity-runner] Error reporting failed',
        reportFailure,
      );
    }
  };
  return new LocalDelegationRunner(
    'antigravity',
    'antigravity-acp',
    (route) => options.available(route),
    async (context) => {
      const { request } = context;
      const generation = host.connectionGeneration();
      const connected = async (): Promise<boolean> =>
        host.connectionGeneration() === generation &&
        (await host.connectionEnabled()) &&
        host.connectionGeneration() === generation;
      const interrupted = new AbortController();
      const signal = AbortSignal.any([context.signal, interrupted.signal]);
      context.setInterrupt(() => {
        interrupted.abort();
        return Promise.resolve();
      });
      const disconnected = (): DelegationRunnerError =>
        new DelegationRunnerError({
          code: 'auth_required',
          message: 'Google was disconnected while this delegate ran.',
          retryable: false,
        });
      let updateFailure: Error | undefined;
      const unconfirmed = (started: boolean): DelegationRunnerError =>
        new DelegationRunnerError({
          code: 'auth_required',
          message: started
            ? "Google's connection couldn't be confirmed, so this delegate was stopped."
            : "Google's connection couldn't be confirmed, so this delegate didn't start.",
          retryable: false,
        });
      const fail = (error: Error): Error => {
        if (updateFailure === undefined) {
          updateFailure = error;
          interrupted.abort();
        }
        return updateFailure;
      };
      const unsubscribe = host.onDisconnect((retired) => {
        if (
          retired <= generation ||
          updateFailure !== undefined ||
          signal.aborted
        )
          return;
        fail(disconnected());
      });
      context.retain(() => {
        unsubscribe();
        return Promise.resolve();
      });
      const recorded = (): Error | undefined => updateFailure;
      const transcriptFailures = new WeakSet<object>();
      const isTranscriptFailure = (error: unknown): boolean =>
        typeof error === 'object' &&
        error !== null &&
        transcriptFailures.has(error);
      const isCancellation = (error: unknown): boolean =>
        error === updateFailure ||
        isTranscriptFailure(error) ||
        (error instanceof DelegationRunnerError &&
          error.detail.code === 'capability_unavailable') ||
        (signal.aborted && error === signal.reason) ||
        (error instanceof Error && error.name === 'AbortError') ||
        (error instanceof AcpClientError &&
          (error.code === 'cancelled' || error.code === 'closed'));
      let liveError: { readonly error: unknown } | undefined;
      try {
        const admitted = await connected().catch((error: unknown) => {
          report(error);
          throw unconfirmed(false);
        });
        if (!admitted)
          throw new DelegationRunnerError({
            code: 'auth_required',
            message: 'Connect Google in Settings to run this delegate.',
            retryable: false,
          });
        const prepared = await options.prepare(context);
        if (Object.keys(prepared.mcpServers).length > 0)
          throw unavailable(ANTIGRAVITY_DELEGATE_MCP_UNAVAILABLE);
        const model = antigravityDelegateRawModel(request.route.runtimeModelId);
        if (!model) throw unavailable(ANTIGRAVITY_DELEGATE_MODEL_REQUIRED);
        const delegation = options.delegation?.(context);
        if (delegation)
          context.retain(() => {
            delegation.detach();
            return Promise.resolve();
          });
        const hostPort = antigravityHostPort();
        const ledger = await hostPort.delegation.retainChildLedgerTools(
          context,
          delegation,
          options.ledger,
        );
        const consent = (): Promise<'confirmed' | 'withdrawn' | 'unreadable'> =>
          connected().then(
            (ok) => (ok ? 'confirmed' : 'withdrawn'),
            (error: unknown) => {
              if (updateFailure === undefined && !signal.aborted) {
                report(error);
                fail(unconfirmed(true));
              }
              return 'unreadable';
            },
          );
        const consented = async (): Promise<boolean> =>
          (await consent()) === 'confirmed';
        const check = async (): Promise<void> => {
          const before = recorded();
          if (before) throw before;
          signal.throwIfAborted();
          if (!(await consented())) {
            const failure = recorded();
            if (failure) throw failure;
            signal.throwIfAborted();
            throw fail(disconnected());
          }
          const after = recorded();
          if (after) throw after;
          signal.throwIfAborted();
        };

        await mkdir(prepared.profileDir, { recursive: true, mode: 0o700 });
        const bindingFile = path.join(prepared.profileDir, 'host-session.json');
        const cwd = prepared.tools.cwd;
        if (request.resumeSessionId) {
          const binding = await readBinding(bindingFile);
          if (
            binding &&
            binding.sessionId === request.resumeSessionId &&
            binding.runtimeVersion !== ANTIGRAVITY_RUNTIME_VERSION
          )
            throw unavailable(
              "This Antigravity delegate was started with an earlier Antigravity CLI, so it can't be resumed after the update. Start a new delegate.",
            );
          if (
            !binding ||
            binding.sessionId !== request.resumeSessionId ||
            binding.cwd !== cwd ||
            binding.runtimeVersion !== ANTIGRAVITY_RUNTIME_VERSION ||
            binding.model !== model
          )
            throw unavailable(
              "This Antigravity delegate can't be resumed in this workspace.",
            );
        }

        const notices: string[] = [],
          warnings: string[] = [];
        const projection = hostPort.plugins.buildCursorCapabilityProjection(
          [],
          prepared.plugins.map((plugin, index) => ({
            pluginPath: plugin.path,
            pluginName: `selection-${index + 1}`,
            marketplaceId: 'retained',
            category: 'local',
            provider: 'claude',
            mode: 'native',
          })),
          new Set(prepared.plugins.map((plugin) => plugin.path)),
          notices,
          warnings,
        );
        const capabilityRoot = path.join(
          prepared.profileDir,
          'selected-capabilities',
        );
        const selected = await materializeSelectedCapabilityRoot(
          capabilityRoot,
          projection,
        );
        if (notices.length || warnings.length || selected.warnings.length)
          throw unavailable(
            'The selected capabilities could not be prepared completely for this Antigravity delegate.',
          );
        const commands = projection.commands.filter((command) =>
          selected.commandIds.includes(command.id),
        );
        const selectedGuidance = [
          ...commands.map(
            (command) =>
              `Selected command /${command.id}: ${command.description}\nRead ${JSON.stringify(path.join(capabilityRoot, 'commands', `${command.id}.md`))} for its instructions.`,
          ),
          ...projection.skills
            .filter((skill) => selected.skillIds.includes(skill.id))
            .map(
              (skill) =>
                `Selected skill ${skill.label}: ${skill.description}\nRead ${JSON.stringify(path.join(capabilityRoot, 'skills', skill.id, 'SKILL.md'))} for its instructions.`,
            ),
        ].join('\n');

        const proxy = hostPort.mcp.getMcpHttpProxyService();
        const key = `${request.parent.sessionKey}:antigravity-delegate:${request.delegationId}:${request.runGeneration}`;
        const token = randomBytes(32).toString('base64url');
        const namespace = BRAND.tools.namespace;
        const ledgerDefinitions =
          ledger === undefined
            ? []
            : hostPort.delegation.childLedgerTools.map((definition) => ({
                name: CANOPY_INJECTED_TOOL_REGISTRY[definition.key].displayName,
                description: definition.description,
                inputSchema: definition.inputSchema,
                key: definition.key,
                readOnly: definition.readOnly,
              }));
        const definitions = [
          ...(delegation?.projection.tools ?? []),
          ...(prepared.appTools?.tools ?? []),
          ...ledgerDefinitions,
        ].map((tool) => {
          if (!isJsonValue(tool.inputSchema))
            throw new Error('Invalid delegated tool schema.');
          if (NATIVE_SUBAGENT_TOOLS.has(tool.name))
            throw new Error(
              'A delegated tool name collides with a native tool.',
            );
          return {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
        });
        const servers: McpServer[] = [];
        if (definitions.length > 0) {
          context.retain(() => {
            proxy.unregisterCanopyWorktreeSessionRoute(key);
            return Promise.resolve();
          });
          await proxy.registerCanopyWorktreeSessionRoute({
            sessionKey: key,
            projectId: request.parent.projectId,
            worktreeId: request.parent.worktreeId,
            chatId: request.parent.chatId,
            chatTurn: false,
            cwd,
            sdkSessionId: key,
            providerType: 'antigravity',
            toolSurface: 'antigravity-acp',
            authToken: token,
            createdAt: Date.now(),
            turnSignal: signal,
            hookHandler: () => undefined,
            managedDelegation: {
              exclusive: true,
              tools: definitions,
              invoke: async (name, input, transport) => {
                await check();
                if (!transport?.requestId)
                  return {
                    text: 'Delegated run is unavailable.',
                    isError: true,
                  };
                const callId = transport.requestId;
                const ledgerTool = ledgerDefinitions.find(
                  (tool) => tool.name === name,
                );
                if (ledgerTool && ledger) {
                  if (
                    !(await prepared.tools.authorizeAppTool(
                      namespace,
                      name,
                      ledgerTool.readOnly,
                      callId,
                      signal,
                    ))
                  )
                    return {
                      text: `${name} was denied by the delegated task's approval policy.`,
                      isError: true,
                    };
                  await check();
                  const result = await ledger.execute(ledgerTool.key, input, {
                    invocationId: `${key}:${callId}`,
                    signal,
                  });
                  return {
                    text: result.text,
                    isError: result.isError === true,
                  };
                }
                const appTool = prepared.appTools?.tools.find(
                  (tool) => tool.name === name,
                );
                if (appTool && prepared.appTools) {
                  if (
                    !(await prepared.appTools.authorize(appTool, {
                      callId,
                      signal,
                    }))
                  )
                    return { text: `${name} was denied.`, isError: true };
                  await check();
                  return prepared.appTools.run(appTool, input, {
                    callId,
                    signal,
                  });
                }
                if (
                  !delegation?.ownsTool(name) ||
                  !(await prepared.tools.authorizeAppTool(
                    namespace,
                    name,
                    [
                      'GetDelegateOutput',
                      'InspectDelegate',
                      'ListDelegates',
                    ].includes(name),
                    callId,
                    signal,
                  ))
                )
                  return { text: `${name} was denied.`, isError: true };
                await check();
                const turnId = delegation.options.currentTurn();
                if (!turnId)
                  return {
                    text: 'Delegated owner is unavailable.',
                    isError: true,
                  };
                const result = await delegation.invokeCursor(name, input, {
                  callId,
                  turnId,
                });
                return { text: JSON.stringify(result), isError: !result.ok };
              },
            },
          });
          servers.push({
            type: 'http',
            name: namespace,
            url: proxy.getCanopyWorktreeMcpUrl(key),
            headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
          });
        }

        const sharedAppend = context.appendChildChanges;
        const appendChildChanges = sharedAppend
          ? async (
              changes: readonly DelegationTranscriptChange[],
            ): Promise<void> => {
              try {
                await sharedAppend(changes);
              } catch (error) {
                if (error instanceof DelegationRunnerError)
                  transcriptFailures.add(error);
                throw error;
              }
            }
          : undefined;
        const childNormalizer = appendChildChanges
          ? hostPort.delegation.createChildNormalizer(
              delegationBlockId(request.delegationId, request.runGeneration),
            )
          : undefined;
        const transcript = hostPort.delegation.createTranscriptRecorder(
          childNormalizer ? hostPort.delegation.streamPreviewLimits : undefined,
        );
        const childAppends = appendChildChanges
          ? new ChildAppendQueue(appendChildChanges, (changes) =>
              childNormalizer?.acknowledge(changes),
            )
          : undefined;
        const queueChanges = async (
          changes: readonly DelegationTranscriptChange[],
        ): Promise<void> => childAppends?.enqueue(changes);
        let lastTranscript = 0;
        const flush = async (): Promise<void> => {
          const items = transcript.take();
          if (items?.length)
            await context.emit({
              type: 'transcript',
              items,
              truncated: transcript.truncated,
            });
        };
        const eventProjection = createAntigravityEventProjection({
          limitMessage: 'Antigravity delegate output exceeded the local limit.',
        });
        let updates: Promise<void> = Promise.resolve();
        const observe = async (
          event: Record<string, unknown>,
        ): Promise<void> => {
          transcript.cursor(event);
          await queueChanges(
            childNormalizer ? await childNormalizer.patch(event) : [],
          );
          if (transcript.limitExceeded && !childNormalizer)
            throw new Error(
              "This Antigravity delegate's transcript exceeds retention limits.",
            );
          if (Date.now() - lastTranscript >= 100) {
            lastTranscript = Date.now();
            await flush();
          }
        };
        let denied = false;
        let approvalFailed = false;
        const routedMcpServerNames = servers.map((server) => server.name);
        let runtime: AntigravityRuntime;
        try {
          runtime = await host.openRuntime({
            cwd,
            profile: path.join(prepared.profileDir, 'native'),
            mcpServerNames: routedMcpServerNames,
            signal,
            owner: {
              kind: 'subagent',
              id: `${request.delegationId}:${request.runGeneration}`.slice(
                0,
                200,
              ),
            },
            onUpdate: (update) => {
              if (signal.aborted || updateFailure !== undefined) return;
              if (isAntigravityNativeSubagentCall(update)) {
                fail(unavailable(ANTIGRAVITY_DELEGATE_NATIVE_SUBAGENT));
                return;
              }
              updates = updates.then(async () => {
                if (signal.aborted || updateFailure !== undefined) return;
                try {
                  const event = eventProjection.update(update);
                  for (const flushed of eventProjection.takeFlushed())
                    await observe(flushed);
                  if (event) await observe(event);
                } catch (error) {
                  fail(
                    error instanceof Error
                      ? error
                      : new Error(
                          "Antigravity delegate output couldn't be processed.",
                        ),
                  );
                }
              });
            },
            onPermission: async (permission) => {
              try {
                await check();
                const decision = await authorizeDelegatedAntigravityTool(
                  permission,
                  prepared.tools,
                  signal,
                );
                await check();
                if (decision === 'deny') denied = true;
                return decision;
              } catch (error) {
                if (!signal.aborted && updateFailure === undefined) {
                  const state = await consent();
                  if (state !== 'withdrawn') report(error);
                  if (state === 'confirmed') approvalFailed = true;
                }
                return 'deny';
              }
            },
          });
        } catch (error) {
          if (isAntigravityWorkspaceConfigurationError(error))
            throw unavailable(error.message);
          throw error;
        }
        context.retain(() => runtime.close());
        const client = runtime.client;
        if (
          client.getInitialization().agentCapabilities?.mcpCapabilities
            ?.http !== true &&
          servers.length > 0
        )
          throw unavailable(
            'This Antigravity runtime does not support delegated tools.',
          );
        const repositoryInstructions =
          await readAntigravityRepositoryInstructions([cwd], signal);
        await check();
        const instructions = `${antigravityWorkspaceRootsBlock([cwd])}\n\n${repositoryInstructions.block ? `${repositoryInstructions.block}\n\n` : ''}${prepared.tools.instructions()}${hostPort.delegation.childDelegationGuidance(delegation)}${hostPort.delegation.delegateAppToolGuidance(prepared.appTools, 'antigravity')}\n${selectedGuidance}\nRead only specific granted files. Native directory listings and searches, native subagents, browser tools, workspace-discovered skills and unselected capabilities are unavailable. Shell follows the parent's command approval policy; file-tool grants do not sandbox shell commands.${hostPort.delegation.childLedgerGuidance(ledger)}`;
        const params = {
          cwd,
          mcpServers: servers,
          _meta: { antigravity: { systemPrompt: { append: instructions } } },
        };
        const { assertAntigravityMcpServersRouted } =
          await import('@canopy/desktop-shared/node/antigravity/runtime');
        await check();
        assertAntigravityMcpServersRouted(
          params.mcpServers,
          routedMcpServerNames,
        );
        const native = request.resumeSessionId
          ? await client.resumeSession({
              ...params,
              sessionId: request.resumeSessionId,
            })
          : await client.newSession(params);
        const sessionId =
          'sessionId' in native && typeof native.sessionId === 'string'
            ? native.sessionId
            : request.resumeSessionId;
        if (
          !sessionId ||
          (request.resumeSessionId && sessionId !== request.resumeSessionId)
        )
          throw unavailable(
            "Antigravity didn't resume this delegate's session.",
          );
        const entry = antigravityModelsFromConfig(native.configOptions).find(
          (candidate) => candidate.rawModelId === model,
        );
        if (!entry)
          throw unavailable(
            'The selected Google model is unavailable on this account.',
          );
        const thinking = request.route.effectiveThinkingLevel;
        try {
          await applyAntigravitySessionConfig(
            client,
            sessionId,
            {
              model,
              ...(thinking
                ? {
                    thinkingLevel: thinking,
                    declaredThinkingLevels: [thinking],
                  }
                : {}),
              mode: 'default',
            },
            { signal },
          );
        } catch (error) {
          if (error instanceof AntigravitySessionConfigError)
            throw unavailable(error.message);
          throw error;
        }
        await check();
        await writeBinding(bindingFile, {
          version: 1,
          sessionId,
          cwd,
          runtimeVersion: ANTIGRAVITY_RUNTIME_VERSION,
          model,
        });
        await context.emit({ type: 'started', nativeSessionId: sessionId });
        let stopReason = 'cancelled';
        let nativeUsage: ReturnType<typeof antigravityTokenUsage> = undefined;
        let primary: { error: unknown } | undefined;
        try {
          await check();
          const result = await client.prompt(
            {
              sessionId,
              prompt: [
                {
                  type: 'text',
                  text: expandLeadingCursorCommand(
                    request.task.prompt,
                    commands,
                  ),
                },
              ],
            },
            1,
            signal,
          );
          stopReason = result.stopReason;
          nativeUsage = antigravityTokenUsage(result.usage);
        } catch (error) {
          if (updateFailure === undefined && !signal.aborted) {
            primary = { error };
            liveError = { error };
          } else if (!isCancellation(error)) report(error);
        }
        try {
          await updates;
          for (const event of eventProjection.finish()) await observe(event);
          await childAppends?.flush(
            childNormalizer ? await childNormalizer.finish() : [],
          );
          await flush();
        } catch (cleanupError) {
          if (primary === undefined && updateFailure === undefined) {
            primary = { error: cleanupError };
            if (!signal.aborted) liveError = { error: cleanupError };
          } else if (!isCancellation(cleanupError)) report(cleanupError);
        }
        if (primary !== undefined) throw primary.error;
        const drained = recorded();
        if (drained) throw drained;
        const usage = nativeUsage
          ? {
              inputTokens: nativeUsage.input_tokens,
              outputTokens: nativeUsage.output_tokens,
              cachedInputTokens: nativeUsage.cache_read_input_tokens,
              cacheCreationInputTokens: nativeUsage.cache_creation_input_tokens,
            }
          : undefined;
        if (usage) await context.emit({ type: 'usage', usage });
        const late = recorded();
        if (late) throw late;
        if (stopReason === 'cancelled' || signal.aborted)
          return { status: 'cancelled', usage };
        const text = eventProjection.getResponseText();
        if (stopReason !== 'end_turn')
          return {
            status: 'failed',
            usage,
            error: {
              code: 'runtime_error',
              message:
                stopReason === 'refusal'
                  ? 'Google declined this delegated task.'
                  : `Google ended the delegated task with ${stopReason}.`,
              retryable: false,
            },
          };
        if (!text.trim() && approvalFailed)
          return {
            status: 'failed',
            usage,
            error: {
              code: 'runtime_error',
              message:
                "Google couldn't complete this task because the approval check for a requested tool failed.",
              retryable: false,
            },
          };
        if (!text.trim() && denied)
          return {
            status: 'failed',
            usage,
            error: {
              code: 'runtime_error',
              message:
                "Google couldn't complete this task because a requested tool was denied by the approval policy.",
              retryable: false,
            },
          };
        await check();
        return { status: 'completed', finalText: text, usage };
      } catch (error) {
        const failure = recorded();
        if (failure === undefined) throw error;
        if (
          ((liveError !== undefined && error === liveError.error) ||
            !isCancellation(error)) &&
          !isTranscriptFailure(error)
        )
          report(error);
        throw failure;
      }
    },
    report,
    { transcriptPort: options.transcriptPort },
  );
}
