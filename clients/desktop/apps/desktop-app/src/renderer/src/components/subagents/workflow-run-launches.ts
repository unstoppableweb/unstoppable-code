import {
  workflowLaunches,
  type WorkflowLaunch,
  type WorkflowLaunchCall,
} from '@canopy/ui-shared/components/chat';
import { isWorkflowLaunchReceipt } from '@/components/chat/workflow-receipt';
import type { ChatMessage } from '@/stores/chatStore';

export {
  WORKFLOW_RUN_FALLBACK_NAME,
  type WorkflowLaunch,
} from '@canopy/ui-shared/components/chat';

export interface PairedWorkflowRunChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export type WorkflowRunLocation = {
  readonly runId: string;
  readonly toolUseId: string;
  readonly name: string;
  readonly launchedAt: number;
  readonly taskId?: string;
} & (
  | { readonly transcriptDir: string; readonly pairedChat?: undefined }
  | {
      readonly transcriptDir?: undefined;
      readonly pairedChat: PairedWorkflowRunChat;
    }
);

const launchCache = new WeakMap<
  readonly ChatMessage[],
  readonly WorkflowLaunch[]
>();
const locationCache = new WeakMap<
  readonly ChatMessage[],
  readonly WorkflowRunLocation[]
>();
const pairedLocationCache = new WeakMap<
  readonly ChatMessage[],
  { readonly key: string; readonly locations: readonly WorkflowRunLocation[] }
>();

const EMPTY_LAUNCHES: readonly WorkflowLaunch[] = [];
const EMPTY_LOCATIONS: readonly WorkflowRunLocation[] = [];

export function collectWorkflowLaunches(
  messages: readonly ChatMessage[],
): readonly WorkflowLaunch[] {
  const cached = launchCache.get(messages);
  if (cached) return cached;

  const calls: WorkflowLaunchCall[] = [];
  const receipts = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool_use' && block.toolName === 'Workflow') {
        calls.push({
          toolUseId: block.toolUseId,
          input: block.input,
          launchedAt: message.timestamp,
        });
      } else if (
        block.type === 'tool_result' &&
        isWorkflowLaunchReceipt(block.output)
      ) {
        receipts.set(block.toolUseId, block.output);
      }
    }
  }

  if (calls.length === 0) {
    launchCache.set(messages, EMPTY_LAUNCHES);
    return EMPTY_LAUNCHES;
  }

  const launches = workflowLaunches(calls, (toolUseId) =>
    receipts.get(toolUseId),
  );
  launchCache.set(messages, launches);
  return launches;
}

export function collectWorkflowRunLocations(
  messages: readonly ChatMessage[],
): readonly WorkflowRunLocation[] {
  const cached = locationCache.get(messages);
  if (cached) return cached;
  const seen = new Set<string>();
  const locations: WorkflowRunLocation[] = [];
  for (const launch of collectWorkflowLaunches(messages)) {
    if (!launch.runId || !launch.transcriptDir || seen.has(launch.runId)) {
      continue;
    }
    seen.add(launch.runId);
    locations.push({
      runId: launch.runId,
      transcriptDir: launch.transcriptDir,
      toolUseId: launch.toolUseId,
      name: launch.name,
      launchedAt: launch.launchedAt,
      ...(launch.taskId ? { taskId: launch.taskId } : {}),
    });
  }
  const result = locations.length === 0 ? EMPTY_LOCATIONS : locations;
  locationCache.set(messages, result);
  return result;
}

export function collectPairedWorkflowRunLocations(
  messages: readonly ChatMessage[],
  chat: PairedWorkflowRunChat,
): readonly WorkflowRunLocation[] {
  const key = `${chat.projectId}\u0000${chat.worktreeId}\u0000${chat.chatId}`;
  const cached = pairedLocationCache.get(messages);
  if (cached?.key === key) return cached.locations;
  const seen = new Set<string>();
  const locations: WorkflowRunLocation[] = [];
  for (const launch of collectWorkflowLaunches(messages)) {
    if (!launch.runId || seen.has(launch.runId)) continue;
    seen.add(launch.runId);
    locations.push({
      runId: launch.runId,
      pairedChat: chat,
      toolUseId: launch.toolUseId,
      name: launch.name,
      launchedAt: launch.launchedAt,
      ...(launch.taskId ? { taskId: launch.taskId } : {}),
    });
  }
  const result = locations.length === 0 ? EMPTY_LOCATIONS : locations;
  pairedLocationCache.set(messages, { key, locations: result });
  return result;
}

export function findWorkflowRunLocation(
  messages: readonly ChatMessage[],
  runId: string,
  pairedChat?: PairedWorkflowRunChat,
): WorkflowRunLocation | undefined {
  return (
    pairedChat
      ? collectPairedWorkflowRunLocations(messages, pairedChat)
      : collectWorkflowRunLocations(messages)
  ).find((location) => location.runId === runId);
}

export function hasWorkflowLaunches(messages: readonly ChatMessage[]): boolean {
  return collectWorkflowLaunches(messages).length > 0;
}
