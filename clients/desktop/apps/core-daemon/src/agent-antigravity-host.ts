import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import type { AgentChildProcess } from '@canopy/core-runtime/node/agent/process-pid-files';
import {
  configureAntigravityHostPort,
  configureAntigravityRuntime,
  hasAntigravityHostPort,
  hasAntigravityRuntime,
  type AntigravityHostPort,
} from '@canopy/core-runtime/node/agent/providers/antigravity';
import type {
  ProviderApprovalSessionHandle,
  ProviderCanopyWorktreeSessionRoute,
  ProviderMcpHttpProxyService,
  ProviderStdioMcpBroker,
} from '@canopy/core-runtime/node/agent/providers/shared';
import { copiedThroughMessage } from '@canopy/core-runtime/node/chat/owed-history';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  cursorCanopyMcpServerNames,
  resolveCursorCanopyToolKey,
} from '@canopy/desktop-shared/lib/cursor-mcp-tool-call';
import { createAntigravityProviderRuntime } from '@canopy/desktop-shared/node/agent/providers/antigravity/runtime';
import {
  buildTranscriptForkPrompt,
  TranscriptForkContextFrom,
  transcriptRecoveryContext,
  type TranscriptContext,
} from '@canopy/desktop-shared/node/lib/transcript-context';
import { antigravityAppToolDeclaration } from '@canopy/desktop-shared/node/antigravity/app-tool-declarations';
import {
  antigravityEnvironment,
  openAntigravityRuntime,
} from '@canopy/desktop-shared/node/antigravity/runtime';
import { approvalFileDisplayPath } from '@canopy/desktop-shared/node/approvals/tool-checks';
import { buildCursorCapabilityProjection } from '@canopy/desktop-shared/node/cursor/capability-projection';
import { authorizeCursorMcpTool } from '@canopy/desktop-shared/node/approvals/app-mcp-tool-approval';
import type {
  GatedTurnMcp,
  GatedTurnMcpServers,
} from '@canopy/execution-engine/node/agent-host/daemon-host/gated-turn-mcp';
import { createCliMcpToolArgumentClassifier } from '@canopy/desktop-shared/node/opencode/cli-schema-validation';
import { assertAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  buildCodeGraphToolPromptLines,
  buildDeferredToolsGuidance,
  buildLedgerPlanModeInstruction,
} from '@canopy/execution-engine/lib/canopy-tool-prompt/prompt';
import type { CanopyToolRouteAccess } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import {
  spawnProviderProcessDirect,
  type ProviderProcess,
  type ProviderProcessRequest,
} from '@canopy/execution-engine/node/provider-process/spawn';
import type { ApprovalCheck } from '@canopy/protocol/approval-policy';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type {
  CanopyJsonValue,
  WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import type {
  DaemonAntigravityChats,
  DaemonAntigravityPlace,
} from './agent-antigravity-chats';
import type { ChatTab } from './chat-turn-dispatch-match';
import { narrow } from './agent-claude-host-ports';
import { daemonAgentSessionRuntime } from './agent-claude-turn-harness';
import {
  installDaemonAgentSessionHost,
  type DaemonSessionTurnReader,
} from './agent-session-host';
import type {
  DaemonChatTurnApprovalDisplay,
  DaemonChatTurnApprovalSession,
} from './agent-claude-turn-approvals';
import type { OpenCodeTurnSources } from './agent-turn-capabilities';
import { proxiesWithoutSignIn } from './agent-turn-environment';
import { recordClaudeTurnProcess } from './agent-process-records';
import type { DaemonTurnToolRegistration } from './canopy-tool-server';
import type { DaemonAppToolGrants } from './canopy-turn-interface-tools';
import { scopedTurnEnvironment } from './scoped-turn-environment';

const noBotChatRunsHere = (): Promise<void> => Promise.resolve();

const sidebarReadsTheSavedPlan = {
  mark: (): void => undefined,
  clear: (): void => undefined,
};

function besidesCarriedHistory(
  tab: ChatTab | undefined,
  messages: ChatTab['messages'],
  userMessageId: string | undefined,
): TranscriptContext {
  const copied =
    tab && copiedThroughMessage('antigravity', tab.forkedFrom) !== undefined
      ? buildTranscriptForkPrompt({ ...tab, messages }, 'Google', userMessageId)
      : '';
  const at = messages.findIndex(({ id }) => id === userMessageId);
  return {
    prompt: [
      'The previous native conversation is unavailable. The messages of this chat are given again here.',
      copied,
    ]
      .filter(Boolean)
      .join('\n\n'),
    attachmentPaths: messages
      .slice(0, at < 0 ? messages.length : at + 1)
      .flatMap(({ role, attachmentPaths = [] }) =>
        role === 'user' ? attachmentPaths : [],
      ),
  };
}

const plainJson = (value: unknown): CanopyJsonValue =>
  JSON.parse(JSON.stringify(value)) as CanopyJsonValue;

export type DaemonAntigravityApprovalInput = Parameters<
  AntigravityHostPort['interfaceAdapter']['createApprovalSession']
>[1];

export interface DaemonAntigravityHostTurn {
  readonly dataDir: string;
  readonly scope: WorkerAgentTurnScope;
  readonly shortEnvironment?: true;
  readonly cwd: string;
  readonly place: DaemonAntigravityPlace;
  readonly folders: OpenCodeTurnSources;
  readonly chats: DaemonAntigravityChats;
  readonly carriesHistory: boolean;
  readonly tools: DaemonAntigravityTools;
  readonly connected: () => Promise<boolean>;
  readonly readPreferences: () => Promise<PreferencesData> | undefined;
  readonly openApprovals: (
    input: DaemonAntigravityApprovalInput,
  ) => DaemonChatTurnApprovalSession;
  readonly toolRefusal: (
    tool: string,
    input: unknown,
  ) => Promise<string | null> | null;
  readonly proposePlan: (plan: string) => Promise<void>;
  readonly onSuggestions: () => void;
  readonly openRuntime?: typeof openAntigravityRuntime;
}

export interface DaemonAntigravityTools {
  readonly proxy: ProviderMcpHttpProxyService;
  readonly ledger: DaemonTurnToolRegistration['ledger'];
  readonly mcp?: Pick<GatedTurnMcp, 'refs' | 'open' | 'broker'>;
  close(): void;
}

type ToolCheck = NonNullable<
  ProviderCanopyWorktreeSessionRoute['authorizeToolCall']
>;

export function openDaemonAntigravityTools(
  register: {
    main(access: CanopyToolRouteAccess): DaemonTurnToolRegistration;
    ui(access: CanopyToolRouteAccess): DaemonTurnToolRegistration;
  },
  options: {
    readonly cowork: boolean;
    readonly inTurn: <T>(run: () => Promise<T>) => Promise<T>;
    readonly approved: DaemonAppToolGrants['note'];
    readonly loadAnswered?: (toolUseId: string) => void;
    readonly mcp?: GatedTurnMcp;
  },
): DaemonAntigravityTools {
  let check: ToolCheck | undefined;
  const names = cursorCanopyMcpServerNames();
  const surface = options.cowork
    ? 'antigravity-acp-standalone'
    : 'antigravity-acp';
  const token = randomBytes(32).toString('base64url');
  const accessTo = (server: string): CanopyToolRouteAccess => ({
    token,
    offers: (key) =>
      resolveCursorCanopyToolKey(
        { server, tool: CANOPY_INJECTED_TOOL_REGISTRY[key].displayName },
        surface,
      ) !== null,
    declare: (tool) =>
      antigravityAppToolDeclaration({
        ...tool,
        inputSchema: plainJson(tool.inputSchema),
      }),
    authorize: async (key, args, call) =>
      (await options.inTurn(async () => check?.(key, args, call))) === true,
    approved: ({ key, args, toolUseId }) =>
      options.approved({
        toolName: `mcp__${server}__${CANOPY_INJECTED_TOOL_REGISTRY[key].displayName}`,
        input: args,
        toolUseId,
      }),
    answered: ({ key, toolUseId }) => {
      if (key === 'load_deferred_tools') options.loadAnswered?.(toolUseId);
    },
  });
  const main = register.main(accessTo(names.main));
  const ui = register.ui(accessTo(names.ui));
  const ignored = (): void => undefined;
  const { inTurn, mcp } = options;
  const brokerInTurn: ProviderStdioMcpBroker | undefined = mcp && {
    ...mcp.broker,
    registerStdioMcpRoute: (route, given) => {
      const { toolCallGate, toolCallTransform } = given;
      return mcp.broker.registerStdioMcpRoute(route, {
        ...given,
        toolCallGate: (call) => inTurn(() => toolCallGate(call)),
        ...(toolCallTransform && {
          toolCallTransform: (call) =>
            inTurn(async () => toolCallTransform(call)),
        }),
      });
    },
  };
  return {
    ledger: main.ledger,
    ...(mcp &&
      brokerInTurn && {
        mcp: { refs: mcp.refs, open: () => mcp.open(), broker: brokerInTurn },
      }),
    proxy: narrow<ProviderMcpHttpProxyService>('mcpHttpProxy', {
      registerCanopyWorktreeSessionRoute: (route) => {
        check = route.authorizeToolCall;
        return Promise.resolve(main.url);
      },
      unregisterCanopyWorktreeSessionRoute: () => {
        check = undefined;
      },
      getCanopyWorktreeMcpUrl: () => main.url,
      getCanopyWorktreeUiMcpUrl: () => ui.url,
      getCanopyWorktreeRouteAccess: () => ({
        mainAuthorization: main.authorization,
        uiAuthorization: ui.authorization,
        servesActions: main.serves?.('dispatch_action') === true,
      }),
      setSessionToolCallTransform: (_session, transform) =>
        mcp?.rewriteWith({
          call: (call) => inTurn(async () => transform(call)),
        }),
      setSessionToolCallGate: (_session, gate) =>
        mcp?.gateWith((call) => inTurn(() => gate(call))),
      setSessionToolListTransform: (_session, list) =>
        mcp?.rewriteWith({ list }),
      registerRoute: ({ upstreamUrl }) => Promise.resolve(upstreamUrl),
      getProxyUrl: (address) => address,
      unregisterRoute: ignored,
      unregisterRoutesForSession: ignored,
    }),
    close: () => {
      check = undefined;
      main.close();
      ui.close();
    },
  };
}

export function spawnRecordedProviderProcess(
  request: ProviderProcessRequest,
): ProviderProcess {
  const started = spawnProviderProcessDirect(request);
  const ended: { code: number | null; signal: NodeJS.Signals | null } = {
    code: null,
    signal: null,
  };
  started.once('exit', (code, signal) => {
    ended.code = code;
    ended.signal = signal;
  });
  const recorded: AgentChildProcess = {
    pid: started.pid,
    spawnfile: request.command,
    get exitCode() {
      return ended.code;
    },
    get signalCode() {
      return ended.signal;
    },
    kill: () => {
      void started.stop({ graceMs: 0 }).catch(() => undefined);
      return true;
    },
    once: (_event, listener) => started.once('exit', () => listener()),
  };
  recordClaudeTurnProcess(recorded, request.cwd);
  return started;
}

function nativeCall(
  check: ApprovalCheck,
): { readonly tool: string; readonly input: unknown } | undefined {
  switch (check.kind) {
    case 'command':
      return { tool: 'Bash', input: { command: check.command } };
    case 'file-write':
      return { tool: 'Write', input: { file_path: check.path } };
    case 'tool':
      return { tool: check.toolName, input: { file_path: check.readPath } };
    default:
      return undefined;
  }
}

function withReadPath(
  check: ApprovalCheck,
  display: DaemonChatTurnApprovalDisplay,
  cwd: string,
): DaemonChatTurnApprovalDisplay {
  const { details } = display;
  if (
    check.kind !== 'tool' ||
    check.readPath === undefined ||
    details.kind !== 'tool' ||
    details.displayPath !== undefined
  )
    return display;
  const displayPath = approvalFileDisplayPath(check.readPath, cwd);
  return displayPath
    ? { ...display, details: { ...details, displayPath } }
    : display;
}

function approvalHandle(
  turn: DaemonAntigravityHostTurn,
  input: DaemonAntigravityApprovalInput,
): ProviderApprovalSessionHandle {
  const session = turn.openApprovals(input);
  const denied = async (
    check: ApprovalCheck,
  ): Promise<{ decision: 'deny'; message: string } | undefined> => {
    const call = nativeCall(check);
    const refusal = call && (await turn.toolRefusal(call.tool, call.input));
    return refusal ? { decision: 'deny', message: refusal } : undefined;
  };
  return {
    check: async (check, display) => {
      const before = await denied(check);
      if (before) return before;
      const outcome = await session.check(
        check,
        withReadPath(check, display, turn.cwd),
      );
      return outcome.decision === 'allow'
        ? ((await denied(check)) ?? outcome)
        : outcome;
    },
    setMode: () => undefined,
    reevaluatePendingApprovals: () => session.reevaluatePendingApprovals(),
    invalidatePending: () => session.invalidatePending(),
    botModeToolRefusal: (tool, call) => turn.toolRefusal(tool, call),
    dispose: () => session.dispose(),
  };
}

const NO_PICKS = { collectionIds: [], pluginRefs: [], skillRefs: [] };

function selectedCapabilities(
  { skills, plugins, skippedMcpServers }: OpenCodeTurnSources,
  { mcpServers, mcpServerBindings }: GatedTurnMcpServers,
): Awaited<ReturnType<AntigravityHostPort['plugins']['resolvePlugins']>> {
  const warnings = (skippedMcpServers ?? [])
    .filter(({ reason }) => reason === 'tool-policy')
    .map(
      ({ name }) =>
        `MCP server "${name}" was skipped because Google chats cannot apply its tool filters or per-tool policy. Choose another provider to use this server.`,
    );
  const cursorNotices: string[] = [];
  return {
    sdkPlugins: [],
    skillPluginDir: null,
    mcpServers,
    mcpServerBindings,
    cursorCapabilities: buildCursorCapabilityProjection(
      skills.map(({ name, sourceDir, description }) => ({
        ref: { sourceId: 'selected', skillName: name },
        sourceDir,
        description,
      })),
      plugins.map(({ path, ...plugin }) => ({ ...plugin, pluginPath: path })),
      new Set(
        plugins.flatMap(({ path, removeMcpServers }) =>
          removeMcpServers ? [path] : [],
        ),
      ),
      cursorNotices,
      warnings,
    ),
    warnings,
    cursorNotices,
  };
}

const turns = new AsyncLocalStorage<DaemonAntigravityHostTurn>();

const preferencesOfTurn: DaemonSessionTurnReader = {
  readPreferences: () => turns.getStore()?.readPreferences(),
};

const current = (): DaemonAntigravityHostTurn => {
  const turn = turns.getStore();
  if (!turn) throw new Error('No Google turn runs here.');
  return turn;
};

function logged(level: 'warn' | 'error', message: string): void {
  process.stderr.write(`${JSON.stringify({ level, message })}\n`);
}

const KEYRING_OF_GOOGLE_SIGN_IN = ['DBUS_SESSION_BUS_ADDRESS'];
const SSH_MAKES_GOOGLE_USE_A_FILE = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'];
const FOLDERS_OF_GOOGLE_ITSELF = [
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
];

function shortGoogleEnvironment(): Record<string, string> {
  const os = hostOperatingSystem();
  const short =
    os &&
    scopedTurnEnvironment(antigravityEnvironment(), os, [
      ...KEYRING_OF_GOOGLE_SIGN_IN,
      ...SSH_MAKES_GOOGLE_USE_A_FILE,
      ...FOLDERS_OF_GOOGLE_ITSELF,
    ]);
  if (!short) throw new Error('Google is not available on this device.');
  return short;
}

const hostPort: AntigravityHostPort = {
  logging: {
    info: () => undefined,
    warn: (message) => logged('warn', message),
    error: (message) => logged('error', message),
  },
  interfaceAdapter: narrow<AntigravityHostPort['interfaceAdapter']>(
    'antigravity.interfaceAdapter',
    {
      createApprovalSession: (_port, input) => approvalHandle(current(), input),
      presentPlanExit: () => undefined,
    },
  ),
  workerContext: { assertAgentWorkerContext },
  connection: {
    isAntigravityConnectionEnabled: () => current().connected(),
    markAntigravityCatalogStale: () => undefined,
    openAntigravityRuntime: (input) => {
      const { dataDir, openRuntime, onSuggestions, shortEnvironment } =
        current();
      const { onPromptSuggestions } = input;
      return (openRuntime ?? openAntigravityRuntime)({
        ...input,
        ...(shortEnvironment && {
          environment: {
            ...input.environment,
            ...proxiesWithoutSignIn(input.environment ?? {}),
          },
          baseEnvironment: shortGoogleEnvironment(),
        }),
        ...(onPromptSuggestions && {
          onPromptSuggestions: (...suggested) => {
            onSuggestions();
            return onPromptSuggestions(...suggested);
          },
        }),
        managedRootDir: join(dataDir, 'antigravity-runtime'),
        spawnProcess: spawnRecordedProviderProcess,
      });
    },
  },
  mcp: narrow<AntigravityHostPort['mcp']>('antigravity.mcp', {
    getMcpHttpProxyService: () => current().tools.proxy,
    getStdioMcpBroker: () => {
      const { mcp } = current().tools;
      return mcp
        ? Promise.resolve(mcp.broker)
        : Promise.reject(new Error('This turn has no MCP servers.'));
    },
    createMcpToolArgumentClassifier: createCliMcpToolArgumentClassifier,
    authorizeCursorMcpTool,
  }),
  delegation: narrow<AntigravityHostPort['delegation']>(
    'antigravity.delegation',
    { managedDelegationEnabled: () => false },
  ),
  tools: {
    mayExposeLedgerTools: () => current().tools.ledger?.mayExpose() === true,
    openLedgerChatTools: ({ readSettings }) =>
      current().tools.ledger?.open({ readSettings }) ?? Promise.resolve(null),
    buildCodeGraphToolPromptLines,
    buildDeferredToolsGuidance,
    buildLedgerPlanModeInstruction,
  },
  plugins: narrow<AntigravityHostPort['plugins']>('antigravity.plugins', {
    resolveEffectiveChatPluginContext: () => {
      const { folders, tools } = current();
      const { skills, plugins } = folders;
      return Promise.resolve({
        selections: {
          ...NO_PICKS,
          skillRefs: skills.map(({ name }) => ({
            sourceId: 'selected',
            skillName: name,
          })),
          pluginRefs: plugins.map(({ marketplaceId, pluginName }) => ({
            marketplaceId,
            pluginName,
          })),
          ...(tools.mcp && { mcpServerRefs: [...tools.mcp.refs] }),
        },
      });
    },
    resolvePlugins: async (_picks, _project, _worktree, _chat, given) => {
      const { folders, tools } = current();
      const opened =
        given?.skipMcpServers === true ? undefined : await tools.mcp?.open();
      for (const [name, server] of Object.entries(opened?.mcpServers ?? {}))
        if (isRecord(server) && typeof server.url === 'string')
          await given?.mcpHttpProxyService?.registerRoute({
            sessionId: null,
            serverId: name,
            configId: name,
            displayName: name,
            upstreamUrl: server.url,
            headers: {},
            oauthEnabled: false,
          });
      return selectedCapabilities(
        folders,
        opened ?? { mcpServers: {}, mcpServerBindings: {} },
      );
    },
  }),
  workspace: {
    isCoworkWorkspace: () => current().place.cowork,
    getWorkspaceType: () => {
      const { cowork, repoPaths } = current().place;
      if (cowork) return 'cowork';
      return repoPaths.length > 0 ? 'multi-repo' : 'single-repo';
    },
    getWorkspaceWorktreeDir: () => current().cwd,
    resolveRegisteredChatWorktree: (projectId, worktreeId) => ({
      projectId,
      worktreeId,
    }),
    listWorkspaceWorktreeRepoEntries: () =>
      Promise.resolve(
        current().place.repoPaths.map((repoPath) => ({
          repoId: repoPath,
          repoName: repoPath,
          repoPath,
        })),
      ),
    resolveAgentAttachmentsDirCandidates: () => {
      const { attachmentsRoot } = current().place;
      return attachmentsRoot === null ? [] : [attachmentsRoot];
    },
    guardBotEntry: noBotChatRunsHere,
    createTranscriptForkContext: (_scope, providerLabel, markerName) => {
      const { chats, scope } = current();
      return new TranscriptForkContextFrom(
        {
          tab: () => chats.tab(scope),
          fullTab: async () => {
            const tab = await chats.tab(scope);
            return tab && { ...tab, messages: await chats.messages(scope) };
          },
        },
        providerLabel,
        markerName ?? 'fork-context-delivered',
      );
    },
    readTranscriptRecoveryPrompt: async (_scope, userMessageId) => {
      const { chats, scope, carriesHistory } = current();
      const messages = await chats.messages(scope);
      return carriesHistory
        ? besidesCarriedHistory(await chats.tab(scope), messages, userMessageId)
        : transcriptRecoveryContext(messages, userMessageId);
    },
    isWorktreeChatMessageCommitted: (_scope, messageId) => {
      const { chats, scope } = current();
      return chats.holdsMessage(scope, messageId);
    },
    commitPendingPlanExit: async ({ toolInput }) => {
      const plan: unknown = Reflect.get(Object(toolInput), 'plan');
      if (typeof plan === 'string') await current().proposePlan(plan);
    },
    getAttentionTracker: () => sidebarReadsTheSavedPlan,
  },
};

export function runWithDaemonAntigravityHost<T>(
  turn: DaemonAntigravityHostTurn,
  run: () => T,
): T {
  installDaemonAgentSessionHost(preferencesOfTurn, daemonAgentSessionRuntime);
  if (!hasAntigravityHostPort()) configureAntigravityHostPort(hostPort);
  if (!hasAntigravityRuntime())
    configureAntigravityRuntime(createAntigravityProviderRuntime());
  return turns.run(turn, run);
}
