import { CanopyOperationError } from '@canopy/core-runtime';
import type { AgentHostRequestBroker } from '@canopy/core-runtime/node/agent/host-requests';
import {
  WorkerAgentAppToolRunRequestSchema,
  type WorkerAgentAppTool,
  type WorkerAgentAppToolResult,
  WorkerAgentBotToolRunRequestSchema,
  type WorkerAgentAppToolRunRequest,
  type WorkerAgentBotAppTool,
  type WorkerAgentBotToolRunRequest,
  type WorkerAgentHostActionRequest,
} from '@canopy/protocol/canopy-core';
import { interfaceRequestRefused } from './agent-interface-requests';

export type DaemonAppToolRunRequest = Omit<
  WorkerAgentAppToolRunRequest,
  'kind' | 'input'
> & { readonly input: unknown };

export type DaemonBotToolRunRequest = Omit<
  WorkerAgentBotToolRunRequest,
  'kind' | 'input'
> & { readonly input: unknown };

const BOT_READS: ReadonlySet<WorkerAgentBotAppTool> = new Set([
  'search_actions',
  'show_capabilities',
  'get_current_ui_state',
  'search_deferred_tools',
  'get_github_pull_request_status',
  'search_memory',
  'read_memory',
]);

const READ_DEADLINE_MS = 60_000;
const CHANGE_DEADLINE_MS = 600_000;

const DEADLINE_MS: Readonly<Record<WorkerAgentAppTool, number>> = {
  search_actions: READ_DEADLINE_MS,
  show_capabilities: READ_DEADLINE_MS,
  dispatch_action: CHANGE_DEADLINE_MS,
  start_forked_agent: CHANGE_DEADLINE_MS,
  start_branched_agent: CHANGE_DEADLINE_MS,
  set_work_entry_auto_delete: CHANGE_DEADLINE_MS,
  set_base_branch: CHANGE_DEADLINE_MS,
  pipeline_list: READ_DEADLINE_MS,
  pipeline_open: READ_DEADLINE_MS,
  pipeline_create: READ_DEADLINE_MS,
  pipeline_get_current: READ_DEADLINE_MS,
  pipeline_set_yaml: CHANGE_DEADLINE_MS,
  pipeline_save: CHANGE_DEADLINE_MS,
  navigation_to_list: READ_DEADLINE_MS,
  automation_list: READ_DEADLINE_MS,
  automation_get: READ_DEADLINE_MS,
  automation_create: CHANGE_DEADLINE_MS,
  automation_update: CHANGE_DEADLINE_MS,
};

export const DAEMON_APP_TOOL_NO_APP =
  "The app isn't open, and this tool runs in the app. Nothing was done. Tell the person to open the app, then try again.";
export const DAEMON_APP_TOOL_APP_LEFT =
  'The app closed or disconnected while this tool ran, so it may have taken effect. Check before you try again.';
export const DAEMON_APP_TOOL_UNANSWERED =
  "The app didn't answer in time, so this tool may have taken effect. Check before you try again.";
export const DAEMON_APP_TOOL_INVALID =
  "This tool's input is too large or can't be read. Nothing was done.";

type AppToolBroker = Pick<
  AgentHostRequestBroker,
  'ownerSubscribed' | 'onOwnerLost' | 'raise'
>;

async function raiseOnce(
  broker: AppToolBroker,
  parse: () => WorkerAgentHostActionRequest | undefined,
  ran: 'appTool.ran' | 'botTool.ran',
  deadlineMs: number,
  signal: AbortSignal,
): Promise<WorkerAgentAppToolResult> {
  signal.throwIfAborted();
  if (!broker.ownerSubscribed())
    throw interfaceRequestRefused(DAEMON_APP_TOOL_NO_APP);
  const request = parse();
  if (!request) throw interfaceRequestRefused(DAEMON_APP_TOOL_INVALID);
  const lost = new AbortController();
  const unsubscribe = broker.onOwnerLost(() => lost.abort());
  try {
    const result = await broker.raise(
      request,
      AbortSignal.any([signal, lost.signal]),
      { deadlineMs, outlastsBroker: true },
    );
    if (result.status === ran && 'result' in result) return result.result;
    throw interfaceRequestRefused(
      result.status === 'failure' ? result.message : DAEMON_APP_TOOL_UNANSWERED,
    );
  } catch (error) {
    if (error instanceof CanopyOperationError || signal.aborted) throw error;
    throw interfaceRequestRefused(
      lost.signal.aborted
        ? DAEMON_APP_TOOL_APP_LEFT
        : DAEMON_APP_TOOL_UNANSWERED,
      error,
    );
  } finally {
    unsubscribe();
  }
}

export function raiseDaemonAppTool(
  broker: AppToolBroker,
  request: DaemonAppToolRunRequest,
  signal: AbortSignal,
): Promise<WorkerAgentAppToolResult> {
  return raiseOnce(
    broker,
    () =>
      WorkerAgentAppToolRunRequestSchema.safeParse({
        kind: 'owner.appTool.run',
        ...request,
      }).data,
    'appTool.ran',
    DEADLINE_MS[request.tool],
    signal,
  );
}

export function raiseDaemonBotTool(
  broker: AppToolBroker,
  request: DaemonBotToolRunRequest,
  signal: AbortSignal,
): Promise<WorkerAgentAppToolResult> {
  return raiseOnce(
    broker,
    () =>
      WorkerAgentBotToolRunRequestSchema.safeParse({
        kind: 'owner.botTool.run',
        ...request,
      }).data,
    'botTool.ran',
    BOT_READS.has(request.tool) ? READ_DEADLINE_MS : CHANGE_DEADLINE_MS,
    signal,
  );
}
