import {
  getBundledRtkBinaryPath,
  getEnhancedEnv,
  getRtkManagedEnv,
} from '@canopy/execution-engine/pipelines/config-paths';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type {
  McpServer,
  PromptSuggestion,
  SessionConfigOption,
} from '@agentclientprotocol/sdk/unstable';
import type { CursorReportedUsage } from '@canopy/agent-transcript/lib/cursor-usage';
import type { ThinkingLevel } from '@canopy/protocol/thinking';
import {
  createPreviewVisualTracker,
  projectPreviewVisualResult,
} from '../../lib/preview-visual-projection';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  cursorCanopyMcpServerNames,
  type CursorCanopyToolSurface,
  parseCursorMcpToolCall,
  resolveCursorCanopyToolKey,
  type CursorMcpToolCall,
} from '../../lib/cursor-mcp-tool-call';
import {
  CURSOR_THOUGHT_LEVEL_CATEGORY,
  cursorConfigOptionValue,
  cursorConfigOptionValues,
  parseCursorModelVariant,
  planCursorThinking,
  type CursorConfigSet,
} from '@canopy/execution-engine/lib/cursor-thinking';
import { AcpClientError, connectAcp, type AcpClient } from '../acp';
import { acpPromptSuggestionText } from '../acp/prompt-suggestions';
import {
  CURSOR_LOGIN_EXPIRED_MESSAGE,
  isCursorLoginRefusal,
  isTransientAcpFailure,
} from './acp-failure';
import {
  CursorEventProjection,
  CursorProjectionLimitError,
  type CursorTerminalAction,
  type CursorToolInvocation,
} from './events';
import { cursorToolOutputIsError } from './tool-display';
import { CursorWebDenials } from './web-denials';
import { buildCursorHookCommand } from './hook-command';
import {
  createCursorHookTransport,
  CURSOR_HOOK_SCRIPT,
  type CursorHookDecision,
  type CursorHookOutcome,
  type CursorHookTransport,
} from './hook-transport';
import {
  assertCursorHookPathBudget,
  encodeCursorProjectDir,
} from './project-dir';
import { rewriteCursorShellInput } from './rtk-rewrite';
import type { ProviderProcess } from '../provider-process/spawn';
import type { CursorLaunch } from './runtime-launch';
import type { CursorProviderProcess } from './runtime-process';
import { createCursorUsageHook, CURSOR_USAGE_HOOK_SCRIPT } from './usage-hook';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}

function isNativeLintReport(
  title: string | undefined,
  input: unknown,
  output: unknown,
): input is { paths: string[] } {
  if (
    !isRecord(input) ||
    Object.keys(input).length !== 1 ||
    !Array.isArray(input.paths) ||
    !input.paths.every(
      (path) =>
        typeof path === 'string' &&
        path.trim().length > 0 &&
        !path.includes('\0'),
    ) ||
    !(input.paths.length === 0
      ? title === 'Read Lints'
      : title?.startsWith('Read Lints `')) ||
    !isRecord(output)
  )
    return false;
  if (
    input.paths.length === 0 &&
    (output.totalFiles !== 0 || output.totalDiagnostics !== 0)
  )
    return false;
  return (
    Object.keys(output).length === 2 &&
    typeof output.totalDiagnostics === 'number' &&
    Number.isSafeInteger(output.totalDiagnostics) &&
    output.totalDiagnostics >= 0 &&
    typeof output.totalFiles === 'number' &&
    Number.isSafeInteger(output.totalFiles) &&
    output.totalFiles >= 0
  );
}

const CURSOR_HOOK_SPAWN_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENAMETOOLONG',
]);

function hookSpawnFailureMessage(output: unknown): string | undefined {
  if (
    !isRecord(output) ||
    typeof output.error !== 'string' ||
    output.error.length > 16_384
  )
    return undefined;
  const error = output.error;
  const spawn = ' execution failed: spawn ';
  for (const line of error.split(/[\r\n]/)) {
    const hook = /\bHook /.exec(line);
    if (!hook) continue;
    const script = line.indexOf(
      'approval-hook.cjs',
      hook.index + hook[0].length,
    );
    if (script < 0) continue;
    const failure = line.indexOf(spawn, script + 'approval-hook.cjs'.length);
    if (failure < 0) continue;
    const detail = line.slice(failure + spawn.length).trimEnd();
    const separator = detail.lastIndexOf(' ');
    if (separator <= 0) continue;
    const code = detail.slice(separator + 1);
    if (CURSOR_HOOK_SPAWN_CODES.has(code)) {
      return `Couldn't start Cursor's approval check (${code}), so the session was stopped. Report this error or choose another model.`;
    }
  }
  return undefined;
}

function isEmptyGrepValidationRejection(update: {
  status?: unknown;
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: unknown;
  locations?: unknown;
}): boolean {
  return (
    update.status === 'completed' &&
    (update.title === undefined || update.title === 'grep') &&
    (update.kind === undefined || update.kind === 'search') &&
    (update.rawInput === undefined || isEmptyRecord(update.rawInput)) &&
    isRecord(update.rawOutput) &&
    Object.keys(update.rawOutput).length === 1 &&
    update.rawOutput.error === 'Invalid arguments:\npattern: Required' &&
    update.content === undefined &&
    update.locations === undefined
  );
}

const NON_TOOL_NOTIFICATION_KINDS: ReadonlySet<string> = new Set([
  'think',
  'switch_mode',
]);

function fingerprint(input: unknown): string {
  if (!isRecord(input)) return JSON.stringify(input ?? null);
  return JSON.stringify(
    Object.keys(input)
      .sort()
      .map((key): [string, unknown] => [key, input[key]]),
  );
}

interface ShellHookObservation {
  allowed: boolean;
  input: Record<string, unknown>;
  updatedInput?: Record<string, unknown>;
}

function matchesShellHookInput(
  input: unknown,
  observed: Record<string, unknown>,
): boolean {
  return (
    isRecord(input) &&
    typeof input.command === 'string' &&
    input.command.trim().length > 0 &&
    Object.entries(input).every(
      ([key, value]) =>
        (key === 'command' || key === 'cwd' || key === 'timeout') &&
        value === observed[key],
    )
  );
}

