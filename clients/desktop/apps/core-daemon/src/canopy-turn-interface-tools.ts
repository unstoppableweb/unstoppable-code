import { appChatSurfaceOf } from '@canopy/core-runtime/node/agent/worker-turn-surface';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import type {
  CanopyToolExecutorRuntime,
  CanopyToolHostFamilies,
  CanopyToolTextResult,
} from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  createPipelineRunReadTools,
  type PipelineRunReadElsewhere,
  type PipelineRunReadTools,
} from '@canopy/execution-engine/node/canopy-tools/pipeline-run-actions';
import type { CanopyToolCallerHost } from '@canopy/execution-engine/node/canopy-tools/session-operations';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import type { ApprovalMode } from '@canopy/protocol/approval-policy';
import {
  PIPELINE_EXECUTION_GRANTS,
  WORKER_AGENT_APP_TOOLS,
  WORKER_AGENT_CHAT_APP_TOOLS,
  type CanopyInstructionDefinitionMap,
  type CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
  type WorkerAgentAppTool,
  type WorkerAgentAppToolResult,
  type WorkerAgentShowFilesResult,
  type WorkerAgentTurnScope,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  DAEMON_APP_TOOL_NO_APP,
  type DaemonAppToolRunRequest,
} from './agent-app-tool-requests';
import {
  interfaceRequestRefused,
  type DaemonShowFilesRequest,
} from './agent-interface-requests';
import { isApprovalModeDowngrade } from './agent-turn-approval-mode';
import {
  DAEMON_TURN_TOOL_BETWEEN_TURNS,
  isCoworkTurnChat,
  limitedToolOperations,
  type DaemonToolTurn,
  type DaemonTurnToolChat,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';
import type {
  DaemonAutomationGrantsReader,
  DaemonTurnStarter,
} from './chat-turn-starter';
import type { DaemonProjectTurnTools } from './project-turn-tools';

export interface DaemonTurnInterfacePorts {
  readonly showFiles: (
    request: DaemonShowFilesRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentShowFilesResult>;
  readonly startedByPerson: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
}

export const DAEMON_TURN_INTERFACE_TOOL_KEYS: readonly CanopyToolKey[] = [
  'show_files',
];

export function addDaemonTurnInterfaceTools(
  ports: DaemonTurnInterfacePorts,
  session: DaemonTurnToolSession,
  route: {
    readonly served: Set<CanopyToolKey>;
    readonly runtime: CanopyToolExecutorRuntime;
  },
): void {
  const { projectId, worktreeId, chatId } = session;
  for (const key of DAEMON_TURN_INTERFACE_TOOL_KEYS) route.served.add(key);
  route.runtime.showFiles = async (
    files,
    options,
  ): Promise<WorkerAgentShowFilesResult> => {
    const turn = session.active() ? session.turn?.() : undefined;
    if (!turn) throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
    const person = await ports.startedByPerson(
      { workspaceId: projectId, worktreeId, chatId },
      turn.messageId,
    );
    if (turn.signal.aborted || !session.active())
      throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
    return ports.showFiles(
      {
        projectId,
        worktreeId,
        chatId,
        cwd: turn.cwd,
        startedBy: person ? 'person' : 'other',
        files: files.map(({ path, view, line, annotations }) => ({
          path,
          ...(view !== undefined && { view }),
          ...(line !== undefined && { line }),
          ...(annotations !== undefined && { annotations }),
        })),
      },
      options?.signal
        ? AbortSignal.any([turn.signal, options.signal])
        : turn.signal,
    );
  };
}

export const DAEMON_APP_TOOL_NOT_APPROVED =
  'This call was not approved in this turn, so it was not run. Call the tool again.';
export const DAEMON_APP_TOOL_STARTER_REFUSED =
  "The background service couldn't verify who started this turn or which Bot limits apply. Nothing was done.";

const GRANTS_MAX = 256;

const APP_TOOL_NAMES: Readonly<Record<WorkerAgentAppTool, string>> = {
  dispatch_action: 'DispatchAction',
  search_actions: 'SearchActions',
  start_forked_agent: 'StartForkedAgent',
  start_branched_agent: 'StartBranchedAgent',
  show_capabilities: 'ShowCapabilities',
  set_work_entry_auto_delete: 'SetWorkEntryAutoDelete',
  set_base_branch: 'SetBaseBranch',
  pipeline_list: 'ListPipelines',
  pipeline_open: 'OpenPipeline',
  pipeline_create: 'CreatePipeline',
  pipeline_get_current: 'GetCurrentPipeline',
  pipeline_set_yaml: 'SetPipelineYaml',
  pipeline_save: 'SavePipeline',
  navigation_to_list: 'NavigateToPipelineList',
  automation_list: 'ListAutomations',
  automation_get: 'GetAutomation',
  automation_create: 'CreateAutomation',
  automation_update: 'UpdateAutomation',
};

export interface DaemonApprovedToolCall {
  readonly toolName: string;
  readonly input: unknown;
  readonly toolUseId: string | undefined;
}

export interface DaemonToolGrants<Tool extends string> {
  readonly note: (call: DaemonApprovedToolCall) => void;
  readonly take: (
    tool: Tool,
    input: unknown,
    toolUseId: string | undefined,
  ) => ApprovalMode | undefined;
  readonly stillHolds: (approvedIn: ApprovalMode) => boolean;
}

export interface DaemonAppToolGrants extends DaemonToolGrants<WorkerAgentAppTool> {
  readonly noteKey: (
    key: CanopyToolKey,
    input: unknown,
    toolUseId: string | undefined,
  ) => void;
}

const appToolOf = (key: string): WorkerAgentAppTool | undefined =>
  WORKER_AGENT_APP_TOOLS.find((tool) => tool === key);

interface GrantTurn {
  readonly turn: () => DaemonToolTurn | undefined;
  readonly mode: () => ApprovalMode;
}

export function createDaemonAppToolGrants(
  options: GrantTurn & { readonly serverName?: string },
): DaemonAppToolGrants {
  const { serverName } = options;
  const { noteTool, ...grants } = grantsOf(
    new Map<string, WorkerAgentAppTool>(
      serverName === undefined
        ? []
        : WORKER_AGENT_APP_TOOLS.map((tool) => [
            `mcp__${serverName}__${APP_TOOL_NAMES[tool]}`,
            tool,
          ]),
    ),
    options,
  );
  return {
    ...grants,
    noteKey: (key, input, toolUseId) =>
      noteTool(appToolOf(key), input, toolUseId),
  };
}

export function createDaemonToolGrants<Tool extends string>(
  tools: ReadonlyMap<string, Tool>,
  options: GrantTurn,
): DaemonToolGrants<Tool> {
  const { note, take, stillHolds } = grantsOf(tools, options);
  return { note, take, stillHolds };
}

const plainCopy = (input: unknown): unknown =>
  JSON.parse(JSON.stringify(input ?? null));

function grantsOf<Tool extends string>(
  tools: ReadonlyMap<string, Tool>,
  options: GrantTurn,
): DaemonToolGrants<Tool> & {
  readonly noteTool: (
    tool: Tool | undefined,
    input: unknown,
    toolUseId: string | undefined,
  ) => void;
} {
  const grants = new Map<
    string,
    {
      readonly tool: Tool;
      readonly input: unknown;
      readonly turn: DaemonToolTurn;
      readonly mode: ApprovalMode;
    }
  >();
  const stillHolds = (approvedIn: ApprovalMode): boolean =>
    !isApprovalModeDowngrade(approvedIn, options.mode());
  const noteTool = (
    tool: Tool | undefined,
    input: unknown,
    toolUseId: string | undefined,
  ): void => {
    const turn = options.turn();
    if (!tool || !turn || turn.signal.aborted || toolUseId === undefined)
      return;
    const asked = plainCopy(input);
    const first = grants.get(toolUseId);
    if (first?.tool === tool && isDeepStrictEqual(first.input, asked)) return;
    grants.set(toolUseId, {
      tool,
      input: asked,
      turn,
      mode: options.mode(),
    });
    const [oldest] = grants.keys();
    if (grants.size > GRANTS_MAX && oldest !== undefined) grants.delete(oldest);
  };
  return {
    noteTool,
    stillHolds,
    note: ({ toolName, input, toolUseId }) =>
      noteTool(tools.get(toolName), input, toolUseId),
    take: (tool, input, toolUseId) => {
      const grant = toolUseId === undefined ? undefined : grants.get(toolUseId);
      if (toolUseId === undefined || !grant) return undefined;
      grants.delete(toolUseId);
      return grant.tool === tool &&
        grant.turn === options.turn() &&
        isDeepStrictEqual(grant.input, plainCopy(input)) &&
        stillHolds(grant.mode)
        ? grant.mode
        : undefined;
    },
  };
}

export type DaemonTurnAppToolCustody = 'desktop' | 'daemon';

export interface DaemonTurnAppToolPorts {
  readonly custody: DaemonTurnAppToolCustody;
  readonly appName: string;
  readonly appConnected: () => boolean;
  readonly onRunReadError: (errorName: string) => void;
  readonly runAppTool: (
    request: DaemonAppToolRunRequest,
    signal: AbortSignal,
  ) => Promise<WorkerAgentAppToolResult>;
  readonly appSetsBaseBranch: () => boolean;
  readonly automationGrants?: DaemonAutomationGrantsReader;
  readonly turnOrigins?: DaemonProjectTurnTools['origins'];
  readonly checkedOrigins?: DaemonProjectTurnTools['checkedOrigins'];
  readonly heldToItsBots?: DaemonProjectTurnTools['heldToItsBots'];
  readonly holdsScopedInput: DaemonProjectTurnTools['holdsScopedInput'];
  readonly startedByPerson: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<boolean>;
  readonly turnStarter: (
    scope: WorkerAgentTurnScope,
    messageId: string,
  ) => Promise<DaemonTurnStarter>;
}

const WORKTREE_ONLY_APP_TOOLS: ReadonlySet<WorkerAgentAppTool> = new Set([
  'start_branched_agent',
  'set_base_branch',
]);

export const DAEMON_APP_ACTION_REFUSALS: Readonly<
  Record<
    DaemonTurnAppToolCustody,
    Readonly<Record<PipelineRunReadElsewhere, string>>
  >
> = {
  desktop: {
    other_action:
      "The app isn't open, and this action needs the app. Nothing was done. Tell the person to open the app, then try again.",
    cloud_runs:
      "Cloud runs can't be read while the app is closed. Nothing was done. Tell the person to open the app, then try again.",
    run_not_here:
      "No run on this computer has this ID. If it's a Cloud run, it can't be read while the app is closed. Tell the person to open the app, then try again.",
  },
  daemon: {
    other_action:
      "This needs the app, and a chat that the background service runs can't use it. Nothing was done. Tell the person to do this in the app.",
    cloud_runs:
      "A chat that the background service runs can't read Cloud runs. Nothing was done. Tell the person to look in the app.",
    run_not_here:
      "No run on this computer has this ID. If it's a Cloud run, a chat that the background service runs can't read it. Tell the person to look in the app.",
  },
};

export const DAEMON_APP_SEARCH_NOTES: Readonly<
  Record<DaemonTurnAppToolCustody, string>
> = {
  desktop:
    'This search covers only the actions that work while the app is closed. For any other action, tell the person to open the app, then search again.',
  daemon:
    'This search covers only the actions that work in a chat that the background service runs. Any other action needs the app.',
};

const RUN_READ_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.pipeline.execution.list': [PIPELINE_EXECUTION_GRANTS.read],
  'core.pipeline.execution.get': [PIPELINE_EXECUTION_GRANTS.read],
  'core.pipeline.execution.report.read': [PIPELINE_EXECUTION_GRANTS.read],
};

export function createDaemonTurnRunReads(
  ports: Pick<DaemonTurnAppToolPorts, 'appName' | 'onRunReadError'>,
  options: {
    readonly serverName: string;
    readonly dataRoot: string;
    readonly dispatcher: () => CanopyDispatcher;
    readonly caller: CanopyToolCallerHost;
  },
): PipelineRunReadTools {
  return createPipelineRunReadTools({
    brand: { displayName: ports.appName, toolNamespace: options.serverName },
    operations: limitedToolOperations<
      typeof CORE_PIPELINE_EXECUTION_QUERY_DEFINITIONS,
      CanopyInstructionDefinitionMap
    >(RUN_READ_ROW, options.dispatcher),
    host: options.caller,
    executionsDir: join(options.dataRoot, 'pipeline-executions'),
    reportUnexpectedError: (error) =>
      ports.onRunReadError(error instanceof Error ? error.name : typeof error),
  });
}

const SERVICE_APP_TOOLS: readonly CanopyToolKey[] = [
  'dispatch_action',
  'search_actions',
];

export function daemonTurnAppToolKeys(
  chat: DaemonTurnToolChat,
  custody: DaemonTurnAppToolCustody,
): readonly CanopyToolKey[] {
  if (
    appChatSurfaceOf({
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
    }) !== null
  )
    return [];
  if (custody === 'daemon' && chat.provider === 'codex') return [];
  if (!isCoworkTurnChat(chat))
    return custody === 'daemon'
      ? SERVICE_APP_TOOLS
      : WORKER_AGENT_CHAT_APP_TOOLS;
  return custody === 'daemon'
    ? []
    : WORKER_AGENT_CHAT_APP_TOOLS.filter(
        (tool) => !WORKTREE_ONLY_APP_TOOLS.has(tool),
      );
}

export function offeredDaemonTurnAppToolKeys(
  chat: DaemonTurnToolChat,
  ports: Pick<DaemonTurnAppToolPorts, 'custody' | 'appSetsBaseBranch'>,
): readonly CanopyToolKey[] {
  const keys = daemonTurnAppToolKeys(chat, ports.custody);
  return chat.provider !== 'codex' || ports.appSetsBaseBranch()
    ? keys
    : keys.filter((key) => key !== 'set_base_branch');
}

export function createDaemonTurnAppTools(
  ports: DaemonTurnAppToolPorts,
  runReads: PipelineRunReadTools,
  session: DaemonTurnToolSession,
  others?: CanopyToolHostFamilies,
): CanopyToolHostFamilies {
  const { projectId, worktreeId, chatId } = session;
  const scope = { workspaceId: projectId, worktreeId, chatId };
  const cowork = isCoworkTurnChat(session);
  const appConnected = (): boolean =>
    ports.custody === 'desktop' && ports.appConnected();
  const run = async (
    tool: WorkerAgentAppTool,
    input: unknown,
    context: Parameters<CanopyToolHostFamilies['execute']>[2],
  ): Promise<CanopyToolTextResult> => {
    const running = (): DaemonToolTurn => {
      const turn = session.active() ? session.turn?.() : undefined;
      if (!turn || turn.signal.aborted)
        throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
      return turn;
    };
    const turn = running();
    const toolUseId = context?.toolUseId;
    const approvalMode = session.appToolGrants?.take(tool, input, toolUseId);
    if (approvalMode === undefined || toolUseId === undefined)
      throw interfaceRequestRefused(DAEMON_APP_TOOL_NOT_APPROVED);
    const [starter, person, scoped, grants] = await Promise.all([
      ports.turnStarter(scope, turn.messageId),
      ports.startedByPerson(scope, turn.messageId),
      ports.holdsScopedInput(scope, turn.messageId),
      tool === 'dispatch_action'
        ? ports.automationGrants?.(scope, turn.messageId)
        : undefined,
    ]);
    const limitsAskedInApp = starter === 'bot' || starter === 'unknown';
    const checkedByApp =
      session.limit !== undefined &&
      (cowork ||
        (limitsAskedInApp &&
          (await ports.heldToItsBots?.(scope, turn.messageId)) === true));
    if (scoped || (starter === 'unknown' && !checkedByApp))
      throw interfaceRequestRefused(DAEMON_APP_TOOL_STARTER_REFUSED);
    const readOrigins =
      starter === 'bot'
        ? ports.turnOrigins
        : starter === 'unknown' && !cowork
          ? ports.checkedOrigins
          : undefined;
    const named = await readOrigins?.(scope, turn.messageId).catch(
      (error: unknown) => {
        throw interfaceRequestRefused(DAEMON_APP_TOOL_STARTER_REFUSED, error);
      },
    );
    const origins =
      named?.kind === 'set' && named.origins.length > 0 ? named : undefined;
    const starterUnrecorded =
      starter === 'unknown' && named?.kind === 'set' && !origins;
    if (starter === 'bot' && !origins && !checkedByApp)
      throw interfaceRequestRefused(DAEMON_APP_TOOL_STARTER_REFUSED);
    if (limitsAskedInApp && !appConnected())
      throw interfaceRequestRefused(DAEMON_APP_TOOL_NO_APP);
    if (running() !== turn)
      throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
    if (session.appToolGrants?.stillHolds(approvalMode) !== true)
      throw interfaceRequestRefused(DAEMON_APP_TOOL_NOT_APPROVED);
    const signal = context?.signal
      ? AbortSignal.any([turn.signal, context.signal])
      : turn.signal;
    const call = {
      scope: {
        projectId,
        worktreeId,
        chatId,
        cwd: turn.cwd,
        executionScope: 'worktree' as const,
      },
      toolUseId,
      signal,
    };
    const readsRuns =
      !cowork && !limitsAskedInApp && session.provider !== 'codex';
    if (readsRuns && tool === 'search_actions' && !appConnected()) {
      const found = await runReads.search(input, call);
      return found.isError
        ? found
        : {
            ...found,
            text: `${found.text}\n\n${DAEMON_APP_SEARCH_NOTES[ports.custody]}`,
          };
    }
    if (readsRuns && tool === 'dispatch_action') {
      const read = await runReads.dispatch(input, call);
      if ('result' in read) return read.result;
      if (running() !== turn)
        throw interfaceRequestRefused(DAEMON_TURN_TOOL_BETWEEN_TURNS);
      if (!appConnected())
        throw interfaceRequestRefused(
          DAEMON_APP_ACTION_REFUSALS[ports.custody][read.elsewhere],
        );
      if (session.appToolGrants?.stillHolds(approvalMode) !== true)
        throw interfaceRequestRefused(DAEMON_APP_TOOL_NOT_APPROVED);
    }
    const { cwdRootId } = session;
    const republishes = grants?.artifactRepublishAutomationId;
    return ports.runAppTool(
      {
        projectId,
        worktreeId,
        chatId,
        messageId: turn.messageId,
        toolUseId,
        cwd: turn.cwd,
        ...(!cowork &&
          cwdRootId !== projectId &&
          cwdRootId !== WORKSPACE_ROOT_REPO_ID && { repoId: cwdRootId }),
        approvalMode,
        startedBy: person && starter === 'ordinary' ? 'person' : 'other',
        ...(starter === 'ordinary' && { botModeOrigins: [] }),
        ...(origins && { origins }),
        ...(starterUnrecorded && { starterUnrecorded: true as const }),
        ...(republishes !== undefined && {
          republishAutomationId: republishes,
        }),
        tool,
        input,
      },
      signal,
    );
  };
  const offered = daemonTurnAppToolKeys(session, ports.custody);
  return {
    execute: (key, rawArgs, context) => {
      const tool = appToolOf(key);
      return tool && offered.some((own) => own === tool)
        ? run(tool, rawArgs, context)
        : others?.execute(key, rawArgs, context);
    },
  };
}