function appToolCallIdentity(
  key: CanopyInjectedToolKey,
  args: unknown,
): string {
  return `app\n${key}\n${fingerprint(isRecord(args) ? args : {})}`;
}

function pluginCallIdentity(
  server: string,
  tool: string,
  args: unknown,
): string {
  return `plugin\n${server}\n${tool}\n${fingerprint(isRecord(args) ? args : {})}`;
}

export interface CursorTurnGates {
  consumeAllowance(
    identity: string,
    mayHaveDispatched?: () => boolean,
  ): boolean;
  recordGateDecision(
    identity: string,
    decision: 'allow' | 'deny',
    mayHaveDispatched?: () => boolean,
  ): void;
  appToolCallIdentity(key: CanopyInjectedToolKey, args: unknown): string;
  pluginCallIdentity(server: string, tool: string, args: unknown): string;
  abort(): void;
  signal: AbortSignal;
}

export interface CursorTurnMcpSetup {
  observesHttpDispatch?(url: string): boolean;
  hasPendingHttpRequests?(): boolean;
  servers: McpServer[];
  notes: string[];
  notices: string[];
  appToolsAvailable: boolean;
  pluginServerNames: string[];
}

export interface CursorTurnRtk {
  binaryPath: string;
  env: NodeJS.ProcessEnv;
}

export function cursorTurnRtk(): CursorTurnRtk {
  return {
    binaryPath: getBundledRtkBinaryPath(),
    env: {
      ...getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
      ...getRtkManagedEnv(),
    },
  };
}

export function cursorTurnSuggestionText(
  suggestions: readonly PromptSuggestion[],
): string | null {
  return acpPromptSuggestionText(suggestions);
}

export interface CursorTurnHost {
  clientName: string;
  onContinuation?(): void;
  onPromptSuggestions?(suggestions: PromptSuggestion[]): void;
  onAuthenticate?(): void | Promise<void>;
  allowsNativeLintPaths?(paths: readonly string[]): Promise<boolean>;
  planMode: boolean;
  authorizeNative(
    payload: unknown,
    context: { signal: AbortSignal },
  ): Promise<CursorHookOutcome>;
  authorizeMcp(
    call: CursorMcpToolCall,
    context: { toolCallId: string; signal: AbortSignal },
  ): Promise<CursorHookDecision>;
  prepareMcp(
    capabilities: { http?: boolean; sse?: boolean } | undefined,
    gates: CursorTurnGates,
  ): Promise<CursorTurnMcpSetup>;
  beforePrompt(context: {
    sessionId: string;
    contextLost: boolean;
    mcp: CursorTurnMcpSetup;
    announce: (text: string) => void;
  }): Promise<{ instructions: string; inheritedContext?: string }>;
  emit(event: Record<string, unknown>): void | Promise<void>;
  onToolInvocation?(invocation: CursorToolInvocation): void;
  onUsage?(usage: CursorReportedUsage): void | Promise<void>;
  onAvailableCommands?(names: string[]): void;
  rtk?(): CursorTurnRtk | undefined;
  onRevoked?(): void;
  onSessionCleared?(): void;
  onPromptAccepted?(): void;
  projectionLimitMessage?: string;
  secretValues?: readonly string[];
  cleanup?(): Promise<void>;
}

export interface CursorTurnRequest {
  cwd: string;
  text: string;
  launch: CursorLaunch;
  providerProcess: CursorProviderProcess;
  env: NodeJS.ProcessEnv;
  hookRuntime: string;
  profileDir: string;
  rawModelId: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  lowersThinkingLevel?: boolean;
  sessionId?: string;
  requireExistingSession?: boolean;
  resumeInterruptedChat?: boolean;
  signal: AbortSignal;
  promptTimeoutMs?: number | null;
}

export type CursorTurnFailureKind =
  | 'unapproved_tool'
  | 'output_limit'
  | 'event_delivery';

export interface CursorTurnResult {
  sessionId?: string;
  isError: boolean;
  cancelled: boolean;
  message: string;
  providerErrorDetails?: string;
  stopReason?: string;
  contextLost: boolean;
  integrityFailure?: string;
  failureKind?: CursorTurnFailureKind;
  readonly runtimeCause?: unknown;
  actionRequired?: CursorTerminalAction;
  loginRefused?: true;
  inheritedContextDelivered: boolean;
  planResponseText?: string;
  responseText: string;
}

export function cursorPreviewResults(): {
  observe(
    invocation: CursorToolInvocation,
    surface: CursorCanopyToolSurface | undefined,
  ): void;
  project(event: Record<string, unknown>): Record<string, unknown>;
} {
  const ids = new Set<string>();
  const tracker = createPreviewVisualTracker();
  return {
    observe(
      invocation: CursorToolInvocation,
      surface: CursorCanopyToolSurface | undefined,
    ): void {
      const input = invocation.rawInput;
      const call =
        surface &&
        isRecord(input) &&
        input.providerIdentifier === cursorCanopyMcpServerNames().main &&
        input.toolName ===
          CANOPY_INJECTED_TOOL_REGISTRY.preview_visual.displayName
          ? parseCursorMcpToolCall(invocation)
          : null;
      if (
        surface &&
        call &&
        resolveCursorCanopyToolKey(call, surface) === 'preview_visual'
      )
        ids.add(invocation.toolUseId);
      else ids.delete(invocation.toolUseId);
    },
    project(event: Record<string, unknown>): Record<string, unknown> {
      const trustedIds = Array.isArray(event.patches)
        ? event.patches.flatMap((patch: unknown) =>
            isRecord(patch) &&
            isRecord(patch.block) &&
            typeof patch.block.toolUseId === 'string' &&
            ids.has(patch.block.toolUseId)
              ? [patch.block.toolUseId]
              : [],
          )
        : [];
      const projected = projectPreviewVisualResult(
        {
          ...event,
          provider: 'cursor',
          canopyTrustedPreviewToolIds: trustedIds,
        },
        tracker,
      );
      return isRecord(projected) ? projected : event;
    },
  };
}

export function cursorSessionFailure(
  outcome: CursorTurnResult,
  requireExistingSession: boolean,
): string | undefined {
  return requireExistingSession && outcome.isError && outcome.contextLost
    ? "Cursor couldn't load the saved conversation after moving its profile. Restore the saved files and retry here, or start a new chat. This chat keeps its transcript."
    : undefined;
}

export async function runCursorTurn(
  request: CursorTurnRequest,
  host: CursorTurnHost,
): Promise<CursorTurnResult> {
  let sessionId = request.sessionId;
  let child: ProviderProcess | undefined;
  let closePromise: Promise<void> | undefined;
  let client: AcpClient | undefined;
  let hook: CursorHookTransport | undefined;
  let usageHook: CursorHookTransport | undefined;
  let hookDir: string | undefined;
  const projection = new CursorEventProjection(host.projectionLimitMessage, {
    secretValues: host.secretValues,
    onToolInvocation: (invocation): void => host.onToolInvocation?.(invocation),
  });
  const nativeHookObservations: { id?: string; inputFingerprint: string }[] =
    [];
  const possiblyExecutedCalls = new Set<string>();
  const settledCompletions = new Map<string, Set<string>>();
  let webDenials = new CursorWebDenials();
  let pendingLintPolicy: Promise<boolean> | undefined;
  const nativeLintCalls = new Set<string>();
  const emptyPendingGrepCalls = new Set<string>();
  const shellHookObservations: ShellHookObservation[] = [];
  const acpDecidedIds = new Map<string, 'allow' | 'allow-stdio' | 'deny'>();
  let toolOutcomeUnconfirmed = false;
  let lastHttpGrant = 0;
  const acpAllowedCalls = new Map<
    string,
    {
      calls: Map<string, number>;
      admissions: (() => boolean)[];
      recheckThrough: number;
      observesDispatch: boolean;
    }
  >();
  interface GateReceipt {
    decision: 'allow' | 'deny';
    ambiguousGrant: boolean;
    recheckThrough: number;
    mayHaveDispatched: () => boolean;
  }
  const gateDecidedCalls = new Map<string, GateReceipt[]>();
  const recordGateDecision = (
    identity: string,
    decision: 'allow' | 'deny',
    mayHaveDispatched = (): boolean => true,
  ): void => {
    const group = acpAllowedCalls.get(identity);
    const receipt = {
      decision,
      mayHaveDispatched,
      ambiguousGrant:
        group !== undefined &&
        (group.admissions.length > 0 ||
          Array.from(group.calls.values()).filter(
            (grant) => grant <= group.recheckThrough,
          ).length > 1),
      recheckThrough: group?.recheckThrough ?? 0,
    };
    const receipts = gateDecidedCalls.get(identity);
    if (receipts) receipts.push(receipt);
    else gateDecidedCalls.set(identity, [receipt]);
  };
  const takeGateDecision = (
    identity: string,
    completed: boolean,
    grant?: number,
  ): GateReceipt | undefined => {
    const decisions = gateDecidedCalls.get(identity);
    if (!decisions) return undefined;
    const eligible = (receipt: (typeof decisions)[number]): boolean =>
      grant === undefined || grant <= receipt.recheckThrough;
    const preferred = completed ? 'allow' : 'deny';
    let index = decisions.findIndex(
      (entry) => eligible(entry) && entry.decision === preferred,
    );
    if (index < 0) index = decisions.findIndex(eligible);
    if (index < 0) return undefined;
    if (
      completed &&
      grant !== undefined &&
      decisions[index].decision === 'deny' &&
      decisions[index].ambiguousGrant
    ) {
      toolOutcomeUnconfirmed = true;
      return undefined;
    }
    const [receipt] = decisions.splice(index, 1);
    if (decisions.length === 0) gateDecidedCalls.delete(identity);
    return receipt;
  };
  const allowCall = (
    identity: string,
    callId: string,
    observesDispatch: boolean,
  ): void => {
    const group = acpAllowedCalls.get(identity) ?? {
      calls: new Map<string, number>(),
      observesDispatch,
      admissions: [],
      recheckThrough: 0,
    };
    if (group.calls.has(callId)) return;
    group.calls.set(callId, ++lastHttpGrant);
    acpAllowedCalls.set(identity, group);
  };
  const consumeAllowance = (
    identity: string,
    mayHaveDispatched = (): boolean => true,
  ): boolean => {
    const group = acpAllowedCalls.get(identity);
    if (!group || group.admissions.length >= group.calls.size) return false;
    group.admissions.push(mayHaveDispatched);
    return true;
  };
  const retireAllowance = (
    callId: string,
    completed: boolean,
    outputIsError = false,
  ): number | undefined => {
    for (const [identity, group] of acpAllowedCalls) {
      const grant = group.calls.get(callId);
      if (grant === undefined) continue;
      if (
        !group.observesDispatch ||
        group.admissions.some((possible) => possible())
      ) {
        possiblyExecutedCalls.add(callId);
        if (!completed || outputIsError) toolOutcomeUnconfirmed = true;
      }
      group.calls.delete(callId);
      if (group.calls.size === 0) {
        acpAllowedCalls.delete(identity);
      } else if (
        group.admissions.length > 0 &&
        (completed || group.admissions.length > group.calls.size)
      ) {
        const refused = group.admissions.findIndex((possible) => !possible());
        group.admissions.splice(refused < 0 ? 0 : refused, 1);
      } else if (group.admissions.length > 0) {
        group.recheckThrough = lastHttpGrant;
      }
      return grant;
    }
    return undefined;
  };
  const toolsSettled = (): boolean =>
    !projection.hasUnfinishedInvocations() &&
    !pendingLintPolicy &&
    nativeHookObservations.length === 0 &&
    shellHookObservations.length === 0 &&
    acpAllowedCalls.size === 0 &&
    gateDecidedCalls.size === 0 &&
    acpDecidedIds.size === 0;
  let mcpSetup: CursorTurnMcpSetup | undefined;
  const pendingHttp = (): boolean =>
    request.resumeInterruptedChat === true &&
    mcpSetup?.hasPendingHttpRequests?.() === true;
  const hasOutstandingDispatch = (): boolean =>
    pendingHttp() ||
    Array.from(acpAllowedCalls.values()).some(
      (group) =>
        !group.observesDispatch ||
        group.admissions.some((possible) => possible()),
    ) ||
    Array.from(gateDecidedCalls.values()).some((receipts) =>
      receipts.some(
        (receipt) =>
          receipt.decision === 'allow' && receipt.mayHaveDispatched(),
      ),
    );
  const outcomeWarning = (outstandingDispatch: boolean): string | undefined =>
    request.resumeInterruptedChat &&
    (toolOutcomeUnconfirmed || outstandingDispatch)
      ? 'A tool may already have made changes. Verify its outcome before continuing.'
      : undefined;
  const mcpServersByName = new Map<string, McpServer>();
  const integrity: {
    failure?: string;
    kind?: CursorTurnFailureKind;
    cause?: unknown;
  } = {};
  let childFailure: Error | undefined;
  let contextLost = false;
  let inheritedContextDelivered = false;
  const abort = new AbortController();
  const forwardAbort = (): void => abort.abort();
  if (request.signal.aborted) abort.abort();
  else request.signal.addEventListener('abort', forwardAbort, { once: true });
  const gates: CursorTurnGates = {
    consumeAllowance,
    recordGateDecision,
    appToolCallIdentity,
    pluginCallIdentity,
    abort: (): void => abort.abort(),
    signal: abort.signal,
  };
  function closeChild(): Promise<void> {
    closePromise ??= child ? child.stop() : Promise.resolve();
    return closePromise;
  }
  const revoke = (): void => {
    hook?.revoke();
    if (client && sessionId) void client.cancel(sessionId).catch(() => {});
    client?.close();
    void closeChild();
  };
  abort.signal.addEventListener('abort', revoke, { once: true });
  const result = async (
    partial: Omit<CursorTurnResult, 'responseText'>,
  ): Promise<CursorTurnResult> => {
    const cause = partial.failureKind ? integrity.cause : undefined;
    for (const event of projection.finish()) await host.emit(event);
    const ended: CursorTurnResult = {
      ...partial,
      responseText: projection.getResponseText(),
      ...(host.planMode
        ? { planResponseText: projection.recoveredPlanText() }
        : {}),
    };
    if (cause !== undefined)
      Object.defineProperty(ended, 'runtimeCause', {
        configurable: false,
        enumerable: false,
        writable: false,
        value: cause,
      });
    return ended;
  };
  try {
    assertCursorHookPathBudget(request.profileDir, request.cwd);
    await mkdir(request.profileDir, { recursive: true, mode: 0o700 });
    hookDir = await mkdtemp(join(tmpdir(), 'cursor-chat-hook-'));
    if (host.onUsage) {
      usageHook = await createCursorUsageHook(
        () => (abort.signal.aborted ? undefined : sessionId),
        (usage) => host.onUsage?.(usage),
      ).catch(() => undefined);
    }
    hook = await createCursorHookTransport(
      async (payload) => {
        while (pendingLintPolicy) await pendingLintPolicy;
        if (abort.signal.aborted) return { decision: 'deny' };
        if (
          isRecord(payload) &&
          isRecord(payload.tool_input) &&
          Object.keys(payload.tool_input).length > 0 &&
          payload.tool_name !== 'Shell' &&
          !(
            typeof payload.tool_name === 'string' &&
            payload.tool_name.startsWith('MCP:')
          )
        ) {
          nativeHookObservations.push({
            ...(typeof payload.tool_use_id === 'string' && payload.tool_use_id
              ? { id: payload.tool_use_id }
              : {}),
            inputFingerprint: fingerprint(payload.tool_input),
          });
        }
        const outcome = await host.authorizeNative(payload, {
          signal: abort.signal,
        });
        let shellObservation: ShellHookObservation | undefined;
        if (
          isRecord(payload) &&
          payload.hook_event_name === 'preToolUse' &&
          payload.tool_name === 'Shell' &&
          typeof payload.tool_use_id === 'string' &&
          payload.tool_use_id.length > 0 &&
          isRecord(payload.tool_input) &&
          typeof payload.tool_input.command === 'string' &&
          payload.tool_input.command.trim().length > 0
        ) {
          shellObservation = {
            input: payload.tool_input,
            allowed: outcome.decision === 'allow',
          };
          shellHookObservations.push(shellObservation);
        }
        if (outcome.stopTurn) abort.abort();
        if (
          outcome.decision !== 'allow' ||
          outcome.stopTurn ||
          abort.signal.aborted
        )
          return outcome;
        const rtk = host.rtk?.();
        if (!rtk) return outcome;
        const updatedInput = await rewriteCursorShellInput(payload, {
          rtkBinaryPath: rtk.binaryPath,
          commandEnv: request.env,
          env: rtk.env,
          signal: abort.signal,
        });
        if (!updatedInput) return outcome;
        if (shellObservation) shellObservation.updatedInput = updatedInput;
        return { ...outcome, updatedInput };
      },
      () => host.onRevoked?.(),
    );
    const script = join(hookDir, 'approval-hook.cjs');
    const connection = join(hookDir, 'connection.json');
    const usageScript = join(hookDir, 'usage-hook.cjs');
    const usageConnection = join(hookDir, 'usage-connection.json');
    await Promise.all([
      writeFile(script, CURSOR_HOOK_SCRIPT, { mode: 0o600 }),
      writeFile(
        connection,
        JSON.stringify({ url: hook.url, token: hook.token }),
        { mode: 0o600 },
      ),
    ]);
    if (usageHook) {
      const usageFiles = await Promise.allSettled([
        writeFile(usageScript, CURSOR_USAGE_HOOK_SCRIPT, { mode: 0o600 }),
        writeFile(
          usageConnection,
          JSON.stringify({ url: usageHook.url, token: usageHook.token }),
          { mode: 0o600 },
        ),
      ]);
      if (usageFiles.some((file) => file.status === 'rejected')) {
        await usageHook.close();
        usageHook = undefined;
      }
    }
    const configDir = join(
      request.profileDir,
      'projects',
      encodeCursorProjectDir(request.cwd),
      '.cursor',
    );
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(configDir, 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: {
          ...(usageHook
            ? {
                afterAgentResponse: [
                  {
                    command: buildCursorHookCommand([
                      request.hookRuntime,
                      usageScript,
                      usageConnection,
                    ]),
                    timeout: 3,
                    failClosed: false,
                  },
                ],
              }
            : {}),
          preToolUse: [
            {
              command: buildCursorHookCommand([
                request.hookRuntime,
                script,
                connection,
              ]),
              failClosed: true,
              timeout: 75,
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    abort.signal.throwIfAborted();
    child = request.providerProcess.spawner({
      command: request.launch.command,
      args: [
        ...request.launch.prefix,
        '--disable-auto-update',
        '--trust',
        'acp',
      ],
      cwd: request.cwd,
      env: { ...request.env, CURSOR_DATA_DIR: request.profileDir },
      owner: request.providerProcess.owner,
    });
    child.stderr.resume();
    child.once('error', (error: Error) => {
      childFailure ??= error;
      abort.abort();
    });
    let loading = true;
    let submittingPrompt = false;
    let promptAccepted = false;
    const admitPrompt = (): void => {
      if (!promptAccepted && !abort.signal.aborted) {
        promptAccepted = true;
        host.onPromptAccepted?.();
      }
    };
    const { stdin } = child;
    if (!stdin) throw new Error('The Cursor ACP child has no stdin.');
    client = await connectAcp({
      transport: {
        input: Readable.toWeb(child.stdout),
        output: Writable.toWeb(stdin),
        close: (): void => {
          hook?.revoke();
          void closeChild();
        },
      },
      clientInfo: { name: host.clientName, version: '1' },
      clientCapabilityMeta: { parameterizedModelPicker: true },
      resourceGeneration: 1,
      maxMessageBytes: 32 * 1024 * 1024,
      ...(host.onPromptSuggestions
        ? {
            onPromptSuggestions: (
              updateSessionId: string,
              suggestions: PromptSuggestion[],
            ): void => {
              if (
                loading ||
                abort.signal.aborted ||
                updateSessionId !== sessionId
              )
                return;
              host.onPromptSuggestions?.(suggestions);
            },
          }
        : {}),
      onUpdate: async (update): Promise<void> => {
        while (pendingLintPolicy) await pendingLintPolicy;
        if (update.update.sessionUpdate === 'available_commands_update') {
          if (!abort.signal.aborted)
            host.onAvailableCommands?.(
              update.update.availableCommands.map((command) => command.name),
            );
          return;
        }
        if (!loading && !abort.signal.aborted) {
          const change = update.update;
          if (
            submittingPrompt &&
            update.sessionId === sessionId &&
            [
              'agent_message_chunk',
              'agent_thought_chunk',
              'tool_call',
            ].includes(change.sessionUpdate)
          )
            admitPrompt();
          if (change.sessionUpdate === 'tool_call') {
            retireAllowance(change.toolCallId, false);
            webDenials.start(change.toolCallId);
            nativeLintCalls.delete(change.toolCallId);
            if (
              host.allowsNativeLintPaths &&
              update.sessionId === sessionId &&
              change.kind === 'read' &&
              change.status === 'pending' &&
              change.title === 'Read Lints' &&
              isEmptyRecord(change.rawInput)
            )
              nativeLintCalls.add(change.toolCallId);
            possiblyExecutedCalls.delete(change.toolCallId);
            settledCompletions.delete(change.toolCallId);
            if (acpDecidedIds.get(change.toolCallId) === 'allow-stdio')
              toolOutcomeUnconfirmed = true;
            acpDecidedIds.delete(change.toolCallId);
            emptyPendingGrepCalls.delete(change.toolCallId);
            if (
              change.status === 'pending' &&
              change.kind === 'search' &&
              change.title === 'grep' &&
              isEmptyRecord(change.rawInput) &&
              change.rawOutput === undefined &&
              change.content === undefined &&
              change.locations === undefined
            )
              emptyPendingGrepCalls.add(change.toolCallId);
          }
          let validationRejected = false;
          if (
            change.sessionUpdate === 'tool_call_update' &&
            emptyPendingGrepCalls.has(change.toolCallId)
          ) {
            validationRejected = isEmptyGrepValidationRejection(change);
            if (!validationRejected)
              emptyPendingGrepCalls.delete(change.toolCallId);
          }
          if (
            !validationRejected &&
            (change.sessionUpdate === 'tool_call' ||
              change.sessionUpdate === 'tool_call_update') &&
            (change.status === 'completed' || change.status === 'failed')
          ) {
            const tool =
              change.sessionUpdate === 'tool_call'
                ? undefined
                : projection.getTool(change.toolCallId);
            const kind = change.kind ?? tool?.kind;
            const completionInput = isRecord(change.rawInput)
              ? change.rawInput
              : isRecord(tool?.input)
                ? tool.input
                : undefined;
            const verifiedWebDenial =
              tool !== undefined &&
              update.sessionId === sessionId &&
              change.content === undefined &&
              change.locations === undefined &&
              webDenials.consume(
                change.toolCallId,
                kind,
                change.title ?? tool.name,
                completionInput,
                change.rawOutput,
              );
            const completionKey = `${change.status}|${
              completionInput ? fingerprint(completionInput) : ''
            }`;
            const alreadySettled =
              settledCompletions.get(change.toolCallId)?.has(completionKey) ??
              false;
            const outputIsError = cursorToolOutputIsError(change.rawOutput);
            const toolFailed = change.status === 'failed' || outputIsError;
            const httpGrant = retireAllowance(
              change.toolCallId,
              change.status === 'completed',
              outputIsError,
            );
            const decided = acpDecidedIds.get(change.toolCallId);
            if (decided === 'allow-stdio')
              possiblyExecutedCalls.add(change.toolCallId);
            const acpExempt =
              decided === 'allow' ||
              decided === 'allow-stdio' ||
              (decided === 'deny' && change.status === 'failed');
            if (acpExempt && !alreadySettled)
              acpDecidedIds.delete(change.toolCallId);
            let hookExempt = false;
            if (kind !== 'execute' && !alreadySettled) {
              let index = nativeHookObservations.findIndex(
                (observed) => observed.id === change.toolCallId,
              );
              if (index < 0 && completionInput) {
                const observedFingerprint = fingerprint(completionInput);
                index = nativeHookObservations.findIndex(
                  (observed) =>
                    observed.inputFingerprint === observedFingerprint,
                );
              }
              if (index >= 0) {
                nativeHookObservations.splice(index, 1);
                hookExempt = true;
              }
            }
            if (kind === 'execute' && !alreadySettled) {
              const input = change.rawInput ?? tool?.input;
              const index = shellHookObservations.findIndex(
                (observed) =>
                  matchesShellHookInput(input, observed.input) ||
                  (observed.updatedInput !== undefined &&
                    matchesShellHookInput(input, observed.updatedInput)),
              );
              if (index >= 0) {
                const [observation] = shellHookObservations.splice(index, 1);
                if (observation.allowed)
                  possiblyExecutedCalls.add(change.toolCallId);
                hookExempt = true;
              }
            }
            let gateExempt = false;
            if (
              !alreadySettled &&
              !hookExempt &&
              (!acpExempt || httpGrant !== undefined)
            ) {
              const mcp = parseCursorMcpToolCall({
                title: tool?.name ?? change.title,
                rawInput: completionInput,
                kind,
              });
              if (mcp) {
                const appToolKey = resolveCursorCanopyToolKey(mcp);
                const receipt = takeGateDecision(
                  appToolKey
                    ? appToolCallIdentity(appToolKey, mcp.args)
                    : pluginCallIdentity(mcp.server, mcp.tool, mcp.args),
                  change.status === 'completed',
                  acpExempt ? httpGrant : undefined,
                );
                const decision = receipt?.decision;
                if (
                  httpGrant !== undefined &&
                  decision === 'deny' &&
                  change.status === 'completed'
                ) {
                  integrity.failure =
                    'Cursor reported completion after the HTTP tool request was denied.';
                  integrity.kind = 'unapproved_tool';
                  abort.abort();
                  return;
                }
                if (
                  receipt?.decision === 'allow' &&
                  receipt.mayHaveDispatched()
                )
                  possiblyExecutedCalls.add(change.toolCallId);
                gateExempt =
                  decision === 'allow' ||
                  (decision === 'deny' && change.status === 'failed');
              }
            }
            if (toolFailed && possiblyExecutedCalls.has(change.toolCallId))
              toolOutcomeUnconfirmed = true;
            if (
              !verifiedWebDenial &&
              (acpExempt || hookExempt || gateExempt || alreadySettled)
            ) {
              const settled = settledCompletions.get(change.toolCallId);
              if (settled) settled.add(completionKey);
              else
                settledCompletions.set(
                  change.toolCallId,
                  new Set([completionKey]),
                );
            }
            let trustedLintReport = false;
            if (
              !hookExempt &&
              !gateExempt &&
              !alreadySettled &&
              host.allowsNativeLintPaths &&
              change.sessionUpdate === 'tool_call_update' &&
              update.sessionId === sessionId &&
              nativeLintCalls.has(change.toolCallId) &&
              kind === 'read' &&
              decided === undefined &&
              change.content === undefined &&
              isNativeLintReport(
                change.title ?? tool?.name,
                completionInput,
                change.rawOutput,
              ) &&
              !hookSpawnFailureMessage(change.rawOutput)
            ) {
              trustedLintReport = completionInput.paths.length === 0;
              if (!trustedLintReport) {
                pendingLintPolicy = host
                  .allowsNativeLintPaths(completionInput.paths)
                  .catch(() => false);
                try {
                  trustedLintReport = await pendingLintPolicy;
                } finally {
                  pendingLintPolicy = undefined;
                }
                if (abort.signal.aborted) return;
              }
            }
            if (
              !verifiedWebDenial &&
              !trustedLintReport &&
              !NON_TOOL_NOTIFICATION_KINDS.has(kind ?? '') &&
              !acpExempt &&
              !hookExempt &&
              !gateExempt &&
              !alreadySettled
            ) {
              const title = change.title ?? tool?.name;
              const isReadLints =
                kind === 'read' &&
                Array.isArray(completionInput?.paths) &&
                (title === 'Read Lints' || title?.startsWith('Read Lints '));
              integrity.failure =
                (change.status === 'failed'
                  ? hookSpawnFailureMessage(change.rawOutput)
                  : undefined) ??
                (isReadLints
                  ? "Cursor's native Read Lints tool returned without an approval check. The session was stopped. Continue with the project's lint command if shell execution is permitted."
                  : 'Cursor ran a tool without reaching the approval hook, so the session was stopped. Reconnect Cursor before trying again.');
              integrity.kind = 'unapproved_tool';
              integrity.cause = undefined;
              abort.abort();
              return;
            }
          }
          try {
            const event = projection.update(update);
            for (const flushed of projection.takeFlushed())
              await host.emit(flushed);
            if (event) await host.emit(event);
          } catch (error) {
            integrity.failure =
              error instanceof Error ? error.message : 'Cursor chat failed.';
            integrity.kind =
              error instanceof CursorProjectionLimitError
                ? 'output_limit'
                : 'event_delivery';
            integrity.cause = error;
            abort.abort();
          }
        }
      },
      onPermission: async ({
        request: permission,
        signal,
      }): Promise<'allow' | 'deny'> => {
        while (pendingLintPolicy) await pendingLintPolicy;
        if (abort.signal.aborted || signal.aborted) return 'deny';
        const toolCallId = permission.toolCall.toolCallId;
        const tool = projection.getTool(toolCallId);
        if (
          tool?.kind === 'execute' &&
          isRecord(tool.input) &&
          typeof tool.input.command === 'string'
        )
          return 'allow';
        const mcp = parseCursorMcpToolCall({
          title: tool?.name ?? permission.toolCall.title,
          rawInput: tool?.input,
          kind: tool?.kind ?? permission.toolCall.kind,
        });
        if (!mcp || !mcpServersByName.has(mcp.server)) {
          if (permission.sessionId === sessionId) webDenials.record(permission);
          return 'deny';
        }
        const outcome = await host.authorizeMcp(mcp, {
          toolCallId,
          signal: AbortSignal.any([abort.signal, signal]),
        });
        const server = mcpServersByName.get(mcp.server);
        acpDecidedIds.set(
          toolCallId,
          outcome.decision === 'allow' && server && 'command' in server
            ? 'allow-stdio'
            : outcome.decision,
        );
        if (outcome.decision === 'allow' && server && !('command' in server)) {
          const appToolKey = resolveCursorCanopyToolKey(mcp);
          allowCall(
            appToolKey
              ? appToolCallIdentity(appToolKey, mcp.args)
              : pluginCallIdentity(mcp.server, mcp.tool, mcp.args),
            toolCallId,
            'url' in server &&
              mcpSetup?.observesHttpDispatch?.(server.url) === true,
          );
        }
        if (outcome.stopTurn) abort.abort();
        return outcome.decision;
      },
      timeouts: {
        initializeMs: 15_000,
        requestMs: 30_000,
        promptMs:
          request.promptTimeoutMs === undefined
            ? null
            : request.promptTimeoutMs,
        permissionMs: 65_000,
        cancelMs: 1000,
      },
    });
    abort.signal.throwIfAborted();
    if (
      client
        .getInitialization()
        .authMethods?.some((method) => method.id === 'cursor_login')
    ) {
      await host.onAuthenticate?.();
      await client.authenticate({ methodId: 'cursor_login' }, abort.signal);
    }
    const capabilities =
      client.getInitialization().agentCapabilities?.mcpCapabilities;
    const mcp = await host.prepareMcp(capabilities, gates);
    mcpSetup = mcp;
    const mcpServers = mcp.servers;
    for (const server of mcpServers) mcpServersByName.set(server.name, server);
    let configOptions: SessionConfigOption[] = [];
    if (sessionId) {
      try {
        const loaded = await client.loadSession({
          sessionId,
          cwd: request.cwd,
          mcpServers,
        });
        configOptions = loaded.configOptions ?? [];
      } catch (error) {
        abort.signal.throwIfAborted();
        if (request.requireExistingSession && isTransientAcpFailure(error)) {
          throw error;
        }
        contextLost = true;
        if (request.requireExistingSession) {
          throw new Error(
            `Cursor session ${sessionId} could not be resumed: its saved context is no longer available.`,
          );
        }
        sessionId = undefined;
        host.onSessionCleared?.();
      }
    }
    if (request.requireExistingSession && !sessionId) {
      throw new Error(
        'Cursor session could not be resumed: no session id was supplied.',
      );
    }
    if (!sessionId) {
      const created = await client.newSession({
        cwd: request.cwd,
        mcpServers,
      });
      sessionId = created.sessionId;
      configOptions = created.configOptions ?? [];
    }
    abort.signal.throwIfAborted();
    const variant = parseCursorModelVariant(request.rawModelId);
    const unavailable = (): Error =>
      new Error(
        'This Cursor model is unavailable. Choose another Cursor model and try again.',
      );
    if (
      !cursorConfigOptionValues(configOptions, 'model')?.includes(variant.base)
    )
      throw unavailable();
    const currentSessionId = sessionId;
    const connected = client;
    const apply = async (
      set: CursorConfigSet,
      failure: () => Error,
    ): Promise<void> => {
      const selected = await connected.setSessionConfigOption(
        {
          sessionId: currentSessionId,
          configId: set.configId,
          value: set.value,
        },
        abort.signal,
      );
      configOptions = selected.configOptions;
      if (cursorConfigOptionValue(configOptions, set.configId) !== set.value)
        throw failure();
    };
    await apply(
      { configId: 'model', value: variant.base },
      () =>
        new Error(
          'Cursor could not select this model. Choose another Cursor model and try again.',
        ),
    );
    const plan =
      request.thinkingLevel === undefined
        ? undefined
        : planCursorThinking(configOptions, request.thinkingLevel);
    const planned = new Set(
      plan
        ? configOptions
            .filter(
              (option) => option.category === CURSOR_THOUGHT_LEVEL_CATEGORY,
            )
            .map((option) => option.id)
        : [],
    );
    const parameterSets: CursorConfigSet[] = [];
    for (const parameter of variant.parameters) {
      const values = cursorConfigOptionValues(configOptions, parameter.id);
      if (values === undefined || planned.has(parameter.id)) continue;
      if (!values.includes(parameter.value)) throw unavailable();
      parameterSets.push({ configId: parameter.id, value: parameter.value });
    }
    const thinkingFailure = (): Error =>
      new Error(
        'Cursor could not apply this thinking level. Choose another level and try again.',
      );
    for (const set of parameterSets)
      if (cursorConfigOptionValue(configOptions, set.configId) !== set.value)
        await apply(set, unavailable);
    let planApplied = false;
    for (const set of plan?.sets ?? [])
      if (cursorConfigOptionValue(configOptions, set.configId) !== set.value) {
        await apply(set, thinkingFailure);
        planApplied = true;
      }
    const finalPlan =
      request.thinkingLevel === undefined
        ? undefined
        : planCursorThinking(configOptions, request.thinkingLevel);
    for (const set of finalPlan?.sets ?? [])
      if (cursorConfigOptionValue(configOptions, set.configId) !== set.value) {
        await apply(set, thinkingFailure);
        planApplied = true;
      }
    for (const set of parameterSets)
      if (cursorConfigOptionValue(configOptions, set.configId) !== set.value)
        throw planApplied ? thinkingFailure() : unavailable();
    for (const set of finalPlan?.sets ?? [])
      if (cursorConfigOptionValue(configOptions, set.configId) !== set.value)
        throw thinkingFailure();
    if (
      request.thinkingLevel !== undefined &&
      request.lowersThinkingLevel !== true &&
      (finalPlan === undefined || finalPlan.applied !== request.thinkingLevel)
    )
      throw thinkingFailure();
    abort.signal.throwIfAborted();
    loading = false;
    await host.emit({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      model: request.model,
    });
    let noticeTail = Promise.resolve();
    const announce = (text: string): void => {
      const event = projection.notice(text);
      const flushed = projection.takeFlushed();
      noticeTail = noticeTail.then(async () => {
        for (const item of flushed) await host.emit(item);
        await host.emit(event);
      });
    };
    const prepared = await host.beforePrompt({
      sessionId,
      contextLost,
      mcp,
      announce,
    });
    await noticeTail;
    const inheritedContext = prepared.inheritedContext;
    abort.signal.throwIfAborted();
    submittingPrompt = true;
    let response = await client.prompt(
      {
        sessionId,
        prompt: [
          {
            type: 'text',
            text: [prepared.instructions, inheritedContext, request.text]
              .filter(Boolean)
              .join('\n\n'),
          },
        ],
      },
      1,
      abort.signal,
    );
    if (pendingHttp()) toolOutcomeUnconfirmed = true;
    let continued = false;
    if (
      request.resumeInterruptedChat &&
      response.stopReason === 'end_turn' &&
      !abort.signal.aborted &&
      !integrity.failure &&
      !toolOutcomeUnconfirmed &&
      toolsSettled() &&
      projection.prepareInterruptedChatContinuation()
    ) {
      continued = true;
      possiblyExecutedCalls.clear();
      settledCompletions.clear();
      emptyPendingGrepCalls.clear();
      nativeLintCalls.clear();
      webDenials = new CursorWebDenials();
      announce(
        'The Cursor connection was interrupted. Continuing in this chat.',
      );
      await noticeTail;
      abort.signal.throwIfAborted();
      if (pendingHttp() || toolOutcomeUnconfirmed || !toolsSettled()) {
        return await result({
          sessionId,
          isError: true,
          cancelled: false,
          message:
            'The interrupted turn has an unresolved tool request. Verify its outcome before continuing.',
          contextLost,
          inheritedContextDelivered,
        });
      }
      host.onContinuation?.();
      response = await client.prompt(
        {
          sessionId,
          prompt: [
            {
              type: 'text',
              text: 'Continue the interrupted response from the last confirmed result. Complete the remaining work. Do not repeat completed actions. If an action has an uncertain outcome, verify its result before acting.',
            },
          ],
        },
        1,
        abort.signal,
      );
    }
    if (response.stopReason === 'end_turn') admitPrompt();
    if (integrity.failure)
      return await result({
        sessionId,
        isError: true,
        cancelled: false,
        message: integrity.failure,
        integrityFailure: integrity.failure,
        ...(integrity.kind ? { failureKind: integrity.kind } : {}),
        contextLost,
        inheritedContextDelivered,
      });
    const outstandingDispatch = hasOutstandingDispatch();
    const uncertainOutcomeMessage = outcomeWarning(outstandingDispatch);
    const terminalError =
      response.stopReason === 'end_turn'
        ? (projection.getTerminalError(uncertainOutcomeMessage) ??
          (continued && outstandingDispatch
            ? uncertainOutcomeMessage
            : undefined) ??
          (continued && !toolsSettled()
            ? 'Cursor ended the continuation with an unfinished tool or approval. Check the tool outcome before continuing.'
            : undefined))
        : undefined;
    const actionRequired =
      terminalError !== undefined ? projection.getTerminalAction() : undefined;
    const truncated =
      response.stopReason === 'max_tokens' ||
      response.stopReason === 'max_turn_requests';
    inheritedContextDelivered =
      Boolean(inheritedContext) &&
      (response.stopReason === 'end_turn' || truncated) &&
      !terminalError;
    return await result({
      sessionId,
      isError:
        response.stopReason === 'refusal' ||
        truncated ||
        terminalError !== undefined,
      cancelled: response.stopReason === 'cancelled',
      stopReason: response.stopReason,
      message:
        response.stopReason === 'refusal'
          ? 'Cursor declined the request.'
          : response.stopReason === 'cancelled'
            ? 'Turn cancelled'
            : truncated
              ? 'Cursor stopped early after reaching its turn limit. ' +
                (uncertainOutcomeMessage ?? 'Send a follow-up to continue.')
              : (terminalError ?? ''),
      ...(actionRequired ? { actionRequired } : {}),
      contextLost,
      inheritedContextDelivered,
    });
  } catch (error) {
    if (integrity.failure)
      return await result({
        sessionId,
        isError: true,
        cancelled: false,
        message: integrity.failure,
        integrityFailure: integrity.failure,
        ...(integrity.kind ? { failureKind: integrity.kind } : {}),
        contextLost,
        inheritedContextDelivered,
      });
    const cancelled = abort.signal.aborted && childFailure === undefined;
    if (!cancelled && childFailure === undefined && isCursorLoginRefusal(error))
      return await result({
        sessionId,
        isError: true,
        cancelled: false,
        message: CURSOR_LOGIN_EXPIRED_MESSAGE,
        actionRequired: 'login',
        loginRefused: true,
        contextLost,
        inheritedContextDelivered,
      });
    const failureMessage =
      childFailure?.message ??
      (error instanceof Error ? error.message : 'Cursor chat failed.');
    const warning =
      !cancelled && request.resumeInterruptedChat
        ? outcomeWarning(hasOutstandingDispatch())
        : undefined;
    return await result({
      ...(error instanceof AcpClientError &&
      !cancelled &&
      childFailure === undefined &&
      error.providerDetails
        ? { providerErrorDetails: error.providerDetails }
        : {}),
      sessionId,
      isError: !cancelled,
      cancelled,
      message: cancelled
        ? 'Turn cancelled'
        : warning
          ? failureMessage + ' ' + warning
          : failureMessage,
      contextLost,
      inheritedContextDelivered,
    });
  } finally {
    hook?.revoke();
    await host.cleanup?.().catch(() => undefined);
    try {
      client?.close();
    } catch {}
    await closeChild().catch(() => undefined);
    await hook?.close().catch(() => undefined);
    await usageHook?.close().catch(() => undefined);
    if (hookDir)
      await rm(hookDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    abort.signal.removeEventListener('abort', revoke);
    request.signal.removeEventListener('abort', forwardAbort);
  }
}
